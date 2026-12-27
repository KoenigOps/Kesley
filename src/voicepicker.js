/**
 * Grouped picker for long option lists.
 *
 * Discord shows at most 25 fixed choices per option, and the voices (66) and /text styles (66 voices + 5 styles) are
 * more. They already search as you type. On top of that, a two-step picker: first a genre menu, then the voices in that
 * genre. It opens both ways:
 *   - the first suggestion in the box, "📂 Browse by genre…" (value BROWSE), and
 *   - leaving the box empty (for /uwulock start, channel and bot this replaces the old default UwU).
 *
 * How it works
 *  - The command answers at once with a private message holding the genre menu (well inside Discord's 3 seconds).
 *  - Picking a genre edits that message into the voices of that genre (with a Back button).
 *  - Picking a voice closes the picker ("✅ Pirate it is.") and runs the same command again with that voice filled in.
 *    Its replies become follow-ups of the original command, so public replies stay public and private ones private.
 *  - After LIFETIME the picker closes by itself: the message says so and loses its menus. A press after that, or a press
 *    on a picker the bot forgot after a restart, gets a short private "this list closed" and changes nothing.
 * Only the member who ran the command sees the picker (it's ephemeral), and only they can use it.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const crypto = require('node:crypto');
const { ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const textfx = require('./textfx');

const BROWSE = '__browse';
const BROWSE_LABEL = '📂 Browse by genre…';
const ALL = 'all'; // troll.js ALL: "All voices (random order)" on /uwulock start
const LIFETIME = 2 * 60e3;
const MAX_OPEN = 500; // pickers kept in memory at most (oldest dropped first)

/**
 * The genres. Every voice and style is in exactly one genre; a voice added later and not listed here lands in "More
 * voices", so nothing is ever missing.
 */
const GENRES = [
  { key: 'cute', emoji: '😺', label: 'Cute & silly', names: ['uwu', 'cat', 'lolcat', 'kirby', 'pikachu', 'baby', 'doge', 'tsundere', 'miku', 'teto', 'valley', 'surfer', 'christmas'] },
  { key: 'internet', emoji: '💻', label: 'Internet & memes', names: ['mock', 'caps', 'leet', 'txt', 'zoomer', 'keysmash', 'emojipasta', 'nerd', 'sus', 'llm', 'warthunder', 'brainrot', 'discordmod'] },
  { key: 'games', emoji: '🎮', label: 'Games', names: ['gman', 'kratos', 'glados', 'navi', 'villager', 'simlish', 'souls', 'freeman', 'tutorial', 'achievement', 'announcer'] },
  { key: 'characters', emoji: '🎭', label: 'Characters', names: ['pirate', 'caveman', 'yoda', 'shakespeare', 'robot', 'corporate', 'drill', 'noir', 'villain', 'butler', 'action'] },
  // A new genre for the people and accents of the nine new voices
  { key: 'people', emoji: '🗣️', label: 'People & accents', names: ['french', 'british', 'karen', 'therapist', 'angrydad', 'flirt'] },
  { key: 'broadcast', emoji: '📻', label: 'Radio & TV', names: ['narrator', 'radio', 'sports', 'weather', 'nature'] },
  { key: 'tricks', emoji: '🔀', label: 'Text tricks', names: ['whisper', 'zalgo', 'reverse', 'pig', 'upside', 'bubble', 'novowels', 'clap', 'vaporwave', 'morse', 'binary', 'smallcaps'] },
];
const MORE = { key: 'more', emoji: '➕', label: 'More voices', names: [] };

const twin = require('./eviltwin'); // the secret voice (/uwulock start only)
const labelOf = (name) => (name === twin.KEY ? twin.LABEL : (textfx.VOICES[name] || textfx.STYLES[name])?.[0] || name);
const clip = (t, n) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));

/** The genres for a list of names (only those names, empty genres left out, at most 25 per genre and 25 genres). */
function genresFor(names) {
  const want = new Set(names);
  const placed = new Set();
  const out = [];
  for (const g of GENRES) {
    const list = g.names.filter((n) => want.has(n));
    list.forEach((n) => placed.add(n));
    if (list.length) out.push({ ...g, names: list });
  }
  const rest = names.filter((n) => !placed.has(n));
  if (rest.length) out.push({ ...MORE, names: rest });
  // a genre that grew past 25 is split ("Games (2)") so each menu fits Discord's limit
  const fitted = [];
  for (const g of out) {
    for (let k = 0; k < g.names.length; k += 25) {
      const part = Math.floor(k / 25);
      fitted.push({ ...g, key: part ? `${g.key}${part + 1}` : g.key, label: part ? `${g.label} (${part + 1})` : g.label, names: g.names.slice(k, k + 25) });
    }
  }
  return fitted.slice(0, 25);
}

/** True when the box was left empty or "Browse by genre" was picked. */
const wants = (value) => !value || value === BROWSE;
/** The "Browse by genre" suggestion, for an autocomplete list. Shown when nothing is typed, or "browse" / "genre" is. */
function browseChoice(typed) {
  const q = String(typed || '').toLowerCase().trim();
  if (q && !'browse by genre'.includes(q) && !'genre'.startsWith(q)) return null;
  return { name: BROWSE_LABEL, value: BROWSE };
}

const open = perServer(new Map()); // token -> { userId, guildId, what, genres, all, run, expires, timer, interaction }

function forget(token) {
  const p = open.get(token);
  if (p?.timer) clearTimeout(p.timer);
  open.delete(token);
}

function genreRows(module, token, p) {
  const options = [];
  if (p.all) options.push({ label: 'All voices (random order)', value: ALL, emoji: { name: '🎲' }, description: 'Every voice at once, stacked in a random order' });
  // The secret voice is listed, with its label and nothing more
  if (p.secret) options.push({ label: twin.LABEL.replace(/^🤫 /, ''), value: twin.KEY, emoji: { name: '🤫' }, description: 'A secret voice' });
  for (const g of p.genres) {
    options.push({ label: clip(g.label, 100), value: `g:${g.key}`, emoji: { name: g.emoji }, description: clip(`${g.names.length} · ${g.names.map(labelOf).join(', ')}`, 100) });
  }
  const menu = new StringSelectMenuBuilder().setCustomId(`${module}:vp:${token}:g`).setPlaceholder(`Pick a genre for the ${p.what}…`).addOptions(options.slice(0, 25));
  return [new ActionRowBuilder().addComponents(menu)];
}
function voiceRows(module, token, g, what) {
  const menu = new StringSelectMenuBuilder().setCustomId(`${module}:vp:${token}:v`).setPlaceholder(`Pick a ${what}…`)
    .addOptions(g.names.map((n) => ({ label: clip(labelOf(n), 100), value: n })));
  const back = new ButtonBuilder().setCustomId(`${module}:vp:${token}:b`).setLabel('Back to genres').setEmoji('⬅️').setStyle(ButtonStyle.Secondary);
  return [new ActionRowBuilder().addComponents(menu), new ActionRowBuilder().addComponents(back)];
}
const closesText = (p) => `-# This list closes <t:${Math.ceil(p.expires / 1000)}:R>.`;

/**
 * Opens the picker as a private reply to the command.
 *   module: the module that owns the buttons ('troll' or 'fun'); its components must route `vp` to press()
 *   what:   'voice' or 'style' (wording)
 *   names:  the voices or styles to offer (only those switched on)
 *   all:    also offer "All voices (random order)" (/uwulock start)
 *   secret: also offer the secret voice, Evil twin (/uwulock start) option: the option the choice fills ('voice' or
 *   'style') run(view): runs the command again; view is the original interaction with the choice filled in
 */
async function openPicker(i, { module, what = 'voice', names, all = false, secret = false, option = 'voice', run }) {
  // a prefix command (k!text) can't show menus
  if (i.prefixUsed) return i.reply({ content: `Add the ${what} after the command, like \`${i.prefixUsed}${i.commandName} pirate …\`, or use the slash command to pick one from a list.`, flags: MessageFlags.Ephemeral });
  const genres = genresFor(names);
  if (!genres.length && !all) return i.reply({ content: `No ${what}s are switched on in this server.`, flags: MessageFlags.Ephemeral });
  while (open.size >= MAX_OPEN) forget(open.keys().next().value);
  const token = crypto.randomBytes(6).toString('hex');
  const p = { userId: i.user.id, guildId: i.guildId, what, genres, all, secret, option, run, module, interaction: i, expires: Date.now() + LIFETIME };
  open.set(token, p);
  p.timer = setTimeout(() => expire(token), LIFETIME);
  p.timer.unref?.();
  await i.reply({ content: `**Pick a genre**, then the ${what}.\n${closesText(p)}`, components: genreRows(module, token, p), flags: MessageFlags.Ephemeral });
  return token;
}

/** The picker's time is up: its message says so and loses its menus. */
async function expire(token) {
  const p = open.get(token);
  if (!p) return;
  open.delete(token);
  await Promise.resolve(p.interaction.editReply?.({ content: `⏱️ This list closed. Run the command again to pick a ${p.what}.`, components: [] })).catch(() => {});
}

/** The original interaction with the chosen value filled in; its replies become follow-ups (the first reply was the picker). */
function withChoice(orig, option, value) {
  const options = new Proxy(orig.options, {
    get(t, prop) {
      if (prop === 'getString') return (name, required) => (name === option ? value : t.getString(name, required));
      const v = t[prop];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  let sent = null;
  let deferred = false;
  return new Proxy(orig, {
    get(t, prop) {
      if (prop === 'options') return options;
      if (prop === 'replied') return Boolean(sent);
      if (prop === 'deferred') return deferred && !sent;
      if (prop === 'reply') return async (payload) => { sent = await t.followUp(payload); return sent; };
      if (prop === 'deferReply') return async () => { deferred = true; };
      if (prop === 'editReply') return async (payload) => (sent ? t.webhook.editMessage(sent.id, payload) : (sent = await t.followUp(payload)));
      if (prop === 'fetchReply') return async () => sent;
      const v = t[prop];
      return typeof v === 'function' ? v.bind(t) : v;
    },
    set(t, prop, v) { t[prop] = v; return true; },
  });
}

const closed = (i) => i.reply({ content: 'This list closed. Run the command again to pick.', flags: MessageFlags.Ephemeral }).catch(() => {});

/** A press on the picker: customId `<module>:vp:<token>:<g|v|b>`. */
async function press(i, [token, step]) {
  const p = open.get(token);
  if (!p || Date.now() > p.expires) { forget(token); return closed(i); }
  if (i.user.id !== p.userId) return i.reply({ content: 'This list belongs to someone else.', flags: MessageFlags.Ephemeral });
  const value = i.values?.[0];
  if (step === 'b') return i.update({ content: `**Pick a genre**, then the ${p.what}.\n${closesText(p)}`, components: genreRows(p.module, token, p) });
  if (step === 'g' && value?.startsWith('g:')) {
    const g = p.genres.find((x) => x.key === value.slice(2));
    if (!g) return closed(i);
    return i.update({ content: `${g.emoji} **${g.label}**: pick the ${p.what}.\n${closesText(p)}`, components: voiceRows(p.module, token, g, p.what) });
  }
  const chosen = step === 'g' && value === ALL && p.all ? ALL : step === 'g' && value === twin.KEY && p.secret ? twin.KEY : step === 'v' && p.genres.some((g) => g.names.includes(value)) ? value : null;
  if (!chosen) return closed(i);
  forget(token);
  await i.update({ content: `✅ **${chosen === ALL ? 'All voices' : labelOf(chosen)}** it is.`, components: [] }); // acknowledged first
  return p.run(withChoice(p.interaction, p.option, chosen));
}

module.exports = { BROWSE, BROWSE_LABEL, GENRES, LIFETIME, genresFor, wants, browseChoice, openPicker, press, withChoice, _open: open, _expire: expire };
