'use strict';
/**
 * A staff list that keeps itself up to date from the roles. One message in the channel picked
 * under Role tools → Staff list, edited when a role changes hands (posted again when somebody deleted it). It pings nobody.
 *
 * The rows of the setting go from the highest rank to the lowest. Who stands where (`placesOf()`):
 *   - everybody stands under their highest rank only;
 *   - a rank may have a side ("Discord", "Custom"). Somebody whose highest rank has a side stands on every other side they
 *     have a rank on too (their highest there): a Discord mod who is also a trial custom mod is listed twice. A rank
 *     without a side (senior mod and up) is shown alone;
 *   - a rank set to "always" is shown whatever else the member is (event staff).
 * A rank nobody has is left out. Bots are never listed.
 *
 * As an embed, or (`staffPlain`) as an ordinary message: Discord's 2,000 characters when it fits, else its new
 * text part without a box around it, which holds 4,000. A message can't change between those kinds: it is posted again then.
 *
 * What admins type themselves (`staffExtras`, the table "Added by hand": member, names, note, heading),
 * for other usernames, a squadron rank or a staff role in another server:
 *   - without a heading it stands behind that member's name wherever their roles put them;
 *   - with a heading they are (also) listed under it: a rank's heading or role name joins that rank, any other one is made
 *     below the ranks, in the order of the table. So somebody without a staff role can be on the list, and a list can do without ranks;
 *   - the note is the admins' own text and may hold mentions (they ping nobody).
 *
 * The bot's cache only holds members it has seen, so the whole member list is asked for once after each start and then
 * every six hours; in between Discord tells every change. Without that list nothing is edited: half a list would drop people.
 */
const crypto = require('node:crypto');
const { db, getSettings, setModuleSettings, getState, setState } = require('./db');
const timers = require('./timers');
const fairly = require('./fairly');
const { perServer } = require('./servermem');
const { COLORS, embed } = require('./util');

const FIRST_WAIT = 3000; // several roles at once make one edit
const MIN_GAP = 30e3;
const EVERY_MS = 6 * 3600e3;
const MAX_EMBED = 3900; // of 4,096
const MAX_ALL = 5700; // of 6,000, all the embeds of one message together
const MAX_PLAIN = 1950; // of 2,000
const MAX_PART = 3900; // of 4,000
const FOOT = 'Updates by itself';
const ALWAYS = 'always';
const SHOW = ['highest', ALWAYS];

const settingsOf = (guildId) => getSettings(guildId).roletools || {};
const stateKey = (guildId) => `stafflist:${guildId}`;
const stateOf = (guildId) => { try { return JSON.parse(getState(stateKey(guildId)) || 'null'); } catch { return null; } };
const channelOf = (guildId) => { const s = settingsOf(guildId); return s.enabled && s.staffChannel ? String(s.staffChannel) : null; };
/** The ranks, high to low: { role, side, always, label }. A role that is gone, or named twice, is left out. */
function ranksOf(guild) {
  const seen = new Set();
  return (settingsOf(guild.id).staffRanks || []).filter((r) => r?.role && guild.roles.cache.has(r.role) && !seen.has(r.role) && seen.add(r.role))
    .map((r) => ({ role: String(r.role), side: String(r.side || '').trim().toLowerCase(), always: r.show === ALWAYS, label: String(r.label || '').trim() }));
}
/** The ranks (their places in the list) a member with these roles stands under. `has`: (role id) → boolean. */
function placesOf(ranks, has) {
  const mine = ranks.map((r, n) => n).filter((n) => has(ranks[n].role));
  if (!mine.length) return [];
  const top = mine[0];
  const out = new Set([top, ...mine.filter((n) => ranks[n].always)]);
  if (ranks[top].side) {
    const sides = new Set([ranks[top].side]);
    for (const n of mine) if (ranks[n].side && !sides.has(ranks[n].side)) { sides.add(ranks[n].side); out.add(n); }
  }
  return [...out].sort((a, b) => a - b);
}

/** The rows typed by hand: [{ member, names, note, heading }], without the empty ones. */
const typedOf = (guildId) => (settingsOf(guildId).staffExtras || []).filter((r) => r?.member)
  .map((r) => { const t = (k) => String(r[k] || '').replace(/\s+/g, ' ').trim(); return { member: String(r.member), names: t('names'), note: t('note'), heading: t('heading') }; });
/** What stands behind a member's name under this heading, each after a " · ": the names then the notes. */
function extrasOf(guild, member, heading = '', own = false) {
  const mine = typedOf(guild.id).filter((r) => r.member === member.id);
  const here = mine.filter((r) => heading && r.heading.toLowerCase() === heading); const plain = mine.filter((r) => !r.heading);
  const names = [here, plain].map((rows) => rows.map((r) => r.names).filter(Boolean).join(', ')).find(Boolean);
  // under a heading of their own only that row's note; a rank shows both
  const notes = (own ? here : [...here, ...plain]).map((r) => r.note).filter(Boolean);
  return [names ? require('./plainnames').escapeName(names) : '', ...notes].filter(Boolean);
}
function lineOf(guild, member, { usernames = true, heading = '', own = false } = {}) {
  const names = require('./plainnames');
  const user = member.user?.username || '';
  const same = member.displayName && member.displayName.trim().toLowerCase() === user.toLowerCase();
  return [`<@${member.id}>${usernames && user && !same ? ` (${names.escapeUsername(user)})` : ''}`, ...extrasOf(guild, member, heading, own)].join(' · ');
}

/** The groups as they are now: [{ rank, members }], without the empty ones. Members by name. */
function groupsOf(guild) {
  const ranks = ranksOf(guild);
  const groups = ranks.map((rank) => ({ rank, members: [] }));
  for (const m of guild.members.cache.values()) {
    if (m.user?.bot) continue;
    for (const n of placesOf(ranks, (id) => m.roles.cache.has(id))) groups[n].members.push(m);
  }
  const name = (m) => String(m.displayName || m.user?.username || '').toLowerCase();
  // who was put under a heading by hand. Members who left are skipped (the settings page says so)
  const own = new Map();
  for (const row of typedOf(guild.id)) {
    const m = row.heading && guild.members.cache.get(row.member); if (!m) continue;
    const key = row.heading.toLowerCase();
    let g = groups.find((x) => x.rank.label.toLowerCase() === key) || groups.find((x) => guild.roles.cache.get(x.rank.role)?.name.toLowerCase() === key) || own.get(key);
    if (!g) { g = { rank: { role: null, side: '', always: true, label: row.heading }, members: [] }; own.set(key, g); }
    g.heading = key; if (!g.members.includes(m)) g.members.push(m);
  }
  for (const g of groups) g.members.sort((a, b) => name(a).localeCompare(name(b), 'en') || (a.id < b.id ? -1 : 1));
  groups.push(...own.values()); // in the order they were typed in
  return groups.filter((g) => g.members.length);
}

/** The texts of the embeds (one, or more for a big team). First the usernames go when it doesn't fit, then the last lines. */
function textsOf(guild, groups, intro, maxAll = MAX_ALL) {
  const make = (usernames) => {
    const out = [intro].filter(Boolean);
    let open = Boolean(intro); // may the next block join the last text?
    for (const g of groups) {
      const head = `### ${g.rank.label ? require('./plainnames').escapeName(g.rank.label) : `<@&${g.rank.role}>`} (${g.members.length})`; // a heading, bigger than the names
      let block = head;
      for (const m of g.members) {
        const l = lineOf(guild, m, { usernames, heading: g.heading, own: !g.rank.role });
        if (block.length + l.length + 1 > MAX_EMBED) { out.push(block); open = false; block = `${head} …`; }
        block += `\n${l}`;
      }
      const last = out.length - 1;
      if (open && out[last].length + block.length + 2 <= MAX_EMBED) out[last] += `\n\n${block}`; else out.push(block);
      open = true;
    }
    return out;
  };
  const size = (t) => t.reduce((n, x) => n + x.length, 0);
  let texts = make(true);
  if (size(texts) > maxAll) texts = make(false);
  if (size(texts) > maxAll) { // about 230 people: the lowest ranks are cut, and it says so
    const note = '\n-# …and more: a message can’t hold the whole list.';
    let room = maxAll - note.length; const cut = [];
    for (const t of texts) { if (t.length <= room) { cut.push(t); room -= t.length; continue; } const part = t.slice(0, room); const end = part.lastIndexOf('\n'); if (end > 0) cut.push(part.slice(0, end)); break; }
    cut[cut.length - 1] += note; texts = cut;
  }
  return texts;
}
function payloadOf(guild) {
  const s = settingsOf(guild.id);
  const groups = groupsOf(guild);
  const title = String(s.staffTitle || '').trim().slice(0, 100) || 'Our staff';
  const intro = String(s.staffIntro || '').trim().slice(0, 500);
  if (s.staffPlain) {
    const whole = (max) => [`## ${title}`, ...(groups.length || intro ? textsOf(guild, groups, intro, max) : []), groups.length ? null : '-# Nobody has one of these roles yet.', `-# ${FOOT}`].filter(Boolean).join('\n\n');
    const text = whole(MAX_PART - title.length - 60);
    if (text.length <= MAX_PLAIN) return { kind: 'text', payload: { content: text, allowedMentions: { parse: [] } } };
    return { kind: 'part', payload: { components: [{ type: 10, content: text }], flags: 1 << 15, allowedMentions: { parse: [] } } };
  }
  const texts = textsOf(guild, groups, intro);
  if (!groups.length) texts.push('-# Nobody has one of these roles yet.');
  const embeds = texts.map((t) => embed(COLORS.primary).setDescription(t));
  embeds[0].setTitle(title);
  embeds[embeds.length - 1].setFooter({ text: FOOT });
  return { kind: 'embed', payload: { embeds, allowedMentions: { parse: [] }, noNames: true } }; // the names are written here (src/plainnames.js leaves it alone)
}

const complete = perServer(new Map()); // guildId → when the whole member list was read
const queued = perServer(new Map()); // guildId → timeout
const lastRun = perServer(new Map());
const running = perServer(new Set());
let client = null;

/** Is everybody in the cache? Reads the whole list when that was never done, or six hours ago. */
async function wholeList(guild) {
  if (Date.now() - (complete.get(guild.id) || 0) < EVERY_MS - 60e3) return true;
  try { await guild.members.fetch(); complete.set(guild.id, Date.now()); return true; } catch { return complete.has(guild.id); }
}

/** Takes the old message away: another channel was picked, or the list was switched off. */
async function takeAway(guild, state) {
  const ch = state?.channel && guild.channels.cache.get(state.channel);
  if (ch && state.message) await ch.messages.delete(state.message).catch(() => {});
  setState(stateKey(guild.id), 'null');
}

/** Edits the list, or posts it. Returns 'edited', 'posted', 'same' or why not. */
async function refresh(guild) {
  const chId = channelOf(guild.id);
  const state = stateOf(guild.id);
  if (!chId || (!ranksOf(guild).length && !typedOf(guild.id).length)) { if (state?.message) await takeAway(guild, state); return 'off'; }
  if (require('./guard').isPaused(guild.id)) return 'paused';
  if (running.has(guild.id)) { schedule(guild); return 'busy'; }
  running.add(guild.id);
  try {
    lastRun.set(guild.id, Date.now());
    const ch = guild.channels.cache.get(chId);
    if (!ch?.isTextBased?.() || typeof ch.send !== 'function') return 'no channel';
    if (!(await wholeList(guild))) return 'no members';
    const { kind, payload } = payloadOf(guild);
    const print = crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
    if (state?.message && (state.channel !== chId || (state.kind || 'embed') !== kind)) await takeAway(guild, state);
    else if (state?.message) {
      if (state.print === print && (state.checked || 0) > Date.now() - EVERY_MS) return 'same';
      try {
        await ch.messages.edit(state.message, payload);
        setState(stateKey(guild.id), JSON.stringify({ ...state, print, checked: Date.now() }));
        return 'edited';
      } catch (err) { if (err?.code !== 10008) throw err; } // somebody deleted it: post it again
    }
    const msg = await ch.send(payload);
    setState(stateKey(guild.id), JSON.stringify({ channel: chId, message: msg.id, kind, print, checked: Date.now() }));
    return 'posted';
  } catch (err) {
    if (err?.code === 50001 || err?.code === 50013) return 'no access'; // said under "Needs attention" and by the checker
    throw err;
  } finally { running.delete(guild.id); }
}

/** Something changed: one edit for several changes, at most every 30 seconds. */
function schedule(guild, wait = Math.max(FIRST_WAIT, MIN_GAP - (Date.now() - (lastRun.get(guild.id) || 0)))) {
  if (!guild?.id || queued.has(guild.id) || (!channelOf(guild.id) && !stateOf(guild.id)?.message)) return false;
  const t = setTimeout(() => {
    queued.delete(guild.id);
    refresh(guild).catch((err) => require('./errors').reportError('roletools › staff list', err, guild));
  }, wait);
  t.unref?.();
  queued.set(guild.id, t);
  return true;
}
const refreshAll = (c) => fairly.servers(c, 'staff lists', async (guild) => { if (channelOf(guild.id) && !queued.has(guild.id)) await refresh(guild); }, { posts: true });

const events = {
  /** A role given or taken, or another name. A member the bot didn't know (`before.partial`): compared with nothing, so looked at. */
  guildMemberUpdate(before, after) {
    const guild = after?.guild; if (!guild || !channelOf(guild.id)) return;
    const ranks = ranksOf(guild).map((r) => r.role);
    const had = (m) => ranks.filter((id) => m.roles.cache.has(id)).join();
    if (before.partial || had(before) !== had(after) || (had(after) && before.displayName !== after.displayName)) schedule(guild);
  },
  /** Somebody of the table came (back). */
  guildMemberAdd(member) { if (member?.guild && channelOf(member.guild.id) && typedOf(member.guild.id).some((r) => r.member === member.id)) schedule(member.guild); },
  guildMemberRemove(member) { if (member?.guild && channelOf(member.guild.id)) schedule(member.guild); },
  roleDelete(role) { if (role?.guild && channelOf(role.guild.id) && (settingsOf(role.guild.id).staffRanks || []).some((r) => r?.role === role.id)) schedule(role.guild); },
};
function init(c) {
  client = c;
  timers.every('roletools: staff list', () => refreshAll(client), EVERY_MS);
  setTimeout(() => refreshAll(client).catch((err) => require('./errors').reportError('roletools › staff list', err)), 60e3).unref();
}

/** The settings page: rows that do nothing. */
function info(guild) {
  const rows = typedOf(guild.id); if (!rows.length || !complete.has(guild.id)) return [];
  const ranks = ranksOf(guild); const out = [];
  const nameOf = (id) => require('./plainnames').userInfo(guild, id).display || id;
  const list = (ids) => [...new Set(ids)].map(nameOf).join(', ');
  const gone = rows.filter((r) => !guild.members.cache.has(r.member)).map((r) => r.member);
  const loose = rows.filter((r) => { const m = !r.heading && guild.members.cache.get(r.member); return m && !rows.some((x) => x.member === r.member && x.heading) && !placesOf(ranks, (id) => m.roles.cache.has(id)).length; }).map((r) => r.member);
  if (loose.length) out.push(`Not on the list, because they have none of the ranks and no heading is filled in: ${list(loose)}.`);
  if (gone.length) out.push(`Not on the list, because they are not in this server: ${list(gone)}.`);
  return out;
}

// ---------- /privacy ----------
const withRows = (userId) => db.prepare('SELECT guild_id FROM guild_settings WHERE data LIKE ?').all(`%"member":"${userId}"%`).map((r) => r.guild_id).filter((id) => typedOf(id).some((r) => r.member === userId));
const countPersonal = (userId) => withRows(userId).reduce((n, id) => n + typedOf(id).filter((r) => r.member === userId).length, 0);
/** /privacy delete: their rows go, also from the values the change history keeps, and the lists are made again. */
function forget(userId) {
  let n = 0;
  for (const id of withRows(userId)) {
    const rows = settingsOf(id).staffExtras; const left = rows.filter((r) => String(r?.member) !== userId); n += rows.length - left.length;
    require('./changes').silent(() => setModuleSettings(id, 'roletools', { staffExtras: left }));
    const guild = client?.guilds?.cache?.get(id); if (guild) schedule(guild);
  }
  const like = `%"member":"${userId}"%`;
  return n + db.prepare("DELETE FROM settings_changes WHERE module = 'roletools' AND key = 'staffExtras' AND (old_value LIKE ? OR new_value LIKE ?)").run(like, like).changes;
}

module.exports = { init, typedOf, info, countPersonal, forget, events, schedule, refresh, refreshAll, placesOf, ranksOf, groupsOf, payloadOf, channelOf, SHOW, _internal: { complete, queued, lastRun, stateOf, textsOf, MAX_ALL, MAX_EMBED } };
