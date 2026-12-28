/**
 * Discord's own events (Scheduled Events), two ways:
 *  - Discord → bot: a new title, description, start, end or place updates the bot's event and its post (a new start sends
 *    the "moved" notice); cancelled or deleted in Discord = this occurrence is cancelled with the usual notice (a repeat
 *    goes on); ended early in Discord = the event ends (the next repeat is posted); started = nothing changes.
 *  - bot → Discord: as before (create, edit, cancel = delete), plus: the Discord event is started at the start time and
 *    completed when the bot's event ends (only from "started"; Discord allows nothing else).
 *  - Discord's "Interested" stays separate from the sign-ups; the post says so.
 *  - Import: a Discord event the bot did not make becomes a bot event (website: Manage events → Import; an Events setting
 *    imports new ones automatically, off by default). Claimed once (event_imports), so two imports at once make one.
 *
 * Never a loop: every change the bot makes to a Discord event leaves its fingerprint (events.de_sig: name, description
 * without the sign-up link, start, end, place, status). An update from Discord with that fingerprint is the bot's own
 * and is ignored; anything else is compared with the bot's event field by field, so an update that changes nothing does
 * nothing. Changes for one event are handled one at a time.
 */
const { PermissionFlagsBits, GuildScheduledEventStatus, GuildScheduledEventEntityType } = require('discord.js');
const { db, getSettings } = require('./db');
const busy = require('./busy');

db.exec(`CREATE TABLE IF NOT EXISTS event_imports (
  discord_event_id TEXT PRIMARY KEY,
  guild_id         TEXT NOT NULL,
  event_id         INTEGER,
  at               INTEGER NOT NULL
)`);

/** The description without the bot's "Sign up: <link>" line. */
const plainDesc = (d) => {
  const t = String(d || '').trim();
  const at = t.lastIndexOf('Sign up: ');
  return at >= 0 && !/\s/.test(t.slice(at + 9)) ? t.slice(0, at).trim() : t;
};
const ms = (d) => (d ? new Date(d).getTime() : null);
const placeOf = (se) => (se.channelId ? `<#${se.channelId}>` : (se.entityMetadata?.location || null));
/** The fingerprint of a Discord event's state (what the bot compares). */
function sigOf(se) {
  return JSON.stringify([String(se.name || ''), plainDesc(se.description), ms(se.scheduledStartTimestamp ?? se.scheduledStartAt), ms(se.scheduledEndTimestamp ?? se.scheduledEndAt), placeOf(se), Number(se.status) || 1]);
}
const remember = (eventId, se) => { if (se) db.prepare('UPDATE events SET de_sig = ? WHERE id = ?').run(sigOf(se), eventId); };
const canManageEvents = (guild) => Boolean(guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ManageEvents));
const NO_PERM = 'I couldn’t update the Discord event: my role needs the **Manage Events** permission.';
const byDiscordId = (id) => db.prepare('SELECT * FROM events WHERE discord_event_id = ? ORDER BY id DESC').get(String(id));

/**
 * The changes a Discord event asks for, compared with the bot's event: { title, description, startsAt, endsAt, location }
 * (only what differs). The place: Discord's location text, or a voice channel; a typed place the bot wrote as "Discord"
 * (an event without a place) is no change.
 */
function diff(ev, se) {
  const out = {};
  const name = String(se.name || '').trim().slice(0, 100);
  if (name && name !== ev.title) out.title = name;
  const desc = plainDesc(se.description).slice(0, 1000);
  const ourDesc = ev.description || '';
  // a long description: Discord keeps 1000 characters, so the bot's sign-up link may be cut off there: the same text
  const cut = ourDesc.length >= 900 && String(se.description || '').startsWith(ourDesc.slice(0, 950));
  if (desc !== ourDesc && !cut) out.description = desc;
  const start = ms(se.scheduledStartTimestamp ?? se.scheduledStartAt);
  if (start && Math.abs(start - ev.starts_at) >= 60e3) out.startsAt = start;
  // the end the bot gave Discord: its length, or 2 hours without one (as the end timer); a new start alone keeps the length
  const end = ms(se.scheduledEndTimestamp ?? se.scheduledEndAt);
  const wrote = ev.starts_at + (ev.duration || 2 * 3600e3);
  const newStart = out.startsAt || ev.starts_at;
  if (end && end > newStart && Math.abs(end - wrote) >= 60e3) out.endsAt = end;
  const place = placeOf(se);
  const ours = ev.location || null;
  if (place && place !== ours && !(place === 'Discord' && !ours)) out.location = place.slice(0, 100);
  return out;
}

/**
 * An update from Discord (guildScheduledEventUpdate). hooks: { editEvent, cancelEvent, endEvent, client, report }.
 * Returns what was done: 'own' (the bot's own change), 'none', 'edited', 'cancelled', 'ended', 'started', 'unknown'.
 */
function onUpdate(se, hooks) {
  const ev0 = byDiscordId(se.id);
  if (!ev0) return Promise.resolve('unknown');
  return busy.queue(`event-sync:${ev0.id}`, async () => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(ev0.id);
    if (!ev || ev.status !== 'open') return 'none';
    if (ev.de_sig && ev.de_sig === sigOf(se)) return 'own';
    const status = Number(se.status);
    const guild = se.guild || hooks.client.guilds.cache.get(ev.guild_id);
    if (status === GuildScheduledEventStatus.Canceled) {
      remember(ev.id, se);
      await hooks.cancelEvent(hooks.client, guild, ev, { stop: false, fromDiscord: true });
      return 'cancelled';
    }
    if (status === GuildScheduledEventStatus.Completed) {
      remember(ev.id, se);
      await hooks.endEvent(hooks.client, ev, { fromDiscord: true });
      return 'ended';
    }
    const changes = diff(ev, se);
    if (!Object.keys(changes).length) { remember(ev.id, se); return status === GuildScheduledEventStatus.Active ? 'started' : 'none'; }
    if (changes.startsAt && changes.startsAt < Date.now() - 60e3) delete changes.startsAt; // a start in the past can't be the bot's new start
    if (!Object.keys(changes).length) { remember(ev.id, se); return 'none'; }
    remember(ev.id, se); // before the edit: the bot's own edit (with the sign-up link) leaves its own fingerprint after it
    try {
      await hooks.editEvent(hooks.client, guild, ev, { ...changes, fromDiscord: true });
    } catch (err) {
      if (!err.expose) hooks.report(err, guild);
      return 'none';
    }
    return 'edited';
  });
}

/** Deleted in Discord: this occurrence is cancelled, the link is gone first so the bot doesn't delete it again. */
function onDelete(se, hooks) {
  const ev0 = byDiscordId(se.id);
  if (!ev0) return Promise.resolve('unknown');
  return busy.queue(`event-sync:${ev0.id}`, async () => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(ev0.id);
    db.prepare('UPDATE events SET discord_event_id = NULL, de_sig = NULL WHERE id = ?').run(ev0.id);
    if (!ev || ev.status !== 'open') return 'none';
    await hooks.cancelEvent(hooks.client, se.guild || hooks.client.guilds.cache.get(ev.guild_id), { ...ev, discord_event_id: null }, { stop: false, fromDiscord: true });
    return 'cancelled';
  });
}

/** Discord events of a server the bot did not make and has not imported (website: Manage events → Import). */
function importable(guild) {
  const me = guild.client?.user?.id;
  const linked = new Set(db.prepare('SELECT discord_event_id FROM events WHERE guild_id = ? AND discord_event_id IS NOT NULL').all(guild.id).map((r) => r.discord_event_id));
  const claimed = new Set(db.prepare('SELECT discord_event_id FROM event_imports WHERE guild_id = ?').all(guild.id).map((r) => r.discord_event_id));
  return [...(guild.scheduledEvents?.cache?.values?.() || [])]
    .filter((se) => se.creatorId !== me && !linked.has(se.id) && !claimed.has(se.id) && [GuildScheduledEventStatus.Scheduled, GuildScheduledEventStatus.Active].includes(Number(se.status)))
    .sort((a, b) => ms(a.scheduledStartTimestamp ?? a.scheduledStartAt) - ms(b.scheduledStartTimestamp ?? b.scheduledStartAt));
}

/** Claims a Discord event for an import (once; a claim left by a restart for over 5 minutes may be taken again). */
function claimImport(guildId, discordId, now = Date.now()) {
  const got = db.prepare('INSERT OR IGNORE INTO event_imports (discord_event_id, guild_id, event_id, at) VALUES (?, ?, NULL, ?)').run(String(discordId), String(guildId), now).changes === 1;
  if (got) return true;
  return db.prepare('UPDATE event_imports SET at = ? WHERE discord_event_id = ? AND event_id IS NULL AND at < ?').run(now, String(discordId), now - 5 * 60e3).changes === 1;
}
const releaseImport = (discordId) => db.prepare('DELETE FROM event_imports WHERE discord_event_id = ? AND event_id IS NULL').run(String(discordId));
const doneImport = (discordId, eventId) => db.prepare('UPDATE event_imports SET event_id = ? WHERE discord_event_id = ?').run(eventId, String(discordId));

/**
 * The input for createEvent() from a Discord event: its title, description, start, end, place (voice channel or text),
 * the default sign-up buttons, linked to that Discord event (no second one is made).
 */
function inputFrom(se, { channelId, hostId }) {
  const start = ms(se.scheduledStartTimestamp ?? se.scheduledStartAt);
  const end = ms(se.scheduledEndTimestamp ?? se.scheduledEndAt);
  const voice = se.channelId && [GuildScheduledEventEntityType.Voice, GuildScheduledEventEntityType.StageInstance].includes(Number(se.entityType)) ? se.channelId : null;
  const where = voice ? `<#${voice}>` : (se.entityMetadata?.location || null);
  return {
    channelId, hostId: hostId || se.creatorId || '0', title: String(se.name || 'Event').slice(0, 100), description: plainDesc(se.description).slice(0, 1000) || null,
    startsAt: start, duration: end && end > start ? end - start : null, location: where && where !== 'Discord' ? where.slice(0, 100) : null, voiceId: voice,
    discordEventId: se.id,
  };
}

module.exports = {
  sigOf, remember, plainDesc, diff, onUpdate, onDelete, importable, claimImport, releaseImport, doneImport, inputFrom, canManageEvents, byDiscordId, NO_PERM, placeOf,
};
