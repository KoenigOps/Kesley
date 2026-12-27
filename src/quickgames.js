/**
 * Quick games: sub-commands of /game in the Games module.
 *
 *   trivia · hangman · unscramble · speedtype · hidden-number · twenty-questions · emoji-guess · flag
 *
 *  - Each game has a switch and a coin reward on the website (Games → Quick games). Defaults: trivia 10 coins, the others 5,
 *    and `dailyGameCap` (50) coins a day per member from all of them together, counted in the server's time zone.
 *    Coins go through the economy (cash maximum, money audit log); nothing is paid while Economy is off.
 *  - One game per channel at a time. A second one is refused with a friendly message that says how long is left. Not in the
 *    counting or word chain channel.
 *  - Running games live in memory only (`running`). After a restart the games are gone, nothing is paid, and the table
 *    `quick_games` is used once at start-up to mark the old messages "ended at the restart".
 *  - Typed games (hangman, unscramble, speedtype, hidden-number, twenty-questions, emoji-guess) read the messages of the channel
 *    from the Games module's messageCreate (onMessage). The first correct answer wins; the winner is settled before anything
 *    is awaited, so two answers at the same moment pay once.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, AttachmentBuilder,
} = require('discord.js');
const { db, getSettings } = require('./db');
const { COLORS, embed, getTextChannel } = require('./util');
const trivia = require('./trivia');
const LV = require('./levels'); // trivia's and the flags' Easy, Medium, Hard and what each pays
const flagdata = require('./flagdata'); // each flag's own level and part of the world
const listedit = require('./listedit'); // the lists these games pick from, as each server set them (built-in items switched off, its own added)

db.exec(`CREATE TABLE IF NOT EXISTS quick_games (
  channel_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  message_id TEXT,
  game       TEXT NOT NULL,
  ends_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS game_rewards (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  coins    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, day)
)`);

/** Sub-command name → game kind. */
const SUBS = {
  trivia: 'trivia', hangman: 'hangman', unscramble: 'unscramble', speedtype: 'speedtype', 'hidden-number': 'hidden',
  'twenty-questions': 'twenty', 'emoji-guess': 'emoji', flag: 'flag',
};
const NAMES = {
  trivia: 'Trivia', hangman: 'Hangman', unscramble: 'Unscramble', speedtype: 'Speed typing', hidden: 'Hidden number',
  twenty: 'Twenty questions', emoji: 'Emoji guess', flag: 'Guess the flag',
};
const REWARD_DEFAULT = { trivia: 10, hangman: 5, unscramble: 5, speedtype: 5, hidden: 5, twenty: 5, emoji: 5, flag: 5 };
// how long each game runs (seconds)
const SECONDS = { trivia: 60, hangman: 300, unscramble: 60, speedtype: 30, hidden: 600, twenty: 900, emoji: 60, flag: 60 };
const MAX_WRONG = 6;
const MAX_QUESTIONS = 20;

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const fail = (msg) => Object.assign(new Error(msg), { expose: true });
const num = (v, d, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const rand = (n) => crypto.randomInt(n);
const unit = () => rand(2 ** 30) / 2 ** 30; // a random number from 0 up to (not including) 1, for listedit.pick()
const shuffle = (list) => { const a = [...list]; for (let n = a.length - 1; n > 0; n--) { const k = rand(n + 1); [a[n], a[k]] = [a[k], a[n]]; } return a; };

// ---------- settings ----------
const eco = () => require('./modules/economy')._internal; // eslint-disable-line global-require
const economyOn = (guildId) => Boolean(getSettings(guildId).economy?.enabled);
function conf(guildId) {
  const s = getSettings(guildId).games || {};
  const kinds = Object.keys(NAMES);
  return {
    on: Object.fromEntries(kinds.map((k) => [k, s[`${k}On`] !== false])),
    reward: Object.fromEntries(kinds.map((k) => [k, num(s[`${k}Reward`], REWARD_DEFAULT[k], 0, 100000)])),
    cap: num(s.dailyGameCap, 50, 0, 1000000),
    // The three lists come from the list editor (src/listedit.js): the built-in items that are on and the server's own.
    // A server that never opened the editor has the list its Games page held before (read from the old keys).
    sentences: listedit.inUse(guildId, 'speedtype').map((x) => x.text),
    emojis: listedit.inUse(guildId, 'emoji').map((x) => ({ emojis: x.emojis, answers: [x.answer, ...(x.others || [])] })),
    words: listedit.inUse(guildId, 'twenty').map((x) => x.word),
    countChannel: s.countChannel, wordChannel: s.wordChannel,
    // The level /game trivia and /game flag ask when the member picks none (Games → Quick games)
    level: { trivia: levelSetting(s.triviaLevel), flag: levelSetting(s.flagLevel) },
  };
}
/** A stored default level ('mixed', 'easy', 'medium', 'hard'); anything else is Mixed. */
const levelSetting = (v) => (['easy', 'medium', 'hard'].includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : 'mixed');
/** The level a member asked for with the command's `difficulty` option, else the server's default. */
const wantedLevel = (i, kind) => {
  let v = null;
  try { v = i.options?.getString?.('difficulty'); } catch { v = null; }
  return v ? levelSetting(v) : conf(i.guildId).level[kind];
};
/** "🦁👑 | the lion king | lion king" → { emojis, answers }. */
function parseEmojiLine(line) {
  const parts = String(line).split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const answers = parts.slice(1).map((a) => a.slice(0, 60)).filter((a) => normalize(a));
  return answers.length ? { emojis: parts[0].slice(0, 40), answers } : null;
}
/** Lower case, letters and digits only: "The Lion King!" = "thelionking". */
const normalize = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');

// ---------- the games that are running (memory only) ----------
const running = perServer(new Map()); // channel id → game
const finished = perServer(new Map()); // game id → { kind, winner, at }: a game that just ended, so a late press can be told who was first
let counter = 0;
const newId = () => `${Date.now().toString(36)}${(counter++).toString(36)}`;
const byId = (id) => [...running.values()].find((g) => g.id === id) || null;

const leftText = (g) => {
  const secs = Math.max(1, Math.round((g.endsAt - Date.now()) / 1000));
  if (secs < 90) return `about ${secs} second${secs === 1 ? '' : 's'}`;
  const mins = Math.round(secs / 60);
  return `about ${mins} minute${mins === 1 ? '' : 's'}`;
};

/**
 * Pays the reward of a game to a winner, inside the daily cap. Returns { paid, text } (text goes after the winner's name).
 * `level` (trivia and flag): the reward is what Easy pays, ×1.5 for Medium, ×2 for Hard (src/levels.js).
 */
function payReward(guild, userId, kind, level = null) {
  const c = conf(guild.id);
  const amount = level ? LV.pay(c.reward[kind], level) : c.reward[kind];
  if (!amount || !economyOn(guild.id)) return { paid: 0, text: '' };
  const day = require('./streaks').dayOf(guild.id);
  const used = db.prepare('SELECT coins FROM game_rewards WHERE guild_id = ? AND user_id = ? AND day = ?').get(guild.id, userId, day)?.coins || 0;
  const want = c.cap > 0 ? Math.min(amount, Math.max(0, c.cap - used)) : amount;
  if (want <= 0) return { paid: 0, text: ` (today’s limit of ${eco().money(guild.id, c.cap)} from games is reached)` };
  const got = eco().change(guild.id, userId, { cash: want }).cash;
  if (got <= 0) return { paid: 0, text: '' };
  db.prepare(`INSERT INTO game_rewards (guild_id, user_id, day, coins) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, day) DO UPDATE SET coins = coins + excluded.coins`).run(guild.id, userId, day, got);
  eco().audit(guild, userId, { cash: got }, `${NAMES[kind]} win${level ? ` (${LV.name(level)})` : ''}`).catch?.(() => {});
  return { paid: got, text: ` (+${eco().money(guild.id, got)})` };
}

const cut = (p) => ({ allowedMentions: { parse: [] }, ...p });
/** Answers a member's message as a reply; when the bot may not reply to it (no Read Message History), a normal message in the channel. Never throws. */
const replyTo = (message, payload) => Promise.resolve()
  .then(() => message.reply({ ...payload, allowedMentions: { parse: [], repliedUser: false } }))
  .catch(() => message.channel?.send?.({ ...payload, allowedMentions: { parse: [] } }))
  .catch(() => {});
const editMessage = (g, payload) => Promise.resolve(g.message?.edit?.(cut(payload))).catch(() => {});

/** Ends a game. `view` is what the game message becomes. Everything that settles the game happens before the first await. */
function finish(g, view, via = null) {
  g.over = true;
  clearTimeout(g.timer);
  if (running.get(g.channelId) === g) running.delete(g.channelId);
  finished.set(g.id, { kind: g.kind, winner: g.winner || null, at: Date.now(), g }); // g for Plain text
  for (const [id, f] of finished) if (Date.now() - f.at > 10 * 60e3) finished.delete(id); // only the last few minutes matter
  try { db.prepare('DELETE FROM quick_games WHERE channel_id = ? AND game = ?').run(g.channelId, g.kind); } catch { /* table is only a restart note */ }
  record(g);
  if (!view) return undefined;
  return via ? via.update(cut(view)) : editMessage(g, view);
}
/**
 * How a trivia question or a flag went in this server (asked, got right, wrong presses): one small write when the game
 * ends, read by the list editor as a hint for its level. Counts only, nothing about who played.
 */
function record(g) {
  if (!g.recordItem || g.recorded) return;
  g.recorded = true;
  try {
    db.prepare(`INSERT INTO quiz_record (guild_id, game, item, asked, won, wrong) VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(guild_id, game, item) DO UPDATE SET asked = asked + 1, won = won + excluded.won, wrong = wrong + excluded.wrong`)
      .run(g.guildId, g.kind, String(g.recordItem), g.winner ? 1 : 0, g.wrong || 0);
  } catch { /* a hint only */ }
}
/** { asked, won, wrong } of a question (its row id) or a flag (its code) in a server, or null. */
function recordOf(guildId, game, item) {
  try { return db.prepare('SELECT asked, won, wrong FROM quiz_record WHERE guild_id = ? AND game = ? AND item = ?').get(String(guildId), game, String(item)) || null; } catch { return null; }
}
function timeUp(g) {
  if (g.over) return;
  finish(g, g.timeoutView());
}

// ---------- starting a game ----------
function refusal(i, kind) {
  const c = conf(i.guildId);
  if (!c.on[kind]) return `${NAMES[kind]} is switched off in this server.`;
  if (i.channelId === c.countChannel) return 'This channel is for counting. Start the game in another channel.';
  if (i.channelId === c.wordChannel) return 'This channel is for the word chain. Start the game in another channel.';
  const busy = running.get(i.channelId);
  if (busy && !busy.over) return `🎮 There’s already a game running in this channel: **${NAMES[busy.kind]}** (${leftText(busy)} left). Wait for it to end, or play in another channel.`;
  return null;
}

/** A new game object: it has its id before the first view is built (the buttons carry the id). */
function newGame(i, kind, extra = {}) {
  return {
    ...extra, kind, id: newId(), guildId: i.guildId, channelId: i.channelId, starter: i.user.id, over: false,
    startedAt: Date.now(), endsAt: Date.now() + SECONDS[kind] * 1000,
  };
}

async function launch(i, g, view) {
  running.set(g.channelId, g); // before the first await: a second /game at the same moment is refused
  try {
    await i.reply(cut(view));
    g.message = await Promise.resolve(i.fetchReply?.()).catch(() => null);
  } catch (err) {
    if (running.get(g.channelId) === g) running.delete(g.channelId);
    throw err;
  }
  if (g.over) return undefined;
  g.timer = setTimeout(() => timeUp(g), SECONDS[g.kind] * 1000);
  g.timer.unref?.();
  try {
    db.prepare('INSERT OR REPLACE INTO quick_games (channel_id, guild_id, message_id, game, ends_at) VALUES (?, ?, ?, ?, ?)').run(g.channelId, g.guildId, g.message?.id || null, g.kind, g.endsAt);
  } catch { /* a restart note only */ }
  return undefined;
}

const rewardLine = (guildId, kind, level = null) => {
  const r = level ? LV.pay(conf(guildId).reward[kind], level) : conf(guildId).reward[kind];
  return r > 0 && economyOn(guildId) ? ` The winner gets ${eco().money(guildId, r)}.` : '';
};
const winText = (guild, userId, kind) => {
  const pay = payReward(guild, userId, kind);
  return `🏆 <@${userId}> wins!${pay.text}`;
};
const secondsText = (ms) => `${(Math.max(0, ms) / 1000).toFixed(2)} seconds`;

// ===== trivia =====
/**
 * The card through the helper (src/fold.js). The question, the level and its pay and the answer buttons outside the
 * fold; "How it pays" folded while it runs.
 */
function payParts(guildId, kind) {
  const c = conf(guildId);
  if (!economyOn(guildId) || !(c.reward[kind] > 0)) return null;
  const m = (n) => eco().money(guildId, n);
  return { label: 'How it pays', description: 'Easy, Medium and Hard, and the daily limit', lines: [
    `${LV.LEVELS.map((l) => `${LV.label(l)} ${m(LV.pay(c.reward[kind], l))}`).join(' · ')}`,
    'Mixed (the start) picks a level first, a third each. A level with nothing left falls back to the next one and pays what you asked for.',
    c.cap ? `At most ${m(c.cap)} a day from all quick games together.` : 'No daily limit for the quick games.',
  ] };
}
const answerButton = (id, label, state, right) => ({ id, label: String(label).slice(0, 80), style: state === 'open' ? 'primary' : right ? 'success' : 'secondary', disabled: state !== 'open' });
function cardBody(g, parts) {
  const fold = require('./fold');
  const out = fold.payload(parts, 'new', fold.plainId('quiz', [g.id]));
  return fold.options(out.bodies[0]);
}
function triviaParts(g, state, winner = null, pay = '') {
  const q = g.q;
  const credit = trivia.creditLine(q, g.guildId);
  const answers = g.order.map((orig) => trivia.answersOf(q)[orig]);
  const right = trivia.answersOf(q)[q.correct];
  const lines = [`**${q.question}**${credit ? `\n-# ${credit}` : ''}`];
  if (state === 'open') lines.push(`${g.fell ? `-# ${g.fell}\n` : ''}First correct answer wins.${rewardLine(g.guildId, 'trivia', g.level)} You have 60 seconds, one try each.`);
  else lines.push(`${state === 'won' ? `🏆 <@${winner}> got it right!${pay}` : '⏰ Time’s up! Nobody got it.'}\n✅ **${right}**${q.explanation ? `\n💡 ${q.explanation}` : ''}`);
  const how = state === 'open' ? payParts(g.guildId, 'trivia') : null;
  return {
    title: `🧠 Trivia · ${q.category} · ${LV.label(g.level)}`,
    accent: state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral,
    lines, sections: how ? [how] : [],
    buttons: answers.map((a, k) => answerButton(`games:qt:${g.id}:${k}`, a, state, g.order[k] === q.correct)),
  };
}
function triviaView(g, state, winner = null, pay = '') {
  g.lastView = { state, winner, pay };
  return cardBody(g, triviaParts(g, state, winner, pay));
}
async function launchTrivia(i) {
  const category = trivia.activeCategory(i.guildId);
  const q = trivia.pick(i.guildId, category, unit, wantedLevel(i, 'trivia'));
  if (!q) return i.reply(eph(`There are no trivia questions in the category **${category}** yet. An admin can pick another category on the website (Games → Trivia), and members can suggest questions with /trivia suggest.`));
  const pl = q.pickedLevel || { level: trivia.levelOf(q, i.guildId), fell: false };
  const fell = LV.fellLine(pl, `${LV.name(pl.wanted)} questions in ${category}`, 'question');
  const g = newGame(i, 'trivia', { q, order: shuffle([0, 1, 2, 3]), answered: new Set(), level: pl.level, fell, recordItem: q.id });
  g.timeoutView = () => triviaView(g, 'timeout');
  return launch(i, g, triviaView(g, 'open'));
}

// ===== flag =====
let flagCodes = null;
const SIMILAR = [['td', 'ro'], ['id', 'mc']];
/** The 194 sovereign states that have a flag in the flag-icons package (the flag pictures the bot already has). */
const SOVEREIGN = ('ad ae af ag al am ao ar at au az ba bb bd be bf bg bh bi bj bn bo br bs bt bw by bz ca cd cf cg ch ci cl cm cn co cr cu cv cy cz de dj dk dm do dz ec ee eg er es et fi fj fm fr ga gb gd ge gh gm gn gq gr gt gw gy '
  + 'hn hr ht hu id ie il in iq ir is it jm jo jp ke kg kh ki km kn kp kr kw kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mr mt mu mv mw mx my mz na ne ng ni nl no np nr nz om pa pe pg ph pk pl pt pw py qa ro rs ru rw '
  + 'sa sb sc sd se sg si sk sl sm sn so sr ss st sv sy sz td tg th tj tl tm tn to tr tt tv tz ua ug us uy uz va vc ve vn vu ws ye za zm zw').split(' ');
function flags() {
  if (flagCodes) return flagCodes;
  const names = require('./imagetools').countries();
  flagCodes = SOVEREIGN.filter((c) => names[c]).map((c) => ({ code: c, name: names[c] }));
  return flagCodes;
}
/** A flag's level in this server (the list editor's menu, else the bot's own: src/flagdata.js). */
const flagLevel = (guildId, code) => {
  try { return listedit.tuneOf(guildId, 'flag', code, 'level') || flagdata.levelOf(code); } catch { return flagdata.levelOf(code); }
};
/**
 * The flag a round asks and its three wrong answers, for the level `want` ('easy' … 'mixed'). The level comes first
 * (levels.choose(): a level with no flag on falls back); a Hard round's wrong answers come from the flag's own part of
 * the world (from anywhere when that part has fewer than three on). Never two flags of SIMILAR together.
 */
function flagRound(guildId, want, random = unit) {
  const all = flagsFor(guildId);
  const by = { 1: [], 2: [], 3: [] };
  for (const f of all) by[flagLevel(guildId, f.code)].push(f);
  const pick = LV.choose(want, (l) => by[l].length > 0, random);
  if (!pick) return null;
  const pool = by[pick.level];
  const right = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
  const fits = (o) => o.code !== right.code && !SIMILAR.some((p) => p.includes(o.code) && p.includes(right.code));
  const region = flagdata.regionOf(right.code);
  const near = pick.level === 3 ? shuffle(all.filter((o) => fits(o) && flagdata.regionOf(o.code) === region)) : [];
  const others = [];
  for (const o of [...near, ...shuffle(all)]) {
    if (others.length === 3) break;
    if (fits(o) && !others.some((x) => x.code === o.code)) others.push(o);
  }
  return { right, others, pick };
}
/** The flags this server left on in the list editor. The game needs four: with fewer every flag is used. */
function flagsFor(guildId) {
  const off = new Set(listedit.state(guildId, 'flag').off);
  if (!off.size) return flags();
  const on = flags().filter((f) => !off.has(f.code));
  return on.length >= 4 ? on : flags();
}
async function flagPicture(code) {
  const sharp = require('sharp'); // eslint-disable-line global-require
  const file = require.resolve(`flag-icons/flags/4x3/${code}.svg`, { paths: [__dirname] });
  return sharp(file, { density: 144 }).resize(480, 360, { fit: 'fill' }).png().toBuffer();
}
function flagParts(g, state, winner = null, pay = '') {
  const lines = [state === 'open'
    ? `${g.fell ? `-# ${g.fell}\n` : ''}Which country’s flag is this? First correct button wins.${rewardLine(g.guildId, 'flag', g.level)} You have 60 seconds, one try each.`
    : `${state === 'won' ? `🏆 <@${winner}> got it right!${pay}` : '⏰ Time’s up! Nobody got it.'}\n✅ **${g.options[g.rightAt].name}**`];
  const how = state === 'open' ? payParts(g.guildId, 'flag') : null;
  return {
    title: `🏳️ Guess the flag · ${LV.label(g.level)}`,
    accent: state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral,
    lines, media: [{ url: 'attachment://flag.png' }], sections: how ? [how] : [],
    buttons: g.options.map((o, k) => answerButton(`games:qf:${g.id}:${k}`, o.name, state, k === g.rightAt)),
  };
}
function flagView(g, state, winner = null, pay = '') {
  g.lastView = { state, winner, pay };
  return cardBody(g, flagParts(g, state, winner, pay));
}
// Plain text of a card: the game as it stands (kept 10 minutes after it ended)
require('./fold').define('quiz', {
  build(ctx, [id]) {
    const g = byId(id) || finished.get(id)?.g;
    if (!g || (g.kind !== 'trivia' && g.kind !== 'flag') || g.guildId !== ctx.guildId) return null;
    const v = g.lastView || { state: 'open' };
    const parts = g.kind === 'trivia' ? triviaParts(g, v.state, v.winner, v.pay) : flagParts(g, v.state, v.winner, v.pay);
    if (g.kind === 'flag') delete parts.media; // the picture is on the card itself
    return parts;
  },
});
async function launchFlag(i) {
  const all = flagsFor(i.guildId);
  if (all.length < 4) return i.reply(eph('I can’t find the flag pictures right now.'));
  const round = flagRound(i.guildId, wantedLevel(i, 'flag'));
  if (!round) return i.reply(eph('I can’t find the flag pictures right now.'));
  const { right, others, pick } = round;
  const options = shuffle([right, ...others]);
  const fell = LV.fellLine(pick, `${LV.name(pick.wanted)} flags`, 'flag');
  const g = newGame(i, 'flag', { options, rightAt: options.findIndex((o) => o.code === right.code), answered: new Set(), level: pick.level, fell, recordItem: right.code });
  g.timeoutView = () => flagView(g, 'timeout');
  const png = await flagPicture(right.code);
  return launch(i, g, { ...flagView(g, 'open'), files: [new AttachmentBuilder(png, { name: 'flag.png' })] });
}

/** A button of trivia (qt) or flag (qf): one try each, the first correct press wins. */
async function pressAnswer(i, id, k, kind) {
  const g = byId(id);
  if (!g) {
    const was = finished.get(id);
    if (was?.kind === kind && was.winner) return i.reply(eph(`Too late: <@${was.winner}> was first.`));
    return i.reply(eph(kind === 'trivia' ? 'This question is over.' : 'This game is over.'));
  }
  if (g.kind !== kind) return i.reply(eph('This game is over.'));
  if (g.answered.has(i.user.id)) return i.reply(eph('You already answered this one. One try each.'));
  g.answered.add(i.user.id);
  const slot = Number(k);
  const right = kind === 'trivia' ? g.order[slot] === g.q.correct : slot === g.rightAt;
  if (!right) {
    g.wrong = (g.wrong || 0) + 1; // for the question's record
    const given = kind === 'trivia' ? trivia.answersOf(g.q)[g.order[slot]] : g.options[slot]?.name;
    return i.reply(eph(`❌ **${given}** isn’t right. You only get one try, but the others can still answer.`));
  }
  g.winner = i.user.id;
  const pay = payReward(i.guild, i.user.id, kind, g.level || null).text;
  return finish(g, kind === 'trivia' ? triviaView(g, 'won', i.user.id, pay) : flagView(g, 'won', i.user.id, pay), i);
}

// ===== hangman =====
const STAGES = [
  ['  +---+', '  |   |', '      |', '      |', '      |', '      |'],
  ['  +---+', '  |   |', '  O   |', '      |', '      |', '      |'],
  ['  +---+', '  |   |', '  O   |', '  |   |', '      |', '      |'],
  ['  +---+', '  |   |', '  O   |', ' /|   |', '      |', '      |'],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', '      |', '      |'],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', ' /    |', '      |'],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', ' / \\  |', '      |'],
].map((s) => `${s.join('\n')}\n=========`);
let everyday = null;
/** The everyday words (src/wordlist-everyday.txt): small, so it stays in memory. */
function everydayWords() {
  if (!everyday) {
    try { everyday = fs.readFileSync(path.join(__dirname, 'wordlist-everyday.txt'), 'utf8').split('\n').map((w) => w.trim().toLowerCase()).filter((w) => /^[a-z]{5,9}$/.test(w)); } catch { everyday = []; }
  }
  return everyday;
}
/** A word for hangman or unscramble from this server's list (the everyday words that are on and its own words). */
function wordFor(guildId, channel) {
  const it = listedit.pick(guildId, 'words', { channel, random: unit });
  if (it) return it.word;
  const words = everydayWords();
  return words.length ? words[rand(words.length)] : null;
}
const hangmanShown = (g) => [...g.word].map((c) => (g.letters.has(c) ? c.toUpperCase() : '_')).join(' ');
function hangmanView(g, state, winner = null, pay = '') {
  const wrong = [...g.letters].filter((c) => !g.word.includes(c));
  const e = embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('🔤 Hangman');
  let text = `\`\`\`\n${STAGES[Math.min(MAX_WRONG, g.wrong)]}\n\`\`\`\n\`\`\`\n${state === 'open' ? hangmanShown(g) : [...g.word].join(' ').toUpperCase()}\n\`\`\``;
  text += `\n${g.wrong >= MAX_WRONG ? '' : `Wrong letters: ${wrong.length ? wrong.map((c) => c.toUpperCase()).join(' ') : 'none'} · ${MAX_WRONG - g.wrong} wrong guess${MAX_WRONG - g.wrong === 1 ? '' : 'es'} left\n`}`;
  if (state === 'open') text += `Type **one letter** per message, or the **whole word**. First to the word wins.${rewardLine(g.guildId, 'hangman')}`;
  else if (state === 'won') text += `🏆 <@${winner}> found **${g.word}**!${pay}`;
  else text += state === 'lost' ? `💀 Out of guesses. The word was **${g.word}**.` : `⏰ Time’s up. The word was **${g.word}**.`;
  return { embeds: [e.setDescription(text)], components: [] };
}
async function launchHangman(i) {
  const picked = wordFor(i.guildId, i.channel);
  if (!picked) return i.reply(eph('I can’t find my word list right now.'));
  const g = newGame(i, 'hangman', { word: picked, letters: new Set(), wrong: 0 });
  g.timeoutView = () => hangmanView(g, 'timeout');
  return launch(i, g, hangmanView(g, 'open'));
}
function onHangman(g, message) {
  const t = String(message.content || '').trim().toLowerCase();
  if (/^[a-z]$/.test(t)) {
    if (g.letters.has(t)) return true;
    g.letters.add(t);
    if (g.word.includes(t)) {
      if ([...g.word].every((c) => g.letters.has(c))) return win(g, message, (pay) => hangmanView(g, 'won', message.author.id, pay));
      message.react?.('✅')?.catch?.(() => {});
      editMessage(g, hangmanView(g, 'open'));
      return true;
    }
    g.wrong += 1;
    message.react?.('❌')?.catch?.(() => {});
    if (g.wrong >= MAX_WRONG) { finish(g, hangmanView(g, 'lost')); return true; }
    editMessage(g, hangmanView(g, 'open')); // the picture changes on every wrong guess
    return true;
  }
  if (/^[a-z]+$/.test(t) && t.length === g.word.length) {
    if (t === g.word) { [...g.word].forEach((c) => g.letters.add(c)); return win(g, message, (pay) => hangmanView(g, 'won', message.author.id, pay)); }
    message.react?.('❌')?.catch?.(() => {});
    return true;
  }
  return false;
}

/** Settles a typed game for the author of `message`: pays once, ends the game, marks the message. */
function win(g, message, viewFor) {
  g.winner = message.author.id;
  const pay = payReward(message.guild, g.winner, g.kind).text;
  message.react?.('🏆')?.catch?.(() => {});
  finish(g, viewFor(pay));
  return true;
}

// ===== unscramble =====
async function launchUnscramble(i) {
  const word = wordFor(i.guildId, i.channel);
  if (!word) return i.reply(eph('I can’t find my word list right now.'));
  let scrambled = word;
  for (let n = 0; n < 20 && scrambled === word; n++) scrambled = shuffle([...word]).join('');
  const g = newGame(i, 'unscramble', { word, scrambled });
  const view = (state, winner = null, pay = '') => ({
    embeds: [embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('🔀 Unscramble')
      .setDescription(state === 'open'
        ? `Put the letters in order to make a word:\n# ${[...scrambled].join(' ').toUpperCase()}\nFirst correct reply wins.${rewardLine(i.guildId, 'unscramble')} You have 60 seconds.`
        : `${state === 'won' ? `🏆 <@${winner}> got it: **${word}**!${pay}` : `⏰ Time’s up. The word was **${word}**.`}`)],
    components: [],
  });
  g.view = view;
  g.timeoutView = () => view('timeout');
  return launch(i, g, view('open'));
}
const sameLetters = (a, b) => a.length === b.length && [...a].sort().join('') === [...b].sort().join('');
function onUnscramble(g, message) {
  const t = String(message.content || '').trim().toLowerCase();
  if (!/^[a-z]{3,12}$/.test(t)) return false;
  // the word itself, or another real word with the same letters (the scramble can make a different word)
  if (t === g.word || (sameLetters(t, g.word) && require('./wordchain').loadList(db).has(t))) return win(g, message, (pay) => g.view('won', message.author.id, pay));
  return false;
}

// ===== speedtype =====
async function launchSpeedtype(i) {
  const picked = listedit.pick(i.guildId, 'speedtype', { channel: i.channel, random: unit }); // the server's list (src/listedit.js)
  if (!picked) return i.reply(eph('There are no sentences on the list yet. An admin can add some on the website (Games → Quick games).'));
  const sentence = picked.text;
  const g = newGame(i, 'speedtype', { sentence });
  g.view = (state, winner = null, pay = '', took = 0) => ({
    embeds: [embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('⌨️ Speed typing')
      .setDescription(state === 'open'
        ? `Copy this sentence **exactly**, as fast as you can:\n\`\`\`\n${sentence}\n\`\`\`\nThe fastest correct copy wins.${rewardLine(i.guildId, 'speedtype')} You have 30 seconds.`
        : `\`\`\`\n${sentence}\n\`\`\`\n${state === 'won' ? `🏆 <@${winner}> typed it in **${secondsText(took)}**!${pay}` : '⏰ Time’s up. Nobody typed it right.'}`)],
    components: [],
  });
  g.timeoutView = () => g.view('timeout');
  return launch(i, g, g.view('open'));
}
function onSpeedtype(g, message) {
  if (String(message.content || '').trim() !== g.sentence) return false;
  const posted = g.message?.createdTimestamp ?? g.startedAt;
  const took = (message.createdTimestamp ?? Date.now()) - posted;
  return win(g, message, (pay) => g.view('won', message.author.id, pay, took));
}

// ===== hidden number =====
async function launchHidden(i) {
  const g = newGame(i, 'hidden', { number: rand(100) + 1, guesses: 0 });
  g.view = (state, winner = null, pay = '') => ({
    embeds: [embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('🔢 Hidden number')
      .setDescription(state === 'open'
        ? `I’m thinking of a number from **1 to 100**. Type your guess in the chat; I’ll say higher or lower. First to guess it wins.${rewardLine(i.guildId, 'hidden')} The game ends in 10 minutes.`
        : state === 'won' ? `🏆 <@${winner}> guessed **${g.number}** after ${g.guesses} guess${g.guesses === 1 ? '' : 'es'} in total!${pay}` : `⏰ Time’s up. The number was **${g.number}**.`)],
    components: [],
  });
  g.timeoutView = () => g.view('timeout');
  return launch(i, g, g.view('open'));
}
function onHidden(g, message) {
  const t = String(message.content || '').trim();
  if (!/^\d{1,3}$/.test(t)) return false;
  const n = Number(t);
  if (n < 1 || n > 100) return false;
  g.guesses += 1;
  if (n === g.number) return win(g, message, (pay) => g.view('won', message.author.id, pay));
  const say = n < g.number ? '⬆️ Higher!' : '⬇️ Lower!';
  replyTo(message, { content: say });
  return true;
}

// ===== emoji guess =====
async function launchEmoji(i) {
  const picked = listedit.pick(i.guildId, 'emoji', { channel: i.channel, random: unit });
  if (!picked) return i.reply(eph('There are no emoji puzzles on the list yet. An admin can add some on the website (Games → Quick games).'));
  const puzzle = { emojis: picked.emojis, answers: [picked.answer, ...(picked.others || [])] };
  const g = newGame(i, 'emoji', { puzzle });
  g.view = (state, winner = null, pay = '') => ({
    embeds: [embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('🎭 Emoji guess')
      .setDescription(state === 'open'
        ? `What do these emojis mean?\n# ${puzzle.emojis}\nType your answer. First correct reply wins.${rewardLine(i.guildId, 'emoji')} You have 60 seconds.`
        : `${puzzle.emojis}\n${state === 'won' ? `🏆 <@${winner}> got it: **${puzzle.answers[0]}**!${pay}` : `⏰ Time’s up. It was **${puzzle.answers[0]}**.`}`)],
    components: [],
  });
  g.timeoutView = () => g.view('timeout');
  return launch(i, g, g.view('open'));
}
function onEmoji(g, message) {
  const t = normalize(message.content);
  if (!t || !g.puzzle.answers.some((a) => normalize(a) === t)) return false;
  return win(g, message, (pay) => g.view('won', message.author.id, pay));
}

// ===== twenty questions =====
const q20Row = (g, qid) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`games:q20:${g.id}:${qid}:y`).setLabel('Yes').setStyle(ButtonStyle.Success),
  new ButtonBuilder().setCustomId(`games:q20:${g.id}:${qid}:n`).setLabel('No').setStyle(ButtonStyle.Danger),
);
async function launchTwenty(i) {
  const picked = listedit.pick(i.guildId, 'twenty', { channel: i.channel, random: unit });
  if (!picked) return i.reply(eph('There are no secret words on the list yet. An admin can add some on the website (Games → Quick games).'));
  const g = newGame(i, 'twenty', { word: picked.word, asked: 0, questions: new Map(), knowers: new Set([i.user.id]) });
  g.view = (state, winner = null, pay = '') => ({
    embeds: [embed(state === 'open' ? COLORS.primary : state === 'won' ? COLORS.success : COLORS.neutral).setTitle('❓ Twenty questions')
      .setDescription(state === 'open'
        ? `<@${g.starter}> got a secret word. Ask yes-or-no questions by **starting your message with ?** (at most ${MAX_QUESTIONS}). <@${g.starter}> or a moderator answers with the buttons. To guess, just type the word.${rewardLine(i.guildId, 'twenty')} The game ends in 15 minutes.`
        : state === 'won' ? `🏆 <@${winner}> guessed it: **${g.word}**!${pay}` : `⏰ Time’s up. The secret word was **${g.word}**.`)],
    components: state === 'open' ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`games:q20show:${g.id}`).setLabel('🔒 Show the word (starter and moderators)').setStyle(ButtonStyle.Secondary))] : [],
  });
  g.timeoutView = () => g.view('timeout');
  return launch(i, g, g.view('open'));
}
function onTwenty(g, message) {
  const text = String(message.content || '').trim();
  if (text.startsWith('?')) {
    const question = text.replace(/^\?+\s*/, '').slice(0, 200);
    if (question.length < 2) return false;
    if (g.knowers.has(message.author.id)) return true; // the starter and anyone who looked at the word don't ask
    if (g.asked >= MAX_QUESTIONS) { message.react?.('🚫')?.catch?.(() => {}); return true; }
    g.asked += 1;
    const qid = g.asked;
    g.questions.set(qid, { user: message.author.id, text: question });
    const payload = { content: `❓ <@${message.author.id}> asks (${qid}/${MAX_QUESTIONS}): **${question}**`, components: [q20Row(g, qid)], allowedMentions: { parse: [] } };
    replyTo(message, payload);
    return true;
  }
  const guess = normalize(text);
  if (!guess || guess !== normalize(g.word) || g.knowers.has(message.author.id)) return false;
  return win(g, message, (pay) => g.view('won', message.author.id, pay));
}

// ---------- messages of the channel ----------
const HANDLERS = { hangman: onHangman, unscramble: onUnscramble, speedtype: onSpeedtype, hidden: onHidden, twenty: onTwenty, emoji: onEmoji };
/** Called by the Games module for every member message. Returns true when the message was part of a running game. */
async function onMessage(message) {
  const g = running.get(message.channel?.id);
  if (!g || g.over || !HANDLERS[g.kind]) return false;
  if (message.author?.bot) return false;
  return HANDLERS[g.kind](g, message);
}

// ---------- buttons ----------
const components = {
  async qt(i, [id, k]) { return pressAnswer(i, id, k, 'trivia'); },
  async qf(i, [id, k]) { return pressAnswer(i, id, k, 'flag'); },
  /** Twenty questions: the starter or a moderator shows the word to themselves. */
  async q20show(i, [id]) {
    const g = byId(id);
    if (!g || g.over || g.kind !== 'twenty') return i.reply(eph('This game is over.'));
    if (i.user.id !== g.starter && !trivia.isStaff(i.member, i.guildId)) return i.reply(eph('Only the person who started the game and the moderators can see the word.'));
    g.knowers.add(i.user.id);
    return i.reply(eph(`🤫 The secret word is **${g.word}**. Answer the questions with the Yes and No buttons. You can’t guess it yourself any more.`));
  },
  /** Twenty questions: Yes or No under a question. */
  async q20(i, [id, qid, answer]) {
    const g = byId(id);
    if (!g || g.over || g.kind !== 'twenty') return i.reply(eph('This game is over.'));
    if (i.user.id !== g.starter && !trivia.isStaff(i.member, i.guildId)) return i.reply(eph('Only the person who started the game or a moderator can answer.'));
    g.knowers.add(i.user.id);
    const q = g.questions.get(Number(qid));
    if (!q) return i.reply(eph('I lost that question.'));
    return i.update(cut({ content: `❓ <@${q.user}> asked (${qid}/${MAX_QUESTIONS}): **${q.text}**\n${answer === 'y' ? '✅ **Yes**' : '❌ **No**'}`, components: [] }));
  },
};

const LAUNCH = {
  trivia: launchTrivia, hangman: launchHangman, unscramble: launchUnscramble, speedtype: launchSpeedtype, hidden: launchHidden,
  twenty: launchTwenty, emoji: launchEmoji, flag: launchFlag,
};
/** /game <sub> for the eight quick games. */
async function start(i, sub) {
  const kind = SUBS[sub];
  const no = refusal(i, kind);
  if (no) return i.reply(eph(no));
  return LAUNCH[kind](i);
}

/** At start-up: every game that was running is over. Nothing is paid; the old messages say so. Old reward rows are cleaned. */
async function init(client) {
  running.clear();
  const rows = db.prepare('SELECT * FROM quick_games').all();
  db.prepare('DELETE FROM quick_games').run();
  db.prepare('DELETE FROM game_rewards WHERE day < ?').run(new Date(Date.now() - 3 * 86400e3).toISOString().slice(0, 10));
  for (const r of rows) {
    try {
      const guild = client.guilds.cache.get(r.guild_id);
      const channel = guild && await getTextChannel(guild, r.channel_id);
      const msg = channel && r.message_id && await channel.messages.fetch(r.message_id).catch(() => null);
      if (msg) await msg.edit({ content: '⚠️ This game ended when the bot restarted. Nothing was paid.', components: [], allowedMentions: { parse: [] } });
    } catch { /* the message is gone: nothing to mark */ }
  }
}

module.exports = {
  SUBS, NAMES, SECONDS, MAX_QUESTIONS, start, onMessage, components, init, conf, parseEmojiLine, normalize, everydayWords, flags, running, payReward,
  allFlags: flags, flagsFor, // every flag (the list editor's built-in items) and the ones a server left on
  flagLevel, flagRound, recordOf, wantedLevel, levelSetting, // Difficulty levels
  _internal: { running, finished, byId, shuffle, STAGES, SOVEREIGN, wordFor },
};
