/**
 * Reaction role messages (Dyno style), built on the website.
 * Stored in settings.buttonroles.messages:
 * { id, name, channel, msgType: plain|embed|existing, existingId, content, embedTitle, embedColor,
 *   selection: reactions|buttons|dropdowns, entries: [{ emoji, role, label, description }],
 *   mode: normal|unique|verify|drop|reversed|binding, allowedRoles, ignoredRoles, shuffle, keepCounter,
 *   maxPerRole, roleHours, closesAt, postedId, postedChannel }
 *
 * Limits: maxPerRole = only the first N members can get each role through this message (0 = no limit); roleHours = the
 * role is taken away again after this many hours (0 = keep it); an entry's own `after` ("7 days") comes first, and the
 * ends are kept in src/timedroles.js; closesAt = after this moment (ms) picking does nothing.
 */
const crypto = require('node:crypto');

const SNOWFLAKE = /^\d{17,20}$/;
const MODES = {
  normal: 'Normal: pick to get the role, unpick to lose it',
  unique: 'Unique: only one role of this message at a time',
  verify: 'Verify: you can only get roles (unpicking does nothing)',
  drop: 'Drop: picking removes the role',
  reversed: 'Reversed: picking removes the role, unpicking gives it back',
  binding: 'Binding: one pick, and it can’t be changed afterwards',
};
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const ids = (v) => [...new Set((Array.isArray(v) ? v : v ? [v] : []).map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, 25);

function cleanEntry(e) {
  // after = this role's own "remove after" (7 days); empty = the message's Roles last N hours
  return { emoji: str(e?.emoji, 64), role: SNOWFLAKE.test(String(e?.role)) ? String(e.role) : null, label: str(e?.label, 80), description: str(e?.description, 100), after: require('./timedroles').clean(str(e?.after, 40)) };
}

function cleanRoleMessage(raw) {
  const m = {
    id: /^rr_[\w]{4,20}$/.test(raw?.id) ? raw.id : `rr_${crypto.randomBytes(4).toString('hex')}`,
    name: str(raw?.name, 60) || 'Role message',
    channel: SNOWFLAKE.test(String(raw?.channel)) ? String(raw.channel) : null,
    msgType: ['plain', 'embed', 'existing'].includes(raw?.msgType) ? raw.msgType : 'embed',
    existingId: (String(raw?.existingId || '').match(/(\d{17,20})\D*$/) || [])[1] || null,
    content: str(raw?.content, 2000),
    embedTitle: str(raw?.embedTitle, 256),
    embedColor: /^#?[0-9a-f]{6}$/i.test(str(raw?.embedColor, 7)) ? `#${str(raw.embedColor, 7).replace('#', '')}` : '#5865F2',
    selection: ['reactions', 'buttons', 'dropdowns'].includes(raw?.selection) ? raw.selection : 'buttons',
    entries: (Array.isArray(raw?.entries) ? raw.entries : []).map(cleanEntry).filter((e) => e.role).slice(0, 25),
    mode: MODES[raw?.mode] ? raw.mode : 'normal',
    allowedRoles: ids(raw?.allowedRoles),
    ignoredRoles: ids(raw?.ignoredRoles),
    shuffle: Boolean(raw?.shuffle),
    keepCounter: Boolean(raw?.keepCounter),
    maxPerRole: Math.max(0, Math.min(100000, Math.floor(Number(raw?.maxPerRole) || 0))),
    roleHours: Math.max(0, Math.min(8760, Math.round((Number(raw?.roleHours) || 0) * 4) / 4)), // quarter hours, max a year
    closesAt: Number(raw?.closesAt) > 0 ? Math.floor(Number(raw.closesAt)) : null,
    postedId: SNOWFLAKE.test(String(raw?.postedId)) ? String(raw.postedId) : null,
    postedChannel: SNOWFLAKE.test(String(raw?.postedChannel)) ? String(raw.postedChannel) : null,
  };
  if (m.msgType === 'existing') m.selection = m.selection === 'reactions' ? 'reactions' : m.selection; // buttons only work on the bot's own messages
  if (m.selection === 'reactions') m.entries = m.entries.filter((e) => e.emoji);
  if (m.selection === 'dropdowns') m.entries = m.entries.slice(0, 25);
  if (m.selection === 'buttons') m.entries = m.entries.slice(0, 25);
  return m;
}

/**
 * What should happen to a member's roles when they pick (on = true) or unpick (on = false) an entry.
 * Returns { add: [roleId], remove: [roleId], error }.
 */
function decide(m, memberRoles, roleId, on) {
  const has = (r) => memberRoles.has(r);
  const all = m.entries.map((e) => e.role);
  const mine = all.filter(has);
  switch (m.mode) {
    case 'verify': return on && !has(roleId) ? { add: [roleId], remove: [] } : { add: [], remove: [] };
    case 'drop': return on && has(roleId) ? { add: [], remove: [roleId] } : { add: [], remove: [] };
    case 'reversed': return on ? { add: [], remove: has(roleId) ? [roleId] : [] } : { add: has(roleId) ? [] : [roleId], remove: [] };
    case 'binding':
      if (!on) return { add: [], remove: [] };
      if (mine.length) return { add: [], remove: [], error: 'Your choice on this message can’t be changed.' };
      return { add: [roleId], remove: [] };
    case 'unique':
      if (!on) return { add: [], remove: has(roleId) ? [roleId] : [] };
      return { add: has(roleId) ? [] : [roleId], remove: mine.filter((r) => r !== roleId) };
    default:
      if (on) return { add: has(roleId) ? [] : [roleId], remove: [] };
      return { add: [], remove: has(roleId) ? [roleId] : [] };
  }
}

/**
 * Limits check for picking. counts: roleId -> members who got it through this message.
 * Returns an error text or null.
 */
function limited(m, add, counts = {}, now = Date.now()) {
  if (m.closesAt && now >= m.closesAt) return 'This role message is closed.';
  if (m.maxPerRole > 0) {
    const full = add.filter((r) => (counts[r] || 0) >= m.maxPerRole);
    if (full.length) return `${full.map((r) => `<@&${r}>`).join(', ')} ${full.length === 1 ? 'is' : 'are'} full (${m.maxPerRole} member${m.maxPerRole === 1 ? '' : 's'} max).`;
  }
  return null;
}

/** Short line about the limits, shown under the role message. */
function limitsText(m) {
  const out = [];
  if (m.maxPerRole > 0) out.push(`Max ${m.maxPerRole} member${m.maxPerRole === 1 ? '' : 's'} per role.`);
  if (m.roleHours > 0) out.push(`Roles last ${m.roleHours} hour${m.roleHours === 1 ? '' : 's'}.`);
  if ((m.entries || []).some((e) => e.after)) out.push(m.roleHours > 0 ? 'Some roles have a time of their own.' : 'Some roles end by themselves.');
  if (m.closesAt) out.push(`Closes <t:${Math.floor(m.closesAt / 1000)}:R>.`);
  return out.join(' ');
}

function allowed(m, memberRoles) {
  if (m.ignoredRoles.some((r) => memberRoles.has(r))) return 'You can’t use this role message.';
  if (m.allowedRoles.length && !m.allowedRoles.some((r) => memberRoles.has(r))) return 'You don’t have one of the roles needed for this role message.';
  return null;
}

module.exports = { MODES, cleanRoleMessage, cleanEntry, decide, allowed, limited, limitsText };
