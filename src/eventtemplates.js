/**
 * Event templates. A template is an event's whole setup without its start time: title, description, length, place,
 * channel, the sign-up buttons (copied, with their caps), one/more choices, who can sign up, when sign-ups close, the
 * repeat (interval, every N, N more times), keep sign-ups, the attendee role, the notifications, the discussion thread
 * on/off, and a cover (taken from an event's post when the template is saved from an event: the bot keeps no picture
 * files). Sign-up presets hold only the buttons; a template holds everything (the website says so on both pages). Made
 * by event managers: from an event (Manage events → Save as template) or from the Create event form (Save as template).
 * Used by /event create template:, and the Create event form (the fields are filled in). At most 25 per server.
 * Templates are server data; the maker's ID is anonymised by /privacy delete.
 *
 * The data are the Create event form's own fields (strings), so the website and /event create read them with the same
 * checks (src/modules/events.js webCreateInput()).
 */
const { db } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS event_templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id   TEXT NOT NULL,
  name       TEXT NOT NULL,
  data       TEXT NOT NULL,
  created_by TEXT,
  updated_at INTEGER NOT NULL
)`);

const MAX = 25;
const FIELDS = ['title', 'description', 'length', 'max', 'where', 'voice', 'channel', 'repeat', 'repeatEvery', 'repeatEnd', 'keepSignups', 'multi', 'role',
  'closeBefore', 'attRole', 'attRoleAt', 'thread', 'theme']; // the theme
const fail = (t) => Object.assign(new Error(t), { expose: true });

const rowOut = (r) => {
  if (!r) return null;
  let data = {};
  try { data = JSON.parse(r.data) || {}; } catch { data = {}; }
  return { id: r.id, guildId: r.guild_id, name: r.name, data, createdBy: r.created_by, updatedAt: r.updated_at };
};
/** The server's templates; a member's favourites first (⭐ favourites float to the top), then by name. */
function list(guildId, favs = null) {
  const all = db.prepare('SELECT * FROM event_templates WHERE guild_id = ? ORDER BY name COLLATE NOCASE LIMIT 100').all(String(guildId)).map(rowOut);
  if (!favs || !favs.size) return all;
  return [...all.filter((t) => favs.has(t.id)), ...all.filter((t) => !favs.has(t.id))];
}
const get = (guildId, id) => rowOut(db.prepare('SELECT * FROM event_templates WHERE guild_id = ? AND id = ?').get(String(guildId), Number(id)));
/** By id ("12") or by name (any case). */
function find(guildId, text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) { const byId = get(guildId, t); if (byId) return byId; }
  return rowOut(db.prepare('SELECT * FROM event_templates WHERE guild_id = ? AND name = ? COLLATE NOCASE').get(String(guildId), t));
}
const count = (guildId) => db.prepare('SELECT COUNT(*) AS n FROM event_templates WHERE guild_id = ?').get(String(guildId)).n;

/** Only the known fields, as short texts; the buttons, notifications and cover as they are (checked when used). */
function clean(data) {
  const out = {};
  for (const k of FIELDS) out[k] = String(data?.[k] ?? '').slice(0, k === 'description' ? 1000 : 120);
  out.options = Array.isArray(data?.options) ? data.options.slice(0, 10).map((o) => ({
    emoji: o.emoji ? String(o.emoji).slice(0, 80) : null, label: String(o.label || '').slice(0, 80), max: Number(o.max) > 0 ? Math.min(500, Math.round(Number(o.max))) : null,
    role: /^\d{17,20}$/.test(String(o.role || '')) ? String(o.role) : null, attending: ['yes', 'ping', 'no'].includes(o.attending) ? o.attending : 'yes',
  })).filter((o) => o.label) : null;
  if (out.options && !out.options.length) out.options = null;
  out.optionsName = String(data?.optionsName || '').slice(0, 60) || null;
  out.notifications = Array.isArray(data?.notifications) ? data.notifications.slice(0, 5).map((n) => ({
    title: String(n.title || '').slice(0, 100), message: String(n.message || '').slice(0, 1000), when: String(n.when || '').slice(0, 30), channel: /^\d{17,20}$/.test(String(n.channel || '')) ? String(n.channel) : '',
    pingAttendees: Boolean(n.pingAttendees), pingRole: /^\d{17,20}$/.test(String(n.pingRole || '')) ? String(n.pingRole) : '', pingAttRole: Boolean(n.pingAttRole),
  })) : null;
  const c = data?.cover;
  out.cover = c && /^\d{17,20}$/.test(String(c.channelId)) && /^\d{17,20}$/.test(String(c.messageId)) && /^cover\.(png|jpg|gif|webp)$/.test(String(c.name))
    ? { channelId: String(c.channelId), messageId: String(c.messageId), name: String(c.name), eventId: Number(c.eventId) || null } : null;
  // "N more times" only: a date would be in the past for a later event
  if (out.repeatEnd && !/^\d{1,3}$/.test(out.repeatEnd.trim())) out.repeatEnd = '';
  return out;
}

/**
 * Saves a template (new, or id = replace). The name: 1–60 characters, unique in the server (any case). Returns its id.
 * One transaction: two saves at once can't pass 25 or make the same name twice.
 */
function save(guildId, { id = null, name, data, by = null }) {
  const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!n) throw fail('Give the template a name.');
  const body = JSON.stringify(clean(data));
  return db.transaction(() => {
    const same = db.prepare('SELECT id FROM event_templates WHERE guild_id = ? AND name = ? COLLATE NOCASE').get(String(guildId), n);
    if (same && Number(same.id) !== Number(id)) throw fail(`There is already a template called “${n}”. Pick another name.`);
    if (id) {
      const r = db.prepare('UPDATE event_templates SET name = ?, data = ?, updated_at = ? WHERE guild_id = ? AND id = ?').run(n, body, Date.now(), String(guildId), Number(id));
      if (!r.changes) throw fail('That template doesn’t exist any more.');
      return Number(id);
    }
    if (count(guildId) >= MAX) throw fail(`A server has at most ${MAX} templates. Delete one first.`);
    return Number(db.prepare('INSERT INTO event_templates (guild_id, name, data, created_by, updated_at) VALUES (?, ?, ?, ?, ?)').run(String(guildId), n, body, by ? String(by) : null, Date.now()).lastInsertRowid);
  })();
}
function remove(guildId, id) {
  const gone = db.prepare('DELETE FROM event_templates WHERE guild_id = ? AND id = ?').run(String(guildId), Number(id)).changes > 0;
  if (gone) db.prepare("DELETE FROM event_favs WHERE kind = 'template' AND ref_id = ?").run(Number(id));
  return gone;
}

const lengthText = (ms) => (!ms ? '' : ms % 3600e3 === 0 ? `${ms / 3600e3}h` : `${Math.round(ms / 60e3)}m`);
/**
 * A template's data from an event: everything but the start (and the host). The cover is the event post's own picture
 * (downloaded again from that post when the template is used; gone post = no cover).
 */
function fromEvent(ev, { options, notifications, closeBeforeMs }) {
  return clean({
    title: ev.title, description: ev.description || '', length: lengthText(ev.duration), max: ev.max_going ? String(ev.max_going) : '',
    where: /^<#\d+>$/.test(ev.location || '') ? '' : (ev.location || ''), voice: (/^<#(\d+)>$/.exec(ev.location || '') || [])[1] || '', channel: ev.channel_id,
    repeat: ev.repeat || '', repeatEvery: ev.repeat_every ? String(ev.repeat_every) : '', repeatEnd: ev.repeat_left !== null && ev.repeat_left !== undefined ? String(ev.repeat_left) : '',
    keepSignups: ev.keep_signups ? 'on' : '', multi: ev.multi ? 'more' : 'one', role: ev.need_role || '', closeBefore: closeBeforeMs ? lengthText(closeBeforeMs) : 'off',
    attRole: ev.att_role || '', attRoleAt: ev.att_role_at || '', thread: Number(ev.thread) === 1 ? 'on' : 'off',
    theme: ev.theme || '',
    options, optionsName: options ? null : 'Going / Maybe / Can’t', notifications,
    cover: ev.cover && ev.message_id ? { channelId: ev.channel_id, messageId: ev.message_id, name: ev.cover, eventId: ev.id } : null,
  });
}

/** One line for lists: "2h · every week · Tank / Air / Naval · thread". */
function summary(t) {
  const d = t.data || {};
  return [d.length || null, d.repeat ? d.repeat.replace('_', ' ') : null, d.options ? d.options.map((o) => o.label).join(' / ') : (d.optionsName || null),
    d.thread === 'on' ? 'discussion thread' : null, d.notifications?.length ? `${d.notifications.length} notification${d.notifications.length > 1 ? 's' : ''}` : null,
    d.cover ? 'cover' : null].filter(Boolean).join(' · ');
}

module.exports = { MAX, FIELDS, list, get, find, count, clean, save, remove, fromEvent, summary, lengthText };
