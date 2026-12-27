'use strict';
/**
 * A message posted in a closed ticket whose channel is kept goes into that ticket's kept transcript (it was saved at
 * the close, so a later message was missing; its file has been copied to the file archive).
 *
 * **staff view only**. The member has no access to a closed ticket, so the member's own view leaves these messages out:
 * the first one adds an open-ended span from the close ([closed_at, 0], the same rule as the closed spans of a reopened
 * ticket, transcriptdata.js inSpans()). Their **edits and deletes are followed** too (a deleted message leaves the
 * transcript, as it leaves the channel; Tickety's live transcript does the same).
 *
 * The changes of one channel are gathered for a moment (WAIT_MS) and written in one go: one read and one write of the
 * gzipped data, and the search text indexed again (transcriptstore.store()). An old HTML transcript (from an older
 * version) is left as it is. The HTML file posted in Discord at the close is not changed (it is a file). A restart
 * within WAIT_MS of a message loses that one change.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const TD = require('./transcriptdata');
const store = require('./transcriptstore');

const WAIT_MS = 2000;
const pending = perServer(new Map()); // channel id → { guild, ops: [{ kind: 'add' | 'edit' | 'delete', message?, ids? }], timer }

function queue(guild, channelId, op) {
  let p = pending.get(channelId);
  if (!p) {
    p = { guild, ops: [], timer: null };
    pending.set(channelId, p);
    p.timer = setTimeout(() => { flush(channelId).catch((err) => require('./errors').reportError('tickets › closed ticket transcript', err, guild)); }, WAIT_MS);
  }
  p.ops.push(op);
}

/** Applies what was gathered for one channel. Returns how many messages changed. */
async function flush(channelId) {
  const p = pending.get(channelId);
  if (!p) return 0;
  pending.delete(channelId);
  clearTimeout(p.timer);
  const guild = p.guild;
  const row = store.byChannel(guild.id, channelId);
  const data = store.loadData(row);
  if (!data || !Array.isArray(data.messages)) return 0; // no transcript, or an old HTML one
  const t = require('./db').db.prepare('SELECT closed_at FROM tickets WHERE channel_id = ? AND guild_id = ? AND closed = 1 AND kept = 1').get(channelId, guild.id);
  let changed = 0;
  const index = new Map(data.messages.map((m, k) => [m.id, k]));
  for (const op of p.ops) {
    if (op.kind === 'delete') {
      const gone = new Set(op.ids.map(String));
      const before = data.messages.length;
      data.messages = data.messages.filter((m) => !(m.cl && gone.has(m.id))); // only the messages added after the close
      changed += before - data.messages.length;
      index.clear(); data.messages.forEach((m, k) => index.set(m.id, k));
      continue;
    }
    const m = op.message;
    if (op.kind === 'edit') {
      const k = index.get(m.id);
      if (k === undefined || !data.messages[k].cl) continue; // only the messages added after the close follow edits
      data.messages[k] = { ...TD.messageData(m), cl: 1 };
      changed += 1;
      continue;
    }
    if (index.has(m.id) || data.messages.length >= TD.MAX) { if (!index.has(m.id)) data.truncated = true; continue; }
    data.users = data.users || {};
    TD.addUser(data.users, guild, m.author, m.member);
    for (const u of m.mentions?.users?.values?.() || []) TD.addUser(data.users, guild, u, m.mentions.members?.get?.(u.id));
    data.messages.push({ ...TD.messageData(m), cl: 1 });
    index.set(m.id, data.messages.length - 1);
    changed += 1;
  }
  if (!changed) return 0;
  // The member's own view leaves out everything written since the close (staff view only)
  const from = Number(t?.closed_at || data.meta?.closed || 0) || Math.min(...data.messages.filter((m) => m.cl).map((m) => m.t));
  data.spans = Array.isArray(data.spans) ? data.spans : [];
  if (Number.isFinite(from) && !data.spans.some(([a, b]) => !b && a <= from)) data.spans.push([from, 0]);
  store.store(row, data);
  return changed;
}

/** A message in a closed, kept ticket channel (the tickets module's messageCreate; bots and system lines are left out there). */
function onMessage(message) {
  if (!message?.guild) return false;
  queue(message.guild, message.channelId, { kind: 'add', message });
  return true;
}
/** An edit in such a channel: only a message this module added follows (the rest was read at the close). */
async function onUpdate(after) {
  if (!after?.guild) return false;
  let m = after;
  if (m.partial || !m.author) m = await m.fetch().catch(() => null);
  if (!m || m.author?.bot) return false;
  queue(after.guild, after.channelId, { kind: 'edit', message: m });
  return true;
}
function onDelete(guild, channelId, ids) {
  if (!guild || !ids?.length) return false;
  queue(guild, channelId, { kind: 'delete', ids });
  return true;
}

module.exports = { onMessage, onUpdate, onDelete, flush, WAIT_MS, _pending: pending };
