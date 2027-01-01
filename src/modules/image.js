/**
 * /image (more): small picture tools. The heavy work is in src/imagetools.js (limits, one job at a time, 20 second
 * stop).
 *
 * The picture: an attached file, a picture link, a member's avatar, the picture picked with "Use this image", or your
 * own avatar, in that order. Also: meme, motivate, distort, mirror, rotate, tile, flag; effects bounce, rainbow and
 * globe; filters jpeg and hue; speed "once". Ideas from esmBot and assyst; no code copied.
 * The assyst2 speech bubble, caption fonts and styles (bottom bar, Snapchat bar, whisper), uncaption, a format choice
 * (keep or GIF) on every tool, /image convert (GIF or PNG; /image gif still works and says it moved), trim and frame
 * rate on speed, crop on resize, and "Use in /image" under the server icon. The speech bubble and uncaption are ported
 * from Flux / assyst2 and esmBot (both MIT); notices in THIRD_PARTY.md.
 * Nine more filters, six more distortions (magik too, still and GIF), four more moving effects (shine, slide, fade and
 * pat-pat with the hand GIF in assets/), an avatar option on every tool that can use a member's avatar (user = global,
 * the default, or server), and a "working on it" note when a job has to wait its turn.
 */
const {
  SlashCommandBuilder, MessageFlags, AttachmentBuilder, ContextMenuCommandBuilder, ApplicationCommandType,
  ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { perServer } = require('../servermem'); // so the bot can forget one server
const { gateCommand, isPrivate } = require('../permissions');
const T = require('../imagetools');
const PJ = require('../picturejobs');
const prefs = require('../prefs');
const { getSettings } = require('../db');
const achievements = require('../achievements');
const quote = require('../quote'); // Make it a quote

const settingsOf = (guildId) => getSettings(guildId).image || {};
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
const EXT = /^image\/(png|jpe?g|gif|webp)$/i;

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const choices = (list, names = {}) => list.map((v) => ({ name: names[v] || cap(v), value: v }));
const { IMAGE_GIF_MOVED } = require('../merged');
const CAPTION_STYLE_CHOICES = [{ name: 'Caption bar (default)', value: 'bar' }, { name: 'Snapchat bar', value: 'snapchat' }, { name: 'Whisper (small, faded)', value: 'whisper' }];
const NOT_INSTALLED = 'The picture tools aren’t installed on this server yet. The bot owner needs to run the update again.';

/** Does the text contain a word the Auto-moderation module blocks? Returns the word or null. */
function badWord(guildId, ...texts) {
  const words = getSettings(guildId).automod?.badWords || [];
  const lower = texts.filter(Boolean).join('\n').toLowerCase();
  if (!lower) return null;
  return words.find((w) => w && new RegExp(`(^|\\W)${String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|\\W)`, 'i').test(lower)) || null;
}

/** Text options, checked against the blocked words. Returns { texts: {name: text} } or { error }. */
function cleanTexts(i, ...names) {
  const texts = {};
  // textdraw.safe() also takes out direction overrides and other invisible characters (as on every picture)
  for (const n of names) texts[n] = require('../textdraw').safe(i.options.getString(n) || '', { oneLine: false, max: 2000 });
  const slurs = require('../slurs');
  const typed = Object.values(texts).filter((x) => String(x || '').trim());
  if (typed.length && !slurs.ready()) return { error: slurs.offText('Typed text on pictures') };
  // the words the bot never repeats count also when “Block bad words” is off for pictures
  if (typed.length && slurs.hasSlur(typed.join('\n'), i.guildId)) return { error: 'I can’t put that text on a picture because it has a word the bot never repeats.' };
  if (settingsOf(i.guildId).blockBadWords !== false) {
    // The same check as for other text the bot posts for a member: blocked words and the link guards (was: words only)
    const problem = require('./automod').textProblem(i.guildId, i.channel, ...Object.values(texts));
    if (problem) return { error: `I can’t put that text on a picture because it has ${require('./automod').problemWords(problem)}.` };
  }
  return { texts };
}
const cleanText = (i, name = 'text') => { const r = cleanTexts(i, name); return r.error ? r : { text: r.texts[name] }; };

const avatarUrl = (u) => u.displayAvatarURL({ extension: 'png', size: 512, forceStatic: true });
const animatedAvatarUrl = (u) => (u.avatar?.startsWith('a_') ? u.displayAvatarURL({ extension: 'gif', size: 256 }) : avatarUrl(u));

/**
 * Avatar toggle: an option on the command, not a saved setting. 'user' (the default) is the member's global avatar;
 * 'server' is the avatar they set for this server. A member without a server avatar (or who is not in the server) gets
 * the global one, with no error.
 */
const AVATARS = [{ name: 'User (global)', value: 'user' }, { name: 'Server', value: 'server' }];
const wantsServerAvatar = (i) => i.options.getString?.('avatar') === 'server';
function serverAvatarUrl(member, animated) {
  if (!member?.avatar || typeof member.avatarURL !== 'function') return null;
  return animated && String(member.avatar).startsWith('a_') ? member.avatarURL({ extension: 'gif', size: 256 }) : member.avatarURL({ extension: 'png', size: 512, forceStatic: true });
}
/** The avatar a tool uses for this user: the server avatar when asked for and there is one, else the global avatar. */
function avatarFor(i, user, member, { animated = true } = {}) {
  return (wantsServerAvatar(i) && serverAvatarUrl(member, animated)) || (animated ? animatedAvatarUrl(user) : avatarUrl(user));
}

const cleanName = (s, fallback = 'image') => String(s || '').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_').slice(0, 40) || fallback;

// ---------- picked pictures: right-click a message → Apps → Use this image ----------
const PICK_MS = 10 * 60e3;
const picked = perServer(new Map()); // "guildId:userId" -> { list: [{ url, name, still }], index, at }
const pickKey = (i) => `${i.guildId}:${i.user.id}`;
function getPick(i) {
  const p = picked.get(pickKey(i));
  if (p && Date.now() - p.at > PICK_MS) { picked.delete(pickKey(i)); return null; }
  return p || null;
}
function setPick(i, list) {
  for (const [k, v] of picked) if (Date.now() - v.at > PICK_MS) picked.delete(k);
  picked.set(pickKey(i), { list, index: 0, at: Date.now() });
}

/** Resolves real Discord embeds from Klipy, Tenor and Giphy to their moving .gif/.webp URL (with still fallback). */
function embedEntry(e) {
  const media = e.image || e.thumbnail;
  const rawThumb = media?.url || '';
  const proxyThumb = media?.proxyURL || media?.proxy_url || rawThumb;
  const pageUrl = e.url || '';
  const isGifv = (e.data?.type || e.type) === 'gifv' || Boolean(e.video);

  // Klipy: Discord embed.thumbnail.url is https://static.klipy.com/.../*.webp (already animated!)
  if (rawThumb && /^https:\/\/static\d*\.klipy\.com\/.*\.(webp|gif)(\?|$)/i.test(rawThumb)) {
    return { url: rawThumb, name: 'klipy', still: false, fallbackUrl: proxyThumb };
  }
  // Tenor: Discord embed.thumbnail.url is https://media*.tenor.com/.../*.gif (already animated!)
  if (rawThumb && /^https:\/\/media\d*\.tenor\.com\/.*\.(gif|webp)(\?|$)/i.test(rawThumb)) {
    return { url: rawThumb, name: 'tenor', still: false, fallbackUrl: proxyThumb };
  }
  // Giphy: Discord embed.thumbnail.url is https://i.giphy.com/media/<id>/giphy_s.gif (still); /giphy.gif is animated
  if (rawThumb && /^https:\/\/(?:i|media\d*)\.giphy\.com\/media\/[^/]+\/giphy_s\.gif(\?|$)/i.test(rawThumb)) {
    const animatedUrl = rawThumb.replace(/\/giphy_s\.gif(\?|$)/i, '/giphy.gif$1');
    return { url: animatedUrl, name: 'giphy', still: false, fallbackUrl: proxyThumb, pageUrl };
  }
  // A GIF of X through FxEmbed: Discord's own copy stands still, the address itself moves
  if (rawThumb && require('../postpics').isGifFile(rawThumb)) {
    return { url: rawThumb, name: 'x', still: false, fallbackUrl: proxyThumb };
  }
  if (pageUrl) {
    try {
      const h = new URL(pageUrl).hostname.toLowerCase();
      if (T.GIF_PAGE_HOSTS?.has(h)) return { url: pageUrl, name: 'gif', still: false, fallbackUrl: proxyThumb || undefined };
    } catch { /* ignore */ }
  }
  if (proxyThumb) return { url: proxyThumb, name: 'image', still: isGifv };
  return null;
}

/**
 * The pictures of the new-layout parts of a message (media gallery, thumbnail, also inside a section or a container):
 * some bots and embed helpers post that way, and a link preview can hold such parts too.
 */
function partPictures(parts, out = [], depth = 0) {
  if (depth > 4) return out;
  for (const part of Array.isArray(parts) ? parts : []) {
    const p = typeof part?.toJSON === 'function' ? part.toJSON() : part?.data || part;
    if (!p || typeof p !== 'object') continue;
    for (const item of [...(p.type === 12 ? p.items || [] : []), ...(p.type === 11 ? [p] : []), ...(p.accessory?.type === 11 ? [p.accessory] : [])]) {
      const m = item?.media;
      const url = m?.proxy_url || m?.proxyURL || m?.url;
      if (!/^https:[/][/]/i.test(url || '')) continue;
      const ct = m.content_type || m.contentType || '';
      if (EXT.test(ct) || /\.(png|jpe?g|gif|webp)(\?|$)/i.test(m.url || '')) out.push({ url, name: 'image', still: false });
    }
    if (p.components) partPictures(p.components, out, depth + 1);
  }
  return out;
}

/** Pictures in a message: uploaded files first, then link previews (through Discord's own picture proxy) and new-layout parts. */
function picturesIn(msg) {
  const out = [];
  const add = (item) => { if (item && !out.some((o) => o.url === item.url)) out.push(item); };
  for (const a of msg?.attachments?.values?.() || []) {
    if (EXT.test(a.contentType || '') || /\.(png|jpe?g|gif|webp)$/i.test(a.name || '')) out.push({ url: a.url, name: cleanName(a.name) });
  }
  for (const e of msg?.embeds || []) {
    add(embedEntry(e));
    for (const x of partPictures(e.data?.components || e.components)) add(x);
  }
  for (const x of partPictures(msg?.components)) add(x);
  // A forwarded message: its pictures are in the copy Discord sends along
  if (!out.length) for (const snap of msg?.messageSnapshots?.values?.() || []) for (const x of picturesIn(snap)) add(x);
  // Also pick bare allowlisted GIF links in message text when no embed was attached yet
  if (!out.length && typeof msg?.content === 'string') {
    for (const m of msg.content.matchAll(/https:\/\/[^\s<>]+/gi)) {
      try {
        const u = new URL(m[0]);
        if (T.GIF_PAGE_HOSTS?.has(u.hostname.toLowerCase())) {
          out.push({ url: u.href, name: 'gif', still: false });
          break;
        }
      } catch { /* ignore */ }
    }
  }
  return out.slice(0, 10);
}

/**
 * The same, with the pictures of the X and Bluesky posts in it (src/postpics.js): every picture of the post by itself,
 * and its GIF moving. They take the place of that post's preview; when the post can't be read, the preview counts.
 */
async function picturesWithPosts(msg, posts) {
  const P = require('../postpics');
  // a forwarded message has nothing of its own: its text, files and previews are in the copy
  const copy = msg.messageSnapshots?.first?.() || [...(msg.messageSnapshots?.values?.() || [])][0];
  if (copy && !msg.attachments?.size && !msg.embeds?.length) return picturesWithPosts({ attachments: copy.attachments, components: copy.components, embeds: copy.embeds, content: copy.content }, posts);
  const got = [];
  const done = new Set();
  for (const p of posts) {
    try { got.push(...await P.picturesOf(p)); done.add(p.api); } catch { /* its preview is used */ }
  }
  if (!got.length) return picturesIn(msg);
  const rest = picturesIn({
    attachments: msg.attachments, components: msg.components, embeds: (msg.embeds || []).filter((e) => !done.has(P.postAt(e?.url)?.api)), messageSnapshots: msg.messageSnapshots,
  });
  const files = msg.attachments?.size || 0;
  return [...rest.slice(0, files), ...got, ...rest.slice(files)].slice(0, 10);
}

/** Where the picture comes from: the attachment, a link, the member's avatar, the picked picture, or yours. */
function pictureOf(i, name = 'image') {
  if (i._picture) return i._picture;
  const a = i.options.getAttachment(name);
  if (a) {
    if (EXT.test(a.contentType || '')) {
      if (a.size > T.LIMITS.maxBytes) {
        achievements.unlock(i, 'chonky');
        return { error: `That picture is too big (the limit is ${Math.round(T.LIMITS.maxBytes / 1048576)} MB).` };
      }
      return { url: a.url, name: cleanName(a.name) };
    }
    return { error: 'Use a PNG, JPG, GIF or WebP picture.' };
  }
  const link = String(i.options.getString?.('link') || '').trim();
  if (link) {
    let u;
    try { u = new URL(link); } catch { return { error: 'That isn’t a web address. Paste a picture link that starts with https://' }; }
    if (u.protocol !== 'https:') return { error: 'Picture links must start with https://' };
    let last = u.pathname.split('/').pop();
    try { last = decodeURIComponent(last); } catch { /* keep it as it is */ }
    // A post on X or Bluesky (also through an embed helper): its picture comes from src/postpics.js
    return { url: u.href, name: cleanName(last), post: require('../postpics').postAt(u.href) };
  }
  const member = i.options.getUser?.('member');
  const pick = !member && getPick(i);
  if (pick) {
    const p = pick.list[pick.index] || pick.list[0];
    return {
      url: p.url, name: p.name, fallbackUrl: p.fallbackUrl, pageUrl: p.pageUrl, more: p.more, why: p.why, still: p.still, fromPick: true, note: `-# Used the picture you picked with **Use this image**.`,
    };
  }
  const user = member || i.user;
  const nm = (user.username || 'avatar').replace(/[^\w-]+/g, '_').slice(0, 30) || 'avatar';
  // The avatar option picks the global avatar (default) or the server avatar
  const guildMember = member ? i.options.getMember?.('member') : i.member;
  return { url: avatarFor(i, user, guildMember), name: nm };
}

async function send(i, out, name, note) {
  const file = new AttachmentBuilder(out.buf, { name: `${name}.${out.ext}` });
  const extra = out.shrunk ? '\n-# It was shrunk a bit so it fits in Discord.' : '';
  // A job that waited showed a "working on it" note; an empty text takes that note away again
  return i.editReply({
    content: `${note || ''}${extra}`.trim() || (i._imageWaited ? '' : undefined), files: [file], plain: true, allowedMentions: { parse: [] },
  });
}

/**
 * Picture jobs run one at a time (src/imagetools.js runJob). A job that has to wait says so in its reply, so the member
 * knows it was not lost: "⏳ Working on it: 2 pictures are ahead of yours." The picture replaces the note.
 */
const waitText = (ahead) => `⏳ Working on it: ${ahead === 1 ? 'one picture is' : `${ahead} pictures are`} ahead of yours.`;
const waitNote = (i) => (ahead) => {
  i._imageWaited = true;
  return i.editReply({ content: waitText(ahead), plain: true, allowedMentions: { parse: [] } });
};

/** The format option: 'gif' when the member asked for a GIF, else null (keep what the tool makes). */
const askedFormat = (i) => (i.options.getString?.('format') === 'gif' ? 'gif' : null);

/** Downloads the picture a tool works on, with its second choices. { buf, fellBack, tip } (two lines for under the result, or ''). */
async function grab({ url, more, fallbackUrl, why, still, post, pageUrl }) {
  let fellBackStill = ''; let tip = null;
  const download = async () => {
    let from = { url, more, fallbackUrl, why, still };
    if (post) { // a post link: ask which pictures it has
      from = await require('../postpics').pictureOf(post);
      tip = from.tip;
    }
    if (from.still && from.why) fellBackStill = from.why;
    try {
      return await T.fetchAnyImage(from.url);
    } catch (err) {
      let tooBig = /too big/.test(err?.message || '');
      // The same picture in another file (a smaller one, or a GIF as moving WebP)
      for (const other of from.more || []) { try { return await T.fetchAnyImage(other); } catch (e) { tooBig = tooBig && /too big/.test(e?.message || ''); } }
      if (pageUrl && pageUrl !== url && !tooBig) {
        try { return await T.fetchAnyImage(pageUrl); } catch { /* fall through to still fallback */ }
      }
      if (from.fallbackUrl && from.fallbackUrl !== from.url) {
        fellBackStill = tooBig ? '-# The moving GIF is too big (the limit is 8 MB), so I used a still picture of it.' : from.why || '-# I couldn’t get the moving GIF from that website, so I used a still picture of it.';
        return T.fetchAnyImage(from.fallbackUrl);
      }
      throw err;
    }
  };
  const buf = await download();
  return { buf, fellBack: fellBackStill, tip };
}

/** A private answer about a picture (its info, the QR code in it). work(buf, job) gives the text. */
async function tell(i, pic, work) {
  if (!T.available()) return i.reply(eph(NOT_INSTALLED, 'warning'));
  if (i._first || (!i.deferred && !i.replied)) await i.deferReply({ flags: MessageFlags.Ephemeral }); // _first (src/ack.js): “thinking…” came first, and this says who may see what replaces it
  const say = (content) => i.editReply({ content, plain: true, allowedMentions: { parse: [] } });
  try {
    const { buf } = await grab(pic);
    return await say(await T.runJob((job) => work(buf, job), { onWait: (ahead) => say(waitText(ahead)) }));
  } catch (err) {
    if (!err?.expose) throw err;
    return say(`⚠️ ${err.message}`);
  }
}

/**
 * Runs one job: download → decode → work → encode → send. Friendly messages for every limit.
 * format 'gif' from the member's format option wins over the tool's own; range = the trim of /image speed (only those
 * frames are decoded); note may be a function of the result (for notes that depend on what happened).
 */
async function run(i, {
  url, name, format, note, op, args, maxFrames, fromPick, range, texts, fallbackUrl, pageUrl, more, why, still, post, local,
}) {
  const s = settingsOf(i.guildId);
  if (!T.available()) return i.reply(eph(NOT_INSTALLED, 'warning'));
  if (!i.deferred && !i.replied) await i.deferReply();
  const fmt = askedFormat(i) || format;
  let fellBackStill = '';
  let tip = null; // a post with more pictures
  try {
    // Download first, then wait for a turn (a slow link no longer holds the queue for everyone)
    T.queueRoom();
    const got = await grab({ url, more, fallbackUrl, why, still, post, pageUrl });
    tip = got.tip; fellBackStill = got.fellBack;
    let buf = got.buf;
    if (texts) await require('../textdraw').load(texts); // custom emoji in the text, before the job's turn
    const spec = {
      op,
      args: args || {},
      decode: {
        maxFrames: s.allowGifs === false ? 1 : (maxFrames || T.LIMITS.maxFrames),
        range: s.allowGifs === false ? null : (range || null),
      },
      format: fmt || null,
    };
    const out = await T.runJob((job) => {
      const imgs = [buf];
      buf = null; // decoded: the download is not needed any more
      return local ? local(imgs[0], job) : PJ.perform(spec, { images: imgs }, job); // local: no picture comes out (the zip of frames)
    }, { onWait: waitNote(i) });
    const baseNote = typeof note === 'function' ? note(out.facts) : note;
    const finalNote = [baseNote, fellBackStill, tip].filter(Boolean).join('\n') || undefined;
    const sent = await send(i, out, name, finalNote);
    if (fromPick) picked.delete(pickKey(i)); // the next /image command uses your avatar again
    return sent;
  } catch (err) {
    if (!err?.expose) throw err;
    if (/too big|far too large/i.test(err.message)) achievements.unlock(i, 'chonky');
    await i.deleteReply().catch(() => {});
    return i.followUp(eph(err.message, 'warning'));
  }
}

/** Where the theme maker is (src/thememaker.js): the button in /preferences. */
const MAKE_HINT = '`/preferences` → **🎨 Make a theme**';

// ---------- flags ----------
/** Flags this server allows. */
function allowedFlags(guildId) {
  const s = settingsOf(guildId);
  const off = new Set((s.disabledFlags || []).map((f) => String(f).toLowerCase().trim()));
  return T.flagList().filter((f) => {
    if (f.kind === 'pride' && s.prideFlags === false) return false;
    if (f.kind === 'country' && s.countryFlags === false) return false;
    const [, code] = f.id.split(':');
    return !off.has(code) && !off.has(f.name.toLowerCase()) && !off.has(f.name.toLowerCase().replace(/ flag$/, ''));
  });
}
function flagChoices(guildId, typed) {
  const q = String(typed || '').toLowerCase().trim();
  const list = allowedFlags(guildId);
  const hits = q
    ? list.filter((f) => f.name.toLowerCase().includes(q) || f.id.split(':')[1] === q)
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
    : list.filter((f) => f.kind === 'pride').concat(list.filter((f) => f.kind === 'country'));
  return hits.slice(0, 25).map((f) => ({ name: f.name.slice(0, 100), value: f.id }));
}
/** Accepts an id from the list, or a typed name / code. */
function findFlag(guildId, typed) {
  const q = String(typed || '').toLowerCase().trim();
  const list = allowedFlags(guildId);
  return list.find((f) => f.id === q) || list.find((f) => f.id.split(':')[1] === q)
    || list.find((f) => f.name.toLowerCase() === q || f.name.toLowerCase() === `${q} flag`) || null;
}

// ---------- the command ----------
/**
 * The texts of the picture options are shorter, because Discord allows 8000 characters for all names, descriptions and
 * choices of one command together, and /image would have passed that (a test checks it).
 * A format choice on every tool: keep the file type the tool makes (the default), or a GIF. A still picture then
 * becomes a one-frame GIF; movement only comes from the tool itself (effect, speed).
 */
const FORMATS = [{ name: 'Keep', value: 'keep' }, { name: 'GIF', value: 'gif' }];
const withFormat = (sc) => sc.addStringOption((o) => o.setName('format').setDescription('Keep it or make a GIF').addChoices(...FORMATS));
/**
 * The picture options go last on every tool: format, then image, link, member and avatar (all optional).
 * avatar = which avatar to use when the tool uses one (user = global, the default; or server). The texts are short on
 * purpose: every tool carries them and Discord allows 8000 characters for the whole command.
 */
const withAvatar = (sc) => sc.addStringOption((o) => o.setName('avatar').setDescription('Global (default) or server').addChoices(...AVATARS));
const source = (sc, what = 'The picture. Empty = an avatar', { format = true } = {}) => withAvatar((format ? withFormat(sc) : sc)
  .addAttachmentOption((o) => o.setName('image').setDescription(what))
  .addStringOption((o) => o.setName('link').setDescription('Or a link').setMaxLength(500))
  .addUserOption((o) => o.setName('member').setDescription('Or an avatar')));

/** The names shown for effects (autocomplete + picker). */
const EFFECT_NAMES = {
  random: 'Surprise me (random)', ghost: 'Ghost trail (GIFs)',
  globe: 'Globe (turning ball)', fade: 'Fade in', patpat: 'Pat-pat',
  bonk: 'Bonk', thonk: 'Thonk', thinking: 'Thinking', thinking_nobrows: 'Thinking, no brows',
  triggered: 'Triggered', jail: 'Jail', yeet: 'Yeet', hop: 'Hop', hop_short: 'Hop (short)',
};
const effectList = () => choices(['random', ...T.EFFECTS], EFFECT_NAMES); // random is picked here, not by the picture engine
function effectChoices(typed) {
  const q = String(typed || '').toLowerCase().trim();
  const list = effectList();
  const hits = q
    ? list.filter((e) => e.name.toLowerCase().includes(q) || e.value.includes(q))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q) && !a.value.startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q) && !b.value.startsWith(q)))
    : list;
  return hits.slice(0, 25);
}
function findEffect(typed) {
  const q = String(typed || '').toLowerCase().trim();
  if (!q) return null;
  const norm = q.replace(/[^a-z0-9]+/g, '');
  const list = effectList();
  const hit = list.find((e) => e.value === q || e.name.toLowerCase() === q)
    || list.find((e) => e.value.replace(/[^a-z0-9]+/g, '') === norm || e.name.toLowerCase().replace(/[^a-z0-9]+/g, '') === norm);
  return hit ? hit.value : null;
}
const FILTER_ORDER = ['deepfry', 'jpeg', 'hue', 'grayscale', 'sepia', 'invert', 'blur', 'pixelate', ...T.FX.FILTERS, 'gradmap']; // gradient map
const FILTER_NAMES = {
  deepfry: 'Deep fry', jpeg: 'More JPEG', hue: 'Change colours (hue)', grayscale: 'Black and white',
  gameboy: 'Game Boy', dither: 'Dither (retro dots)', halfinvert: 'Half invert', crt: 'Old TV', cctv: 'Security camera',
  gradmap: 'Gradient map', // with the theme option
};
const DISTORT_NAMES = { bulge: 'Bulge (fisheye)', stretch: 'Stretch (to a square)', squish: 'Squish (moving)', zoomblur: 'Zoom blur', radialblur: 'Radial blur' };

const data = new SlashCommandBuilder().setName('image').setDescription('Picture tools: captions, memes, flags, filters, GIFs, emoji and more')
  .setDMPermission(false)
  .addSubcommand((sc) => source(sc.setName('caption').setDescription('Caption a picture or GIF: a bar above or under it, a Snapchat bar or a whisper')
    .addStringOption((o) => o.setName('text').setDescription('The caption').setRequired(true).setMaxLength(200))
    .addStringOption((o) => o.setName('font').setDescription('The font (default: Montserrat bold)').addChoices(...Object.entries(T.CAPTION_FONTS).map(([value, f]) => ({ name: f.label, value }))))
    .addStringOption((o) => o.setName('style').setDescription('How it looks (default: a caption bar)').addChoices(...CAPTION_STYLE_CHOICES))
    .addBooleanOption((o) => o.setName('bottom').setDescription('Caption bar under the picture (caption bar only)'))
    .addBooleanOption((o) => o.setName('dark').setDescription('Dark caption bar (caption bar only)'))))
  .addSubcommand((sc) => source(sc.setName('meme').setDescription('Big white meme text at the top and/or bottom')
    .addStringOption((o) => o.setName('top').setDescription('Text at the top').setMaxLength(120))
    .addStringOption((o) => o.setName('bottom').setDescription('Text at the bottom').setMaxLength(120))))
  .addSubcommand((sc) => source(sc.setName('motivate').setDescription('A motivational poster: black frame with a title')
    .addStringOption((o) => o.setName('title').setDescription('The big word(s)').setRequired(true).setMaxLength(60))
    .addStringOption((o) => o.setName('subtitle').setDescription('The smaller line').setMaxLength(140))))
  .addSubcommand((sc) => source(sc.setName('bubble').setDescription('Add a speech bubble across the top of a picture or GIF')
    .addStringOption((o) => o.setName('style').setDescription('See-through (default) or solid white').addChoices({ name: 'See-through (default)', value: 'cutout' }, { name: 'Solid white', value: 'white' }))
    .addStringOption((o) => o.setName('tail').setDescription('Move the tail (default: one big tail)').addChoices({ name: 'Left', value: 'left' }, { name: 'Middle', value: 'center' }, { name: 'Right', value: 'right' }))))
  .addSubcommand((sc) => source(sc.setName('flag').setDescription('Put a country or pride flag on a picture or avatar')
    .addStringOption((o) => o.setName('flag').setDescription('Which flag (start typing to search)').setRequired(true).setAutocomplete(true).setMaxLength(60))
    .addStringOption((o) => o.setName('style').setDescription('How (default: see-through over the picture)')
      .addChoices({ name: 'See-through over the picture', value: 'overlay' }, { name: 'Ring around a round picture', value: 'ring' }, { name: 'Small flag in the corner', value: 'corner' }, { name: 'Band along the bottom', value: 'stripe' }))
    .addIntegerOption((o) => o.setName('strength').setDescription('How strong the see-through flag is, 1–10 (default 5)').setMinValue(1).setMaxValue(10))))
  .addSubcommand((sc) => source(sc.setName('effect').setDescription('Spin, bounce, pat-pat, bonk, thonk, triggered, jail, yeet…')
    .addStringOption((o) => o.setName('effect').setDescription('Which effect (start typing to search)').setRequired(true).setAutocomplete(true).setMaxLength(40))
    .addIntegerOption((o) => o.setName('speed').setDescription('1 = slow, 5 = fast (default 2)').setMinValue(1).setMaxValue(5))))
  .addSubcommand((sc) => source(sc.setName('speed').setDescription('Change a GIF: speed, reverse, boomerang, play once, trim or frame rate')
    .addStringOption((o) => o.setName('mode').setDescription('What to do').setRequired(true)
      .addChoices(...choices(['faster', 'slower', 'reverse', 'boomerang', 'shuffle', 'once', 'keep'], { once: 'Play once (no loop)', shuffle: 'Shuffled frames (GIF)', keep: 'Same speed (only trim, loops or fps)' })))
    .addNumberOption((o) => o.setName('amount').setDescription('How much faster or slower (default 2 = twice)').setMinValue(1.25).setMaxValue(8))
    .addNumberOption((o) => o.setName('start').setDescription('Trim: start at this second (like 1.5)').setMinValue(0).setMaxValue(600))
    .addNumberOption((o) => o.setName('end').setDescription('Trim: stop at this second (like 4)').setMinValue(0.05).setMaxValue(600))
    .addIntegerOption((o) => o.setName('fps').setDescription(`Frames per second, 1–${T.MAX_FPS} (fewer = smaller file)`).setMinValue(1).setMaxValue(T.MAX_FPS))
    .addIntegerOption((o) => o.setName('loops').setDescription('GIF: play this many times').setMinValue(1).setMaxValue(100)), 'The GIF. Empty = an animated avatar'))
  .addSubcommand((sc) => source(sc.setName('filter').setDescription('Deep fry, blur, pixelate, Game Boy, neon, old TV, security camera…')
    .addStringOption((o) => o.setName('filter').setDescription('Which filter').setRequired(true)
      .addChoices(...choices(FILTER_ORDER, FILTER_NAMES)))
    .addIntegerOption((o) => o.setName('strength').setDescription('1 = a light touch, 10 = extreme (default 5)').setMinValue(1).setMaxValue(10))
    // The theme of the gradient map (type to search; empty = your personal theme, else Celadon)
    .addStringOption((o) => o.setName('theme').setDescription('Gradient map theme (default: yours)').setAutocomplete(true).setMaxLength(40))))
  .addSubcommand((sc) => source(sc.setName('distort').setDescription('Bend it: swirl, bulge, wave, glitch, magnify, magik, stretch, squish…')
    .addStringOption((o) => o.setName('type').setDescription('How').setRequired(true).addChoices(...choices(T.DISTORTS, DISTORT_NAMES)))
    .addIntegerOption((o) => o.setName('strength').setDescription('1 = a little, 10 = a lot (default 5)').setMinValue(1).setMaxValue(10))))
  .addSubcommand((sc) => source(sc.setName('mirror').setDescription('Flip it or mirror one half onto the other')
    .addStringOption((o) => o.setName('mode').setDescription('Which way').setRequired(true).addChoices(
      { name: 'Flip left ↔ right', value: 'flop' }, { name: 'Upside down', value: 'flip' },
      { name: 'Left half onto the right', value: 'haah' }, { name: 'Right half onto the left', value: 'waaw' },
      { name: 'Top half onto the bottom', value: 'woow' }, { name: 'Bottom half onto the top', value: 'hooh' },
    ))))
  .addSubcommand((sc) => source(sc.setName('rotate').setDescription('Turn a picture')
    .addIntegerOption((o) => o.setName('degrees').setDescription('90, 180, 270, or any angle (clockwise)').setRequired(true).setMinValue(-359).setMaxValue(359))))
  .addSubcommand((sc) => source(sc.setName('resize').setDescription('Resize, crop (square, 16:9, 4:3, free box) or cut into a circle')
    .addIntegerOption((o) => o.setName('size').setDescription('Longest side in pixels, 16–1024 (empty = keep)').setMinValue(16).setMaxValue(1024))
    .addStringOption((o) => o.setName('shape').setDescription('Keep the shape, or cut it out').addChoices({ name: 'Keep as is', value: 'none' }, { name: 'Circle', value: 'circle' }, { name: 'Rounded corners', value: 'rounded' }))
    .addStringOption((o) => o.setName('crop').setDescription('Crop first: a shape from the middle, or a free box').addChoices(
      { name: 'Square', value: 'square' }, { name: '16:9 (wide)', value: '16:9' }, { name: '4:3', value: '4:3' }, { name: 'Free box (left, top, width, height)', value: 'box' },
    ))
    .addIntegerOption((o) => o.setName('left').setDescription('Free box: left edge in % (default 0)').setMinValue(0).setMaxValue(99))
    .addIntegerOption((o) => o.setName('top').setDescription('Free box: top edge in % (default 0)').setMinValue(0).setMaxValue(99))
    .addIntegerOption((o) => o.setName('width').setDescription('Free box: width in % (default: to the edge)').setMinValue(1).setMaxValue(100))
    .addIntegerOption((o) => o.setName('height').setDescription('Free box: height in % (default: to the bottom)').setMinValue(1).setMaxValue(100))))
  .addSubcommand((sc) => source(sc.setName('tile').setDescription('Repeat a picture in a grid')
    .addIntegerOption((o) => o.setName('grid').setDescription('2 = 2×2 up to 5 = 5×5 (default 3)').setMinValue(2).setMaxValue(5))))
  .addSubcommand((sc) => source(sc.setName('convert').setDescription('Make a GIF, a PNG or a zip of all frames, or see its info')
    .addStringOption((o) => o.setName('format').setDescription('Into what').setRequired(true).addChoices({ name: 'GIF', value: 'gif' }, { name: 'PNG', value: 'png' }, { name: 'All frames (zip)', value: 'frames' }, { name: 'Only show its info', value: 'info' })), undefined, { format: false }))
  // The old name. Still works, says it moved (merged.IMAGE_GIF_MOVED)
  .addSubcommand((sc) => source(sc.setName('gif').setDescription(`Moved to ${IMAGE_GIF_MOVED.to}. This name goes away soon.`), undefined, { format: false }))
  .addSubcommand((sc) => source(sc.setName('uncaption').setDescription('Cut a white meme caption bar off the top of a picture or GIF')))
  .addSubcommand((sc) => source(sc.setName('emoji').setDescription('Make a picture ready to upload as a server emoji (128 × 128, under 256 KB)')
    .addStringOption((o) => o.setName('fit').setDescription('Keep the whole picture or fill the square').addChoices({ name: 'Keep the whole picture', value: 'contain' }, { name: 'Fill the square', value: 'crop' }))))
  .addSubcommand((sc) => withFormat(sc.setName('jumbo').setDescription('Show a custom emoji big')
    .addStringOption((o) => o.setName('emoji').setDescription('A custom emoji from any server you’re in').setRequired(true).setMaxLength(100))))
  .addSubcommand((sc) => source(sc.setName('banner').setDescription('Cut a picture to banner size, with optional text')
    .addStringOption((o) => o.setName('size').setDescription('Banner shape (default: server banner)').addChoices(...Object.entries(T.BANNERS).map(([value, b]) => ({ name: b.label, value }))))
    .addStringOption((o) => o.setName('text').setDescription('Text on the banner').setMaxLength(80))
    .addStringOption((o) => o.setName('focus').setDescription('Which part to keep (default: middle)').addChoices({ name: 'Top', value: 'top' }, { name: 'Middle', value: 'center' }, { name: 'Bottom', value: 'bottom' }))))
  // src/qr.js
  .addSubcommand((sc) => sc.setName('qr').setDescription('Make a QR code from text, or read one in a picture')
    .addStringOption((o) => o.setName('text').setDescription('Make one of this text or link').setMaxLength(500))
    .addAttachmentOption((o) => o.setName('image').setDescription('Read the one in this picture'))
    .addStringOption((o) => o.setName('link').setDescription('Or a link').setMaxLength(500)))
  .addSubcommand((sc) => sc.setName('together').setDescription('Two members side by side')
    .addUserOption((o) => o.setName('first').setDescription('The first member').setRequired(true))
    .addUserOption((o) => o.setName('second').setDescription('The second member (default: you)'))
    .addStringOption((o) => o.setName('style').setDescription('What goes between them (default: plus)').addChoices({ name: 'Plus', value: 'plus' }, { name: 'Versus', value: 'versus' }, { name: 'Heart (romantic)', value: 'heart' }))
    .addStringOption((o) => o.setName('text').setDescription('A line of text underneath').setMaxLength(60))
    .addStringOption((o) => o.setName('format').setDescription('Keep it or make a GIF').addChoices(...FORMATS))
    .addStringOption((o) => o.setName('avatar').setDescription('Global (default) or server').addChoices(...AVATARS)));

const sub = {
  async caption(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const t = cleanText(i); if (t.error) return i.reply(eph(t.error, 'warning'));
    const dark = Boolean(i.options.getBoolean('dark'));
    const bottom = Boolean(i.options.getBoolean('bottom'));
    const font = i.options.getString('font') || T.DEFAULT_CAPTION_FONT;
    const style = i.options.getString('style') || 'bar';
    return run(i, {
      ...pic, name: `${pic.name}_caption`, texts: [t.text], op: 'caption', args: {
        text: t.text, dark, bottom, font, style,
      },
    });
  },
  /** Cut a white caption bar off the top. When there is none, it says so and changes nothing. */
  async uncaption(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    return run(i, { ...pic, name: `${pic.name}_uncaptioned`, op: 'uncaption', args: {} });
  },
  async meme(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const t = cleanTexts(i, 'top', 'bottom'); if (t.error) return i.reply(eph(t.error, 'warning'));
    if (!t.texts.top && !t.texts.bottom) return i.reply(eph('Give me some text: top, bottom or both.', 'warning'));
    return run(i, {
      ...pic, name: `${pic.name}_meme`, texts: Object.values(t.texts), op: 'meme', args: { top: t.texts.top, bottom: t.texts.bottom },
    });
  },
  async motivate(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const t = cleanTexts(i, 'title', 'subtitle'); if (t.error) return i.reply(eph(t.error, 'warning'));
    return run(i, {
      ...pic, name: `${pic.name}_poster`, texts: Object.values(t.texts), op: 'motivate', args: { title: t.texts.title, subtitle: t.texts.subtitle },
    });
  },
  async bubble(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const style = i.options.getString('style') || 'cutout'; // see-through by default (the assyst2 style)
    const tail = i.options.getString('tail') || null; // empty = the one big tail of the assyst2 bubble
    return run(i, { ...pic, name: `${pic.name}_bubble`, op: 'bubble', args: { style, tail } });
  },
  async flag(i) {
    const f = findFlag(i.guildId, i.options.getString('flag', true));
    if (!f) return i.reply(eph('I don’t know that flag, or it’s switched off in this server. Start typing and pick one from the list.', 'warning'));
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const style = i.options.getString('style') || 'overlay';
    const opacity = i.options.getInteger('strength') || 5;
    return run(i, {
      ...pic, name: `${pic.name}_${f.id.split(':')[1]}`, op: 'flag', args: { flag: f.id, style, opacity },
    });
  },
  async effect(i) {
    const effect = findEffect(i.options.getString('effect', true));
    if (!effect) {
      return i.reply(eph(`I don’t know that effect. Pick one from the list: ${effectList().map((e) => e.name).join(', ')}.`, 'warning'));
    }
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    if (effect === 'random') return surprise(i, pic);
    const asked = i.options.getInteger('speed'); // pat-pat without a speed keeps the hand GIF's own timing
    const wantGif = askedFormat(i) === 'gif';
    const isStillDefault = T.FX.STILL_EFFECTS.has(effect);
    return run(i, {
      ...pic, name: `${pic.name}_${effect}`, format: isStillDefault ? undefined : 'gif',
      op: 'effect', args: { effect, speed: asked || 2, own: asked === null, animate: wantGif },
    });
  },
  async speed(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const mode = i.options.getString('mode', true);
    const amount = i.options.getNumber('amount') || 2;
    // Trim (start, end in seconds) and frame rate
    const start = i.options.getNumber('start');
    const end = i.options.getNumber('end');
    const fps = i.options.getInteger('fps');
    const loops = i.options.getInteger('loops');
    if (mode === 'once' && loops !== null) return i.reply(eph('**Play once** and **loops** don’t go together: pick another mode, like **Same speed**.', 'warning'));
    if (start !== null && end !== null && end <= start) return i.reply(eph('**end** has to be later than **start** (both in seconds).', 'warning'));
    if (mode === 'keep' && start === null && end === null && fps === null && loops === null) return i.reply(eph('**Same speed** leaves the speed alone, so give **start**, **end**, **fps** or **loops** too.', 'warning'));
    const range = start !== null || end !== null ? { startMs: Math.round((start || 0) * 1000), endMs: end === null ? null : Math.round(end * 1000) } : null;
    const notes = (res) => {
      const out = [];
      const tr = res?.trimmed;
      if (tr) out.push(`-# Trimmed: ${tr.count} of ${tr.of} frames${tr.cut ? ` (at most ${T.LIMITS.maxFrames}, so it stops a bit before **end**)` : ''}.`);
      if (res?.fps?.kept) out.push(`-# It already plays at about ${Math.max(1, Math.round(res.fps.had))} frames per second, so I kept every frame (a GIF can’t get frames it doesn’t have).`);
      return out.join('\n') || undefined;
    };
    return run(i, {
      ...pic, name: `${pic.name}_${mode === 'keep' ? 'trimmed' : mode}`, format: 'gif', range, note: notes,
      op: 'speed', args: { mode, amount, fps, ...(loops !== null ? { loops } : {}), ...(mode === 'shuffle' ? { seed: Date.now() % 4294967295 } : {}) },
    });
  },
  async filter(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const name = i.options.getString('filter', true);
    const strength = i.options.getInteger('strength') || 5;
    if (name === 'deepfry' && strength >= 10) achievements.unlock(i, 'extra_crispy');
    // The security camera's clock shows the time of the command, in the server's time zone (UTC without one)
    const now = Date.now();
    const timeZone = getSettings(i.guildId).timezones?.defaultTimezone || 'UTC';
    // The gradient map: the typed theme (only one from the registry), else the member's personal theme, else Celadon
    let theme = null;
    let lut = null;
    if (name === 'gradmap') {
      const themes = require('../themes');
      const typed = String(i.options.getString?.('theme') || '').trim();
      // Also your own themes and this server's (by id from the list, or by name); never another member's
      const CT = require('../customthemes');
      const mineCustom = CT.choicesFor(i.user.id, i.guildId);
      const all = [...themes.THEMES, ...mineCustom.own, ...mineCustom.server];
      const found = typed ? all.find((t) => t.slug === typed.toLowerCase() || t.name.toLowerCase() === typed.toLowerCase()) : null;
      if (typed && !found) return i.reply(eph(`“${typed.slice(0, 40)}” isn’t a theme. Start typing and pick one from the list${require('../profileapp').isPlace(i.guildId) ? '' : `, or make your own: ${MAKE_HINT}`}.`, 'warning'));
      theme = found ? found.slug : require('../siteprefs').cardTheme(i.user.id) || themes.DEFAULT;
      const lutBuf = themes.gradientMap(theme || themes.DEFAULT);
      lut = lutBuf ? lutBuf.toString('base64') : null;
    }
    // The theme picker of /image filter gets a hint line to the theme maker (an option can't hold a button)
    return run(i, {
      ...pic,
      name: `${pic.name}_${name}${theme ? `_${theme}` : ''}`,
      note: name === 'gradmap' ? [pic.note, `-# Make your own theme for the gradient map: ${MAKE_HINT}.`].filter(Boolean).join('\n') : pic.note,
      op: 'filter',
      args: { name, strength, now, timeZone, theme, lut, animate: askedFormat(i) === 'gif' },
    });
  },
  async distort(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const type = i.options.getString('type', true);
    const strength = i.options.getInteger('strength') || 5;
    // Squish always moves (a GIF); magik on a still picture with format:GIF gives the melting GIF (assyst2's
    // gif-magik); stretch on a picture that is square already says that nothing changed
    return run(i, {
      ...pic, name: `${pic.name}_${type}`, format: type === 'squish' ? 'gif' : undefined,
      note: (res) => [pic.note, res?.same ? '-# That picture is already square, so **Stretch** changed nothing. Try **Wide**.' : ''].filter(Boolean).join('\n') || undefined,
      op: 'distort', args: { type, strength, melt: type === 'magik' && askedFormat(i) === 'gif', animate: askedFormat(i) === 'gif' },
    });
  },
  async mirror(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const mode = i.options.getString('mode', true);
    return run(i, { ...pic, name: `${pic.name}_${mode}`, op: 'mirror', args: { mode } });
  },
  async rotate(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const degrees = i.options.getInteger('degrees', true);
    return run(i, { ...pic, name: `${pic.name}_rotated`, op: 'rotate', args: { degrees } });
  },
  async resize(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const size = i.options.getInteger('size'); // no longer required (a crop can keep the size)
    const shape = i.options.getString('shape') || 'none';
    const crop = i.options.getString('crop');
    const box = {
      left: i.options.getInteger('left'), top: i.options.getInteger('top'), width: i.options.getInteger('width'), height: i.options.getInteger('height'),
    };
    const boxGiven = Object.values(box).some((v) => v !== null);
    if (boxGiven && crop !== 'box') return i.reply(eph('**left**, **top**, **width** and **height** are for **crop: Free box**. Pick that crop, or leave them empty.', 'warning'));
    if (crop === 'box' && !boxGiven) return i.reply(eph('Give the box: **left**, **top**, **width** and/or **height**, in % of the picture (for example left 25, top 10, width 50, height 50).', 'warning'));
    if (!size && !crop && shape === 'none') return i.reply(eph('Give a **size**, a **crop** or a **shape**.', 'warning'));
    const label = crop ? `crop_${crop.replace(':', 'x')}` : size || shape;
    return run(i, {
      ...pic, name: `${pic.name}_${label}`, note: (res) => (res?.fitted ? '-# Made a bit smaller: a GIF with this many frames can’t be that big.' : undefined),
      op: 'resize', args: { size, shape, cut: crop ? { kind: crop, box } : null },
    });
  },
  async tile(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const grid = i.options.getInteger('grid') || 3;
    return run(i, { ...pic, name: `${pic.name}_tiled`, op: 'tile', args: { grid } });
  },
  /** GIF or PNG (a GIF becomes a PNG of its first frame; only that frame is read). Was /image gif. */
  async convert(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const raw = i.options.getString('format');
    if (raw === 'frames' || raw === 'info') { // src/pictureextras.js
      const X = require('../pictureextras');
      if (raw === 'info') return tell(i, pic, (buf) => X.info(buf));
      if (settingsOf(i.guildId).allowGifs === false) return i.reply(eph('This server has “Work on GIFs too” switched off.', 'warning'));
      return run(i, {
        ...pic, name: `${pic.name}_frames`, op: 'convert', local: (buf, job) => X.framesZip(buf, job),
        note: (f) => `${f.count} frames as PNG${f.of > f.count ? ` (the first ${f.count} of ${f.of})` : ''}.`,
      });
    }
    const format = raw === 'png' ? 'png' : 'gif';
    return run(i, {
      ...pic, name: pic.name, format, maxFrames: format === 'png' ? 1 : undefined, op: 'convert', args: {},
    });
  },
  /** The old name: works as /image convert format:GIF and says it moved (at most once an hour per member). */
  async gif(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const out = await run(i, { ...pic, name: pic.name, format: 'gif', op: 'convert', args: {} });
    await gifNote(i);
    return out;
  },
  async emoji(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const fit = i.options.getString('fit') || 'contain';
    const format = askedFormat(i);
    return run(i, {
      ...pic, name: `${pic.name}_emoji`, maxFrames: 40, note: 'Ready to upload: **Server Settings → Emoji → Upload Emoji**.',
      op: 'emoji', args: { fit, format },
    });
  },
  async jumbo(i) {
    const m = /<(a?):(\w{2,32}):(\d{15,25})>/.exec(i.options.getString('emoji', true));
    if (!m) return i.reply(eph('Give me a custom emoji (the kind from a server, like <:name:123…>). Normal emoji are already shown big by Discord.', 'warning'));
    const [, animated, name, id] = m;
    return run(i, {
      url: `https://cdn.discordapp.com/emojis/${id}.${animated ? 'gif' : 'png'}?size=256`, name, format: animated ? 'gif' : 'png', op: 'convert', args: {},
    });
  },
  /** Text → a QR code; a picture → what the QR code in it says (only the member sees that). */
  async qr(i) {
    const QR = require('../qr');
    const t = cleanText(i); if (t.error) return i.reply(eph(t.error, 'warning'));
    if (t.text.trim()) {
      if (!T.available()) return i.reply(eph(NOT_INSTALLED, 'warning'));
      const { textProblem, textRefusal } = require('./automod');
      const problem = textProblem(i.guildId, i.channel, t.text); // also with “Refuse text…” off: nobody can read a code before scanning it
      if (problem) return i.reply(eph(textRefusal('text', problem), 'warning'));
      await i.deferReply();
      try {
        const out = await T.runJob((job) => QR.make(t.text.trim(), job), { onWait: waitNote(i) });
        return await send(i, out, 'qr', `-# A QR code of: ${QR.shown(t.text.trim())}`);
      } catch (err) { if (!err?.expose) throw err; await i.deleteReply().catch(() => {}); return i.followUp(eph(err.message, 'warning')); }
    }
    if (!i._picture && !i.options.getAttachment('image') && !i.options.getString('link') && !getPick(i)) return i.reply(eph('Give me **text** to make a QR code of, or an **image** with one in it to read.', 'warning'));
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    return tell(i, pic, async (buf, job) => QR.words(await QR.read(buf, job), i));
  },
  async banner(i) {
    const pic = pictureOf(i); if (pic.error) return i.reply(eph(pic.error, 'warning'));
    const t = cleanText(i); if (t.error) return i.reply(eph(t.error, 'warning'));
    const preset = i.options.getString('size') || 'server';
    const focus = i.options.getString('focus') || 'center';
    return run(i, {
      ...pic, name: `${pic.name}_banner`, texts: [t.text], op: 'banner', args: { preset, text: t.text, focus },
    });
  },
  async together(i) {
    const a = i.options.getUser('first', true);
    const b = i.options.getUser('second') || i.user;
    const style = i.options.getString('style') || 'plus';
    const t = cleanText(i); if (t.error) return i.reply(eph(t.error, 'warning'));
    if (style === 'heart') { // romantic: the same opt-out rules as /ship
      const check = await prefs.checkOthers(i, 'romance', [a.id, b.id]);
      if (check.cancelled) return undefined;
      if (!check.ok) return i.reply({ ...eph(check.message, 'warning'), allowedMentions: { parse: [] } });
    }
    if (!T.available()) return i.reply(eph(NOT_INSTALLED, 'warning'));
    if (!i.deferred && !i.replied) await i.deferReply();
    try {
      // Both avatars are downloaded before the job waits for its turn
      T.queueRoom();
      const memberOf = (name, user) => i.options.getMember?.(name) || (user.id === i.user.id ? i.member : null); // the avatar option
      const s = settingsOf(i.guildId);
      const allowAnim = s.allowGifs !== false;
      const [x, y] = await Promise.all([
        T.fetchImage(avatarFor(i, a, memberOf('first', a), { animated: allowAnim })),
        T.fetchImage(avatarFor(i, b, memberOf('second', b), { animated: allowAnim })),
      ]);
      await require('../textdraw').load(t.text); // custom emoji in the line of text
      const spec = {
        op: 'together',
        args: { style, text: t.text },
        decode: { maxFrames: allowAnim ? T.LIMITS.maxFrames : 1 },
        format: askedFormat(i),
      };
      const out = await T.runJob((job) => PJ.perform(spec, { images: [x, y] }, job), { onWait: waitNote(i) });
      return await send(i, out, 'together');
    } catch (err) {
      if (!err?.expose) throw err;
      await i.deleteReply().catch(() => {});
      return i.followUp(eph(err.message, 'warning'));
    }
  },
};


/** “Surprise me”: one of the effects, filters or distortions that work on this picture; the answer says which. */
const surprisePicks = () => [
  ...T.EFFECTS.filter((v) => v !== 'ghost' && v !== 'hop_short').map((v) => ['effect', 'effect', v]), // ghost needs a GIF
  ...FILTER_ORDER.filter((v) => v !== 'gradmap').map((v) => ['filter', 'filter', v]), ...T.DISTORTS.filter((v) => v !== 'stretch').map((v) => ['distort', 'type', v]),
];
function surprise(i, pic) {
  const list = surprisePicks(); const [tool, option, value] = list[Math.floor(Math.random() * list.length)];
  const names = { effect: EFFECT_NAMES, filter: FILTER_NAMES, distort: DISTORT_NAMES }[tool]; const old = i.options;
  const line = `-# 🎲 This is **${names[value] || cap(value)}** (\`/image ${tool}\`).`;
  i._picture = { ...pic, note: [pic.note, line].filter(Boolean).join('\n') };
  const get = (kind) => (n, ...r) => (n === option ? value : n === 'strength' ? 3 + Math.floor(Math.random() * 6) : n === 'theme' ? null : old[kind]?.(n, ...r) ?? null);
  i.options = { getString: get('getString'), getInteger: get('getInteger'), getNumber: get('getNumber'), getBoolean: get('getBoolean'), getAttachment: () => null, getUser: () => null, getMember: () => null, getSubcommand: () => tool };
  return sub[tool](i);
}

/** the "moved" note under /image gif, at most once an hour per member (like /time stamp). */
const GIF_NOTE_EVERY = 3600e3;
const gifNoted = new Map();
async function gifNote(i) {
  if (Date.now() - (gifNoted.get(i.user.id) || 0) < GIF_NOTE_EVERY) return;
  gifNoted.set(i.user.id, Date.now());
  if (gifNoted.size > 5000) gifNoted.clear();
  if (!i.replied && !i.deferred) return;
  await i.followUp({ content: `ℹ️ **${IMAGE_GIF_MOVED.from}** has moved to **${IMAGE_GIF_MOVED.to}** (pick GIF or PNG). The old name will stop working in a few updates.`, flags: MessageFlags.Ephemeral }).catch(() => {});
}

// ---------- the picker: pick a tool for the picked picture straight away ----------
const PICKER_SKIP = new Set(['jumbo', 'together', 'gif']); // these don't use a picture (gif is convert now)
const PICTURE_OPTS = new Set(['image', 'link', 'member']);
const STRING = 3; const INTEGER = 4; const NUMBER = 10;
function pickerTools() {
  return (data.toJSON().options || []).filter((o) => o.type === 1 && !PICKER_SKIP.has(o.name))
    .map((o) => ({ name: o.name, description: o.description, options: (o.options || []).filter((x) => !PICTURE_OPTS.has(x.name)) }));
}
const toolOf = (name) => pickerTools().find((t) => t.name === name) || null;
/** The one option you must choose from a list (filter, effect, …), if the tool has one. */
function choiceOf(t) {
  const c = t.options.find((o) => o.required && o.choices?.length);
  if (c) return c;
  // /image effect uses autocomplete on the slash command, so the picker supplies the effect list here
  if (t.name === 'effect') {
    const eff = t.options.find((o) => o.name === 'effect');
    if (eff) return { ...eff, choices: effectList() };
  }
  return null;
}
/** Options typed in a pop-up: text, flag, and required numbers (degrees, size). Other options keep their defaults. */
/** Size on resize is no longer required on the command, but the picker still asks for it (empty = keep the size). */
const PICKER_FIELDS = { resize: ['size'] };
/** "Same speed" only trims or sets the frame rate, which the picker doesn't ask for, so it isn't offered there. */
const PICKER_HIDE = new Set(['speed:keep']);
/** The gradient map's theme isn't asked in the picker; effect is chosen via the picker's select menu. */
const PICKER_NO_FIELD = new Set(['filter:theme', 'effect:effect', 'qr:text']);
const fieldsOf = (t) => t.options.filter((o) => !PICKER_NO_FIELD.has(`${t.name}:${o.name}`) && ((o.type === STRING && !o.choices?.length) || ((o.type === INTEGER || o.type === NUMBER) && (o.required || (PICKER_FIELDS[t.name] || []).includes(o.name))))).slice(0, 5);

function pickerMessage(i, { tool = null } = {}) {
  const pick = getPick(i);
  const pic = pick.list[pick.index] || pick.list[0];
  const lines = [
    `🖼️ Picked [this picture](${pic.url}).`,
    `Your next \`/image\` command uses it when you leave **image**, **link** and **member** empty (for 10 minutes).`,
    'Or pick a tool below to use it now.',
  ];
  if (pic.still) lines.push(pic.why || '-# This is a video preview (like Tenor), so I can only use a still picture of it.');
  const rows = [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('image:pt').setPlaceholder('Pick a tool')
    .addOptions(pickerTools().map((t) => ({ label: cap(t.name), value: t.name, description: t.description.slice(0, 100), default: t.name === tool }))))];
  const t = tool && toolOf(tool);
  const choice = t && choiceOf(t);
  if (choice) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`image:pc:${t.name}`).setPlaceholder(choice.description.slice(0, 150))
      .addOptions(choice.choices.filter((c) => !PICKER_HIDE.has(`${t.name}:${c.value}`)).slice(0, 25).map((c) => ({ label: String(c.name).slice(0, 100), value: String(c.value) })))));
  }
  if (pick.list.length > 1) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('image:pw').setPlaceholder('Which picture')
      .addOptions(pick.list.map((x, n) => ({ label: `Picture ${n + 1}${x.name !== 'image' ? ` (${x.name})` : ''}`.slice(0, 100), value: String(n), default: n === pick.index })))));
  }
  return { content: lines.join('\n'), components: rows, allowedMentions: { parse: [] } };
}

const expired = (i) => i.reply(eph('That pick ran out after 10 minutes. Right-click the message → **Apps** → **Use this image** again.', 'warning'));

function toolModal(t, choiceValue) {
  const modal = new ModalBuilder().setCustomId(`image:pm:${t.name}${choiceValue != null ? `:${choiceValue}` : ''}`).setTitle(`Image: ${cap(t.name)}`.slice(0, 45));
  for (const o of fieldsOf(t)) {
    const isNum = o.type !== STRING;
    const input = new TextInputBuilder().setCustomId(o.name).setStyle(TextInputStyle.Short).setRequired(Boolean(o.required))
      .setLabel((o.name === 'flag' ? 'Flag (a country, a pride flag, or a code)' : o.description).slice(0, 45))
      .setMaxLength(isNum ? 8 : Math.min(o.max_length || 200, 4000));
    if (isNum) input.setPlaceholder(`${o.min_value ?? ''} to ${o.max_value ?? ''}`);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  }
  return modal;
}

/** Runs a tool on the picked picture, with the given option values, as if /image was used. */
async function runTool(i, toolName, values) {
  const pick = getPick(i);
  if (!pick) return expired(i);
  const fn = sub[toolName];
  if (!fn || PICKER_SKIP.has(toolName)) return i.reply(eph('Unknown picture tool.', 'warning'));
  const denied = gateCommand(i, 'image', getSettings(i.guildId).image);
  if (denied) return i.reply(eph(denied, 'warning'));
  const p = pick.list[pick.index] || pick.list[0];
  // The picker keeps the pick, so you can try more tools; with its second choices
  i._picture = { url: p.url, name: p.name, more: p.more, fallbackUrl: p.fallbackUrl, pageUrl: p.pageUrl, still: p.still, why: p.why };
  const get = (n) => (values[n] === undefined || values[n] === '' ? null : values[n]);
  i.options = {
    getString: get, getInteger: get, getNumber: get, getBoolean: get, getAttachment: () => null, getUser: () => null, getSubcommand: () => toolName,
  };
  if (isPrivate(i.guildId, 'image')) {
    for (const f of ['reply', 'deferReply', 'followUp']) {
      const original = i[f].bind(i);
      i[f] = (x) => original({ ...(typeof x === 'string' ? { content: x } : x || {}), flags: MessageFlags.Ephemeral });
    }
  }
  return fn(i);
}

const components = {
  /** Picked a tool. */
  async pt(i) {
    if (!getPick(i)) return expired(i);
    const t = toolOf(i.values[0]);
    if (!t) return i.reply(eph('Unknown picture tool.', 'warning'));
    if (choiceOf(t)) return i.update(pickerMessage(i, { tool: t.name }));
    if (fieldsOf(t).length) return i.showModal(toolModal(t));
    return runTool(i, t.name, {});
  },
  /** Picked from the tool's list (which filter, which effect, …). */
  async pc(i, [toolName]) {
    if (!getPick(i)) return expired(i);
    const t = toolOf(toolName);
    const choice = t && choiceOf(t);
    if (!choice) return i.reply(eph('Unknown picture tool.', 'warning'));
    const value = i.values[0];
    if (fieldsOf(t).length) return i.showModal(toolModal(t, value));
    return runTool(i, t.name, { [choice.name]: value });
  },
  /** Picked which picture of the message to use. */
  async pw(i) {
    const pick = getPick(i);
    if (!pick) return expired(i);
    const n = Number(i.values[0]);
    if (Number.isInteger(n) && pick.list[n]) pick.index = n;
    return i.update(pickerMessage(i));
  },
  /** Filled in the pop-up. */
  async pm(i, [toolName, choiceValue]) {
    const t = toolOf(toolName);
    if (!t) return i.reply(eph('Unknown picture tool.', 'warning'));
    const values = {};
    const choice = choiceOf(t);
    if (choice && choiceValue != null) values[choice.name] = choiceValue;
    for (const o of fieldsOf(t)) {
      const raw = String(i.fields.getTextInputValue(o.name) || '').trim();
      if (o.type === STRING) { values[o.name] = raw.slice(0, o.max_length || 200); continue; }
      if (!raw && !o.required) continue; // an optional number left empty (size on resize)
      const num = o.type === INTEGER ? Number.parseInt(raw, 10) : Number.parseFloat(raw.replace(',', '.'));
      if (!Number.isFinite(num) || (o.min_value != null && num < o.min_value) || (o.max_value != null && num > o.max_value)) {
        return i.reply(eph(`**${o.description}**: give a number from ${o.min_value} to ${o.max_value}.`, 'warning'));
      }
      values[o.name] = num;
    }
    return runTool(i, t.name, values);
  },
};

/**
 * Server icon grab: the "Use in /image" button under /info server → Icon. The server's icon becomes the picked picture
 * (animated icons as a GIF), with the same tool picker as right-click → Use this image.
 */
components.icon = async (i) => {
  const g = i.guild;
  if (!g?.icon) return i.reply(eph('This server has no icon.', 'warning'));
  const animated = g.icon.startsWith('a_');
  setPick(i, [{ url: g.iconURL({ extension: animated ? 'gif' : 'png', size: animated ? 512 : 1024 }), name: `${cleanName(g.name, 'server')}_icon` }]);
  return i.reply({ ...pickerMessage(i), flags: MessageFlags.Ephemeral });
};

// The button and the small menu under a quote card (src/quote.js)
components.qlook = (i, args) => quote.openMenu(i, args);
components.qset = (i, args) => quote.pick(i, args);

module.exports = {
  name: 'image',
  components,
  // A reply that mentions the bot with "quote this" (and the other phrases) makes the same card as the right-click
  events: {
    async messageCreate(message) { return quote.onMessage(message); },
  },
  commands: [{
    data,
    async execute(i) {
      const fn = sub[i.options.getSubcommand()];
      if (!fn) return i.reply(eph('Unknown picture tool.', 'warning'));
      return fn(i);
    },
    async autocomplete(i) {
      // The themes for the gradient map (yours first)
      if (i.options.getSubcommand() === 'filter') {
        const themes = require('../themes');
        const q = String(i.options.getFocused() || '').toLowerCase().trim();
        const mine = require('../siteprefs').cardTheme(i.user.id);
        // Your own themes and this server's are searched too
        const custom = require('../customthemes').choicesFor(i.user.id, i.guildId);
        const choices = [...custom.own.map((t) => ({ value: t.slug, name: t.name, mood: 'yours' })), ...custom.server.map((t) => ({ value: t.slug, name: t.name, mood: 'this server' })), ...themes.themeChoices({ all: true })]; // the pride themes too
        const list = choices.filter((t) => !q || t.name.toLowerCase().includes(q) || t.value.includes(q) || t.mood.includes(q))
          .sort((a, b) => (b.value === mine) - (a.value === mine))
          .map((t) => ({ name: `${t.name} · ${t.mood}${t.value === mine ? ' (your theme)' : ''}`, value: t.value }));
        return i.respond(list.slice(0, 25)).catch(() => {});
      }
      if (i.options.getSubcommand() === 'effect') return i.respond(effectChoices(i.options.getFocused())).catch(() => {});
      if (i.options.getSubcommand() !== 'flag') return i.respond([]);
      return i.respond(flagChoices(i.guildId, i.options.getFocused())).catch(() => {});
    },
  }, {
    // Right-click a message → Apps → Use this image
    data: new ContextMenuCommandBuilder().setName('Use this image').setType(ApplicationCommandType.Message).setDMPermission(false),
    async execute(i) {
      // Posts of X and Bluesky are asked for their pictures: that takes a moment, so the press is answered first
      const posts = require('../postpics').postsIn(i.targetMessage);
      if (posts.length) await i.deferReply({ flags: MessageFlags.Ephemeral });
      const list = posts.length ? await picturesWithPosts(i.targetMessage, posts) : picturesIn(i.targetMessage);
      if (!list.length) return i.reply(eph('That message has no picture I can use. Pick a message with an uploaded picture, or a link that shows a picture preview.', 'warning'));
      setPick(i, list);
      return i.reply({ ...pickerMessage(i), flags: MessageFlags.Ephemeral });
    },
  }, {
    // Right-click a member → Apps → Pat-pat: the pat-pat effect on that member's avatar (the global one), a public reply
    // like /image effect. Follows the rules of /image (sameAs), the picture tools switch and the queue.
    data: new ContextMenuCommandBuilder().setName('Pat-pat').setType(ApplicationCommandType.User).setDMPermission(false),
    sameAs: 'image',
    async execute(i) {
      const user = i.targetUser;
      const nm = (user.username || 'avatar').replace(/[^\w-]+/g, '_').slice(0, 30) || 'avatar';
      i._picture = { url: animatedAvatarUrl(user), name: nm };
      const none = () => null;
      i.options = {
        getString: (n) => (n === 'effect' ? 'patpat' : null), getInteger: none, getNumber: none, getBoolean: none, getAttachment: none, getUser: none, getMember: none, getSubcommand: () => 'effect',
      };
      return sub.effect(i);
    },
  }, {
    // Right-click a message → Apps → Make it a quote (any message with text). The third of Discord's five right-click
    // message commands.
    data: new ContextMenuCommandBuilder().setName(quote.COMMAND).setType(ApplicationCommandType.Message).setDMPermission(false),
    async execute(i) { return quote.run(i, i.targetMessage); },
  }],
  _internal: {
    badWord, cleanText, pictureOf, flagChoices, findFlag, allowedFlags, effectList, effectChoices, findEffect, avatarFor, serverAvatarUrl, waitText, AVATARS,
    picturesIn, picturesWithPosts, partPictures, setPick, getPick, picked, surprisePicks, pickerTools, choiceOf, fieldsOf, pickerMessage, runTool, toolModal, PICK_MS,
  },
};
