/**
 * Reminders.
 *
 *  - Where a reminder arrives: 'dm' (the default) or 'channel' (the channel it was set in). Chosen per reminder
 *    (/remind place:), with a saved default per member and server (/preferences; member_prefs.remindPlace).
 *  - A reminder is never lost: DMs closed → the channel, and it says so; the channel gone → a DM, and it says so; both
 *    fail → the reminder stays and is tried again (5 minutes, then longer, at most every 6 hours) for 30 days.
 *  - Reminders saved by an older version have no place: they arrive as they always did (the channel first, then a DM).
 *  - "Remind me about this" (right-click a message → Apps): a private menu with quick picks that each show the exact
 *    time, and "Other time…" with a text box. The reminder holds a link to the message, never its text.
 */
const {
  MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const fairly = require('./fairly'); // one server's rows never hold up another's
const { db } = require('./db');
const prefs = require('./prefs');
const { parseDuration, formatDuration, untilText } = require('./util');
const { parseWhen, formatIn } = require('./timeparse');
const { zoneFor } = require('./autocomplete');

// The table itself is made in src/db.js: id, user_id, channel_id, text, due_at
const has = (col) => db.prepare('PRAGMA table_info(reminders)').all().some((c) => c.name === col);
for (const [col, type] of [['guild_id', 'TEXT'], ['place', 'TEXT'], ['link', 'TEXT'], ['tries', 'INTEGER NOT NULL DEFAULT 0'], ['next_try', 'INTEGER'],
  ['share_id', 'INTEGER'], // the shared (🔔) reminder this one belongs to
  ['event_id', 'INTEGER'], ['event_before', 'INTEGER']]) { // the event of a "Remind me" reminder, minutes before its start
  if (!has(col)) db.exec(`ALTER TABLE reminders ADD COLUMN ${col} ${type}`);
}
/**
 * A shared reminder. The text is posted in the channel with a 🔔 button; a click gives the clicker their own reminder
 * at the same moment (a row in reminders with share_id, delivered where THEIR default says: DMs first), counted toward
 * their own 25; a second click removes it. When it goes off the post says so and the button is greyed out. /privacy
 * delete: the author becomes "a former member" on the post and here (author_id '0'); a subscriber's reminder goes with
 * their other reminders.
 */
db.exec(`CREATE TABLE IF NOT EXISTS reminder_shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT, author_id TEXT NOT NULL,
  text TEXT NOT NULL, due_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);

const MAX_AHEAD = 365 * 86400e3;
const GIVE_UP_MS = 30 * 86400e3; // a reminder nobody can receive is dropped after this long (and written to the bot errors)
const RETRY_FIRST = 5 * 60e3;
const RETRY_MOST = 6 * 3600e3;
const PLACES = ['dm', 'channel'];
const PLACE_CHOICES = [{ name: 'DM (the default)', value: 'dm' }, { name: 'This channel', value: 'channel' }];
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...(type ? { _type: type } : {}) });

/** Where this member's reminders arrive when they don't say: their saved choice, else DMs. */
function defaultPlace(guildId, userId) {
  return prefs.getText(guildId, userId, 'remindPlace') === 'channel' ? 'channel' : 'dm';
}
function setDefaultPlace(guildId, userId, place) {
  const p = place === 'channel' ? 'channel' : 'dm';
  prefs.setText(guildId, userId, 'remindPlace', p);
  return p;
}
const placeText = (place) => (place === 'channel' ? 'in the channel where you set it' : 'in your DMs');

/**
 * At most 25 open reminders per member per server (/remind, k!remind and "Remind me about this" together). Members
 * can't see or cancel them, so the answer says when the next one arrives.
 */
const MAX_OPEN = 25;
const openCount = (guildId, userId) => db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE guild_id = ? AND user_id = ?').get(guildId, userId).n;
/** The answer for a member at the limit, or null. */
function limitProblem(guildId, userId) {
  if (openCount(guildId, userId) < MAX_OPEN) return null;
  const next = db.prepare('SELECT MIN(due_at) AS at FROM reminders WHERE guild_id = ? AND user_id = ?').get(guildId, userId).at;
  return `You have ${MAX_OPEN} reminders waiting in this server, which is the most. ${next ? `The next one arrives <t:${Math.floor(next / 1000)}:R>; after that you can set a new one.` : ''}`.trim();
}

/** Saves a reminder. place: 'dm' or 'channel'. link: a message link shown under it (right-click reminders). shareId. */
function create({ userId, guildId, channelId, text, dueAt, place, link = null, shareId = null }) {
  const full = guildId && limitProblem(guildId, userId);
  if (full) throw Object.assign(new Error(full), { expose: true }); // the callers check first; this is the last net
  const p = PLACES.includes(place) ? place : 'dm';
  const info = db.prepare('INSERT INTO reminders (user_id, channel_id, text, due_at, guild_id, place, link, share_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(userId, channelId, String(text).slice(0, 1000), dueAt, guildId || null, p, link, shareId);
  return { id: info.lastInsertRowid, place: p };
}

// ---------- shared reminders (🔔) ----------
const getShare = (id) => db.prepare('SELECT * FROM reminder_shares WHERE id = ?').get(Number(id));
const subscribers = (shareId) => db.prepare('SELECT COUNT(*) AS n FROM reminders WHERE share_id = ?').get(shareId).n;
/** The public post of a shared reminder: the text, when, who set it, the 🔔 button with the number of people. */
function sharePayload(sh, now = Date.now()) {
  const done = Boolean(sh.done) || sh.due_at <= now;
  const n = done ? 0 : subscribers(sh.id);
  const by = sh.author_id && sh.author_id !== '0' ? `<@${sh.author_id}>` : 'a former member';
  const head = done ? `⏰ This reminder went off <t:${Math.floor(sh.due_at / 1000)}:R>:` : `🔔 **Reminder** <t:${Math.floor(sh.due_at / 1000)}:F> (<t:${Math.floor(sh.due_at / 1000)}:R>):`;
  const tail = done ? `-# Set by ${by}.` : `-# Set by ${by}. Press 🔔 to get the same reminder (it arrives where your own reminders do: DMs unless you changed that in \`/preferences\`). Press again to stop.`;
  const button = new ButtonBuilder().setCustomId(`utility:rmsub:${sh.id}`).setEmoji('🔔').setStyle(done ? ButtonStyle.Secondary : ButtonStyle.Primary)
    .setLabel(done ? 'Gone off' : n === 1 ? 'Remind me too · 1 person' : `Remind me too · ${n} people`).setDisabled(done);
  return { content: `${head} ${sh.text}\n${tail}`.slice(0, 2000), components: [new ActionRowBuilder().addComponents(button)], allowedMentions: { parse: [] } };
}
/**
 * Posts a shared reminder in channel for the author's reminder (reminderId). Returns the share, or throws when the post
 * fails (the share row is removed again; the author's own reminder stays).
 */
async function share(channel, { guildId, authorId, text, dueAt, reminderId }) {
  const id = Number(db.prepare('INSERT INTO reminder_shares (guild_id, channel_id, author_id, text, due_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(guildId, channel.id, authorId, String(text).slice(0, 1000), dueAt, Date.now()).lastInsertRowid);
  if (reminderId) db.prepare('UPDATE reminders SET share_id = ? WHERE id = ?').run(id, reminderId);
  try {
    const msg = await channel.send(sharePayload(getShare(id)));
    db.prepare('UPDATE reminder_shares SET message_id = ? WHERE id = ?').run(msg.id, id);
    return getShare(id);
  } catch (err) {
    db.transaction(() => { db.prepare('UPDATE reminders SET share_id = NULL WHERE share_id = ?').run(id); db.prepare('DELETE FROM reminder_shares WHERE id = ?').run(id); })();
    throw err;
  }
}
/**
 * A click on 🔔: the clicker's own reminder is added, or removed when they had one (one transaction, so two quick
 * clicks can't make two). Returns { did: 'added' | 'removed' | 'full' | 'gone' | 'done', place, text }.
 */
function toggle(shareId, guildId, userId, now = Date.now()) {
  return db.transaction(() => {
    const sh = getShare(shareId);
    if (!sh || sh.guild_id !== guildId) return { did: 'gone' };
    if (sh.done || sh.due_at <= now + 5e3) return { did: 'done' };
    const mine = db.prepare('SELECT id FROM reminders WHERE share_id = ? AND user_id = ?').get(sh.id, userId);
    if (mine) { db.prepare('DELETE FROM reminders WHERE id = ?').run(mine.id); return { did: 'removed', sh }; }
    const full = limitProblem(guildId, userId);
    if (full) return { did: 'full', text: full };
    const place = defaultPlace(guildId, userId);
    create({ userId, guildId, channelId: sh.channel_id, text: sh.text, dueAt: sh.due_at, place, link: sh.message_id ? messageLink(guildId, sh.channel_id, sh.message_id) : null, shareId: sh.id });
    return { did: 'added', place, sh };
  })();
}
/** Redraws a shared reminder's post (count, gone off, the author's name). */
async function redrawShare(client, sh) {
  if (!sh?.message_id) return false;
  const ch = client?.channels?.cache?.get?.(sh.channel_id) || await client?.channels?.fetch?.(sh.channel_id).catch(() => null);
  const msg = ch?.messages && await ch.messages.fetch(sh.message_id).catch(() => null);
  if (!msg) return false;
  return msg.edit(sharePayload(getShare(sh.id) || sh)).then(() => true, () => false);
}
/** Shared reminders that went off: marked done (claimed once) and their posts greyed out; old ones are forgotten. */
async function settleShares(client, now = Date.now()) {
  const due = db.prepare('SELECT * FROM reminder_shares WHERE done = 0 AND due_at <= ?').all(now);
  for (const sh of due) {
    if (db.prepare('UPDATE reminder_shares SET done = 1 WHERE id = ? AND done = 0').run(sh.id).changes !== 1) continue;
    await redrawShare(client, { ...sh, done: 1 });
  }
  db.prepare('DELETE FROM reminder_shares WHERE done = 1 AND due_at < ?').run(now - 30 * 86400e3);
  return due.length;
}
/**
 * /privacy delete: the shared reminders this member set or subscribed to (taken before the data goes: the author
 * becomes '0', system.js ANONYMISE, and their reminders are deleted), redrawn after the answer so the post says "a
 * former member" and shows the new count.
 */
const sharesTouching = (userId) => db.prepare('SELECT id FROM reminder_shares WHERE author_id = ? UNION SELECT share_id AS id FROM reminders WHERE user_id = ? AND share_id IS NOT NULL').all(userId, userId).map((r) => r.id);
async function redrawShares(client, ids) {
  for (const id of ids) { const sh = getShare(id); if (sh) await redrawShare(client, sh); }
}

/**
 * What a member typed as "when": a length of time (10m, 2h, 1d12h) or a day and time (tomorrow 20:00, friday 18:30, in 2h)
 * in their own time zone. Returns the moment in ms, or null.
 */
function readWhen(input, guildId, userId, now = Date.now()) {
  const text = String(input || '').trim();
  if (!text) return null;
  const ms = parseDuration(text);
  if (ms) return now + ms;
  return parseWhen(text, zoneFor(guildId, userId), now);
}
const whenHelp = (input) => `I couldn’t read “${String(input).slice(0, 40)}” as a time. Use a number with a unit, like \`10m\`, \`2h\`, \`1d12h\` or \`1w\` (m = minutes, h = hours, d = days, w = weeks), or a day and time like \`tomorrow 20:00\` or \`friday 18:30\`. The most is ${formatDuration(MAX_AHEAD)}.`;

// ---------- delivery ----------
/**
 * Sends one reminder. Returns true when it arrived somewhere. say(guildId, vars) gives the reminder line (the server's own
 * wording of "The reminder itself").
 */
async function deliver(client, r, say) {
  const channel = r.channel_id ? (client.channels.cache.get(r.channel_id) || await client.channels.fetch(r.channel_id).catch(() => null)) : null;
  const guildId = r.guild_id || channel?.guildId || null;
  const line = `${say(guildId, { user: `<@${r.user_id}>`, text: r.text })}${r.link ? `\n${r.link}` : ''}`;
  const toChannel = async (note = '') => {
    if (!channel?.isTextBased?.()) return false;
    return channel.send({ content: `${line}${note}`, allowedMentions: { users: [r.user_id] } }).then(() => true, () => false);
  };
  // A reminder of an older version goes out as it always did: the plain line, the channel first
  if (!PLACES.includes(r.place)) return (await toChannel()) || client.users.send(r.user_id, line).then(() => true, () => false);
  const guildName = guildId ? client.guilds?.cache?.get(guildId)?.name : null;
  const toDm = (note = '') => client.users.send(r.user_id, { content: `${line}${note}`, allowedMentions: { users: [r.user_id] } }).then(() => true, () => false);
  if (r.place === 'dm') {
    return (await toDm(guildName ? `\n-# You set this in ${guildName}.` : ''))
      || toChannel('\n-# I couldn’t send you a DM (your DMs are closed for me), so your reminder is here.');
  }
  return (await toChannel()) || toDm('\n-# I couldn’t post in the channel where you set this, so your reminder is here.');
}

/** Sends every reminder that is due. One that arrives nowhere stays and is tried again later. */
async function tick(client, say, now = Date.now()) {
  const due = db.prepare(fairly.some('reminders', 'due_at <= ? AND COALESCE(next_try, 0) <= ?', 'due_at', 50, "COALESCE(guild_id, '')")).all(now, now);
  let sent = 0;
  // also for a server the bot was removed from: the reminder is the member's, and comes in their DMs
  await fairly.rows(client, 'reminders', due, async (r) => {
    if (!db.prepare('SELECT 1 FROM reminders WHERE id = ?').get(r.id)) return; // taken back meanwhile
    const ok = await deliver(client, r, say).catch(() => false);
    if (ok) { db.prepare('DELETE FROM reminders WHERE id = ?').run(r.id); sent += 1; return; }
    if (now - r.due_at > GIVE_UP_MS) {
      db.prepare('DELETE FROM reminders WHERE id = ?').run(r.id);
      require('./errors').reportError('utility › reminder', new Error(`A reminder could not be delivered for 30 days and was dropped (user ${r.user_id}).`));
      return;
    }
    const tries = (r.tries || 0) + 1;
    db.prepare('UPDATE reminders SET tries = ?, next_try = ? WHERE id = ?').run(tries, now + Math.min(RETRY_MOST, RETRY_FIRST * 2 ** (tries - 1)), r.id);
  }, { anywhere: true });
  return sent;
}

// ---------- right-click a message → Apps → Remind me about this ----------
const COMMAND = 'Remind me about this';
const messageLink = (guildId, channelId, messageId) => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
const IDS = /^\d{17,20}$/;

/** The quick picks, each with its exact moment. tz = the member's time zone. */
function quickPicks(now, tz) {
  const picks = [
    { key: '30m', label: 'In 30 minutes', at: now + 30 * 60e3 },
    { key: '1h', label: 'In 1 hour', at: now + 3600e3 },
    { key: '3h', label: 'In 3 hours', at: now + 3 * 3600e3 },
  ];
  const evening = parseWhen('today 20:00', tz, now);
  if (evening && evening - now > 3600e3) picks.push({ key: 'eve', label: 'This evening at 20:00', at: evening });
  const morning = parseWhen('tomorrow 9:00', tz, now);
  if (morning) picks.push({ key: 'tom', label: 'Tomorrow at 9:00', at: morning });
  picks.push({ key: '3d', label: 'In 3 days', at: now + 3 * 86400e3 }, { key: '1w', label: 'In 1 week', at: now + 7 * 86400e3 });
  return picks;
}
const exact = (at, tz) => formatIn(at, tz, { year: 'numeric' });

/** The private menu: quick picks with their exact time, and "Other time…". */
function whenMenu(i, channelId, messageId, now = Date.now()) {
  const tz = zoneFor(i.guildId, i.user.id);
  const opened = Math.floor(now / 1000).toString(36);
  const place = defaultPlace(i.guildId, i.user.id);
  const menu = new StringSelectMenuBuilder().setCustomId(`utility:rmpick:${channelId}:${messageId}:${opened}`).setPlaceholder('Pick a time')
    .addOptions(quickPicks(now, tz).map((p) => ({ label: p.label, value: p.key, description: exact(p.at, tz).slice(0, 100) })));
  const other = new ButtonBuilder().setCustomId(`utility:rmother:${channelId}:${messageId}`).setLabel('Other time…').setEmoji('⌨️').setStyle(ButtonStyle.Secondary);
  return {
    content: [
      `⏰ When should I remind you about [this message](${messageLink(i.guildId, channelId, messageId)})?`,
      `-# Times are in ${tz.replace(/_/g, ' ')} (yours: \`/time set\`). The reminder arrives ${placeText(place)}; change that with \`/preferences\`.`,
    ].join('\n'),
    components: [new ActionRowBuilder().addComponents(menu), new ActionRowBuilder().addComponents(other)],
    allowedMentions: { parse: [] },
  };
}

/** The command itself. */
async function ask(i) {
  const msg = i.targetMessage;
  if (!msg?.id || !i.guildId) return i.reply(eph('I can’t set a reminder for that message.', 'warning'));
  const full = limitProblem(i.guildId, i.user.id);
  if (full) return i.reply(eph(full, 'warning'));
  return i.reply({ ...whenMenu(i, msg.channelId || i.channelId, msg.id), flags: MessageFlags.Ephemeral });
}

/** Saves the reminder for a message and says when it comes. */
function saveFor(i, channelId, messageId, at) {
  const full = limitProblem(i.guildId, i.user.id); // the menu was opened before the limit was reached
  if (full) return { content: full, components: [], allowedMentions: { parse: [] } };
  const where = i.guild?.channels?.cache?.get(channelId)?.name;
  const place = defaultPlace(i.guildId, i.user.id);
  create({
    userId: i.user.id, guildId: i.guildId, channelId: i.channelId || channelId, dueAt: at, place,
    text: `the message you asked me to remind you about${where ? `, in #${where}` : ''}`,
    link: messageLink(i.guildId, channelId, messageId),
  });
  return {
    content: `⏰ I’ll remind you on ${untilText(at)} about [this message](${messageLink(i.guildId, channelId, messageId)}).\n-# It arrives ${placeText(place)}${place === 'dm' ? ' (in this channel if your DMs are closed)' : ''}. Change that with \`/preferences\`.`,
    components: [], allowedMentions: { parse: [] },
  };
}
const badTime = (at, now) => {
  if (at - now < 5e3) return 'That time has already passed. Pick one that is still to come.';
  if (at - now > MAX_AHEAD) return 'Reminders can be at most a year ahead.';
  return null;
};

const components = {
  /** A quick pick. The time is the one the menu showed (counted from when it was opened), unless that has passed. */
  async rmpick(i, [channelId, messageId, opened]) {
    if (!IDS.test(channelId) || !IDS.test(messageId)) return i.reply(eph('I can’t set a reminder for that message.', 'warning'));
    const now = Date.now();
    const tz = zoneFor(i.guildId, i.user.id);
    const openedAt = Number.parseInt(String(opened || ''), 36) * 1000;
    const key = i.values?.[0];
    let pick = quickPicks(Number.isFinite(openedAt) && openedAt > 0 ? openedAt : now, tz).find((p) => p.key === key);
    if (!pick || pick.at - now < 60e3) pick = quickPicks(now, tz).find((p) => p.key === key); // an old menu: count from now
    if (!pick) return i.reply(eph('That time isn’t in the list anymore. Use the command again.', 'warning'));
    return i.update(saveFor(i, channelId, messageId, pick.at));
  },
  /** "Other time…": the text box. */
  async rmother(i, [channelId, messageId]) {
    return i.showModal(new ModalBuilder().setCustomId(`utility:rmtime:${channelId}:${messageId}`).setTitle('Remind me about this').addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('when').setLabel('When? m, h, d, w, or a day and time')
        .setPlaceholder('10m · 2h · 1d12h · tomorrow 20:00 · friday 18:30').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60)),
    ));
  },
  /** The text box was sent. */
  async rmtime(i, [channelId, messageId]) {
    if (!IDS.test(channelId) || !IDS.test(messageId)) return i.reply(eph('I can’t set a reminder for that message.', 'warning'));
    const typed = String(i.fields.getTextInputValue('when') || '').trim();
    const now = Date.now();
    const at = readWhen(typed, i.guildId, i.user.id, now);
    if (!at) return i.reply(eph(whenHelp(typed), 'warning'));
    const bad = badTime(at, now);
    if (bad) return i.reply(eph(bad, 'warning'));
    const done = saveFor(i, channelId, messageId, at);
    return i.isFromMessage?.() ? i.update(done) : i.reply({ ...done, flags: MessageFlags.Ephemeral });
  },
};

/**
 * A member's own reminders in one server, soonest first. Reminders saved by an older version have no server; they count
 * for the server of the channel they were set in. Only this member's rows (the user id is part of the WHERE).
 */
function listOwn(guildId, userId, client = null) {
  const rows = db.prepare('SELECT id, channel_id, text, due_at, place, link, share_id, tries FROM reminders WHERE guild_id = ? AND user_id = ? ORDER BY due_at LIMIT 100').all(String(guildId), String(userId));
  const old = db.prepare('SELECT id, channel_id, text, due_at, place, link, share_id, tries FROM reminders WHERE guild_id IS NULL AND user_id = ? ORDER BY due_at LIMIT 100').all(String(userId))
    .filter((r) => client?.channels?.cache?.get?.(r.channel_id)?.guildId === String(guildId));
  return [...rows, ...old].sort((a, b) => a.due_at - b.due_at);
}
/**
 * Deletes one of the member's own reminders in this server. Never another member's: the user id comes from the login
 * and is part of the WHERE. A reminder got with 🔔 is taken off its post's count (the post is redrawn). Returns { ok,
 * text } and never says whether an id belongs to someone else.
 */
function removeOwn(client, guildId, userId, id) {
  const r = listOwn(guildId, userId, client).find((x) => x.id === Number(id));
  if (!r) return { ok: false, text: 'That reminder isn’t there any more.' };
  const gone = db.prepare('DELETE FROM reminders WHERE id = ? AND user_id = ?').run(r.id, String(userId)).changes === 1;
  if (!gone) return { ok: false, text: 'That reminder isn’t there any more.' };
  if (r.share_id) { const sh = getShare(r.share_id); if (sh) redrawShare(client, sh).catch(() => {}); }
  return { ok: true, text: 'Reminder deleted.' };
}

module.exports = {
  getShare, subscribers, sharePayload, share, toggle, redrawShare, settleShares, sharesTouching, redrawShares,
  MAX_OPEN, openCount, limitProblem,
  listOwn, removeOwn, // My page
  COMMAND, PLACES, PLACE_CHOICES, MAX_AHEAD, GIVE_UP_MS, defaultPlace, setDefaultPlace, placeText, create, readWhen, whenHelp, deliver, tick,
  quickPicks, whenMenu, ask, components, messageLink,
};
