'use strict';
/**
 * the "Remind me" button on event posts. A member asks to be reminded before an event:
 *  - **where** (reuse /remind's delivery): the member's own reminder place from /preferences (DMs by default); with DMs
 *    closed it arrives as a ping in the event's channel and says so (src/reminders.js deliver()). It is a normal row of
 *    the reminders table, so it counts toward the member's 25, shows on their My page, and /privacy info and /privacy
 *    delete cover it with their other reminders;
 *  - **when** (a private menu of quick picks): 15 minutes, 1 hour or 1 day before, or when it starts; only times still
 *    ahead are offered, each with its exact time in the member's own time zone. One reminder per member per event: a
 *    new pick replaces it;
 *  - **clearing** (a private reply with Cancel, following the event): a click on Remind me shows the current one with
 *    Cancel; a moved event moves it (same distance before the new start; one whose time has passed comes at once if the
 *    event is still ahead); a cancelled event removes it. After the start the button says it has started.
 * Two columns on reminders tie the row to the event: event_id and event_before (minutes before the start).
 */
const { db } = require('./db');
const R = require('./reminders');

// the columns are added by src/reminders.js (its list of columns), so both files agree on the table
const CHOICES = [
  { min: 15, label: '15 minutes before' },
  { min: 60, label: '1 hour before' },
  { min: 1440, label: '1 day before' },
  { min: 0, label: 'When it starts' },
];
const LEAD_MS = 60e3; // a pick less than a minute away is not offered

const mineFor = (eventId, userId) => db.prepare('SELECT * FROM reminders WHERE event_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1').get(Number(eventId), String(userId)) || null;
/** The quick picks still ahead: [{ min, label, at }]. */
const choicesFor = (ev, now = Date.now()) => CHOICES.map((c) => ({ ...c, at: ev.starts_at - c.min * 60e3 })).filter((c) => c.at > now + LEAD_MS);
const textOf = (ev) => `**${String(ev.title).slice(0, 200)}** starts <t:${Math.floor(ev.starts_at / 1000)}:R> (<t:${Math.floor(ev.starts_at / 1000)}:F>).`;

/**
 * Sets (or replaces) a member's reminder for an event. Returns { did: 'set', row, place } | { did: 'full', text } |
 * { did: 'late' } (that time has passed) | { did: 'closed' }.
 */
function set(ev, userId, minutes, { link = null, now = Date.now() } = {}) {
  if (!ev || ev.status !== 'open' || ev.starts_at <= now) return { did: 'closed' };
  const pick = choicesFor(ev, now).find((c) => c.min === Number(minutes));
  if (!pick) return { did: 'late' };
  return db.transaction(() => {
    const old = mineFor(ev.id, userId);
    if (old) db.prepare('DELETE FROM reminders WHERE id = ?').run(old.id); // replaced: it doesn't count toward the 25
    const full = R.limitProblem(ev.guild_id, String(userId));
    if (full) {
      if (old) db.prepare('INSERT INTO reminders (id, user_id, channel_id, text, due_at, guild_id, place, link, event_id, event_before) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(old.id, old.user_id, old.channel_id, old.text, old.due_at, old.guild_id, old.place, old.link, old.event_id, old.event_before);
      return { did: 'full', text: full };
    }
    const place = R.defaultPlace(ev.guild_id, String(userId));
    const { id } = R.create({ userId: String(userId), guildId: ev.guild_id, channelId: ev.channel_id, text: textOf(ev), dueAt: pick.at, place, link });
    db.prepare('UPDATE reminders SET event_id = ?, event_before = ? WHERE id = ?').run(ev.id, pick.min, id);
    return { did: 'set', row: db.prepare('SELECT * FROM reminders WHERE id = ?').get(id), place };
  })();
}
/** Removes a member's reminder for an event. Returns true when there was one. */
function cancel(eventId, userId) {
  return db.prepare('DELETE FROM reminders WHERE event_id = ? AND user_id = ?').run(Number(eventId), String(userId)).changes > 0;
}
/** A cancelled event: every reminder for it goes. Returns how many. */
function removeAll(eventId) {
  return db.prepare('DELETE FROM reminders WHERE event_id = ?').run(Number(eventId)).changes;
}
/**
 * A moved event: each reminder keeps its distance before the new start; one whose time has passed (the event moved
 * nearer) comes at once; with the start itself passed, it goes. The text says the new time. Returns how many moved.
 */
function moveAll(ev, now = Date.now()) {
  const rows = db.prepare('SELECT id, event_before FROM reminders WHERE event_id = ?').all(ev.id);
  let n = 0;
  for (const r of rows) {
    if (ev.starts_at <= now) { db.prepare('DELETE FROM reminders WHERE id = ?').run(r.id); continue; }
    const due = Math.max(now, ev.starts_at - (Number(r.event_before) || 0) * 60e3);
    db.prepare('UPDATE reminders SET due_at = ?, text = ?, tries = 0, next_try = NULL WHERE id = ?').run(due, textOf(ev), r.id);
    n += 1;
  }
  return n;
}
/** How many members asked for a reminder of this event (for tests and the Manage menu). */
const countFor = (eventId) => db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE event_id = ?').get(Number(eventId)).n;

module.exports = { CHOICES, LEAD_MS, mineFor, choicesFor, textOf, set, cancel, removeAll, moveAll, countFor };
