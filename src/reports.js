/**
 * "Report message to staff": right-click a message → Apps → Report message to staff.
 *
 *  - The report goes to the staff channel picked on the website (Moderation → Message reports). No channel = the command
 *    says clearly that reporting isn't set up.
 *  - Staff get: the author, the channel, a link, the text and a list of the attachments. The reporter's name is in the
 *    staff post only; the reporter gets a private confirmation.
 *  - The text goes through the checks every text the bot posts for a member goes through (the fixed slur list, the
 *    server's blocked words and its link guards). Text that trips them is held back: the report is still posted, with a
 *    line that says why the text is missing.
 *  - At most 3 reports an hour per member and server, so it can't be used to spam staff. A message that was reported
 *    already gets no second post: the new reporter is added to the first one.
 *  Nothing is saved in the database: the counters live in memory and start again when the bot restarts.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { MessageFlags } = require('discord.js');
const { getSettings } = require('./db');
const { COLORS, embed, getTextChannel } = require('./util');

const COMMAND = 'Report message to staff';
const LIMIT = { perHour: 3, windowMs: 3600e3, sameMs: 24 * 3600e3, text: 1500, files: 10 };
const NOT_SET = '🚩 Reporting isn’t set up on this server yet, so I couldn’t send your report. An admin can pick a staff channel on the website: **Moderation → Message reports**. For something urgent, message a moderator.';
const eph = (content, type = 'warning') => ({ content, _type: type, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

const sent = perServer(new Map()); // "guildId:userId" → [times of their reports in the last hour]
const seen = perServer(new Map()); // "guildId:messageId" → { channelId, staffMessageId, reporters: Set, at }

/** May this member report now? { ok } or { ok: false, again: ms }. */
function allowance(guildId, userId, now = Date.now()) {
  const list = (sent.get(`${guildId}:${userId}`) || []).filter((t) => now - t < LIMIT.windowMs);
  sent.set(`${guildId}:${userId}`, list);
  return list.length >= LIMIT.perHour ? { ok: false, again: list[0] + LIMIT.windowMs } : { ok: true };
}
const count = (guildId, userId, now = Date.now()) => { const k = `${guildId}:${userId}`; if (!sent.has(k)) sent.set(k, []); sent.get(k).push(now); };
/** A report that could not be posted gives its place in the hour back. */
const uncount = (guildId, userId, now) => {
  const list = sent.get(`${guildId}:${userId}`) || [];
  const at = list.lastIndexOf(now);
  if (at >= 0) list.splice(at, 1);
};

const kb = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((bytes || 0) / 1024))} KB`);
const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

const UNCHECKED = 'not been checked: the bot has no word file yet'; // “The text is held back: it has …”
/** What is wrong with a text for the bot to repeat: "a blocked word", "a scam or phishing link"… or null. */
function textProblem(guildId, channel, text) {
  if (!String(text || '').trim()) return null;
  if (!require('./slurs').ready()) return UNCHECKED;
  if (require('./slurs').hasSlur(text, guildId)) return 'a word the bot never repeats'; // this server's own list
  return require('./modules/automod').textProblem(guildId, channel, text);
}

/** The reported message's own text: what was typed, or the text of its first embed (a bot or webhook post). */
function textOf(msg) {
  const typed = String(msg.content || '').trim();
  if (typed) return { text: typed, from: null };
  const e = (msg.embeds || []).find((x) => x.description || x.title);
  const fromEmbed = [e?.title, e?.description].filter(Boolean).join('\n').trim();
  return fromEmbed ? { text: fromEmbed, from: 'embed' } : { text: '', from: null };
}

/** The attachment list: names, kind and size. Names that trip the text checks are counted, not shown. */
function fileLines(guildId, channel, msg) {
  const files = [...(msg.attachments?.values?.() || [])];
  const lines = files.slice(0, LIMIT.files).map((a) => `• ${clip(String(a.name || 'file'), 80)} (${[a.contentType ? String(a.contentType).split(';')[0] : null, kb(a.size)].filter(Boolean).join(', ')})`);
  if (files.length > LIMIT.files) lines.push(`…and ${files.length - LIMIT.files} more`);
  const stickers = [...(msg.stickers?.values?.() || [])];
  for (const s of stickers.slice(0, 3)) lines.push(`• Sticker: ${clip(String(s.name || 'sticker'), 60)}`);
  const total = files.length + stickers.length;
  if (!total) return null;
  const value = textProblem(guildId, channel, lines.join('\n')) ? `${total} file${total === 1 ? '' : 's'} (names held back)` : lines.join('\n');
  return { name: `Attachments (${total})`, value: clip(value, 1024) };
}

/** The staff post for one reported message. reporters: user ids, first reporter first. */
function staffPost(guildId, channel, msg, reporters) {
  const { text, from } = textOf(msg);
  const problem = textProblem(guildId, channel, text);
  let body;
  if (!text) body = '-# This message has no text.';
  else if (problem) body = `-# The text is held back: it has ${problem}. Open the message with the link below to read it.`;
  else body = `${from === 'embed' ? '-# From an embed:\n' : ''}${clip(text, LIMIT.text)}`;
  const author = msg.author;
  const e = embed(COLORS.warning ?? COLORS.staff).setTitle('🚩 Reported message').setDescription(body).addFields(
    { name: 'Author', value: author ? `<@${author.id}>${author.bot ? ' (a bot or webhook)' : ''}` : 'Unknown', inline: true },
    { name: 'Channel', value: `<#${msg.channelId}>`, inline: true },
    { name: 'Sent', value: msg.createdTimestamp ? `<t:${Math.floor(msg.createdTimestamp / 1000)}:f>` : 'Unknown', inline: true },
    { name: 'Message', value: `[Jump to the message](${msg.url})` },
  );
  const files = fileLines(guildId, channel, msg);
  if (files) e.addFields(files);
  e.addFields({ name: reporters.length > 1 ? `Reported by (${reporters.length})` : 'Reported by', value: clip(reporters.map((id) => `<@${id}>`).join(', '), 1024) });
  e.setFooter({ text: `Message ID: ${msg.id} · Only staff can see who reported it` });
  return { embeds: [e], allowedMentions: { parse: [] } };
}

/** The command. */
async function run(i) {
  const msg = i.targetMessage;
  const channelId = getSettings(i.guildId).moderation?.reportChannel;
  if (!channelId) return i.reply(eph(NOT_SET));
  if (!msg?.id) return i.reply(eph('I can’t report that message.'));
  const now = Date.now();
  for (const [k, v] of seen) if (now - v.at > LIMIT.sameMs) seen.delete(k);
  const key = `${i.guildId}:${msg.id}`;
  const known = seen.get(key);
  if (known?.reporters.has(i.user.id)) return i.reply(eph('You already reported this message. Staff have it.', 'info'));
  const left = allowance(i.guildId, i.user.id, now);
  if (!left.ok) return i.reply(eph(`You sent ${LIMIT.perHour} reports in the last hour, which is the most. You can report again <t:${Math.ceil(left.again / 1000)}:R>. For something urgent, message a moderator.`));

  // The report is counted, and the message marked as reported, before the first await. Before, eight reports fired at
  // once all passed the "3 an hour" check, and two members reporting one message at the same moment made two staff
  // posts. A report that can't be posted gives both back.
  count(i.guildId, i.user.id, now);
  let mine = null; // this report makes the first staff post for the message
  if (known) known.reporters.add(i.user.id);
  else {
    let done;
    mine = { channelId, staffMessageId: null, reporters: new Set([i.user.id]), at: now, ready: new Promise((r) => { done = r; }) };
    mine.done = done;
    seen.set(key, mine);
  }
  const giveBack = () => {
    uncount(i.guildId, i.user.id, now);
    if (mine) { if (seen.get(key) === mine) seen.delete(key); mine.done(null); } else known.reporters.delete(i.user.id);
  };
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = await getTextChannel(i.guild, channelId);
  const failed = () => { giveBack(); return i.editReply({ content: 'I couldn’t post your report in the staff channel (it may be gone, or I can’t write there). Please tell an admin or message a moderator.', _type: 'error', allowedMentions: { parse: [] } }); };
  if (!channel) return failed();
  if (known) {
    // someone reported this message before: no second post, the new reporter is added to the first one
    if (known.ready) await known.ready; // that first post may still be on its way
    const first = known.staffMessageId ? await channel.messages?.fetch?.(known.staffMessageId).catch(() => null) : null;
    const ok = first ? await first.edit(staffPost(i.guildId, channel, msg, [...known.reporters])).then(() => true, () => false) : false;
    if (!ok) {
      known.reporters.delete(i.user.id);
      const posted = await channel.send(staffPost(i.guildId, channel, msg, [i.user.id])).catch(() => null);
      if (!posted) { uncount(i.guildId, i.user.id, now); return i.editReply({ content: 'I couldn’t post your report in the staff channel (it may be gone, or I can’t write there). Please tell an admin or message a moderator.', _type: 'error', allowedMentions: { parse: [] } }); }
      seen.set(key, { channelId: channel.id, staffMessageId: posted.id, reporters: new Set([i.user.id]), at: now });
    }
  } else {
    const posted = await channel.send(staffPost(i.guildId, channel, msg, [i.user.id])).catch(() => null);
    if (!posted) return failed();
    mine.channelId = channel.id;
    mine.staffMessageId = posted.id;
    mine.done(posted.id);
    delete mine.ready;
    // a member who reported the same message while this post was on its way is added to it
    if (mine.reporters.size > 1) await posted.edit(staffPost(i.guildId, channel, msg, [...mine.reporters])).catch(() => {});
  }
  return i.editReply({ content: '✅ Thanks, staff got your report. Only staff can see that it came from you.', _type: 'success', allowedMentions: { parse: [] } });
}

timers.every('message reports: forget old', () => {
  const now = Date.now();
  for (const [k, list] of sent) if (!list.some((t) => now - t < LIMIT.windowMs)) sent.delete(k);
  for (const [k, v] of seen) if (now - v.at > LIMIT.sameMs) seen.delete(k);
}, 3600e3).unref();

module.exports = { COMMAND, LIMIT, NOT_SET, run, staffPost, textOf, textProblem, allowance, _sent: sent, _seen: seen };
