/**
 * Games: /game tictactoe, /game connect4, /game hotpotato, /game top, plus a counting channel and a word chain channel.
 *
 * Board games and hot potato live in memory while they run (they take minutes); if the bot restarts in the
 * middle, the game is gone and bets that were taken are given back at start-up (table game_bets).
 * Coin bets and prizes use the Economy module; without it, games are played for fun only.
 *
 * Hot potato posts a new message on every throw (the old one is edited to say the potato was passed on); the word chain
 * keeps its rules in the channel topic and the live chain in one pinned message, knows words that are not in its list
 * by asking the dictionary service (and saves them), and a moderator can accept a word with a button. The word list
 * code is in src/wordchain.js.
 *
 * Eight quick games under /game (trivia, hangman, unscramble, speedtype, hidden-number, twenty-questions, emoji-guess,
 * flag; src/quickgames.js) and /trivia suggest with the trivia questions and their review (src/trivia.js).
 *
 * Hot potato keeps the start message and removes the previous throw message when it posts the next one (see
 * replaceLive()), so the channel holds the start message, the explosions and one live potato instead of a message per
 * throw.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, PermissionFlagsBits,
} = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed } = require('../util');
// The five messages the counting channel posts by itself are custom responses (src/messages.js), worded per server on
// Games → Counting.
const T = require('../messages').defineMessages('games', {
  'count.milestone': { label: 'Counting: a number to celebrate is reached', default: '🎉 We reached **{number}**!', vars: ['number'] },
  'count.ruined': { label: 'Counting: a mistake, and the count starts again', default: '❌ {user} ruined it at **{number}**. {why} Start again from **1**. (Record: {record})', vars: ['user', 'number', 'why', 'record'] },
  'count.wrong': { label: 'Counting: a mistake, and the count goes on', default: '❌ {why} Keep going from {number}.', vars: ['why', 'number'] },
  'count.saveEarned': { label: 'Counting: a member earned a save', default: '🛟 {user} earned a save ({saves}/3).', vars: ['user', 'saves'] },
  'count.saveUsed': { label: 'Counting: a save was used on a mistake', default: '🛟 {user} used a save ({left} left). {why} The count stays at {number}.', vars: ['user', 'left', 'why', 'number'] },
});
const L = require('../gamelogic');
const { ackUpdate, finishUpdate } = require('../ack');
const quick = require('../quickgames');
const trivia = require('../trivia');
const LV = require('../levels'); // the difficulty option of /game trivia and /game flag
const TW = require('../twists'); // twists for the word chain and the counting channel
/** "Trivia: Easy 10, Medium 15, Hard 20 · Guess the flag: …" with this server's rewards (Games → Quick games). */
function levelPays(guildId) {
  const c = require('../quickgames').conf(guildId);
  const money = (n) => { try { return require('./economy')._internal.money(guildId, n); } catch { return `🪙 ${n}`; } };
  const line = (kind, name) => `${name}: ${LV.LEVELS.map((l) => `${LV.name(l)} ${money(LV.pay(c.reward[kind], l))}`).join(', ')}`;
  return [line('trivia', 'Trivia'), line('flag', 'Guess the flag'), c.cap ? `At most ${money(c.cap)} a day from all quick games together.` : 'No daily limit for the quick games.'];
}

db.exec(`CREATE TABLE IF NOT EXISTS game_stats (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  game     TEXT NOT NULL,
  wins     INTEGER NOT NULL DEFAULT 0,
  losses   INTEGER NOT NULL DEFAULT 0,
  draws    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, game)
);
CREATE TABLE IF NOT EXISTS game_bets (
  game_id  TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  amount   INTEGER NOT NULL,
  PRIMARY KEY (game_id, user_id)
);
CREATE TABLE IF NOT EXISTS game_roles (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  role_id  TEXT NOT NULL,
  ends_at  INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, role_id)
);
CREATE TABLE IF NOT EXISTS counting_state (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  current    INTEGER NOT NULL DEFAULT 0,
  last_user  TEXT,
  record     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, channel_id)
);
CREATE TABLE IF NOT EXISTS counting_users (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  counts   INTEGER NOT NULL DEFAULT 0,
  mistakes INTEGER NOT NULL DEFAULT 0,
  saves    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS wordchain_state (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  last_word  TEXT,
  last_user  TEXT,
  length     INTEGER NOT NULL DEFAULT 0,
  record     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, channel_id)
);
CREATE TABLE IF NOT EXISTS wordchain_used (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  word       TEXT NOT NULL,
  PRIMARY KEY (guild_id, channel_id, word)
);
CREATE TABLE IF NOT EXISTS wordchain_pin (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (guild_id, channel_id)
)`);
// Who played each word (for the pinned message)
try { db.exec('ALTER TABLE wordchain_used ADD COLUMN user_id TEXT'); } catch { /* already there */ }

const settingsOf = (guildId) => getSettings(guildId).games;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...(type ? { _type: type } : {}) });
const fail = (msg) => Object.assign(new Error(msg), { expose: true });

// ---------- coins (Economy module) ----------
const eco = () => require('./economy')._internal; // eslint-disable-line global-require
const economyOn = (guildId) => Boolean(getSettings(guildId).economy?.enabled);
const money = (guildId, n) => (economyOn(guildId) ? eco().money(guildId, n) : `${n} coins`);
function pay(guild, userId, amount, reason) {
  if (!amount || !economyOn(guild.id)) return 0;
  const got = eco().change(guild.id, userId, { cash: amount }).cash;
  eco().audit(guild, userId, { cash: got }, reason).catch?.(() => {});
  return got;
}
/**
 * A bet pot lands in full, past the cash maximum. It is the players' own stakes: the winner's own coins and the coins
 * taken from the other player.
 */
function payInFull(guild, userId, amount, reason) {
  if (!amount) return 0;
  const got = eco().landInFull(guild.id, userId, amount);
  eco().audit(guild, userId, { cash: got }, reason).catch?.(() => {});
  return got;
}
/** Takes a bet from someone; throws a friendly message when they can't pay. */
function takeBet(guild, gameId, userId, amount) {
  if (!amount) return;
  const a = eco().account(guild.id, userId);
  if (a.balance < amount) throw fail(`<@${userId}> doesn’t have ${money(guild.id, amount)} in cash.`);
  eco().change(guild.id, userId, { cash: -amount });
  db.prepare('INSERT OR REPLACE INTO game_bets (game_id, guild_id, user_id, amount) VALUES (?, ?, ?, ?)').run(gameId, guild.id, userId, amount);
}
const leftBets = db.prepare('SELECT * FROM game_bets').all(); // what the last run left behind
const clearBets = (gameId) => db.prepare('DELETE FROM game_bets WHERE game_id = ?').run(gameId);
function refundBets(guild, gameId) {
  for (const b of db.prepare('SELECT * FROM game_bets WHERE game_id = ?').all(gameId)) eco().landInFull(guild.id, b.user_id, b.amount); // own stake back in full
  clearBets(gameId);
}

function stat(guildId, userId, game, result) {
  if (!userId || userId === 'bot') return;
  const col = { win: 'wins', loss: 'losses', draw: 'draws' }[result];
  db.prepare(`INSERT INTO game_stats (guild_id, user_id, game, ${col}) VALUES (?, ?, ?, 1)
    ON CONFLICT(guild_id, user_id, game) DO UPDATE SET ${col} = ${col} + 1`).run(guildId, userId, game);
}

// ---------- board games ----------
const games = perServer(new Map()); // id -> game
let nextId = 1;
const newId = () => `${Date.now().toString(36)}${(nextId++).toString(36)}`;
const NAMES = { ttt: 'Tic-tac-toe', c4: 'Connect 4' };
const MARKS = { ttt: ['❌', '⭕'], c4: ['🔴', '🟡'] };

function boardView(g, note = '') {
  const players = g.players.map((p, n) => `${MARKS[g.kind][n]} ${p === 'bot' ? 'the bot' : `<@${p}>`}`).join('  vs  ');
  const pot = g.bet ? `\n-# Pot: ${money(g.guildId, g.bet * 2)}` : '';
  const status = g.over ? note : `${note ? `${note}\n` : ''}Turn: ${MARKS[g.kind][g.turn]} ${g.players[g.turn] === 'bot' ? 'the bot' : `<@${g.players[g.turn]}>`} · <t:${Math.floor(g.deadline / 1000)}:R>`;
  const e = embed(g.over ? COLORS.neutral : COLORS.primary).setTitle(NAMES[g.kind]).setDescription(`${players}${pot}\n\n${g.kind === 'c4' ? `${L.c4Text(g.board)}\n\n` : ''}${status}`);
  const rows = [];
  if (g.kind === 'ttt') {
    for (let r = 0; r < 3; r++) {
      rows.push(new ActionRowBuilder().addComponents(...[0, 1, 2].map((c) => {
        const n = r * 3 + c;
        const v = g.board[n];
        return new ButtonBuilder().setCustomId(`games:t:${g.id}:${n}`).setStyle(v === null ? ButtonStyle.Secondary : v === 0 ? ButtonStyle.Danger : ButtonStyle.Primary)
          .setLabel(v === null ? '·' : MARKS.ttt[v]).setDisabled(g.over || v !== null);
      })));
    }
  } else {
    const full = (c) => g.board[0][c] !== null;
    const btn = (c) => new ButtonBuilder().setCustomId(`games:c:${g.id}:${c}`).setLabel(String(c + 1)).setStyle(ButtonStyle.Secondary).setDisabled(g.over || full(c));
    rows.push(new ActionRowBuilder().addComponents(...[0, 1, 2, 3].map(btn)));
    rows.push(new ActionRowBuilder().addComponents(...[4, 5, 6].map(btn)));
  }
  return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
}

function finish(g, guild, result) {
  g.over = true;
  clearTimeout(g.timer);
  games.delete(g.id);
  const s = settingsOf(g.guildId);
  if (result === 'draw') {
    g.players.forEach((p) => stat(g.guildId, p, g.kind, 'draw'));
    if (g.bet) refundBets(guild, g.id);
    return `It’s a draw!${g.bet ? ' Everyone gets their bet back.' : ''}`;
  }
  const winner = g.players[result];
  const loser = g.players[1 - result];
  stat(g.guildId, winner, g.kind, 'win');
  stat(g.guildId, loser, g.kind, 'loss');
  let prize = '';
  if (g.bet) {
    clearBets(g.id);
    const got = payInFull(guild, winner, g.bet * 2, `${NAMES[g.kind]} win`); // both stakes land in full (RB1)
    prize = ` and gets ${money(g.guildId, got)}`; // not "wins and wins"
  } else if (winner !== 'bot' && loser !== 'bot' && s.winReward > 0) {
    const got = pay(guild, winner, s.winReward, `${NAMES[g.kind]} win`);
    if (got) prize = ` and gets ${money(g.guildId, got)}`;
  }
  return `🏆 ${winner === 'bot' ? 'The bot wins' : `<@${winner}> wins${prize}`}!`;
}

function armTimer(g, message) {
  clearTimeout(g.timer);
  const secs = Math.max(30, Math.min(600, Number(settingsOf(g.guildId).turnSeconds) || 120));
  g.deadline = Date.now() + secs * 1000;
  g.timer = setTimeout(() => {
    if (g.over) return;
    const late = g.turn;
    const note = `⏰ ${g.players[late] === 'bot' ? 'The bot' : `<@${g.players[late]}>`} took too long. ${finish(g, message.guild, 1 - late)}`;
    message.edit(boardView(g, note)).catch(() => {});
  }, secs * 1000);
  g.timer.unref?.();
}

/** One move; returns the note to show. Throws for a move that isn't allowed. */
function play(g, guild, userId, spot) {
  if (g.over) throw fail('This game is over.');
  if (!g.players.includes(userId)) throw fail('You’re not in this game. Start your own with /game.');
  if (g.players[g.turn] !== userId) throw fail('It’s not your turn.');
  const doMove = (who, at) => {
    if (g.kind === 'ttt') {
      if (g.board[at] !== null) throw fail('That square is taken.');
      g.board[at] = who;
      return L.tttWinner(g.board);
    }
    if (L.c4Drop(g.board, at, who) < 0) throw fail('That column is full.');
    return L.c4Winner(g.board);
  };
  let result = doMove(g.turn, spot);
  if (result !== null) return finish(g, guild, result);
  g.turn = 1 - g.turn;
  if (g.players[g.turn] === 'bot') {
    const at = g.kind === 'ttt' ? L.tttBotMove(g.board, g.turn) : c4BotMove(g.board, g.turn);
    result = doMove(g.turn, at);
    if (result !== null) return finish(g, guild, result);
    g.turn = 1 - g.turn;
  }
  return '';
}
function c4BotMove(b, me) {
  const free = [...Array(L.COLS).keys()].filter((c) => b[0][c] === null);
  const tryFor = (who) => free.find((c) => { const t = b.map((r) => [...r]); L.c4Drop(t, c, who); return L.c4Winner(t) === who; });
  const w = tryFor(me);
  if (w !== undefined) return w;
  const block = tryFor(1 - me);
  if (block !== undefined) return block;
  const mid = free.filter((c) => c >= 2 && c <= 4);
  const pool = mid.length && Math.random() < 0.6 ? mid : free;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function startBoard(i, kind) {
  const s = settingsOf(i.guildId);
  const opponent = i.options.getUser('opponent');
  const bet = i.options.getInteger('bet') || 0;
  if (opponent?.id === i.user.id) return i.reply(eph('You can’t play against yourself. Leave “opponent” empty to play against the bot.'));
  const vsBot = !opponent || opponent.id === i.client.user.id;
  if (vsBot && !s.vsBot) return i.reply(eph('Playing against the bot is switched off here. Pick an opponent.'));
  if (!vsBot && opponent.bot) return i.reply(eph('You can’t play against another bot.'));
  if (bet) {
    if (vsBot) return i.reply(eph('Bets only work against another member.'));
    if (!s.betsOn || !economyOn(i.guildId)) return i.reply(eph('Bets are switched off here (or the Economy module is off).'));
    if (bet > (Number(s.maxBet) || 0)) return i.reply(eph(`The most you can bet is ${money(i.guildId, s.maxBet)}.`));
    if (eco().account(i.guildId, i.user.id).balance < bet) return i.reply(eph(`You don’t have ${money(i.guildId, bet)} in cash.`));
  }
  const g = {
    id: newId(), kind, guildId: i.guildId, bet, turn: 0, over: false,
    players: [i.user.id, vsBot ? 'bot' : opponent.id],
    board: kind === 'ttt' ? Array(9).fill(null) : L.c4New(),
  };
  if (vsBot) {
    games.set(g.id, g);
    await i.reply(boardView({ ...g, deadline: Date.now() + (Number(s.turnSeconds) || 120) * 1000 }));
    armTimer(g, await i.fetchReply());
    return i.editReply(boardView(g));
  }
  g.pending = true;
  games.set(g.id, g);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`games:accept:${g.id}`).setLabel('Play').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`games:decline:${g.id}`).setLabel('No thanks').setStyle(ButtonStyle.Secondary),
  );
  await i.reply({
    content: `<@${opponent.id}>, <@${i.user.id}> challenges you to **${NAMES[kind]}**${bet ? ` for ${money(i.guildId, bet)} each (winner takes ${money(i.guildId, bet * 2)})` : ''}. The challenge ends in 2 minutes.`,
    components: [row], plain: true, allowedMentions: { users: [opponent.id] },
  });
  setTimeout(() => {
    if (games.get(g.id)?.pending) {
      games.delete(g.id);
      i.editReply({ content: `The ${NAMES[kind]} challenge to <@${opponent.id}> ran out.`, components: [], allowedMentions: { parse: [] } }).catch(() => {});
    }
  }, 120e3).unref?.();
  return undefined;
}

// ---------- hot potato ----------
const potatoes = perServer(new Map()); // id -> round
function potatoView(p, note = '') {
  const list = p.players.map((u) => `<@${u}>`).join(', ') || '_nobody yet_';
  if (p.phase === 'join') {
    return {
      embeds: [embed(COLORS.warning).setTitle('🥔 Hot potato').setDescription(`Press **Join** to play. The game starts <t:${Math.floor(p.startAt / 1000)}:R>.\n\nPlayers (${p.players.length}): ${list}${note ? `\n\n${note}` : ''}`)],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`games:pjoin:${p.id}`).setLabel('Join').setStyle(ButtonStyle.Success))],
      allowedMentions: { parse: [] },
    };
  }
  if (p.phase === 'over') {
    return { embeds: [embed(COLORS.neutral).setTitle('🥔 Hot potato').setDescription(note)], components: [], allowedMentions: { parse: [] } };
  }
  const comps = [];
  if (p.passMode === 'holder picks') {
    const others = p.players.filter((u) => u !== p.holder);
    comps.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`games:ppick:${p.id}`).setPlaceholder('Throw the potato to…')
      .addOptions(others.slice(0, 25).map((u) => ({ label: p.names[u] || u, value: u })))));
  } else {
    comps.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`games:ppass:${p.id}`).setLabel('Throw the potato!').setStyle(ButtonStyle.Danger)));
  }
  return {
    embeds: [embed(COLORS.warning).setTitle('🥔 Hot potato').setDescription(`<@${p.holder}> has the potato! Throw it away before it explodes.\n\nStill in (${p.players.length}): ${list}${note ? `\n\n${note}` : ''}`)],
    components: comps,
    allowedMentions: { parse: [] },
  };
}
/** A throw that is over. The names stay and the button goes, so the chat does not fill with potatoes that look alive. */
function potatoPassedView(thrown) {
  return { embeds: [embed(COLORS.neutral).setTitle('🥔 Hot potato').setDescription(`${thrown}\nThe potato was passed on.`)], components: [], allowedMentions: { parse: [] } };
}
/** A member gets the prize three times a day: two people who keep playing each other would make coins out of nothing. */
const POTATO_PRIZES = 3;
const potatoWins = perServer(new Map()); // guild:user → { day, n }
function potatoPrize(guildId, userId) {
  const key = `${guildId}:${userId}`;
  const day = require('../streaks').dayOf(guildId);
  const had = potatoWins.get(key);
  const n = had?.day === day ? had.n : 0;
  if (n >= POTATO_PRIZES) return false;
  potatoWins.set(key, { day, n: n + 1 });
  if (potatoWins.size > 5000) potatoWins.delete(potatoWins.keys().next().value);
  return true;
}
const randBetween = (a, b) => a + Math.random() * (b - a);
function potatoFuse(p, message) {
  const s = settingsOf(p.guildId);
  const min = Math.max(5, Number(s.potatoMin) || 30);
  const max = Math.max(min, Number(s.potatoMax) || 120);
  clearTimeout(p.timer);
  p.timer = setTimeout(() => explode(p, p.message || message).catch(() => {}), randBetween(min, max) * 1000);
  p.timer.unref?.();
}
async function explode(p, message) {
  if (p.sending) await p.sending.catch(() => {}); // a throw is being posted: the explosion goes on the new message
  message = p.message || message; // the live message is the newest one
  const s = settingsOf(p.guildId);
  const loser = p.holder;
  p.players = p.players.filter((u) => u !== loser);
  let what = '';
  if (s.potatoLoser === 'joke role' && s.potatoRole) {
    const m = await message.guild.members.fetch(loser).catch(() => null);
    if (m && await m.roles.add(s.potatoRole, 'Hot potato').then(() => true).catch(() => false)) {
      db.prepare('INSERT OR REPLACE INTO game_roles (guild_id, user_id, role_id, ends_at) VALUES (?, ?, ?, ?)').run(p.guildId, loser, s.potatoRole, Date.now() + (Number(s.potatoRoleMinutes) || 10) * 60e3);
      what = ` and gets <@&${s.potatoRole}> for ${Number(s.potatoRoleMinutes) || 10} minutes`;
    }
  } else if (s.potatoLoser === 'lose coins' && economyOn(p.guildId) && s.potatoFine > 0) {
    const fine = Math.min(Number(s.potatoFine), Math.max(0, eco().account(p.guildId, loser).balance));
    if (fine > 0) {
      eco().change(p.guildId, loser, { cash: -fine });
      what = ` and loses ${money(p.guildId, fine)}`;
    }
  }
  stat(p.guildId, loser, 'potato', 'loss');
  const boom = `💥 The potato exploded in <@${loser}>’s hands${what}!`;
  if (p.players.length <= 1) {
    p.phase = 'over';
    potatoes.delete(p.id);
    const winner = p.players[0];
    let prize = '';
    if (winner) {
      stat(p.guildId, winner, 'potato', 'win');
      const got = potatoPrize(p.guildId, winner) ? pay(message.guild, winner, Number(s.potatoPrize) || 0, 'Hot potato win') : 0;
      if (got) prize = ` and wins ${money(p.guildId, got)}`;
      require('../achievements').unlockFor({ guild: message.guild, userId: winner, channel: message.channel }, 'hot_hands').catch(() => {});
    }
    return message.edit(potatoView(p, `${boom}\n\n🏆 ${winner ? `<@${winner}> is the last one standing${prize}!` : 'Nobody is left.'}`));
  }
  p.holder = p.players[Math.floor(Math.random() * p.players.length)];
  potatoFuse(p, message);
  p.keepLast = true; // this message now carries the explosion: the next throw takes its button away but keeps it in the channel
  return message.edit(potatoView(p, `${boom}\nA new potato goes to <@${p.holder}>…`));
}
async function startPotato(i) {
  const s = settingsOf(i.guildId);
  const join = Math.max(10, Math.min(120, Number(s.potatoJoinSeconds) || 30));
  const p = { id: newId(), guildId: i.guildId, phase: 'join', players: [i.user.id], names: { [i.user.id]: i.member?.displayName || i.user.username }, passMode: s.potatoPass, startAt: Date.now() + join * 1000 };
  potatoes.set(p.id, p);
  await i.reply(potatoView(p));
  const message = await i.fetchReply();
  p.message = message;
  p.startMessage = message; // the original start message stays in the channel (never deleted)
  setTimeout(async () => {
    if (p.players.length < 2) {
      p.phase = 'over';
      potatoes.delete(p.id);
      return message.edit(potatoView(p, 'Not enough players joined (at least 2). Try again later.')).catch(() => {});
    }
    p.phase = 'play';
    p.holder = p.players[Math.floor(Math.random() * p.players.length)];
    p.message = message;
    potatoFuse(p, message);
    return message.edit(potatoView(p)).catch(() => {});
  }, join * 1000).unref?.();
}

// ---------- counting ----------
const countState = (g, c) => db.prepare('SELECT * FROM counting_state WHERE guild_id = ? AND channel_id = ?').get(g, c) || { current: 0, last_user: null, record: 0 };
function saveCount(g, c, st) {
  db.prepare(`INSERT INTO counting_state (guild_id, channel_id, current, last_user, record) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, channel_id) DO UPDATE SET current = excluded.current, last_user = excluded.last_user, record = excluded.record`).run(g, c, st.current, st.last_user, st.record);
}
const countUser = (g, u) => db.prepare('SELECT * FROM counting_users WHERE guild_id = ? AND user_id = ?').get(g, u) || { counts: 0, mistakes: 0, saves: 0 };
function bumpUser(g, u, patch) {
  const cur = countUser(g, u);
  const next = { ...cur, ...patch(cur) };
  db.prepare(`INSERT INTO counting_users (guild_id, user_id, counts, mistakes, saves) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET counts = excluded.counts, mistakes = excluded.mistakes, saves = excluded.saves`).run(g, u, next.counts, next.mistakes, next.saves);
  return next;
}
async function topCounterRole(message, s) {
  if (!s.countTopRole) return;
  const top = db.prepare('SELECT user_id FROM counting_users WHERE guild_id = ? ORDER BY counts DESC LIMIT 1').get(message.guild.id)?.user_id;
  if (!top) return;
  const role = message.guild.roles.cache.get(s.countTopRole);
  if (!role || role.members?.has?.(top)) return;
  for (const m of role.members?.values?.() || []) if (m.id !== top) await m.roles.remove(role, 'No longer the top counter').catch(() => {});
  const m = await message.guild.members.fetch(top).catch(() => null);
  if (m) await m.roles.add(role, 'Top counter').catch(() => {});
}
async function onCount(message, s) {
  const g = message.guild.id;
  const c = message.channel.id;
  const st = countState(g, c);
  // A twist changes what counts (backwards, steps, fizz buzz, sums only, Roman or binary); without one this is
  // L.readCount() and "the next number" as before
  const judged = TW.judgeCount(g, c, s, message.content, st.current);
  if (!judged) {
    if (s.countDeleteOther) await message.delete().catch(() => {});
    return;
  }
  const tw = TW.active(g, c, 'counting');
  const want = judged.want;
  const twice = !s.countTwice && st.last_user === message.author.id;
  if (judged.ok && !twice) {
    const before = st.current;
    st.current = judged.value;
    st.last_user = message.author.id;
    const newRecord = st.current > st.record;
    if (newRecord) st.record = st.current;
    saveCount(g, c, st);
    const every = Number(s.countSaveEvery) || 0;
    const u = bumpUser(g, message.author.id, (x) => ({ counts: x.counts + 1, saves: every && (x.counts + 1) % every === 0 ? Math.min(3, x.saves + 1) : x.saves }));
    if (s.countReact) await message.react(newRecord && st.record > 10 ? '🏆' : '✅').catch(() => {});
    if (every && u.counts % every === 0 && u.saves > 0) message.channel.send({ content: T(g, 'count.saveEarned', { user: `<@${message.author.id}>`, saves: u.saves }), allowedMentions: { parse: [] } }).catch(() => {});
    // A milestone is reached when the count passes it going up (counting in 3s can jump over 100), once a run
    const milestones = (s.countMilestones || []).map(Number).filter((n) => n > 0);
    const hit = st.current > before ? Math.max(0, ...milestones.filter((n) => n > before && n <= st.current)) : 0;
    if (s.countCoins > 0) pay(message.guild, message.author.id, Number(s.countCoins), 'Counting');
    topCounterRole(message, s).catch(() => {});
    await TW.afterEntry({ guild: message.guild, channel: message.channel, game: 'counting', userId: message.author.id, value: st.current, st });
    if (hit) {
      const m = TW.milestone(message.guild, c, hit);
      if (m.fresh) {
        message.channel.send({ content: T(g, 'count.milestone', { number: hit }), allowedMentions: { parse: [] } }).catch(() => {});
        if (m.line) message.channel.send({ content: m.line, allowedMentions: { parse: [] } }).catch(() => {});
      }
    }
    TW.panelSoon(message.channel, message.guild);
    return;
  }
  // a mistake
  const why = twice ? 'You can’t count twice in a row.' : (judged.why || `The next number was **${want}**.`);
  const u = countUser(g, message.author.id);
  if (u.saves > 0) {
    bumpUser(g, message.author.id, (x) => ({ saves: x.saves - 1, mistakes: x.mistakes + 1 }));
    await message.react('🛟').catch(() => {});
    message.channel.send({ content: T(g, 'count.saveUsed', { user: `<@${message.author.id}>`, left: u.saves - 1, why, number: st.current }), allowedMentions: { parse: [] } }).catch(() => {});
    return;
  }
  bumpUser(g, message.author.id, (x) => ({ mistakes: x.mistakes + 1 }));
  await message.react('❌').catch(() => {});
  if (tw) {
    // Back a few numbers, the twist ends, the record stays
    const k = TW.setBackSize(g, 'counting', st.current);
    const to = TW.backValue(g, c, k, st.current);
    saveCount(g, c, { current: to, last_user: null, record: st.record });
    await message.channel.send({ content: `❌ <@${message.author.id}> made a mistake in the twist. ${why} The count goes back ${k === 1 ? '1 number' : `${k} numbers`} to **${to}**: the next number is **${to + 1}**. The twist is over.`, allowedMentions: { parse: [] } }).catch(() => {});
    await TW.end(message.channel, 'counting', 'mistake', null, message.guild);
    return;
  }
  if (s.countFail === 'keep going') {
    message.channel.send({ content: T(g, 'count.wrong', { why, number: st.current }), allowedMentions: { parse: [] } }).catch(() => {});
    TW.panelSoon(message.channel, message.guild);
    return;
  }
  if (st.current >= 100) require('../achievements').unlockFor({ guild: message.guild, userId: message.author.id, channel: message.channel }, 'ruined_it').catch(() => {});
  message.channel.send({ content: T(g, 'count.ruined', { user: `<@${message.author.id}>`, number: st.current, why, record: st.record }), allowedMentions: { parse: [] } }).catch(() => {});
  saveCount(g, c, { current: 0, last_user: null, record: st.record });
  TW.countReset(g, c); // a new run: its milestones can pay again
  TW.panelSoon(message.channel, message.guild);
}

// ---------- word chain ----------
const WC = require('../wordchain');
/**
 * The English word list, kept compact for a small machine: one sorted text block plus the start of each word (about 4
 * MB), searched by halving, instead of a Set (about 43 MB). Loaded the first time it's needed. The block also holds
 * src/wordlist-extra.txt, and words that the dictionary service confirmed are saved (table wordchain_words) and found
 * too.
 */
const wordList = () => WC.loadList(db);
const wcState = (g, c) => db.prepare('SELECT * FROM wordchain_state WHERE guild_id = ? AND channel_id = ?').get(g, c) || { last_word: null, last_user: null, length: 0, record: 0 };
function saveWc(g, c, st) {
  db.prepare(`INSERT INTO wordchain_state (guild_id, channel_id, last_word, last_user, length, record) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, channel_id) DO UPDATE SET last_word = excluded.last_word, last_user = excluded.last_user, length = excluded.length, record = excluded.record`)
    .run(g, c, st.last_word, st.last_user, st.length, st.record);
}
/** Words of one channel are handled one after another: a dictionary check takes a moment, and the next word must see its result. */
const wordLines = new Map(); // channel id -> the last job in line
function inWordLine(channelId, job) {
  const run = (wordLines.get(channelId) || Promise.resolve()).then(job);
  const tail = run.catch(() => {});
  wordLines.set(channelId, tail);
  tail.then(() => { if (wordLines.get(channelId) === tail) wordLines.delete(channelId); });
  return run;
}
/**
 * Is this word allowed? 'yes' (in the list, saved earlier, an extra word of this server, or the dictionary service knows it: then it is
 * saved), 'no' (the service answered: not a word), or 'down' (it could not be asked: down, too slow, or 3 checks this second already).
 */
async function checkWord(guildId, word, s, userId = null) {
  if (wordList().has(word) || WC.isOwnWord(db, guildId, word) || (s.wordExtra || []).some((w) => L.normWord(w) === word)) return 'yes';
  if (!WC.takeLookup(guildId)) return 'down';
  try {
    if (await require('./lookups')._internal.wordExists(word)) { // eslint-disable-line global-require
      WC.saveWord(db, word, { source: 'dictionary' });
      return 'yes';
    }
    return 'no';
  } catch { return 'down'; }
}
/** Plays a word that passed every check: the used list, the chain, the record and the coins. */
function playWord(guild, channelId, st, word, userId, s) {
  db.prepare('INSERT OR IGNORE INTO wordchain_used (guild_id, channel_id, word, user_id) VALUES (?, ?, ?, ?)').run(guild.id, channelId, word, userId);
  st.last_word = word;
  st.last_user = userId;
  st.length += 1;
  if (st.length > st.record) st.record = st.length;
  saveWc(guild.id, channelId, st);
  if (s.wordCoins > 0) pay(guild, userId, Number(s.wordCoins), 'Word chain');
}
/** After a word: the pinned chain is edited and the topic gets the rules (at most every 2 minutes, only when they changed). */
async function afterWord(channel, s, st, note = '') {
  await WC.updatePin(db, channel, st, note).catch(() => {});
  await WC.syncTopic(channel, s).catch(() => {});
}
// Words a moderator can still accept with the button: token -> { guildId, channelId, word, userId, mode, state, used, messageId, at }
const pendingWords = perServer(new Map());
const PENDING_MS = 10 * 60e3;
function holdWord(rec) {
  const now = Date.now();
  for (const [k, v] of pendingWords) if (now - v.at > PENDING_MS) pendingWords.delete(k);
  const token = newId();
  pendingWords.set(token, { ...rec, at: now });
  return token;
}
const acceptRow = (token, word) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`games:wcok:${token}`)
  .setLabel(`Add “${word}” to the list (moderators)`.slice(0, 80)).setStyle(ButtonStyle.Secondary));

async function onWord(message, s) {
  const g = message.guild.id;
  const slurs = require('../slurs');
  if (!slurs.ready()) return; // no word file: the chain names the words members post, so the channel rests
  const c = message.channel.id;
  const word = L.normWord(message.content);
  if (!L.WORD.test(word)) {
    if (s.wordDeleteOther) await message.delete().catch(() => {});
    return;
  }
  const st = wcState(g, c);
  // A word the bot never repeats (this server's list) doesn't count and costs nothing: no mistake, no save, and no button to
  // put it on the list. It is not named, and the message goes when the bot may delete it.
  if (slurs.hasSlurWord(word, g)) {
    await message.delete().catch(() => {});
    message.channel.send({ content: `🚫 <@${message.author.id}>: that is a word the bot never repeats, so it doesn’t count.${st.last_word ? ` The last word is still **${WC.shown(st.last_word, g)}**.` : ''}`, allowedMentions: { parse: [] } })
      .then((m) => setTimeout(() => m.delete().catch(() => {}), 8e3).unref?.()).catch(() => {});
    return;
  }
  // A twist changes the rules (src/twists.js); without one every rule is as before
  const rules = TW.wordRules(g, c, s, st);
  const min = rules ? rules.min : Math.max(1, Number(s.wordMin) || 3);
  let why = null;
  let unknown = null; // 'no' = the dictionary service says it is not a word, 'down' = it could not be asked
  let twistWhy = null;
  if (word.length < min) why = rules?.tw.kind === 'grow' ? `During growing words a word needs at least ${min} letters.` : `Words need at least ${min} letters.`;
  else if (!s.wordTwice && !rules?.twiceOk && st.last_user === message.author.id) why = 'You can’t go twice in a row.';
  else if (st.last_word && rules?.two && !word.startsWith(rules.two)) why = `During the two-letter link the word had to start with **${rules.two.toUpperCase()}**.`;
  else if (st.last_word && !rules?.two && word[0] !== L.lastLetter(st.last_word)) why = `The word had to start with **${L.lastLetter(st.last_word).toUpperCase()}**.`;
  else if (db.prepare('SELECT 1 FROM wordchain_used WHERE guild_id = ? AND channel_id = ? AND word = ?').get(g, c, word)) why = `**${word}** was already used this round.`;
  else if ((twistWhy = TW.wordProblem(rules, word))) why = twistWhy;
  else if (rules?.theme) { /* a theme word needs no dictionary: the theme's list is the check */ }
  else if (s.wordCheck && wordList().size) {
    unknown = await checkWord(g, word, s, message.author.id);
    if (unknown === 'yes') unknown = null;
    else if (unknown === 'no') why = `I don’t know the word **${word}**.`;
    else why = 'I couldn’t check that word right now, try another.';
  }
  if (!why) {
    playWord(message.guild, c, st, word, message.author.id, s);
    if (s.wordReact) await message.react('✅').catch(() => {});
    await TW.afterEntry({ guild: message.guild, channel: message.channel, game: 'wordchain', userId: message.author.id, word, st, s });
    await afterWord(message.channel, s, st);
    return;
  }
  const tw = rules?.tw || null;
  // In a sprint everyone plays at once, so a word that doesn't fit is only refused
  if (tw?.kind === 'sprint' && unknown !== 'down') {
    await message.react('❌').catch(() => {});
    return;
  }
  // A save rescues the member's own mistake when it would cost something (a twist's set back, or "start over"); the
  // chain stays and the twist goes on
  if (unknown !== 'down' && (tw || s.wordFail !== 'keep going') && TW.conf(g, 'wordchain').saves) {
    const u = countUser(g, message.author.id);
    if (u.saves > 0) {
      bumpUser(g, message.author.id, (x) => ({ saves: x.saves - 1 }));
      await message.react('🛟').catch(() => {});
      message.channel.send({ content: `🛟 <@${message.author.id}> used a save (${u.saves - 1} left). ${why} The chain stays at **${st.length}** words${st.last_word ? `: the last word is still **${WC.shown(st.last_word, g)}**` : ''}.`, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
  }
  await message.react('❌').catch(() => {});
  // a word that could not be checked is not the member's mistake: the chain stays, whatever "After a mistake" says
  if (unknown === 'down' || (!tw && s.wordFail === 'keep going')) {
    await message.delete().catch(() => {});
    const keep = unknown ? 60e3 : 8e3; // long enough for a moderator to press the button
    const token = unknown ? holdWord({ guildId: g, channelId: c, word, userId: message.author.id, mode: 'kept', state: { ...st } }) : null;
    message.channel.send({
      content: `❌ <@${message.author.id}>: ${why}${st.last_word ? ` The last word is still **${WC.shown(st.last_word, g)}**.` : ''}`,
      ...(token ? { components: [acceptRow(token, word)] } : {}),
      allowedMentions: { parse: [] },
    }).then((m) => setTimeout(() => m.delete().catch(() => {}), keep).unref?.()).catch(() => {});
    await WC.syncTopic(message.channel, s).catch(() => {});
    return;
  }
  if (tw) {
    // The chain goes back a few words (those may be played again), the twist ends, the record stays. An unknown word
    // still gets the moderator's button (it only adds the word now).
    const k = TW.setBackSize(g, 'wordchain', st.length);
    const rows = db.prepare('SELECT rowid AS r, word, user_id FROM wordchain_used WHERE guild_id = ? AND channel_id = ? ORDER BY rowid DESC LIMIT ?').all(g, c, k + 1);
    const gone = rows.slice(0, k);
    const back = st.length > k ? rows[k] || null : null;
    if (back) for (const r of gone) db.prepare('DELETE FROM wordchain_used WHERE rowid = ?').run(r.r);
    else db.prepare('DELETE FROM wordchain_used WHERE guild_id = ? AND channel_id = ?').run(g, c);
    const next = back ? { last_word: back.word, last_user: null, length: st.length - k, record: st.record } : { last_word: null, last_user: null, length: 0, record: st.record };
    saveWc(g, c, next);
    const token = unknown ? holdWord({ guildId: g, channelId: c, word, userId: message.author.id, mode: 'kept', state: { ...st } }) : null;
    const where = back ? `back ${k === 1 ? '1 word' : `${k} words`} to **${WC.shown(back.word, g)}** (${next.length}): the next word starts with **${L.lastLetter(back.word).toUpperCase()}**, and the words taken off may be played again` : 'back to the start: post any word';
    await message.channel.send({
      content: `❌ <@${message.author.id}> made a mistake in the twist. ${why} The chain goes ${where}. The twist is over.`,
      ...(token ? { components: [acceptRow(token, word)] } : {}),
      allowedMentions: { parse: [] },
    }).catch(() => {});
    await TW.end(message.channel, 'wordchain', 'mistake', null, message.guild);
    await afterWord(message.channel, s, next);
    return;
  }
  const used = unknown ? db.prepare('SELECT word, user_id FROM wordchain_used WHERE guild_id = ? AND channel_id = ? ORDER BY rowid').all(g, c) : null;
  const token = unknown ? holdWord({ guildId: g, channelId: c, word, userId: message.author.id, mode: 'broken', state: { ...st }, used, messageId: message.id }) : null;
  const sent = message.channel.send({
    content: `❌ <@${message.author.id}> broke the chain at **${st.length}** words. ${why} Start a new chain with any word. (Record: ${st.record})`,
    ...(token ? { components: [acceptRow(token, word)] } : {}),
    allowedMentions: { parse: [] },
  }).catch(() => null);
  db.prepare('DELETE FROM wordchain_used WHERE guild_id = ? AND channel_id = ?').run(g, c);
  const reset = { last_word: null, last_user: null, length: 0, record: st.record };
  saveWc(g, c, reset);
  if (token) { // the button goes after 10 minutes
    sent.then((m) => { if (m) setTimeout(() => m.edit({ components: [] }).catch(() => {}), PENDING_MS).unref?.(); });
  }
  await afterWord(message.channel, s, reset, `Chain broken at **${st.length}** words by <@${message.author.id}>. A new chain starts with any word.`);
}
/**
 * The moderator button on a word that was not recognised: the word is saved to the list, and the player's turn is played again.
 * When the chain was broken by it, the chain goes back to where it was (when nobody has started a new one since); when only the
 * word was refused, the word is played now if the chain has not moved on.
 */
async function acceptPending(i, p) {
  const g = p.guildId;
  const c = p.channelId;
  const s = settingsOf(g);
  const channel = i.guild.channels.cache.get(c) || i.channel;
  WC.saveOwnWord(db, g, p.word); // for this server only: the shared list has what the dictionary knows
  const st = wcState(g, c);
  const taken = db.prepare('SELECT 1 FROM wordchain_used WHERE guild_id = ? AND channel_id = ? AND word = ?').get(g, c, p.word);
  let text = '';
  if (p.mode === 'broken') {
    if (st.length === 0 && !st.last_word && !taken) {
      for (const r of p.used) db.prepare('INSERT OR IGNORE INTO wordchain_used (guild_id, channel_id, word, user_id) VALUES (?, ?, ?, ?)').run(g, c, r.word, r.user_id);
      const back = { ...p.state, record: Math.max(p.state.record, st.record) };
      playWord(i.guild, c, back, p.word, p.userId, s);
      text = `✅ <@${i.user.id}> added **${p.word}** to the word list. The chain is back and goes on at **${back.length}** words, with <@${p.userId}>’s word counted.`;
      const original = await channel.messages.fetch(p.messageId).catch(() => null);
      if (original) { await original.reactions?.resolve?.('❌')?.remove?.().catch(() => {}); await original.react('✅').catch(() => {}); }
      await afterWord(channel, s, back);
    } else {
      text = `✅ <@${i.user.id}> added **${p.word}** to the word list. A new chain has started already, so the old one can’t be put back.`;
    }
  } else if (st.last_word === p.state.last_word && st.last_user === p.state.last_user && st.length === p.state.length && !taken) {
    playWord(i.guild, c, st, p.word, p.userId, s);
    text = `✅ <@${i.user.id}> added **${p.word}** to the word list and it counts for <@${p.userId}>. The chain is at **${st.length}** words.`;
    await afterWord(channel, s, st);
  } else {
    text = `✅ <@${i.user.id}> added **${p.word}** to the word list. The chain has moved on, so it has to be played again.`;
  }
  return text;
}

// ---------- the command ----------
const opponentOpt = (o) => o.setName('opponent').setDescription('Who to play against (empty = the bot)');
const betOpt = (o) => o.setName('bet').setDescription('Coins each player puts in (winner takes all)').setMinValue(1);

module.exports = {
  name: 'games',
  // the "In use now" lines of the lists on this module's page (src/listedit.js)
  dashboard: {
    info: (guild) => ({
      ...require('../listedit').infoFor(guild.id, 'games'),
      levelPays: levelPays(guild.id), // what Easy, Medium and Hard pay with this server's rewards
    }),
  },
  commands: [
    {
      data: new SlashCommandBuilder().setName('game').setDescription('Play a game: tic-tac-toe, Connect 4, hot potato, trivia, hangman and more')
        .setDMPermission(false)
        .addSubcommand((sc) => sc.setName('tictactoe').setDescription('Tic-tac-toe against a member or the bot').addUserOption(opponentOpt).addIntegerOption(betOpt))
        .addSubcommand((sc) => sc.setName('connect4').setDescription('Connect 4 against a member or the bot').addUserOption(opponentOpt).addIntegerOption(betOpt))
        .addSubcommand((sc) => sc.setName('hotpotato').setDescription('Throw the potato around before it explodes (2 or more players)'))
        // The quick games (src/quickgames.js)
        .addSubcommand((sc) => sc.setName('trivia').setDescription('A trivia question with four buttons: the first correct answer wins')
          .addStringOption((o) => o.setName('difficulty').setDescription('Easy, Medium or Hard (harder pays more); Mixed or empty: the server’s default').addChoices(...LV.CHOICES.map(([name, value]) => ({ name, value })))))
        .addSubcommand((sc) => sc.setName('hangman').setDescription('Guess the word one letter at a time before the hangman is done'))
        .addSubcommand((sc) => sc.setName('unscramble').setDescription('Put the shuffled letters in order: the first correct reply wins'))
        .addSubcommand((sc) => sc.setName('speedtype').setDescription('Copy a sentence exactly: the fastest correct copy wins'))
        .addSubcommand((sc) => sc.setName('hidden-number').setDescription('Guess my number from 1 to 100 (higher or lower)'))
        .addSubcommand((sc) => sc.setName('twenty-questions').setDescription('Find the secret word by asking yes-or-no questions'))
        .addSubcommand((sc) => sc.setName('emoji-guess').setDescription('Name the thing the emojis show'))
        .addSubcommand((sc) => sc.setName('flag').setDescription('Which country has this flag?')
          .addStringOption((o) => o.setName('difficulty').setDescription('Easy, Medium or Hard (harder pays more); Mixed or empty: the server’s default').addChoices(...LV.CHOICES.map(([name, value]) => ({ name, value })))))
        .addSubcommand((sc) => sc.setName('top').setDescription('Who wins the most games')
          .addStringOption((o) => o.setName('game').setDescription('Which game').addChoices(
            { name: 'Tic-tac-toe', value: 'ttt' }, { name: 'Connect 4', value: 'c4' }, { name: 'Hot potato', value: 'potato' },
            { name: 'Counting', value: 'counting' }, { name: 'Word chain', value: 'wordchain' },
          ))),
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (sub === 'tictactoe') return startBoard(i, 'ttt');
        if (sub === 'connect4') return startBoard(i, 'c4');
        if (sub === 'hotpotato') return startPotato(i);
        if (quick.SUBS[sub]) return quick.start(i, sub);
        const game = i.options.getString('game') || 'ttt';
        if (game === 'counting') {
          const rows = db.prepare('SELECT user_id, counts, mistakes FROM counting_users WHERE guild_id = ? ORDER BY counts DESC LIMIT 10').all(i.guildId);
          const st = settingsOf(i.guildId).countChannel ? countState(i.guildId, settingsOf(i.guildId).countChannel) : null;
          return i.reply({ embeds: [embed(COLORS.primary).setTitle('🔢 Counting').setDescription(`${st ? `Now at **${st.current}** · record **${st.record}**\n\n` : ''}${rows.map((r, n) => `${n + 1}. <@${r.user_id}>: ${r.counts} counted, ${r.mistakes} mistakes`).join('\n') || '_Nobody has counted yet._'}`)], allowedMentions: { parse: [] } });
        }
        if (game === 'wordchain') {
          const ch = settingsOf(i.guildId).wordChannel;
          const st = ch ? wcState(i.guildId, ch) : null;
          return i.reply({ embeds: [embed(COLORS.primary).setTitle('🔤 Word chain').setDescription(st ? `Chain now: **${st.length}** words${st.last_word ? ` (last: **${WC.shown(st.last_word, i.guildId)}**)` : ''}\nRecord: **${st.record}**` : '_No word chain channel set._')], allowedMentions: { parse: [] } });
        }
        const rows = db.prepare('SELECT user_id, wins, losses, draws FROM game_stats WHERE guild_id = ? AND game = ? ORDER BY wins DESC, losses ASC LIMIT 10').all(i.guildId, game);
        const title = { ttt: 'Tic-tac-toe', c4: 'Connect 4', potato: 'Hot potato' }[game];
        return i.reply({ embeds: [embed(COLORS.primary).setTitle(`🏆 ${title}`).setDescription(rows.map((r, n) => `${n + 1}. <@${r.user_id}>: ${r.wins} won, ${r.losses} lost${r.draws ? `, ${r.draws} draws` : ''}`).join('\n') || '_No games played yet._')], allowedMentions: { parse: [] } });
      },
    },
    trivia.suggestCommand(SlashCommandBuilder), // /trivia suggest
  ],
  components: {
    async accept(i, [id]) {
      const g = games.get(id);
      if (!g?.pending) return i.reply(eph('This challenge isn’t open anymore.'));
      if (i.user.id !== g.players[1]) { require('../achievements').unlock(i, 'hands_off'); return i.reply(eph('This challenge isn’t for you.')); }
      try {
        takeBet(i.guild, g.id, g.players[0], g.bet);
        try {
          takeBet(i.guild, g.id, g.players[1], g.bet);
        } catch (err) {
          refundBets(i.guild, g.id);
          throw err;
        }
      } catch (err) {
        games.delete(id);
        return i.update({ content: `The game can’t start: ${err.message}`, components: [], allowedMentions: { parse: [] } });
      }
      g.pending = false;
      g.deadline = Date.now() + (Number(settingsOf(g.guildId).turnSeconds) || 120) * 1000;
      await i.update({ content: '', ...boardView(g) });
      armTimer(g, i.message);
      return undefined;
    },
    async decline(i, [id]) {
      const g = games.get(id);
      if (!g?.pending) return i.reply(eph('This challenge isn’t open anymore.'));
      if (![g.players[1], g.players[0]].includes(i.user.id)) return i.reply(eph('This challenge isn’t for you.'));
      games.delete(id);
      return i.update({ content: i.user.id === g.players[0] ? 'Challenge cancelled.' : `<@${g.players[1]}> said no thanks.`, components: [], allowedMentions: { parse: [] } });
    },
    async t(i, [id, spot]) { return move(i, id, Number(spot)); },
    async c(i, [id, col]) { return move(i, id, Number(col)); },
    async pjoin(i, [id]) {
      const p = potatoes.get(id);
      if (!p) return i.reply(eph('This game isn’t running anymore.')); // gone after a restart, not started
      if (p.phase !== 'join') return i.reply(eph('This game already started.'));
      if (p.players.includes(i.user.id)) return i.reply(eph('You’re already in.'));
      if (p.players.length >= 25) return i.reply(eph('This game is full (25 players).'));
      p.players.push(i.user.id);
      p.names[i.user.id] = i.member?.displayName || i.user.username;
      return i.update(potatoView(p));
    },
    // A moderator accepts a word that the list and the dictionary did not know
    async wcok(i, [token]) {
      const canModerate = require('./moderation')._internal.canModerate; // eslint-disable-line global-require
      if (!canModerate(i.member, PermissionFlagsBits.ManageMessages, i.guildId)) return i.reply(eph('Only moderators can add a word to the list.'));
      const p = pendingWords.get(token);
      if (!p || p.guildId !== i.guildId) return i.reply(eph('This button has expired. Post the word again, or add it under Games → Word chain → Extra words on the dashboard.'));
      pendingWords.delete(token); // one press
      if (!(await ackUpdate(i))) return undefined;
      const text = await inWordLine(p.channelId, () => acceptPending(i, p)).catch(() => 'I couldn’t add that word. Try again.');
      return finishUpdate(i, { content: text, components: [], allowedMentions: { parse: [] } });
    },
    // The 🌀 button on the word chain's pinned chain and on counting's pinned panel (moderators)
    async tw(i, [game]) { return twistButton(i, game); },
    async twp(i, [game]) { return twistPick(i, game); },
    async ppass(i, [id]) { return pass(i, id, null); },
    async ppick(i, [id]) { return pass(i, id, i.values[0]); },
    ...quick.components, // trivia and flag answers, twenty questions
    ...trivia.components, // the suggestion form, Approve and Deny
  },
  events: {
    async messageCreate(message) {
      if (!message.guild || message.author?.bot || message.webhookId || message.system) return;
      if (await quick.onMessage(message)) return undefined; // a message that belongs to a running quick game
      const s = settingsOf(message.guild.id);
      if (s.countChannel && message.channel.id === s.countChannel) return onCount(message, s);
      if (s.wordChannel && message.channel.id === s.wordChannel) return inWordLine(message.channel.id, () => onWord(message, s));
      return undefined;
    },
  },
  init(client) {
    // Bets of games that were running when the bot stopped go back to the players. Only those: a game that began since this
    // start is going on
    for (const b of leftBets.splice(0)) {
      if (!db.prepare('DELETE FROM game_bets WHERE game_id = ? AND user_id = ?').run(b.game_id, b.user_id).changes) continue;
      try { eco().landInFull(b.guild_id, b.user_id, b.amount); } catch { /* economy gone */ } // own stake back in full
    }
    quick.init(client).catch(() => {}); // quick games that were running are over (nothing is paid)
    try { TW.init(client); } catch { /* a sprint that was running ends when its time is up */ }
    timers.every('hot potato: joke roles end', async () => {
      await fairly.rows(client, 'joke roles that end', db.prepare('SELECT * FROM game_roles WHERE ends_at <= ?').all(Date.now()), async (r, guild) => {
        db.prepare('DELETE FROM game_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(r.guild_id, r.user_id, r.role_id);
        const m = await guild.members.fetch(r.user_id).catch(() => null);
        if (m) await m.roles.remove(r.role_id, 'Hot potato role ended');
      });
    }, 60e3).unref();
  },
  _internal: {
    games, potatoes, play, finish, onCount, onWord, wordList, countState, wcState, takeBet, explode, c4BotMove, boardView, checkWord, pendingWords, pass,
    twistButton, twistPick, inWordLine,
  },
};

/**
 * A moderator presses 🌀 on the word chain's pinned chain or counting's pinned panel: privately, the twists that can
 * start now (and Random), or End when one runs. Moderators: Manage Messages, Manage Server or a moderator role, as the
 * word chain's "Add the word" button.
 */
function twistGate(i, game) {
  if (!TW.GAMES[game]) return 'This button is no longer in use.';
  const s = settingsOf(i.guildId);
  const ch = game === 'wordchain' ? s.wordChannel : s.countChannel;
  if (!s.enabled || !ch || ch !== i.channelId) return `This button only works in the ${game === 'wordchain' ? 'word chain' : 'counting'} channel.`;
  const canModerate = require('./moderation')._internal.canModerate; // eslint-disable-line global-require
  if (!canModerate(i.member, PermissionFlagsBits.ManageMessages, i.guildId)) return 'Only moderators can start or end a twist. Twists also come by themselves now and then.';
  return null;
}
async function twistButton(i, game) {
  const why = twistGate(i, game);
  if (why) return i.reply(eph(why));
  const { tw, opts } = TW.menuOf(i.guildId, i.channelId, game);
  if (!opts.length) return i.reply(eph('No twist can start here right now: every twist is switched off on Games → Twists.'));
  const menu = new StringSelectMenuBuilder().setCustomId(`games:twp:${game}`).setPlaceholder(tw ? 'End the twist…' : 'Start a twist…').addOptions(opts.slice(0, 25));
  return i.reply({
    ...eph(tw ? `🌀 A twist is running: **${TW.shortOf(tw)}**. You can end it now.` : '🌀 Pick a twist to start now. It is announced in the channel and pays as set on Games → Twists.'),
    components: [new ActionRowBuilder().addComponents(menu)],
  });
}
async function twistPick(i, game) {
  const why = twistGate(i, game);
  if (why) return i.reply(eph(why));
  const v = String(i.values?.[0] || '');
  if (v.startsWith('no:')) return i.update({ content: `That twist can’t start now: ${TW.whyNot(i.guildId, i.channelId, v.slice(3)) || 'try again'}.`, components: [] });
  if (!(await ackUpdate(i))) return undefined;
  const run = async () => {
    if (v === 'end') {
      const tw = TW.active(i.guildId, i.channelId, game);
      if (!tw) return 'No twist is running now.';
      await TW.end(i.channel, game, 'moderator', `🌀 <@${i.user.id}> ended the twist (${TW.shortOf(tw)}). Back to the normal rules.`);
      return `Ended: ${TW.shortOf(tw)}.`;
    }
    const r = await TW.start(i.channel, game, v, { by: 'moderator', modId: i.user.id });
    return r.tw ? `🌀 Started: **${TW.NAMES[r.tw.kind]}** (${TW.shortOf(r.tw)}).` : `Not started: ${r.refused}.`;
  };
  // the word chain's words are handled one after another: a twist starts between two words, never in the middle of one
  const text = await (game === 'wordchain' ? inWordLine(i.channelId, run) : run()).catch(() => 'That didn’t work. Try again.');
  return finishUpdate(i, { content: text, components: [] });
}

async function move(i, id, spot) {
  const g = games.get(id);
  if (!g || g.pending) return i.reply(eph('This game isn’t running anymore.'));
  let note;
  try {
    note = play(g, i.guild, i.user.id, spot);
  } catch (err) {
    if (/not your turn|not in this game/i.test(err.message)) require('../achievements').unlock(i, 'hands_off');
    return i.reply(eph(err.message));
  }
  if (g.over && g.players.includes('bot') && /draw/i.test(note)) require('../achievements').unlock(i, 'stalemate');
  if (!g.over) armTimer(g, i.message);
  return i.update(boardView(g, note));
}
/**
 * What happens to the game's last message when the potato is thrown.
 *  - a plain throw message: deleted. A failed delete is logged and the game goes on (the old message then loses its button
 *    instead, so it cannot throw the potato a second time).
 *  - the start message: stays in the channel, edited to "passed on" without its button (nothing is deleted).
 *  - a message that carries an explosion (p.keepLast): stays, only its button goes.
 * The message ids are tracked as before: p.message is the live message, p.startMessage the first one (both in memory, no table).
 */
async function replaceLive(p, thrown) {
  const old = p.message;
  if (!old) return;
  const isStart = Boolean(p.startMessage) && old.id === p.startMessage.id;
  const keepsText = p.keepLast === true;
  p.keepLast = false;
  const edit = (payload) => Promise.resolve(old.edit?.(payload)).catch((err) => console.warn('Hot potato: could not edit the previous message:', err?.message || err));
  if (keepsText) return void await edit({ components: [], allowedMentions: { parse: [] } });
  if (isStart) return void await edit(potatoPassedView(thrown));
  try {
    await old.delete();
  } catch (err) {
    console.warn('Hot potato: could not delete the previous message, going on:', err?.message || err);
    await edit(potatoPassedView(thrown));
  }
}
async function pass(i, id, to) {
  const p = potatoes.get(id);
  if (!p || p.phase !== 'play') return i.reply(eph('This game isn’t running anymore.'));
  if (i.user.id !== p.holder && !p.players.includes(i.user.id)) require('../achievements').unlock(i, 'hands_off');
  if (i.user.id !== p.holder) return i.reply(eph(p.players.includes(i.user.id) ? 'You don’t have the potato. Phew!' : 'You’re not in this game.'));
  const others = p.players.filter((u) => u !== p.holder);
  const target = to && others.includes(to) ? to : others[Math.floor(Math.random() * others.length)];
  const before = p.holder;
  p.holder = target; // taken before the first wait, so a second press at the same moment finds "You don’t have the potato"
  if (!(await ackUpdate(i))) { p.holder = before; return undefined; } // too late to answer the press: nothing happened, press again
  // A throw removes the previous game message and posts the new one
  const thrown = `🥔 <@${i.user.id}> threw it to <@${target}>!`;
  p.sending = (async () => {
    await replaceLive(p, thrown);
    const view = potatoView(p, thrown);
    p.message = await i.followUp(view).catch((err) => (i.channel?.send ? i.channel.send(view) : Promise.reject(err)));
  })();
  try { await p.sending; } finally { p.sending = null; }
  return undefined;
}
