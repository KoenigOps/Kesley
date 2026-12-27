'use strict';
/**
 * A ticket channel's topic shows quick information, kept up to date.
 *
 * For example (as Ticket Tool does): "Created at December 3, 2026 4:40 | Claimed by @user". Per panel a switch
 * (`topicInfo`, on by default). How it works:
 *   - the fields: the created time (in the panel's time zone), the claimer as a mention or "Unclaimed", "On hold" when it
 *     is, "Priority: High" when one is set;
 *   - the info comes first, then the text staff set with /ticket topic ("… | Claimed by @max | Refund for order 51");
 *   - a closed ticket (its channel kept): "Created at … | Closed at … by @max"; Reopen puts the live info back;
 *   - thread tickets have no topic and get nothing;
 *   - Discord allows two changes of a channel's name or topic per 10 minutes: changes wait per channel and only the newest
 *     is sent, once Discord allows it ("the latest wins"); the ticket action itself never waits. Lost after a restart, made
 *     right at the next change.
 *
 *   textFor(ticket, panel)     the topic for a ticket row as it is now (null: leave the topic alone)
 *   update(channel, ticket)    queue the change (never throws, never waits)
 *   noteRename(channelId)      a rename of ours counts against the same limit (priority)
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const fmt = require('./fmt');

const WINDOW = 10 * 60e3; // Discord: 2 changes of a channel's name or topic per 10 minutes
const PER_WINDOW = 2;
const MAX = 1024; // a channel topic's length
const recent = perServer(new Map()); // channelId → [times of our last changes]
const pending = perServer(new Map()); // channelId → { channel, text, timer }

/** "December 3, 2026 4:40" in the panel's time zone. */
function when(ms, tz) {
  try {
    const p = fmt.partsOf(new Date(ms), 'en-US', { timeZone: tz || require('./homezone').ZONE, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hourCycle: 'h23' });
    return `${p.month} ${p.day}, ${p.year} ${Number(p.hour)}:${p.minute}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}
const PRIORITY = { low: 'Low', medium: 'Medium', high: 'High' };

/** The topic for this ticket as it is now; null when the panel's switch is off (the topic is left as it is). */
function textFor(t, panel, guild = null) {
  if (!t || !panel?.topicInfo || t.is_thread) return null;
  const tz = panel.hours?.timezone || require('./homezone').ZONE;
  const parts = [`Created at ${when(t.created_at || Date.now(), tz)}`];
  if (t.closed) {
    parts.push(`Closed at ${when(t.closed_at || Date.now(), tz)}${t.closed_by ? ` by <@${t.closed_by}>` : ''}`);
  } else {
    parts.push(t.claimed_by ? `Claimed by <@${t.claimed_by}>` : 'Unclaimed');
    if (t.on_hold) parts.push('On hold');
    if (t.priority && PRIORITY[t.priority]) parts.push(`Priority: ${PRIORITY[t.priority]}`);
  }
  // The topic may be the member's own words now: made safe (no mention, never-repeated or blocked words hidden)
  if (t.topic && String(t.topic).trim()) parts.push(String(require('./ticketsafe').safeText(guild, String(t.topic).trim())).replace(/\s+/g, ' '));
  return parts.join(' | ').slice(0, MAX);
}

function used(channelId, now) {
  const list = (recent.get(channelId) || []).filter((x) => now - x < WINDOW);
  if (list.length) recent.set(channelId, list); else recent.delete(channelId);
  return list;
}
/** A rename or topic change of ours: it counts against Discord's 2 per 10 minutes. */
function noteRename(channelId, now = Date.now()) {
  const list = used(channelId, now);
  list.push(now);
  recent.set(channelId, list.slice(-PER_WINDOW));
}
/** When the next change may go (0: now). */
function nextSlot(channelId, now = Date.now()) {
  const list = used(channelId, now);
  return list.length < PER_WINDOW ? 0 : list[0] + WINDOW + 1000 - now;
}

async function send(channelId) {
  const p = pending.get(channelId);
  if (!p) return;
  pending.delete(channelId);
  if ((p.channel.topic || '') === p.text) return;
  noteRename(channelId);
  await p.channel.setTopic(p.text).catch(() => {});
}

/** Queues the topic of this ticket: sent now, or when Discord allows it (only the newest waits). */
function update(channel, t, panel) {
  try {
    if (!channel || channel.isThread?.() || typeof channel.setTopic !== 'function') return false;
    const text = textFor(t, panel, channel?.guild);
    if (text === null) return false;
    const old = pending.get(channel.id);
    if (old) { old.text = text; old.channel = channel; return true; } // the latest wins: its timer sends the newest
    if ((channel.topic || '') === text) return false;
    const wait = nextSlot(channel.id);
    const entry = { channel, text, timer: null };
    pending.set(channel.id, entry);
    if (!wait) { send(channel.id); return true; }
    entry.timer = setTimeout(() => { send(channel.id); }, wait);
    entry.timer.unref?.();
    return true;
  } catch {
    return false; // never block a ticket action
  }
}
/** A deleted channel: forget it. */
function forget(channelId) {
  const p = pending.get(channelId);
  if (p?.timer) clearTimeout(p.timer);
  pending.delete(channelId);
  recent.delete(channelId);
}

module.exports = { textFor, update, noteRename, nextSlot, forget, when, WINDOW, _pending: pending, _recent: recent, _send: send };
