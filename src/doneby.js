'use strict';
/**
 * Who really did it. When a member makes, changes or deletes a role, an emoji or a sticker through the bot, Discord's
 * audit log names the bot. The command leaves a note here just before its request, and the Action Log's card
 * (src/modules/logging.js) reads it: the member's name, "with /role create", and what Discord's own event doesn't tell
 * (a new position). One note is used for one card. Memory only: nothing is stored.
 *
 * Something NEW has no ID yet when the note is left, and Discord's event can come before the answer to our request. Its
 * name alone doesn't prove that it is ours (someone may make one with the same name by hand at that moment), so the card
 * waits for the answer: `pending()` and `takeNew()`.
 */
const KEEP_MS = 30e3; // Discord's event comes within seconds; a note that nobody used is forgotten
const notes = [];

/**
 * kind: 'roleCreate' | 'roleUpdate' | … (the Action Log's event); target: { id } or, for something new, { name }.
 * Returns the note: `close(id)` when the request is done (the 30 seconds start then), `drop()` when it failed.
 */
function note(guildId, kind, target, user, command, extra = {}) {
  const now = Date.now();
  for (let k = notes.length - 1; k >= 0; k -= 1) if (notes[k].until < now) notes.splice(k, 1);
  const n = { guildId, kind, id: target.id || null, name: target.name ?? null, user, command, lines: extra.lines || [], until: now + 5 * 60e3 };
  n.done = new Promise((r) => { n.finish = r; });
  notes.push(n);
  return {
    close(id) { if (id && !n.id) n.id = id; n.until = Date.now() + KEEP_MS; n.finish(); },
    drop() { const k = notes.indexOf(n); if (k >= 0) notes.splice(k, 1); n.finish(); },
    get used() { return !notes.includes(n); },
  };
}

const WAIT_MS = 25e3; // longer than makeOnce() needs in nearly every case
const of = (guildId, kind) => { const now = Date.now(); return notes.filter((n) => n.guildId === guildId && n.kind === kind && n.until >= now); };
const use = (n) => { if (!n) return null; const k = notes.indexOf(n); if (k < 0) return null; notes.splice(k, 1); return n; };

/** The note for this event, or null. It is gone afterwards. target: the role, emoji or sticker of the event. */
const take = (guildId, kind, target) => use(of(guildId, kind).find((n) => n.id && n.id === target.id));
/** The notes of something new with this name whose ID isn't known (yet). */
const pending = (guildId, kind, target) => of(guildId, kind).filter((n) => !n.id && n.name !== null && n.name === target.name);
/**
 * The note for something new: waits until every request with this name has its answer, then goes by the ID. Only when a
 * request never got a clear answer (`close()` without an ID) the name decides.
 */
async function takeNew(guildId, kind, target) {
  const wait = pending(guildId, kind, target);
  let t;
  await Promise.race([Promise.all(wait.map((n) => n.done)), new Promise((r) => { t = setTimeout(r, WAIT_MS); t.unref?.(); })]);
  clearTimeout(t);
  return take(guildId, kind, target) || use(pending(guildId, kind, target)[0]);
}

module.exports = { note, take, takeNew, pending, _notes: notes };
