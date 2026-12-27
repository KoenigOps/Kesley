/**
 * "Make it a quote": a member's message as a quote picture.
 *
 * Two ways in, one code path (run):
 *  - right-click a message → Apps → Make it a quote (a message command; src/modules/image.js)
 *  - reply to a message and mention the bot with "quote", "quote this", "quote that", "make it a quote" or "quote it"
 *    (onMessage). That reply gets a stand-in for an interaction (the one prefix commands use, src/prefix.js), so the
 *    same rules apply: the module's switch, the Commands-page rules of "Make it a quote", the owner controls. A
 *    stand-in can't answer privately, so a private note there is a short reply that deletes itself after 10 seconds.
 *
 * Rules
 *  - Any message with text can be quoted, not only messages with a picture.
 *  - A member who opted out of being quoted (/preferences → Quotes) is left alone, whoever asks, staff included. The
 *    asker gets a short private note. Quoting your own message always works.
 *  - The text is checked first: the fixed slur list (always), and the server's blocked words and link guards when
 *    Picture tools → "Refuse text that has a word or link blocked by Auto-moderation" is on (the default).
 *  - The look (layout, colour, background, font, thickness, mirror) is picked from a small menu under the card.
 *    A pick changes only that card. "Save as my default" keeps the look for the member's next quotes, one default per
 *    user for every server (table quote_looks); "Standard look" forgets it. (An older version remembered every pick at
 *    once, per server, in member_prefs.quoteStyle; a look left there still counts as that member's default in that
 *    server until they save or reset.)
 *  - The background can be a theme (the gradient, the text on a plate). A look that never chose a background (the
 *    standard look, and defaults saved by an older version) takes the member's personal theme (src/siteprefs.js
 *    cardTheme(): the theme of their website look, except the house Celadon), else the plain background of before.
 */
const {
  MessageFlags, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, cleanContent,
} = require('discord.js');
const { db, getSettings } = require('./db');
const prefs = require('./prefs');
const card = require('./quotecard');
const T = require('./imagetools');
const td = require('./textdraw'); // custom emoji and safe names on the card
const origin = require('./quoteorigin'); // whose words they are (the line under the name)

const COMMAND = 'Make it a quote';
const PHRASES = ['quote', 'quote this', 'quote that', 'make it a quote', 'quote it'];
const NOT_INSTALLED = 'The picture tools aren’t installed on this server yet. The bot owner needs to run the update again.';
const OPTED_OUT = '🚫 That member doesn’t want their messages made into quotes, so I left it alone.';
const eph = (content, type = 'warning') => ({ content, _type: type, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

// ---------- the mention trigger ----------
/**
 * Is this message a reply that asks me for a quote? The reply itself must mention me (a reply-ping alone is not a
 * mention in the text), and apart from that mention it holds nothing but one of the phrases.
 */
function isTrigger(message, botId) {
  if (!message?.reference?.messageId || !botId) return false;
  const content = String(message.content || '');
  if (content.length > 120) return false;
  const mention = new RegExp(`<@!?${botId}>`, 'g');
  if (!mention.test(content)) return false;
  const rest = content.replace(mention, ' ').toLowerCase().replace(/[.,!?;:"'“”‘’()]+/g, ' ').replace(/\s+/g, ' ').trim();
  return PHRASES.includes(rest);
}

// ---------- the member's default look (one per user, in every server) ----------
db.exec(`CREATE TABLE IF NOT EXISTS quote_looks (
  user_id    TEXT PRIMARY KEY,
  style      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);
/** The look this user saved as their default, or null. */
function savedDefault(userId) {
  const row = db.prepare('SELECT style FROM quote_looks WHERE user_id = ?').get(userId);
  return row ? card.cleanStyle(row.style) : null;
}
/** A look an older version remembered for this member in this server (it saved every pick). Null when there is none. */
function olderLook(guildId, userId) {
  const text = prefs.getText(guildId, userId, 'quoteStyle');
  return text ? card.cleanStyle(text) : null;
}
/**
 * A look whose background was never chosen (theme null) gets the member's personal theme, else the plain one. The
 * result always has a theme ('none' or an id), so the code in the buttons says exactly what the card shows.
 */
function withTheme(style, userId) {
  const s = card.cleanStyle(style);
  if (s.theme === null) s.theme = require('./siteprefs').cardTheme(userId) || 'none';
  return s;
}
/** The standard look for this member (with their personal theme). */
const standardFor = (userId) => withTheme(null, userId);
/** The look a new quote starts with: the saved default, else a look an older version remembered here, else the standard look. */
const styleOf = (guildId, userId) => withTheme(savedDefault(userId) || olderLook(guildId, userId) || null, userId);
const hasDefault = (guildId, userId) => Boolean(savedDefault(userId) || olderLook(guildId, userId));
/** The looks an older version remembered for this user, in every server: gone once they save a default or go back to standard. */
const dropOlderLooks = (userId) => db.prepare('UPDATE member_prefs SET quoteStyle = NULL WHERE user_id = ? AND quoteStyle IS NOT NULL').run(userId);
/** Saves a look as this user's default for every server. */
function saveDefault(userId, style) {
  const clean = card.cleanStyle(style);
  db.prepare('INSERT INTO quote_looks (user_id, style, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET style = excluded.style, updated_at = excluded.updated_at')
    .run(userId, JSON.stringify(clean), Date.now());
  dropOlderLooks(userId);
  return clean;
}
/** Forgets this user's default (and any look an older version remembered for them), so new quotes have the standard look again. */
function forgetDefault(userId) {
  db.prepare('DELETE FROM quote_looks WHERE user_id = ?').run(userId);
  dropOlderLooks(userId);
}
const sameLook = (a, b) => card.encodeStyle(a) === card.encodeStyle(b);

// ---------- reading the message ----------
/**
 * The text of a message as it goes on the card. Mentions become names, as discord.js's cleanContent makes them.
 * cleanContent also turns a custom emoji <:name:id> into :name:, which left the card nothing to download. The emoji
 * codes are kept out of its way and put back.
 */
const EMOJI_MARK = (n) => `\u{F8FF}${n}\u{F8FF}`; // a private-use character no message text has
function textOf(message) {
  const content = typeof message?.content === 'string' ? message.content : '';
  if (!content || !message.channel) {
    const raw = typeof message?.cleanContent === 'string' && message.cleanContent ? message.cleanContent : message?.content;
    return card.plainText(raw);
  }
  const kept = [];
  const marked = content.replace(td.CUSTOM_RE, (m) => { kept.push(m); return EMOJI_MARK(kept.length - 1); });
  // cleanContent looks a channel up in every server the bot is in: one that isn't of this server gets no name
  const own = message.guild ? marked.replace(/<#(\d{15,25})>/g, (m, id) => (message.guild.channels.cache.has(id) ? m : '#unknown')) : marked;
  let text;
  try { text = cleanContent(own, message.channel); } catch { text = own; }
  text = text.replace(/\u{F8FF}(\d+)\u{F8FF}/gu, (m, n) => kept[Number(n)] ?? '');
  return card.plainText(text);
}
/** Why this text can't go on a card in this server, or null. */
function textProblem(guildId, channel, text) {
  if (!require('./slurs').ready()) return require('./slurs').offText('Quote cards', true);
  if (require('./slurs').hasSlur(text, guildId)) return 'I can’t make a quote of that message: it has a slur, and I never repeat those.'; // this server's own list
  if ((getSettings(guildId).image || {}).blockBadWords !== false) {
    const problem = require('./modules/automod').textProblem(guildId, channel, text);
    if (problem) return `I can’t make a quote of that message: it has ${require('./modules/automod').problemWords(problem)}.`;
  }
  return null;
}
/** May `askerId` quote this message? Returns the private note when not. */
function refusal(guildId, askerId, message) {
  const author = message?.author;
  if (!author) return 'I couldn’t read that message.';
  if (author.id !== askerId && !prefs.isIn(guildId, author.id, 'quote')) return OPTED_OUT;
  const text = textOf(message);
  if (!text) return 'That message has no text to quote. Pick a message with words in it.';
  return textProblem(guildId, message.channel, text);
}

const avatarUrl = (message) => {
  const who = message.member?.displayAvatarURL ? message.member : message.author;
  try { return who.displayAvatarURL({ extension: 'png', size: 512, forceStatic: true }); } catch { return null; }
};
/**
 * Everything the card needs from a message: { text, name, handle, avatar, line }. The avatar is null when it can't be
 * fetched. `from` = quoteorigin.origin(message); `line` = { before, name, after } when the words are not the named
 * person's own (a lock, Evil twin, a bot, a webhook), else null.
 */
async function cardData(message, from = null) {
  const author = message.author;
  const url = avatarUrl(message);
  let avatar = null;
  if (url) { try { avatar = await T.fetchImage(url, { maxBytes: 2 * 1024 * 1024 }); } catch { avatar = null; } }
  const text = textOf(message);
  await td.load(text); // the custom emoji in the text, downloaded before the card takes its turn in the queue
  return {
    text,
    name: td.safe(message.member?.displayName || author.globalName || author.username || 'Someone', { max: 60 }), // cut by character, not half of one
    handle: author.bot || message.webhookId || from || !author.username ? null : td.safe(author.username, { max: 40 }),
    avatar,
    line: lineOf(from),
  };
}
/** The line's parts made safe for the card (the name part cut by character, never the words around it). */
function lineOf(from) {
  if (!from?.line) return null;
  const { before = '', name = '', after = '' } = from.line;
  // safe() trims; the spaces around the name are part of the line ("Evil twin of " + name)
  const keep = (t, max) => { const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(String(t)); return `${m[1] ? ' ' : ''}${td.safe(m[2], { max })}${m[3] ? ' ' : ''}`; };
  return { before: keep(before, 80), name: td.safe(name, { max: 60 }), after: keep(after, 40) };
}
/** May `askerId` quote this message, with what quoteorigin found? Returns the private note when not. */
async function refusalWith(guildId, askerId, message, from) {
  const no = refusal(guildId, askerId, message);
  if (no) return no;
  if (from && await origin.optedOut(message, from, askerId).catch(() => false)) return OPTED_OUT;
  return null;
}
const originOf = (message) => origin.origin(message).catch(() => null);
/** Draws one card, one at a time (the picture engine's queue and its 20 second stop). Returns a PNG Buffer. */
const draw = (data, style) => T.runJob(() => card.render(data, style));

// ---------- the card and its menu ----------
/**
 * The button under a card. Only the member who asked for the card can use it. It carries the card's own look, so the
 * menu opens on what the card shows now.
 */
const lookRow = (askerId, sourceId, style) => [new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`image:qlook:${askerId}:${sourceId}:${card.encodeStyle(style)}`).setLabel('Change the look').setEmoji('🎨').setStyle(ButtonStyle.Secondary),
)];
// The picture's description (what a screen reader says) carries the line too
const fileOf = (png, from = null) => new AttachmentBuilder(png, { name: 'quote.png', description: from?.text ? `A quote card. ${String(from.text).slice(0, 200)}` : 'A quote card' });

/**
 * The small menu: font, thickness, layout, three switches, and "Save as my default" and "Standard look". style = the
 * look of the card right now; where = { guildId, userId, sourceId, cardId }.
 */
function menu(style, where, note = '', type = 'success') {
  const ids = `${where.sourceId}:${where.cardId}:${card.encodeStyle(style)}`;
  const select = (what, placeholder, options, current) => new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(`image:qset:${what}:${ids}`).setPlaceholder(placeholder)
      .addOptions(options.map(([value, label]) => ({ label, value, default: value === current }))),
  );
  const toggle = (what, label, on) => new ButtonBuilder().setCustomId(`image:qset:${what}:${ids}`).setLabel(label).setStyle(on ? ButtonStyle.Primary : ButtonStyle.Secondary);
  // What this member has saved: a default for every server, or only a look an older version remembered in this server
  const everywhere = savedDefault(where.userId);
  const here = everywhere ? null : olderLook(where.guildId, where.userId);
  const isSaved = Boolean(everywhere) && sameLook(style, withTheme(everywhere, where.userId)); // as it is drawn
  let status = `Press **Save as my default** to give your next quotes this look, in every server.${everywhere || here ? ' Your saved default is another look.' : ''}`;
  if (isSaved) status = 'This is your default look, in every server.';
  else if (here && sameLook(style, withTheme(here, where.userId))) status = 'This is your look in this server. Press **Save as my default** to use it in every server.';
  const standard = standardFor(where.userId); // the standard look carries the member's personal theme
  if (!isSaved && !everywhere && !here && sameLook(style, standard)) status = 'This is the standard look.';
  const nothingToSave = isSaved || (!everywhere && !here && sameLook(style, standard)); // already the default, or the standard look with nothing saved
  const nothingToReset = !everywhere && !here && sameLook(style, standard);
  // The background menu: plain (black or white, as before) or one of the themes (all free)
  const bgNow = style.theme && style.theme !== 'none' ? style.theme : 'none';
  // Your own themes (up to 3) right after the built-in ones, and this server's themes behind one entry that turns the
  // menu into their list (with a way back): plain + 20 + 3 + 1 = 25, Discord's most
  const custom = require('./customthemes').choicesFor(where.userId, where.guildId);
  // The pride themes and this server's themes share one page behind one entry ("More themes"), so the menu never passes
  // 25: plain + 20 + your 3 + 1 on the first page; Back + 14 pride + up to 10 server themes on the other (25)
  const T = require('./themes');
  const pride = T.prideChoices();
  const onMore = T.isPride(bgNow) || custom.server.some((t) => t.slug === bgNow);
  const page = where.themePage === 'server' ? 'more' : where.themePage || (onMore ? 'more' : 'main'); // 'server': a menu of an older version
  const moreLabel = custom.server.length ? `🌈 Pride and server themes (${pride.length + custom.server.length})…` : `🌈 Pride themes (${pride.length})…`;
  const backgrounds = page === 'more'
    ? [['page:main', '↩️ Back to all themes'], ...pride.map((t) => [t.value, `Theme: ${t.name} (pride)`]), ...custom.server.map((t) => [t.slug, `This server: ${t.name}`])]
    : [['none', 'Plain background (black or white)'], ...T.themeChoices().map((t) => [t.value, `Theme: ${t.name} (${t.mood})`]),
      ...custom.own.map((t) => [t.slug, `Yours: ${t.name}`]), ['page:more', moreLabel]];
  const themed = bgNow !== 'none';
  return {
    content: `${note ? `${note}\n` : ''}🎨 **The look of this quote**\n-# Pick what you like: only the card above changes. ${status}`,
    _type: note ? type : 'info',
    components: [
      select('font', 'Font', Object.entries(card.FONTS).map(([k, f]) => [k, f.label]), style.font),
      select('weight', 'Text thickness', [['thin', 'Thin text'], ['normal', 'Normal text'], ['bold', 'Thick text']], style.weight),
      // A message holds 5 rows, so the layout became a button and the background (plain or a theme) a menu
      select('theme', 'Background', backgrounds, bgNow),
      new ActionRowBuilder().addComponents(
        toggle('layout', style.layout === 'top' ? 'Picture on top' : 'Picture left', style.layout === 'top'),
        toggle('color', style.color === 'bw' ? 'Black and white' : 'Colour', style.color === 'bw'),
        toggle('bg', themed ? (style.bg === 'light' ? 'Light text plate' : 'Dark text plate') : (style.bg === 'light' ? 'Light background' : 'Dark background'), style.bg === 'light'),
        toggle('mirror', style.mirror ? 'Mirrored' : 'Not mirrored', style.mirror),
        require('./thememaker').makeButton(), // the theme maker in Discord, the 5th button of this row
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`image:qset:save:${ids}`).setLabel(isSaved ? 'Saved as my default' : 'Save as my default').setEmoji('💾').setStyle(ButtonStyle.Success).setDisabled(nothingToSave),
        new ButtonBuilder().setCustomId(`image:qset:reset:${ids}`).setLabel('Standard look').setEmoji('↩️').setStyle(ButtonStyle.Secondary).setDisabled(nothingToReset),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

/**
 * Makes the quote. i: the interaction (or the stand-in of a mention); message: the message to quote.
 * Returns what was sent.
 */
async function run(i, message) {
  if (!T.available() || !card.available()) return i.reply(eph(NOT_INSTALLED));
  const from = await originOf(message); // whose words (the commands answer first)
  const no = await refusalWith(i.guildId, i.user.id, message, from);
  if (no) return i.reply(eph(no));
  await i.deferReply();
  try {
    const style = styleOf(i.guildId, i.user.id); // the member's default, or the standard look
    const png = await draw(await cardData(message, from), style);
    return await i.editReply({ files: [fileOf(png, from)], components: lookRow(i.user.id, message.id, style), plain: true, allowedMentions: { parse: [] } });
  } catch (err) {
    await i.deleteReply().catch(() => {});
    if (!err?.expose) throw err;
    return i.followUp(eph(err.message));
  }
}

/** The button under a card: opens the menu on the card's own look (only for the member who made the card). */
async function openMenu(i, [askerId, sourceId, code]) {
  if (i.user.id !== askerId) return i.reply(eph('That card is someone else’s. Right-click a message → **Apps** → **Make it a quote** to make your own, then pick your look.', 'info'));
  const style = card.decodeStyle(code) || styleOf(i.guildId, i.user.id); // a card of an older version has no look in its button
  const where = { guildId: i.guildId, userId: i.user.id, sourceId, cardId: i.message.id };
  return i.reply({ ...menu(style, where), flags: MessageFlags.Ephemeral }); // only the member sees the menu
}

/**
 * A press in the menu. args = [what, sourceId, cardId, code]; code = the card's look before this press.
 *  - a pick (font, weight, layout, color, bg, mirror) redraws that card only; nothing is saved
 *  - save: the card's look becomes this user's default, for every server
 *  - reset: the default is forgotten and the card goes back to the standard look
 */
async function pick(i, [what, sourceId, cardId, code]) {
  const where = { guildId: i.guildId, userId: i.user.id, sourceId, cardId };
  let style = card.decodeStyle(code) || styleOf(i.guildId, i.user.id);
  const value = i.values?.[0];
  if (style.theme === null) style = withTheme(style, i.user.id);
  if (what === 'save') {
    saveDefault(i.user.id, style);
    return i.update(menu(style, where, '✅ Saved as your default. Your next quotes look like this, in every server.'));
  }
  let note = '';
  if (what === 'reset') { forgetDefault(i.user.id); style = standardFor(i.user.id); note = '✅ Back to the standard look. Your saved default is forgotten.'; }
  else if (what === 'font' && card.FONTS[value]) style.font = value;
  else if (what === 'weight' && card.WEIGHTS.includes(value)) style.weight = value;
  else if (what === 'layout' && card.LAYOUTS[value]) style.layout = value; // a menu that is still under older cards
  else if (what === 'layout' && value === undefined) style.layout = style.layout === 'top' ? 'left' : 'top'; // the button
  else if (what === 'theme' && /^page:(main|server|more)$/.test(String(value))) return i.update(menu(style, { ...where, themePage: value.slice(5) })); // the menu's two pages ("more" = pride + server)
  else if (what === 'theme' && (value === 'none' || require('./customthemes').canUse(value, { userId: i.user.id, guildId: i.guildId }))) style.theme = value; // built-in, yours or this server's
  else if (what === 'color') style.color = style.color === 'bw' ? 'color' : 'bw';
  else if (what === 'bg') style.bg = style.bg === 'light' ? 'dark' : 'light';
  else if (what === 'mirror') style.mirror = !style.mirror;
  else return i.reply(eph('I don’t know that choice.'));
  await i.update(menu(style, where, note)); // the menu shows the pick at once; the card follows
  // the card: the message it quotes may be gone, or its writer may have opted out since
  const source = await i.channel?.messages?.fetch?.(sourceId).catch(() => null);
  const shown = await i.channel?.messages?.fetch?.(cardId).catch(() => null);
  const stays = (why) => i.editReply(menu(style, where, `${note ? `${note} ` : ''}I couldn’t change this card: ${why}`, note ? 'success' : 'warning')).catch(() => {});
  if (!source || !shown) return stays('the message or the card is gone.');
  const from = await originOf(source); // a redrawn card gets its line too
  const no = await refusalWith(i.guildId, i.user.id, source, from);
  if (no) return stays(no.replace(/^🚫 /, ''));
  try {
    const png = await draw(await cardData(source, from), style);
    await shown.edit({ files: [fileOf(png, from)], attachments: [], components: lookRow(i.user.id, sourceId, style), allowedMentions: { parse: [] } });
  } catch (err) {
    if (!err?.expose) throw err;
    return stays(err.message);
  }
  return undefined;
}

/** A reply that mentions me with a quote phrase (messageCreate of the Picture tools module). */
async function onMessage(message) {
  if (!message.guild || !message.member || message.author?.bot || message.webhookId || message.system) return undefined;
  const client = message.client;
  if (!isTrigger(message, client.user?.id)) return undefined;
  const entry = client.commands?.get(COMMAND);
  if (!entry) return undefined;
  // Auto-moderation removes this message: don't answer it
  if (require('./modules/automod')._internal.wouldRemove(message)) return undefined;
  const { standIn } = require('./prefix');
  const { runCommand, friendlyError } = require('./commandrun');
  const slash = `right-click → Apps → ${COMMAND}`;
  const i = standIn(message, { prefix: '', commandName: COMMAND, data: [], slash, module: entry.module });
  const note = (text, type = 'info') => i.reply({ content: text, _type: type, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
  if (client.modules?.get('honeypot')?.isTrapInteraction?.(i)) return undefined;
  const stop = require('./guard').check(i, COMMAND);
  if (stop) { if (!stop.silent) await note(stop.text, stop.type); return undefined; }
  try {
    const target = await message.fetchReference().catch(() => null);
    if (!target) return await note('I couldn’t find the message you replied to (it may have been deleted).', 'warning');
    i.targetMessage = target;
    return await runCommand(i, entry, COMMAND, { onPrivate: () => note(`On this server this only works with **${slash}**.`) });
  } catch (err) {
    if (!err?.expose) require('./errors').reportError(`${entry.module} › quote by mention`, err, message.guild);
    const payload = { content: friendlyError(err), _type: err?.expose ? 'warning' : 'error', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
    if (i.replied || i.deferred) await i.followUp(payload).catch(() => {}); else await i.reply(payload).catch(() => {});
    return undefined;
  }
}

module.exports = {
  COMMAND, PHRASES, OPTED_OUT, isTrigger, styleOf, withTheme, standardFor, savedDefault, saveDefault, forgetDefault, hasDefault, textOf, textProblem, refusal, refusalWith, cardData, lineOf, draw, menu, lookRow, run, openMenu, pick, onMessage,
};
