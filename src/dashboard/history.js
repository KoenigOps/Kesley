/** Dashboard change history: who changed which setting, and when. */
const { db } = require('../db');
const { MODULES } = require('../schema');

const EXTRA_LABELS = {
  disabled: 'Switched-off commands', private: 'Private replies', cooldowns: 'Cooldowns', messages: 'Custom messages', commands: 'Command rules',
};

const short = (s, n = 60) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

function nameOf(guild, id) {
  const role = guild?.roles?.cache?.get(id);
  if (role) return `@${role.name}`;
  const ch = guild?.channels?.cache?.get(id);
  if (ch) return `#${ch.name}`;
  return id;
}

function show(guild, field, value) {
  if (value === null || value === undefined || value === '') return '(empty)';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (field && ['channel', 'role', 'category', 'forum'].includes(field.type)) return nameOf(guild, value);
  if (Array.isArray(value)) {
    if (!value.length) return '(none)';
    if (field && ['roles', 'channels'].includes(field.type)) return short(value.map((id) => nameOf(guild, id)).join(', '), 80);
    if (typeof value[0] !== 'object') return short(value.join(', '), 80);
    return `${value.length} item${value.length === 1 ? '' : 's'}`;
  }
  if (typeof value === 'object') return `${Object.keys(value).length} item${Object.keys(value).length === 1 ? '' : 's'}`;
  return short(value);
}

/** A list of readable changes between two versions of one module's settings. */
function describeChanges(guild, moduleName, before, after) {
  const mod = MODULES[moduleName];
  const out = [];
  if (Boolean(before.enabled) !== Boolean(after.enabled) && !mod?.alwaysOn) out.push(`Module switched ${after.enabled ? 'on' : 'off'}`);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  keys.delete('enabled');
  for (const key of keys) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    const field = mod?.fields.find((f) => f.key === key);
    // A list of the list editor is said in counts ("58 of 60 built-in questions on, 3 of your own")
    const list = key.startsWith('list_') ? require('../listedit').keyToList(key) : null;
    if (list) { const L = require('../listedit'); out.push(`${list.title} (the list): ${L.words(list.id, before[key], guild?.id)} → ${L.words(list.id, after[key], guild?.id)}`); continue; }
    const label = field?.label || EXTRA_LABELS[key] || key;
    if (Array.isArray(after[key]) && typeof (after[key][0] ?? before[key]?.[0]) === 'object') {
      out.push(`${label}: changed (${show(guild, field, before[key])} → ${show(guild, field, after[key])})`);
    } else {
      out.push(`${label}: ${show(guild, field, before[key])} → ${show(guild, field, after[key])}`);
    }
  }
  return out;
}

function record(guildId, user, area, changes) {
  if (!changes.length) return;
  // save_id ties these sentences to the values the same save left in the Changes history (src/changes.js)
  let saveId = null;
  try { saveId = require('../changes').currentSave(); } catch { saveId = null; }
  db.prepare('INSERT INTO settings_history (guild_id, user_id, user_name, area, changes, created_at, save_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(guildId, user?.id || '0', user?.username || 'unknown', area, JSON.stringify(changes.slice(0, 50)), Date.now(), saveId);
  // Keep the newest 1000 entries per server
  db.prepare(`DELETE FROM settings_history WHERE guild_id = ? AND id NOT IN
    (SELECT id FROM settings_history WHERE guild_id = ? ORDER BY id DESC LIMIT 1000)`).run(guildId, guildId);
}

function list(guildId, limit = 200) {
  return db.prepare('SELECT * FROM settings_history WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(guildId, limit)
    .map((r) => ({ ...r, changes: JSON.parse(r.changes) }));
}

module.exports = { describeChanges, record, list };
