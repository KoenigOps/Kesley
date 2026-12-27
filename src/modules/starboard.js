/**
 * Starboard (Dyno style): messages with enough star reactions are reposted in a "best of" channel.
 * Custom thresholds per channel, and secret starboards: extra starboard channels that follow
 * certain channels (with their own emoji).
 */
const { db, getSettings, setModuleSettings } = require('../db');
const { embed, getTextChannel, parseEmoji } = require('../util');

if (!db.prepare('PRAGMA table_info(starboard)').all().some((c) => c.name === 'board_channel')) db.exec('ALTER TABLE starboard ADD COLUMN board_channel TEXT');

const STAR_COLOR = 0xffac33;
const SNOWFLAKE = /^\d{17,20}$/;
const parseColor = (hex, fallback) => (/^#?[0-9a-f]{6}$/i.test(String(hex || '').trim()) ? parseInt(String(hex).trim().replace('#', ''), 16) : fallback);
const userError = (text) => Object.assign(new Error(text), { expose: true });

/** Does this reaction match an emoji setting? Works for unicode and custom emoji. */
function matches(reaction, configured) {
  const e = reaction.emoji;
  return configured === e.name || configured === e.toString() || Boolean(e.id && configured.includes(e.id));
}

/** Which starboard (channel + emoji) watches this channel? A secret starboard wins over the main one. */
function boardFor(s, channelId, parentId) {
  const secret = (s.boards || []).find((b) => b.follows?.includes(channelId) || (parentId && b.follows?.includes(parentId)));
  if (secret) return { channel: secret.channel, emoji: secret.emoji || s.emoji, chosen: true }; // an admin named this channel for it
  if (!s.channel || s.ignoredChannels.includes(channelId) || (parentId && s.ignoredChannels.includes(parentId))) return null;
  return { channel: s.channel, emoji: s.emoji };
}

const thresholdFor = (s, channelId, parentId) => (s.thresholds || []).find((t) => t.channel === channelId || (parentId && t.channel === parentId))?.stars || s.threshold;

async function countStars(reaction, message, s) {
  const users = await reaction.users.fetch().catch(() => null);
  if (!users) return reaction.count ?? 0;
  const ignored = s.ignoredRoles || [];
  const counts = (u) => {
    if (u.bot) return false;
    if (!s.selfStar && u.id === message.author.id) return false;
    if (ignored.length && message.guild.members.cache.get(u.id)?.roles.cache.some((r) => ignored.includes(r.id))) return false;
    return true;
  };
  const counted = users.filter(counts).size;
  // Discord gives one page of 100 people, so a message with 140 stars showed "100". Above 100 the count is Discord's own
  // total minus what doesn't count: the bots and ignored-role members of that first page, and the author's own star when
  // self-stars don't count (looked up by ID: the list is sorted by user ID).
  const total = reaction.count ?? 0;
  if (users.size < 100 || total <= users.size) return counted;
  let self = 0;
  if (!s.selfStar && !users.has(message.author.id)) {
    const after = String(BigInt(message.author.id) - 1n);
    const hit = await reaction.users.fetch({ limit: 1, after }).catch(() => null);
    if (hit?.has(message.author.id)) self = 1;
  }
  return Math.max(counted, total - (users.size - counted) - self);
}

async function handle(reaction) {
  if (reaction.partial) await reaction.fetch().catch(() => null);
  const message = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
  if (!message?.guild) return;
  const s = getSettings(message.guild.id).starboard;
  const parentId = message.channel?.isThread?.() ? message.channel.parentId : null;
  const categoryId = (parentId ? message.channel.parent : message.channel)?.parentId || null; // a category on the ignored list counts for all in it
  if (categoryId && s.ignoredChannels.includes(categoryId) && !(s.boards || []).some((b) => b.follows?.includes(message.channelId))) return;
  const board = boardFor(s, message.channelId, parentId);
  if (!board || !matches(reaction, board.emoji)) return;
  if (message.channelId === board.channel || (s.boards || []).some((b) => b.channel === message.channelId)) return;
  const nsfw = message.channel?.nsfw || message.channel?.parent?.nsfw;
  if (nsfw && !s.allowNsfw) return;
  const authorMember = message.member || message.guild.members.cache.get(message.author.id);
  if ((s.ignoredRoles || []).some((r) => authorMember?.roles.cache.has(r))) return;

  const count = await countStars(reaction, message, s);
  const threshold = thresholdFor(s, message.channelId, parentId);
  const channel = await getTextChannel(message.guild, board.channel);
  if (!channel) return;
  const existing = db.prepare('SELECT * FROM starboard WHERE message_id = ?').get(message.id);
  const header = `${board.emoji} **${count}** | ${message.channel}`;

  if (existing) {
    const starCh = existing.board_channel ? message.guild.channels.cache.get(existing.board_channel) || channel : channel;
    const starMsg = await starCh.messages.fetch(existing.star_message_id).catch(() => null);
    if (!starMsg) return db.prepare('DELETE FROM starboard WHERE message_id = ?').run(message.id);
    if (count < threshold && s.removeBelow !== false) {
      await starMsg.delete().catch(() => {});
      return db.prepare('DELETE FROM starboard WHERE message_id = ?').run(message.id);
    }
    const rest = s.style === 'text' ? starMsg.content.split('\n').slice(1).join('\n') : '';
    return starMsg.edit({ content: rest ? `${header}\n${rest}` : header }).catch(() => {});
  }
  if (count < threshold) return;
  // Never from a channel that some of the starboard's readers can't open: a staff channel, a ticket
  if (!board.chosen && !require('../audience').sameOrFewer(message.guild, message.channel, channel)) return;
  // no word file: nothing is reposted. With one: not a message with a word the bot never repeats (this server's list). A post
  // that is there already stays, and its number of stars still changes.
  const slurs = require('../slurs');
  if (!slurs.ready() || slurs.hasSlur(message.content, message.guild.id)) return;

  const image = s.style === 'text'
    ? message.attachments.find((a) => a.contentType?.startsWith('image/'))
    : message.attachments.find((a) => a.contentType?.startsWith('image/')) || message.embeds.find((x) => x.image)?.image;
  const starMsg = await channel.send(postOf(s, header, {
    name: message.member?.displayName || message.author.username, avatar: message.author.displayAvatarURL(), content: message.content,
    url: message.url, image: image?.url || null, at: message.createdTimestamp,
  })).catch(() => null);
  if (!starMsg) return;
  db.prepare('INSERT OR REPLACE INTO starboard (message_id, guild_id, star_message_id, board_channel) VALUES (?, ?, ?, ?)').run(message.id, message.guild.id, starMsg.id, channel.id);
  if (s.reactToPost) {
    const em = parseEmoji(board.emoji);
    if (em) await starMsg.react(typeof em === 'string' ? em : em.id).catch(() => {});
  }
}

/**
 * The starboard post (one function, so the website's preview, public/preview.js KINDS.starboard, draws exactly this; a
 * test compares the two). header: "⭐ **3** | #channel"; m: { name, avatar, content, url, image, at }.
 */
function postOf(s, header, m) {
  if (s.style === 'text') {
    const quote = (m.content || '').split('\n').map((l) => `> ${l}`).join('\n').slice(0, 1700);
    return { content: `${header}\n**${m.name}:**\n${quote}${m.image ? `\n${m.image}` : ''}\n${m.url}`, allowedMentions: { parse: [] } };
  }
  const e = embed(parseColor(s.embedColor, STAR_COLOR))
    .setAuthor({ name: m.name, iconURL: m.avatar || undefined })
    .setDescription(m.content?.slice(0, 4000) || null)
    .addFields({ name: 'Original', value: `[Jump to message](${m.url})` })
    .setTimestamp(m.at);
  if (m.image) e.setImage(m.image);
  return { content: header, embeds: [e], allowedMentions: { parse: [] } };
}

// Run one update per message at a time so fast reactions can't double-post.
const queues = new Map();
function queued(reaction) {
  const id = reaction.message.id;
  const next = (queues.get(id) || Promise.resolve()).then(() => handle(reaction)).catch((e) => console.error('Starboard error', e));
  queues.set(id, next);
  next.finally(() => { if (queues.get(id) === next) queues.delete(id); });
  return next;
}

module.exports = {
  name: 'starboard',
  commands: [],
  events: {
    messageReactionAdd: queued,
    messageReactionRemove: queued,
  },
  dashboard: {
    info(guild) {
      const s = getSettings(guild.id).starboard;
      const name = (id) => `#${guild.channels.cache.get(id)?.name || 'deleted channel'}`;
      return { boardList: (s.boards || []).map((b, n) => ({ n, text: `${name(b.channel)} ← ${b.follows.map(name).join(', ')} · ${b.emoji || s.emoji}` })) };
    },
    actions: {
      async addBoard(guild, user, body) {
        const s = getSettings(guild.id).starboard;
        const channel = SNOWFLAKE.test(String(body.sb_channel)) ? String(body.sb_channel) : null;
        const follows = [].concat(body.sb_follows || []).map(String).filter((x) => SNOWFLAKE.test(x) && x !== channel).slice(0, 25);
        if (!channel) throw userError('Pick the starboard channel.');
        if (!follows.length) throw userError('Tick at least one channel to follow.');
        const boards = [...(s.boards || []), { channel, follows, emoji: String(body.sb_emoji || '').trim().slice(0, 64) || s.emoji }].slice(0, 10);
        setModuleSettings(guild.id, 'starboard', { boards });
        return 'Secret starboard added.';
      },
      async removeBoard(guild, user, body) {
        const boards = [...(getSettings(guild.id).starboard.boards || [])];
        const idx = Number(body.sb_remove);
        if (!(idx >= 0 && idx < boards.length)) throw userError('That starboard doesn’t exist anymore.');
        boards.splice(idx, 1);
        setModuleSettings(guild.id, 'starboard', { boards });
        return 'Secret starboard removed.';
      },
    },
  },
  _internal: { boardFor, thresholdFor, matches, countStars, postOf }, // postOf (the website's preview draws the same)
};
