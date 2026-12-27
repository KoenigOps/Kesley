/**
 * An event's discussion thread:
 *  - started on the event post, named "Title · Fri 5 Dec" (the date in the event's zone); one per occurrence of a repeat
 *  - members who get a spot (an option that takes a spot) are added, at most 100 per event; the member's own setting
 *    "Add me to event threads" (My events) can say no; leaving the event doesn't remove them
 *  - archived (not locked: a new message opens it again) 24 hours after the end; a cancelled event gets "❌ … is
 *    cancelled" in its thread and is archived right away
 *  - needs Create Public Threads and Send Messages in Threads in the event's channel: checked before anything is tried
 * Restart-safe and done once: the thread is claimed in the database first ('pending:<time>'); a claim older than 5 minutes
 * is taken up again, and a thread Discord already made on the post is adopted, never made twice. Each member is added once
 * (event_thread_adds is the claim).
 */
const { PermissionFlagsBits, ChannelType } = require('discord.js');
const { db } = require('./db');
const { formatIn } = require('./timeparse');
const busy = require('./busy');

db.exec(`CREATE TABLE IF NOT EXISTS event_thread_adds (
  event_id INTEGER NOT NULL,
  user_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
)`);

const MAX_ADDS = 100;
const ARCHIVE_AFTER = 24 * 3600e3;
const PENDING_FOR = 5 * 60e3;
const isReal = (id) => Boolean(id) && /^\d{17,20}$/.test(String(id));

/** "Title · Fri 5 Dec" (Discord allows 100 characters). */
function threadName(ev, tz) {
  const day = formatIn(ev.starts_at, tz, { hour: undefined, minute: undefined }).replace(',', '');
  const tail = ` · ${day}`;
  return `${String(ev.title).slice(0, 100 - tail.length)}${tail}`.slice(0, 100);
}

/** What the bot misses to start a thread in this channel (a member-facing text), or null. */
function threadProblem(guild, channel) {
  if (!channel) return 'the event’s channel is gone';
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return `threads can’t be started in <#${channel.id}>`;
  const me = guild?.members?.me;
  const perms = me && channel.permissionsFor?.(me);
  if (!perms) return null; // unknown (a stand-in): try, and report a refusal
  const need = [[PermissionFlagsBits.ViewChannel, 'View Channel'], [PermissionFlagsBits.CreatePublicThreads, 'Create Public Threads'], [PermissionFlagsBits.SendMessagesInThreads, 'Send Messages in Threads']];
  const missing = need.filter(([bit]) => !perms.has(bit)).map(([, name]) => name);
  return missing.length ? `my role needs **${missing.join('** and **')}** in <#${channel.id}>` : null;
}

/** Does this event want a thread: its own choice (1/0), else the server's default. */
const wants = (ev) => Number(ev.thread) === 1;

/**
 * Starts the thread on the event's post, once. Returns { thread, note }: note = why there is none (member-facing). A thread
 * that already exists on the post (a restart between Discord's answer and the save) is adopted.
 */
async function ensure(client, evIn, { msg = null, tz = 'UTC', report = () => {} } = {}) {
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evIn.id);
  if (!ev || !wants(ev) || !ev.message_id || ev.status !== 'open') return { thread: null, note: null };
  if (isReal(ev.thread_id)) return { thread: null, note: null, id: ev.thread_id };
  const now = Date.now();
  const claim = db.prepare(`UPDATE events SET thread_id = ? WHERE id = ? AND (thread_id IS NULL OR (thread_id LIKE 'pending:%' AND CAST(SUBSTR(thread_id, 9) AS INTEGER) < ?))`)
    .run(`pending:${now}`, ev.id, now - PENDING_FOR).changes === 1;
  if (!claim) return { thread: null, note: null };
  const guild = client.guilds.cache.get(ev.guild_id);
  const ch = guild && await client.channels.fetch(ev.channel_id).catch(() => null);
  const bad = guild ? threadProblem(guild, ch) : 'the server is gone';
  if (bad) {
    db.prepare("UPDATE events SET thread_id = NULL, thread = 0 WHERE id = ? AND thread_id = ?").run(ev.id, `pending:${now}`);
    return { thread: null, note: `No discussion thread: ${bad}.` };
  }
  try {
    const post = msg || await ch.messages.fetch({ message: ev.message_id, force: true }).catch(() => null);
    if (!post) throw Object.assign(new Error('The event post is gone.'), { expose: true });
    let thread = post.thread || (post.hasThread ? await ch.threads.fetch(post.id).catch(() => null) : null);
    if (!thread) thread = await post.startThread({ name: threadName(ev, tz), autoArchiveDuration: 10080, reason: `Discussion thread of event #${ev.id}` });
    db.prepare('UPDATE events SET thread_id = ? WHERE id = ? AND thread_id = ?').run(thread.id, ev.id, `pending:${now}`);
    return { thread, note: null };
  } catch (err) {
    db.prepare('UPDATE events SET thread_id = NULL WHERE id = ? AND thread_id = ?').run(ev.id, `pending:${now}`);
    if (!err.expose) report(err, guild);
    return { thread: null, note: 'No discussion thread: Discord refused it (check my thread permissions in that channel).' };
  }
}

async function fetchThread(client, ev) {
  if (!isReal(ev.thread_id)) return null;
  return client.channels.fetch(ev.thread_id).catch(() => null);
}

/**
 * Adds the members who hold a spot to the thread (members with a spot), each once, at most 100 per event, not those who
 * said no on My events. One run at a time per event. Returns the members added.
 */
function syncMembers(client, eventId, { holders, report = () => {} }) {
  return busy.queue(`event-thread:${eventId}`, async () => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    if (!ev || ev.status !== 'open' || !isReal(ev.thread_id) || ev.thread_closed) return [];
    const P = require('./eventprefs');
    const done = new Set(db.prepare('SELECT user_id FROM event_thread_adds WHERE event_id = ?').all(ev.id).map((r) => r.user_id));
    let room = MAX_ADDS - done.size;
    const todo = holders(ev).filter((u) => !done.has(u) && u !== '0' && P.wantsThreads(ev.guild_id, u));
    if (!todo.length || room <= 0) return [];
    const thread = await fetchThread(client, ev);
    if (!thread) return [];
    if (thread.archived && !thread.locked) await thread.setArchived(false).catch(() => {});
    const added = [];
    for (const u of todo) {
      if (room <= 0) break;
      // the row first (the claim): a second run, or a restart, never adds the same member twice
      if (db.prepare('INSERT OR IGNORE INTO event_thread_adds (event_id, user_id, at) VALUES (?, ?, ?)').run(ev.id, u, Date.now()).changes !== 1) continue;
      room -= 1;
      try {
        await thread.members.add(u);
        added.push(u);
      } catch (err) {
        if (err?.code === 50013) { // which permission, which thread, how to fix it (once per run)
          db.prepare('DELETE FROM event_thread_adds WHERE event_id = ? AND user_id = ?').run(ev.id, u); // not added: try again later
          const { needProblem } = require('./util');
          const cant = needProblem(thread.guild, thread, ['ViewChannel', 'SendMessagesInThreads', ...(thread.type === 12 ? ['ManageThreads'] : [])], 'add members to the discussion thread');
          report(Object.assign(new Error(`Event #${ev.id} “${String(ev.title).slice(0, 80)}”: members with a spot weren’t added to its thread. ${(cant || 'I need Send Messages in Threads in the event’s channel; an admin can give my role this permission in that channel’s settings.').replace(/\*\*/g, '')}`), { code: 50013 }));
          break;
        }
        if (![10007, 10013, 50001].includes(err?.code)) report(err); // gone member / no access: not a bot error
      }
    }
    return added;
  });
}

/**
 * Closes the thread once (claimed): a cancelled event gets "❌ … is cancelled" first; then it is archived (not locked).
 * Returns true when this run did it.
 */
async function close(client, ev, { cancelled = false, report = () => {} } = {}) {
  if (!isReal(ev.thread_id)) return false;
  if (db.prepare('UPDATE events SET thread_closed = 1 WHERE id = ? AND thread_closed = 0').run(ev.id).changes !== 1) return false;
  const thread = await fetchThread(client, ev);
  if (!thread) return true;
  try {
    if (cancelled) {
      if (thread.archived && !thread.locked) await thread.setArchived(false).catch(() => {});
      await thread.send({ content: `❌ **${ev.title}** is cancelled.`, allowedMentions: { parse: [] } }).catch(() => {});
    }
    if (!thread.archived) await thread.setArchived(true, cancelled ? 'The event was cancelled' : 'The event ended a day ago');
  } catch (err) {
    report(err);
  }
  return true;
}

/**
 * From the events timer: threads of events that ended more than 24 hours ago (or were cancelled) are archived; a thread
 * claim stuck after a restart is taken up again. Bounded per run.
 */
async function tick(client, now, { endOf, zoneOf, report }) {
  const due = db.prepare(`SELECT * FROM events WHERE thread_id IS NOT NULL AND thread_id NOT LIKE 'pending:%' AND thread_closed = 0
    AND status IN ('ended', 'cancelled') ORDER BY starts_at LIMIT 50`).all();
  for (const ev of due) {
    if (ev.status === 'ended' && now < endOf(ev) + ARCHIVE_AFTER) continue;
    await close(client, ev, { cancelled: ev.status === 'cancelled', report: (err) => report(err, ev) });
  }
  const stuck = db.prepare("SELECT * FROM events WHERE status = 'open' AND thread = 1 AND message_id IS NOT NULL AND thread_id LIKE 'pending:%' LIMIT 20").all();
  for (const ev of stuck) {
    if (Number(String(ev.thread_id).slice(8)) < now - PENDING_FOR) await ensure(client, ev, { tz: zoneOf(ev), report: (err) => report(err, ev) });
  }
}

module.exports = { MAX_ADDS, ARCHIVE_AFTER, threadName, threadProblem, ensure, syncMembers, close, tick, wants, isReal };
