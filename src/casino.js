/**
 * Casino: the Discord side of /gamble. The rules and the maths are in casinologic.js.
 *
 * Games: slots, coinflip, rps, hilow, plinko, roulette, scratch, blackjack. They live in the Economy module (one
 * /gamble command; merged.js turns these into its sub-commands, so they use no command slot of their own).
 *
 * Money safety
 *  - The bet is taken from cash in one database step that only works when the cash is there (no double spending).
 *  - Instant games (slots, coinflip, rps, plinko, scratch) take the bet and pay out in one database transaction, before
 *    any reply: both happen or neither does.
 *  - Games with buttons (hilow, blackjack) keep their state in casino_rounds with a version number. A button only
 *    counts when the version it saw is still the current one, so a double click is ignored, and paying out marks the
 *    round settled in the same database transaction. They survive a restart: the buttons keep working, and a game
 *    nobody touches for 2 minutes finishes by itself (blackjack stands, higher-or-lower cashes out). The 2 minutes
 *    start again at start-up, and a game whose first message never arrived is refunded at once.
 *  - Roulette tables wait on a timer in memory. Bets on a table that never spun (the bot restarted) are refunded at start-up.
 *  - The coin booster from the store does NOT apply to the casino (it would turn the house edge around).
 *  - Finished rounds are deleted after 7 days.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('./fmt'); // shared, kept formatters
const amounts = require('./amounts'); // one way to read a typed amount
const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const crypto = require('node:crypto');
const { db, getSettings } = require('./db');
const { COLORS, embed } = require('./util');
const { ackUpdate, finishUpdate, answerPrivate } = require('./ack'); // buttons answer first, then work
const L = require('./casinologic');

db.exec(`CREATE TABLE IF NOT EXISTS casino_rounds (
  id         TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  game       TEXT NOT NULL,
  bet        INTEGER NOT NULL,
  state      TEXT NOT NULL DEFAULT '{}',
  ver        INTEGER NOT NULL DEFAULT 0,
  settled    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS casino_rounds_open ON casino_rounds (settled, game, updated_at)'); // the sweep and the clean-up look rounds up by these

const GAMES = {
  slots: { label: 'Slots', emoji: '🎰' },
  coinflip: { label: 'Coin flip', emoji: '🪙' },
  rps: { label: 'Rock paper scissors', emoji: '✊' },
  hilow: { label: 'Higher or lower', emoji: '🃏' },
  plinko: { label: 'Plinko', emoji: '🔻' },
  roulette: { label: 'Roulette', emoji: '🎡' },
  scratch: { label: 'Scratch card', emoji: '🎟️' },
  blackjack: { label: 'Blackjack', emoji: '🂡' },
};
const IDLE_MS = 2 * 60e3;
const KEEP_MS = 7 * 86400e3; // finished rounds are kept this long
const ROULETTE_PER_MEMBER = 5;
const ROULETTE_PER_TABLE = 25;

const eco = () => require('./modules/economy')._internal;
const settingsOf = (g) => getSettings(g).economy;
const defaults = () => require('./schema').MODULES.economy.defaults;
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const money = (g, n) => eco().money(g, n);
const pct = (e) => `${+(e * 100).toFixed(1)}%`;
const newId = () => crypto.randomBytes(5).toString('hex');

function edgeOf(g, game) {
  const s = settingsOf(g);
  const v = s[`${game}Edge`];
  return L.clampEdge((v === undefined || v === null ? defaults()[`${game}Edge`] : Number(v)) / 100);
}
function maxBetOf(g, game) {
  const s = settingsOf(g);
  const v = s[`${game}MaxBet`];
  return Math.max(0, Number(v === undefined || v === null ? defaults()[`${game}MaxBet`] : v) || 0);
}
function footer(g, game) {
  const edge = edgeOf(g, game);
  if (game === 'blackjack') return `Blackjack pays 3:2 · dealer stands on 17${edge ? ` · ${pct(edge)} of winnings goes to the house` : ''}`;
  // Higher or lower takes the edge on every guess, so a long run gives back less than (1 − edge) in total
  if (game === 'hilow') return `House edge ${pct(edge)} on every guess: each guess gives back about ${pct(1 - edge)} on average`;
  return `House edge ${pct(edge)}: over time you get back about ${pct(1 - edge)} of what you bet`;
}

// ---------- bets and payouts ----------
/** Takes the bet from cash only when it is there. True when it was taken. */
const takeBet = db.transaction((g, u, bet) => {
  eco().account(g, u);
  return db.prepare('UPDATE economy SET balance = balance - ? WHERE guild_id = ? AND user_id = ? AND balance >= ?').run(bet, g, u, bet).changes === 1;
});
/**
 * Pays back a total (bet included). Returns what really arrived. The member's own stake always comes back; only the
 * winnings above it can be cut by the cash maximum.
 */
function pay(g, u, total, stake = 0) {
  if (!(total > 0)) return 0;
  const back = Math.min(total, Math.max(0, stake));
  if (back) db.prepare('UPDATE economy SET balance = balance + ? WHERE guild_id = ? AND user_id = ?').run(back, g, u);
  return back + (total > back ? eco().change(g, u, { cash: total - back }).cash : 0);
}
function audit(guild, u, net, game) {
  if (net) eco().audit(guild, u, { cash: net }, `casino: ${GAMES[game].label}`).catch(() => {});
}
function outcomeLine(g, bet, total, got) {
  const capped = got < total ? `\n-# Your cash maximum is reached, so ${money(g, total - got)} didn’t fit.` : '';
  if (total > bet) return `You won **${money(g, total - bet)}**.${capped}`;
  if (total === bet) return `You got your **${money(g, bet)}** back.${capped}`;
  if (total > 0) return `You got **${money(g, total)}** back (lost ${money(g, bet - total)}).${capped}`;
  return `You lost **${money(g, bet)}**.`;
}

/** Takes the bet and, for an instant game, plays and pays it, all in one transaction. False when the cash isn't there. */
const betAndPlay = db.transaction((g, u, bet, play) => {
  if (!takeBet(g, u, bet)) return false;
  return play ? play() : true;
});

const lastPlay = perServer(new Map()); // "guild:user" → time of the last game started
/**
 * Checks everything before a game, then takes the bet. Replies and returns false when the game can't start. extra(): a
 * check that runs before the bet is taken (returns an error text or null). play(): for instant games. It draws the
 * result and pays it; taking the bet and play() are one database transaction, so a crash in between can't keep the bet.
 * gate() then returns what play() returned.
 */
async function gate(i, game, bet, extra, play) {
  const g = i.guildId;
  const s = settingsOf(g);
  const label = GAMES[game].label;
  if (s.casinoOn === false) { await i.reply(eph('The casino is closed in this server.')); return false; }
  if (s[`${game}On`] === false) { await i.reply(eph(`${label} is switched off in this server.`)); return false; }
  if (i._betAll && !(bet >= 1)) { await i.reply(eph('You have no cash to bet right now.')); return false; }
  if (Number.isNaN(bet)) { await i.reply(eph(i._betProblem || 'Type how much to bet (a number), or “all” for all your cash.')); return false; }
  if (!Number.isInteger(bet) || bet < 1) { await i.reply(eph('Bet at least 1.')); return false; }
  const max = maxBetOf(g, game);
  if (max > 0 && bet > max) { await i.reply(eph(`You can bet at most **${money(g, max)}** on ${label.toLowerCase()} here.`)); return false; }
  const key = `${g}:${i.user.id}`;
  const waitMs = Math.max(0, Number(s.casinoWaitSeconds ?? 5)) * 1000;
  const since = Date.now() - (lastPlay.get(key) || 0);
  if (since < waitMs) { await i.reply(eph(`Easy there: you can play again in ${Math.ceil((waitMs - since) / 1000)} s.`)); return false; }
  const problem = extra ? extra() : null;
  if (problem) { await i.reply(eph(problem)); return false; }
  const played = betAndPlay(g, i.user.id, bet, play);
  if (!played) {
    await i.reply(eph(`You only have ${money(g, eco().account(g, i.user.id).balance)} in cash.`));
    return false;
  }
  lastPlay.set(key, Date.now());
  return played;
}

// ---------- rounds (games with buttons) ----------
const getRound = (id) => db.prepare('SELECT * FROM casino_rounds WHERE id = ?').get(id);
const openRound = (g, u, game) => db.prepare('SELECT id FROM casino_rounds WHERE guild_id = ? AND user_id = ? AND game = ? AND settled = 0').get(g, u, game);
function saveRound(row) {
  const now = Date.now();
  db.prepare(`INSERT INTO casino_rounds (id, guild_id, user_id, channel_id, message_id, game, bet, state, ver, settled, created_at, updated_at)
    VALUES (@id, @guild_id, @user_id, @channel_id, @message_id, @game, @bet, @state, 0, @settled, ${now}, ${now})`).run({ message_id: null, settled: 0, ...row, state: JSON.stringify(row.state) });
}
/** Moves a round on, only if nobody else did since `ver`. */
const step = (id, ver, state, extraBet = 0) => db.prepare('UPDATE casino_rounds SET state = ?, bet = bet + ?, ver = ver + 1, updated_at = ? WHERE id = ? AND ver = ? AND settled = 0')
  .run(JSON.stringify(state), extraBet, Date.now(), id, ver).changes === 1;
/** Ends a round and pays the total in one transaction. Returns { ok, got }. */
const settle = db.transaction((id, ver, state, total) => {
  const row = getRound(id);
  const done = db.prepare('UPDATE casino_rounds SET state = ?, settled = 1, ver = ver + 1, updated_at = ? WHERE id = ? AND ver = ? AND settled = 0')
    .run(JSON.stringify(state), Date.now(), id, ver).changes === 1;
  if (!done) return { ok: false, got: 0 };
  return { ok: true, got: pay(row.guild_id, row.user_id, total, row.bet) };
});
const btn = (id, label, style = ButtonStyle.Secondary, disabled = false) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);

// ---------- higher or lower ----------
function hilowView(g, row, st, done = null) {
  const edge = edgeOf(g, 'hilow');
  const cash = L.payoutOf(row.bet, st.mult);
  const card = `**${L.cardText(st.card)}**`;
  const e = embed(done ? (done.total > row.bet ? COLORS.success : done.total === row.bet ? COLORS.neutral : COLORS.danger) : COLORS.primary).setTitle('🃏 Higher or lower');
  const history = st.cards.length > 1 ? `\n-# Cards: ${st.cards.map(L.cardText).join(' → ')}` : '';
  if (done) {
    e.setDescription(`${done.text}${history}\n\n${outcomeLine(g, row.bet, done.total, done.got)}`);
    return { embeds: [e.setFooter({ text: footer(g, 'hilow') })], components: [] };
  }
  const up = L.hilowStep(st.card, 'higher', edge);
  const down = L.hilowStep(st.card, 'lower', edge);
  e.setDescription(`<@${row.user_id}>, the card is ${card}. Will the next one be higher or lower? An equal card loses.${history}\n\nBet ${money(g, row.bet)} · now **${st.mult.toFixed(2)}×**${st.steps ? ` · cash out for **${money(g, cash)}**` : ''}`)
    .setFooter({ text: `${footer(g, 'hilow')} · cashes out by itself at ${L.HILOW_MAX}× or after 2 minutes` });
  const id = (a) => `economy:hl:${row.id}:${a}:${row.ver}`;
  return {
    embeds: [e],
    components: [new ActionRowBuilder().addComponents(
      btn(id('higher'), up ? `Higher (×${up.toFixed(2)})` : 'Higher (can’t win)', ButtonStyle.Primary, !up),
      btn(id('lower'), down ? `Lower (×${down.toFixed(2)})` : 'Lower (can’t win)', ButtonStyle.Primary, !down),
      btn(id('cash'), 'Cash out', ButtonStyle.Success, !st.steps),
    )],
    allowedMentions: { parse: [] },
  };
}
/** Applies a move to a higher-or-lower round. Returns the new payload, or null when the move didn't count. */
function hilowMove(row, move, r = L.rnd) {
  const g = row.guild_id;
  const st = JSON.parse(row.state);
  if (move === 'cash') {
    if (!st.steps) return null;
    const total = L.payoutOf(row.bet, st.mult);
    const s = settle(row.id, row.ver, { ...st, end: 'cash' }, total);
    if (!s.ok) return null;
    return { payload: hilowView(g, row, st, { text: `Cashed out at **${st.mult.toFixed(2)}×**.`, total, got: s.got }), total, got: s.got };
  }
  const stepMult = L.hilowStep(st.card, move, edgeOf(g, 'hilow'));
  if (!stepMult) return null;
  const { next, right } = L.hilowGuess(st.card, move, r);
  const cards = [...st.cards, next];
  if (!right) {
    const s = settle(row.id, row.ver, { ...st, cards, end: 'lost' }, 0);
    if (!s.ok) return null;
    return { payload: hilowView(g, row, { ...st, cards }, { text: `You said ${move}, and the next card was **${L.cardText(next)}**.`, total: 0, got: 0 }), total: 0, got: 0 };
  }
  const mult = Math.min(L.HILOW_MAX, Math.floor(st.mult * stepMult * 100) / 100);
  const ns = { card: next, cards, mult, steps: st.steps + 1 };
  if (mult >= L.HILOW_MAX) {
    const total = L.payoutOf(row.bet, mult);
    const s = settle(row.id, row.ver, { ...ns, end: 'max' }, total);
    if (!s.ok) return null;
    return { payload: hilowView(g, row, ns, { text: `**${L.HILOW_MAX}×**, the most there is! Cashed out for you.`, total, got: s.got }), total, got: s.got };
  }
  if (!step(row.id, row.ver, ns)) return null;
  return { payload: hilowView(g, { ...row, ver: row.ver + 1 }, ns) };
}

// ---------- blackjack ----------
/**
 * The hand through the helper (src/fold.js). The cards, the bet and Hit / Stand / Double outside the fold; "The rules
 * and what it pays" folded.
 */
function bjParts(g, row, st, done = null) {
  const dealerLine = done ? L.handText(st.dealer) : `${L.cardText(st.dealer[0])} 🂠`;
  const lines = [`**Dealer**: ${dealerLine}`, `**You**: ${L.handText(st.player)}`, ''];
  if (done) lines.push(`${done.text}\n\n${outcomeLine(g, row.bet, done.total, done.got)}`);
  else lines.push(`<@${row.user_id}>, bet ${money(g, row.bet)}${st.doubled ? ' (doubled)' : ''}. Hit, stand or double?`);
  const edge = edgeOf(g, 'blackjack');
  const sections = done ? [] : [{ label: 'The rules and what it pays', description: 'Endless deck, dealer stands on 17, blackjack pays 3:2', lines: [
    'Get closer to 21 than the dealer without going over. Picture cards count 10, an ace 1 or 11. The deck is endless (every card is drawn from a fresh deck).',
    'The dealer draws to 16 and stands on 17. A blackjack (an ace and a 10 in your first two cards) pays 3:2, a win pays 1:1, a tie gives your bet back.',
    `**Double** adds your bet once more for one last card. You have 2 minutes, then your hand stands by itself.${edge ? ` ${pct(edge)} of what you win goes to the house.` : ''}`,
  ] }];
  const id = (a) => `economy:bj:${row.id}:${a}:${row.ver}`;
  const canDouble = st.player.length === 2 && !st.doubled;
  return {
    title: '🂡 Blackjack',
    accent: done ? (done.total > row.bet ? COLORS.success : done.total === row.bet ? COLORS.neutral : COLORS.danger) : COLORS.primary,
    lines, sections, footer: `${footer(g, 'blackjack')}${done ? '' : ' · stands by itself after 2 minutes'}`,
    buttons: done ? [] : [
      { id: id('hit'), label: 'Hit', style: 'primary' },
      { id: id('stand'), label: 'Stand', style: 'secondary' },
      { id: id('double'), label: `Double (+${money(g, row.bet)})`.slice(0, 80), style: 'success', disabled: !canDouble },
    ],
  };
}
function bjView(g, row, st, done = null) {
  const fold = require('./fold');
  if (done) bjEnded.set(String(row.id), { row, st, done, at: Date.now() });
  for (const [k, v] of bjEnded) if (Date.now() - v.at > 10 * 60e3 || bjEnded.size > 200) bjEnded.delete(k);
  const out = fold.payload(bjParts(g, row, st, done), 'new', fold.plainId('bj', [String(row.id)]));
  return fold.options(out.bodies[0]);
}
const bjEnded = perServer(new Map()); // a finished hand, for its Plain text (10 minutes)
require('./fold').define('bj', {
  build(ctx, [id]) {
    const ended = bjEnded.get(String(id));
    if (ended) return ended.row.guild_id === ctx.guildId ? bjParts(ended.row.guild_id, ended.row, ended.st, ended.done) : null;
    const row = getRound(id);
    if (!row || row.game !== 'blackjack' || row.guild_id !== ctx.guildId) return null;
    let st; try { st = JSON.parse(row.state); } catch { return null; }
    return bjParts(row.guild_id, row, st);
  },
});
const BJ_TEXT = {
  blackjack: 'Blackjack! 🎉', win: 'You beat the dealer.', push: 'It’s a tie: your bet comes back.', lose: 'The dealer wins.',
};
function bjFinish(row, st, r = L.rnd) {
  const g = row.guild_id;
  const busted = L.handValue(st.player).total > 21;
  const dealer = busted || L.isBlackjack(st.player) ? st.dealer : L.dealerPlay(st.dealer, r);
  const ns = { ...st, dealer, done: true };
  const res = L.blackjackResult(st.player, dealer, edgeOf(g, 'blackjack'));
  const total = L.payoutOf(row.bet, res.mult);
  const s = settle(row.id, row.ver, ns, total);
  if (!s.ok) return null;
  const why = busted ? 'Bust! Over 21.' : L.handValue(dealer).total > 21 ? 'The dealer went bust.' : BJ_TEXT[res.result];
  return { payload: bjView(g, row, ns, { text: why, total, got: s.got }), total, got: s.got, bet: row.bet };
}
/** Applies a blackjack move. Returns the new payload, or null when it didn't count. */
function bjMove(row, move, r = L.rnd) {
  const g = row.guild_id;
  const st = JSON.parse(row.state);
  if (move === 'stand') return bjFinish(row, st, r);
  if (move === 'double') {
    if (st.player.length !== 2 || st.doubled) return null;
    const extra = Math.round(row.bet);
    if (!takeBet(g, row.user_id, extra)) return { error: `You need another ${money(g, extra)} in cash to double.` };
    const ns = { ...st, player: [...st.player, L.drawCard(r)], doubled: true };
    if (!step(row.id, row.ver, ns, extra)) { pay(g, row.user_id, extra, extra); return null; } // someone was faster: give the extra back
    return bjFinish({ ...row, bet: row.bet + extra, ver: row.ver + 1 }, ns, r);
  }
  // hit
  const ns = { ...st, player: [...st.player, L.drawCard(r)] };
  const total = L.handValue(ns.player).total;
  if (total >= 21) {
    if (!step(row.id, row.ver, ns)) return null;
    return bjFinish({ ...row, ver: row.ver + 1 }, ns, r);
  }
  if (!step(row.id, row.ver, ns)) return null;
  return { payload: bjView(g, { ...row, ver: row.ver + 1 }, ns) };
}

// ---------- scratch card ----------
function scratchView(g, row, st) {
  const all = st.shown.every(Boolean);
  const rows = [0, 1, 2].map((r) => new ActionRowBuilder().addComponents([0, 1, 2].map((c) => {
    const n = r * 3 + c;
    const b = new ButtonBuilder().setCustomId(`economy:sc:${row.id}:${n}`).setStyle(st.shown[n] ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(Boolean(st.shown[n]) || all);
    return st.shown[n] ? b.setEmoji(st.cells[n]) : b.setLabel('?');
  })));
  if (!all) rows.push(new ActionRowBuilder().addComponents(btn(`economy:sc:${row.id}:all`, 'Scratch all', ButtonStyle.Success)));
  const prizes = L.scratchPrizes(edgeOf(g, 'scratch')).map((p) => `${p.sym}${p.sym}${p.sym} ${p.mult}×`).join(' · ');
  const e = embed(all ? (st.total > row.bet ? COLORS.success : st.total ? COLORS.neutral : COLORS.danger) : COLORS.primary).setTitle('🎟️ Scratch card')
    .setDescription(`${all ? (st.total ? `Three ${st.sym}! ${outcomeLine(g, row.bet, st.total, st.got)}` : `No three of a kind. ${outcomeLine(g, row.bet, 0, 0)}`) : `<@${row.user_id}>, a ${money(g, row.bet)} card. Find three of the same symbol.`}\n-# Prizes: ${prizes}`)
    .setFooter({ text: footer(g, 'scratch') });
  return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
}

// ---------- plinko ----------
function plinkoBoard(path) {
  const lines = [];
  let pos = 0;
  for (let r = 0; r < L.PLINKO_ROWS; r++) {
    pos += path[r];
    const pegs = Array.from({ length: r + 2 }, (_, k) => (k === pos ? 'O' : '.'));
    lines.push(`${' '.repeat(L.PLINKO_ROWS - r)}${pegs.join(' ')}`);
  }
  return `\`\`\`\n${lines.join('\n')}\n\`\`\``;
}

// ---------- roulette ----------
const tables = perServer(new Map()); // channelId → { id, guildId, channel, endsAt, messageId, timer }
const tableBets = (tableId) => db.prepare("SELECT * FROM casino_rounds WHERE game = 'roulette' AND id LIKE ? ORDER BY created_at, id").all(`${tableId}-%`);
const betLabel = (st) => (st.type === 'number' ? `${L.pocketColor(st.pick)} ${st.pick}` : L.ROULETTE_BETS[st.type].label);
function tableView(g, t, result = null) {
  const bets = tableBets(t.id);
  const lines = bets.map((b) => {
    const st = JSON.parse(b.state);
    if (result === null) return `<@${b.user_id}>: ${money(g, b.bet)} on **${betLabel(st)}** (pays ${st.mult}×)`;
    return `${st.total ? '✅' : '❌'} <@${b.user_id}>: ${money(g, b.bet)} on ${betLabel(st)} → ${st.total ? `won **${money(g, st.total - b.bet)}**` : 'lost'}`;
  });
  const e = embed(result === null ? COLORS.primary : COLORS.success).setTitle('🎡 Roulette')
    .setFooter({ text: footer(g, 'roulette') });
  if (result === null) e.setDescription(`The wheel spins <t:${Math.ceil(t.endsAt / 1000)}:R>. Join with \`/gamble roulette\`.\n\n${lines.join('\n')}`.slice(0, 4000));
  else e.setDescription(`The ball landed on ${L.pocketColor(result)} **${result}**.\n\n${lines.join('\n')}`.slice(0, 4000));
  return { embeds: [e], allowedMentions: { parse: [] } };
}
async function spinTable(channelId, r = L.rnd) {
  const t = tables.get(channelId);
  if (!t) return null;
  tables.delete(channelId);
  clearTimeout(t.timer);
  const n = L.rouletteSpin(r);
  for (const b of tableBets(t.id)) {
    if (b.settled) continue;
    const st = JSON.parse(b.state);
    const total = L.rouletteWins(st.type, st.pick, n) ? L.payoutOf(b.bet, st.mult) : 0;
    const s = settle(b.id, b.ver, { ...st, result: n, total }, total);
    if (s.ok && t.guild) audit(t.guild, b.user_id, s.got - b.bet, 'roulette');
  }
  const payload = tableView(t.guildId, t, n);
  const edited = Boolean(t.messageId && t.channel?.messages) && await t.channel.messages.edit(t.messageId, payload).then(() => true, () => false);
  // The table message can't be edited (the bot can't see the channel, or the reply was private): show the result through
  // the command that opened the table, which stays usable for 15 minutes
  if (!edited && t.opener) await t.opener.followUp(payload).catch(() => {});
  return n;
}
/** Bets on tables that never spun (the bot restarted): give them back. */
function refundOpenRoulette() {
  for (const b of db.prepare("SELECT * FROM casino_rounds WHERE game = 'roulette' AND settled = 0").all()) {
    if ([...tables.values()].some((t) => b.id.startsWith(`${t.id}-`))) continue; // a table opened before init() ran is live, not left over
    settle(b.id, b.ver, { ...JSON.parse(b.state), refunded: true }, b.bet); // bet out, bet back: nothing for the money audit log
  }
}

/** Finishes games nobody touched for 2 minutes. */
async function sweep(client) {
  const old = db.prepare("SELECT * FROM casino_rounds WHERE settled = 0 AND game IN ('hilow', 'blackjack') AND updated_at < ?").all(Date.now() - IDLE_MS);
  for (const row of old) {
    let out = null;
    if (row.game === 'blackjack') out = bjFinish(row, JSON.parse(row.state));
    else {
      const st = JSON.parse(row.state);
      const total = st.steps ? L.payoutOf(row.bet, st.mult) : row.bet; // nothing guessed yet: the bet comes back
      const s = settle(row.id, row.ver, { ...st, end: 'idle' }, total);
      if (s.ok) out = { payload: hilowView(row.guild_id, row, st, { text: st.steps ? `No answer for 2 minutes, so I cashed out at **${st.mult.toFixed(2)}×**.` : 'No answer for 2 minutes, so your bet comes back.', total, got: s.got }), total, got: s.got };
    }
    if (!out?.payload) continue;
    const guild = client?.guilds?.cache?.get(row.guild_id);
    if (guild) audit(guild, row.user_id, out.got - row.bet, row.game);
    const ch = row.channel_id && (await client?.channels?.fetch(row.channel_id).catch(() => null));
    if (ch?.messages && row.message_id) await ch.messages.edit(row.message_id, out.payload).catch(() => {});
  }
}

/**
 * The first message of a game with buttons. When Discord rejects it the member never saw the game, so the bet comes
 * back at once and the round is closed (before, a blackjack hand was played out unseen two minutes later).
 */
async function openingReply(i, row, st, payload) {
  try {
    await i.reply(payload);
  } catch (err) {
    settle(row.id, row.ver, { ...st, end: 'noreply' }, row.bet);
    throw err;
  }
}

/** Games left open by a restart get a fresh 2 minutes, the bot's own downtime doesn't count as idle time. */
function freshIdleTime() {
  db.prepare("UPDATE casino_rounds SET updated_at = ? WHERE settled = 0 AND game IN ('hilow', 'blackjack')").run(Date.now());
}
/** Finished rounds older than 7 days are deleted. Returns how many. */
function cleanOldRounds() {
  return db.prepare('DELETE FROM casino_rounds WHERE settled = 1 AND updated_at < ?').run(Date.now() - KEEP_MS).changes;
}

async function messageIdOf(i) {
  const m = await i.fetchReply?.().catch(() => null);
  return m?.id || null;
}

// ---------- commands ----------
// The bet is a text box, so it can take "all" (all your cash, up to the game's max bet). Suggested as you type.
const betOption = (o) => o.setName('bet').setDescription('How much to bet: a number, or “all” for all your cash (up to the max bet)').setRequired(true).setMaxLength(20).setAutocomplete(true);
const ALL = /^(all|all-?in|everything|max)$/i;
/**
 * The bet from the bet box: a number ("1,000" and "1 000" work too), or "all" = the member's cash, capped at the game's
 * max bet (all-in respects the max bet, in every casino game). Returns NaN for text that isn't a bet.
 */
function betOf(i, game) {
  const raw = String(i.options.getString('bet') ?? i.options.getInteger?.('bet') ?? '').trim();
  if (ALL.test(raw)) {
    i._betAll = true;
    const cash = Math.max(0, Math.floor(eco().account(i.guildId, i.user.id).balance || 0));
    const max = maxBetOf(i.guildId, game);
    return max > 0 ? Math.min(cash, max) : cash;
  }
  // One reading for every typed amount (src/amounts.js): "1.5k" = 1,500, "1,500" = 1,500, a plain decimal such as "1.5"
  // is refused (whole coins only) instead of being read as 15
  const r = amounts.read(raw);
  if (r.error) { i._betProblem = r.error === 'decimal' ? amounts.WHOLE : null; return NaN; }
  return r.value;
}
/** Suggestions for the bet box: "all" with what it would bet, and the number typed. */
async function betAutocomplete(i) {
  const focused = i.options.getFocused?.(true);
  if (focused && focused.name !== 'bet') return i.respond([]).catch(() => {});
  const g = i.guildId;
  const game = GAMES[i.commandName] ? i.commandName : null;
  const typed = String(focused?.value ?? i.options.getFocused?.() ?? '').trim();
  const cash = Math.max(0, Math.floor(eco().account(g, i.user.id).balance || 0));
  const max = game ? maxBetOf(g, game) : 0;
  const allIn = max > 0 ? Math.min(cash, max) : cash;
  const out = [];
  const typedAmount = amounts.read(typed); // the same reading as the bet itself ("1.5k" shows as 1,500)
  if (!typedAmount.error && typedAmount.value > 0) out.push({ name: `${fmt.num(typedAmount.value, 'en-US')}`.slice(0, 100), value: String(typedAmount.value) });
  if (!typed || 'all'.startsWith(typed.toLowerCase()) || ALL.test(typed)) {
    const note = !cash ? 'you have no cash right now' : max > 0 && cash > max ? `the max bet; you have ${fmt.num(cash, 'en-US')}` : 'all your cash';
    out.push({ name: `all · ${fmt.num(allIn, 'en-US')} (${note})`.slice(0, 100), value: 'all' });
  }
  return i.respond(out.slice(0, 25)).catch(() => {});
}
const commands = [
  {
    data: new SlashCommandBuilder().setName('slots').setDescription('Play the slot machine').setDMPermission(false).addStringOption(betOption),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'slots');
      const out = await gate(i, 'slots', bet, null, () => {
        const { reels, mult } = L.slotsSpin(edgeOf(g, 'slots'));
        const total = L.payoutOf(bet, mult);
        return { reels, total, got: pay(g, i.user.id, total, bet) };
      });
      if (!out) return;
      const { reels, total, got } = out;
      audit(i.guild, i.user.id, got - bet, 'slots');
      const t = L.slotsTable(edgeOf(g, 'slots'));
      await i.reply({ embeds: [embed(total > bet ? COLORS.success : COLORS.danger)
        .setDescription(`🎰 | ${reels.join(' | ')} |\n${outcomeLine(g, bet, total, got)}\n-# 💎💎💎 ${t.jackpot}× · three of a kind ${t.triple}× · a pair ${t.pair}×`)
        .setFooter({ text: footer(g, 'slots') })] });
    },
  },
  {
    data: new SlashCommandBuilder().setName('coinflip').setDescription('Bet cash on a coin flip').setDMPermission(false)
      .addStringOption(betOption)
      .addStringOption((o) => o.setName('side').setDescription('Heads or tails').setRequired(true).addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'coinflip');
      const side = i.options.getString('side');
      const out = await gate(i, 'coinflip', bet, null, () => {
        const result = L.rnd(2) ? 'heads' : 'tails';
        const win = result === side;
        const total = win ? L.payoutOf(bet, L.coinflipMultiplier(edgeOf(g, 'coinflip'))) : 0;
        return { result, win, total, got: pay(g, i.user.id, total, bet) };
      });
      if (!out) return;
      const { result, win, total, got } = out;
      audit(i.guild, i.user.id, got - bet, 'coinflip');
      await i.reply({ embeds: [embed(win ? COLORS.success : COLORS.danger)
        .setDescription(`🪙 It landed on **${result}**. ${outcomeLine(g, bet, total, got)}`)
        .setFooter({ text: `A win pays ${L.coinflipMultiplier(edgeOf(g, 'coinflip'))}× · ${footer(g, 'coinflip')}` })] });
    },
  },
  {
    data: new SlashCommandBuilder().setName('rps').setDescription('Rock paper scissors against the bot').setDMPermission(false)
      .addStringOption(betOption)
      .addStringOption((o) => o.setName('choice').setDescription('Your pick').setRequired(true).addChoices({ name: 'Rock', value: 'rock' }, { name: 'Paper', value: 'paper' }, { name: 'Scissors', value: 'scissors' })),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'rps');
      const choice = i.options.getString('choice');
      if (!L.RPS[choice]) return i.reply(eph('Pick rock, paper or scissors.'));
      const mult = L.rpsMultiplier(edgeOf(g, 'rps'));
      const out = await gate(i, 'rps', bet, null, () => {
        const { bot, result } = L.rpsPlay(choice);
        const total = result === 'win' ? L.payoutOf(bet, mult) : result === 'draw' ? bet : 0;
        return { bot, result, total, got: pay(g, i.user.id, total, bet) };
      });
      if (!out) return undefined;
      const { bot, result, total, got } = out;
      audit(i.guild, i.user.id, got - bet, 'rps');
      const head = result === 'win' ? 'You win!' : result === 'draw' ? 'A draw.' : 'The bot wins.';
      return i.reply({ embeds: [embed(result === 'win' ? COLORS.success : result === 'draw' ? COLORS.neutral : COLORS.danger)
        .setDescription(`${L.RPS[choice].emoji} vs ${L.RPS[bot].emoji}: ${head} ${outcomeLine(g, bet, total, got)}`)
        .setFooter({ text: `A win pays ${mult}×, a draw gives your bet back · ${footer(g, 'rps')}` })] });
    },
  },
  {
    data: new SlashCommandBuilder().setName('hilow').setDescription('Higher or lower: guess the next card, cash out when you like').setDMPermission(false).addStringOption(betOption),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'hilow');
      if (!(await gate(i, 'hilow', bet, () => (openRound(g, i.user.id, 'hilow') ? 'Finish your higher-or-lower game first (or wait 2 minutes, then it cashes out by itself).' : null)))) return;
      const card = L.drawCard();
      const row = { id: newId(), guild_id: g, user_id: i.user.id, channel_id: i.channelId, game: 'hilow', bet, ver: 0 };
      const st = { card, cards: [card], mult: 1, steps: 0 };
      saveRound({ ...row, state: st });
      await openingReply(i, row, st, hilowView(g, row, st));
      db.prepare('UPDATE casino_rounds SET message_id = ? WHERE id = ?').run(await messageIdOf(i), row.id);
    },
  },
  {
    data: new SlashCommandBuilder().setName('plinko').setDescription('Drop a ball through the pegs').setDMPermission(false)
      .addStringOption(betOption)
      .addStringOption((o) => o.setName('risk').setDescription('Higher risk: bigger edges, smaller middle (default medium)').addChoices({ name: 'Low', value: 'low' }, { name: 'Medium', value: 'medium' }, { name: 'High', value: 'high' })),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'plinko');
      const risk = L.PLINKO_BASE[i.options.getString('risk')] ? i.options.getString('risk') : 'medium';
      const out = await gate(i, 'plinko', bet, null, () => {
        const drop = L.plinkoDrop(risk, edgeOf(g, 'plinko'));
        const total = L.payoutOf(bet, drop.mult);
        return { drop, total, got: pay(g, i.user.id, total, bet) };
      });
      if (!out) return;
      const { drop, total, got } = out;
      audit(i.guild, i.user.id, got - bet, 'plinko');
      const table = L.plinkoTable(risk, edgeOf(g, 'plinko')).map((m, k) => (k === drop.slot ? `**[${m}×]**` : `${m}×`)).join(' ');
      await i.reply({ embeds: [embed(total > bet ? COLORS.success : total === bet ? COLORS.neutral : COLORS.danger)
        .setTitle(`🔻 Plinko (${risk} risk)`)
        .setDescription(`${plinkoBoard(drop.path)}${table}\n\n${outcomeLine(g, bet, total, got)}`)
        .setFooter({ text: footer(g, 'plinko') })] });
    },
  },
  {
    data: new SlashCommandBuilder().setName('roulette').setDescription('Roulette: bet on a table, anyone can join until the wheel spins').setDMPermission(false)
      .addStringOption(betOption)
      .addStringOption((o) => o.setName('on').setDescription('What you bet on').setRequired(true)
        .addChoices(...Object.entries(L.ROULETTE_BETS).map(([k, v]) => ({ name: v.label, value: k }))))
      .addIntegerOption((o) => o.setName('number').setDescription('With “A number”: which one (0–36)').setMinValue(0).setMaxValue(36)),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'roulette');
      const type = i.options.getString('on');
      const pick = i.options.getInteger('number');
      if (!L.ROULETTE_BETS[type]) return i.reply(eph('Pick what to bet on.'));
      if (type === 'number' && (pick === null || pick === undefined)) return i.reply(eph('With “A number”, also fill in **number** (0–36).'));
      const open = tables.get(i.channelId);
      const check = () => {
        if (!open) return null;
        const bets = tableBets(open.id);
        if (bets.length >= ROULETTE_PER_TABLE) return `This table is full (${ROULETTE_PER_TABLE} bets). Wait for the spin.`;
        if (bets.filter((b) => b.user_id === i.user.id).length >= ROULETTE_PER_MEMBER) return `You already have ${ROULETTE_PER_MEMBER} bets on this table.`;
        return null;
      };
      if (!(await gate(i, 'roulette', bet, check))) return undefined;
      const mult = L.rouletteMultiplier(type, edgeOf(g, 'roulette'));
      const st = { type, pick: type === 'number' ? pick : null, mult };
      const table = tables.get(i.channelId);
      if (table) {
        saveRound({ id: `${table.id}-${newId()}`, guild_id: g, user_id: i.user.id, channel_id: i.channelId, game: 'roulette', bet, state: st, message_id: table.messageId });
        if (table.messageId && i.channel?.messages) await i.channel.messages.edit(table.messageId, tableView(g, table)).catch(() => {});
        return i.reply(eph(`🎡 Your ${money(g, bet)} on **${betLabel(st)}** is on the table. It spins <t:${Math.ceil(table.endsAt / 1000)}:R>.`));
      }
      const seconds = Math.min(120, Math.max(10, Number(settingsOf(g).rouletteSeconds) || 30));
      const t = { id: newId(), guildId: g, guild: i.guild, channel: i.channel, endsAt: Date.now() + seconds * 1000, messageId: null, opener: i };
      tables.set(i.channelId, t);
      saveRound({ id: `${t.id}-${newId()}`, guild_id: g, user_id: i.user.id, channel_id: i.channelId, game: 'roulette', bet, state: st });
      // The timer is set before the reply, so a reply that fails can't leave a table that never spins
      t.timer = setTimeout(() => spinTable(i.channelId).catch(() => {}), seconds * 1000);
      t.timer.unref?.();
      await i.reply(tableView(g, t));
      t.messageId = await messageIdOf(i);
      return undefined;
    },
  },
  {
    data: new SlashCommandBuilder().setName('scratch').setDescription('Buy a scratch card and scratch it open').setDMPermission(false)
      .addStringOption((o) => betOption(o).setDescription('What the card costs: a number, or “all” (up to the max bet)')),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'scratch');
      const out = await gate(i, 'scratch', bet, null, () => {
        const card = L.scratchCard(edgeOf(g, 'scratch'));
        const total = L.payoutOf(bet, card.mult);
        const got = pay(g, i.user.id, total, bet); // paid now: scratching only shows what the card already holds
        const row = { id: newId(), guild_id: g, user_id: i.user.id, channel_id: i.channelId, game: 'scratch', bet, ver: 0, settled: 1 };
        const st = { cells: card.cells, sym: card.sym, shown: Array(9).fill(false), total, got };
        saveRound({ ...row, state: st });
        return { row, st, got };
      });
      if (!out) return;
      audit(i.guild, i.user.id, out.got - bet, 'scratch');
      await i.reply(scratchView(g, out.row, out.st));
    },
  },
  {
    data: new SlashCommandBuilder().setName('blackjack').setDescription('Blackjack against the dealer: hit, stand or double').setDMPermission(false).addStringOption(betOption),
    async execute(i) {
      const g = i.guildId;
      const bet = betOf(i, 'blackjack');
      if (!(await gate(i, 'blackjack', bet, () => (openRound(g, i.user.id, 'blackjack') ? 'Finish your blackjack hand first (or wait 2 minutes, then it stands by itself).' : null)))) return;
      const st = { player: [L.drawCard(), L.drawCard()], dealer: [L.drawCard(), L.drawCard()], doubled: false };
      const row = { id: newId(), guild_id: g, user_id: i.user.id, channel_id: i.channelId, game: 'blackjack', bet, ver: 0 };
      saveRound({ ...row, state: st });
      if (L.isBlackjack(st.player) || L.isBlackjack(st.dealer)) {
        const out = bjFinish(row, st);
        audit(i.guild, i.user.id, out.got - bet, 'blackjack');
        await i.reply(out.payload);
        return;
      }
      await openingReply(i, row, st, bjView(g, row, st));
      db.prepare('UPDATE casino_rounds SET message_id = ? WHERE id = ?').run(await messageIdOf(i), row.id);
    },
  },
];

// every casino game suggests the bet ("all" and the number typed)
for (const c of commands) c.autocomplete = betAutocomplete;

// ---------- buttons ----------
const components = {
  // Every button first acknowledges the press (deferUpdate), then does its work, then edits the message. A press that
  // is too late (10062) does nothing at all; a stale press (the round is over) gets a short private answer.
  /** Higher or lower: economy:hl:<round>:<higher|lower|cash>:<ver> */
  async hl(i, [id, move, ver]) {
    if (!(await ackUpdate(i))) return undefined;
    const row = getRound(id);
    if (!row || row.settled) return answerPrivate(i, 'This game is over.');
    if (row.user_id !== i.user.id) return answerPrivate(i, 'This isn’t your game. Start your own with `/gamble hilow`.');
    if (Number(ver) !== row.ver) return undefined; // an old button (a double click): ignore
    const out = hilowMove(row, move);
    if (!out) return undefined; // a double click, or a button that can't win
    if (out.total !== undefined) audit(i.guild, row.user_id, out.got - row.bet, 'hilow');
    return finishUpdate(i, out.payload);
  },
  /** Blackjack: economy:bj:<round>:<hit|stand|double>:<ver> */
  async bj(i, [id, move, ver]) {
    if (!(await ackUpdate(i))) return undefined;
    const row = getRound(id);
    if (!row || row.settled) return answerPrivate(i, 'This hand is over.');
    if (row.user_id !== i.user.id) return answerPrivate(i, 'This isn’t your hand. Start your own with `/gamble blackjack`.');
    if (Number(ver) !== row.ver) return undefined;
    const out = bjMove(row, move);
    if (!out) return undefined;
    if (out.error) return answerPrivate(i, out.error);
    if (out.total !== undefined) audit(i.guild, row.user_id, out.got - out.bet, 'blackjack');
    return finishUpdate(i, out.payload);
  },
  /** Scratch card: economy:sc:<round>:<cell|all> */
  async sc(i, [id, which]) {
    if (!(await ackUpdate(i))) return undefined;
    const row = getRound(id);
    if (!row) return answerPrivate(i, 'This card is gone.');
    if (row.user_id !== i.user.id) return answerPrivate(i, 'That’s someone else’s card. Buy your own with `/gamble scratch`.');
    const st = JSON.parse(row.state);
    if (which === 'all') st.shown = st.shown.map(() => true);
    else if (/^[0-8]$/.test(which)) st.shown[Number(which)] = true;
    db.prepare('UPDATE casino_rounds SET state = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(st), Date.now(), id);
    return finishUpdate(i, scratchView(row.guild_id, row, st));
  },
};

function init(client) {
  refundOpenRoulette();
  freshIdleTime();
  cleanOldRounds();
  timers.every('casino: finish idle hands', () => sweep(client).catch(() => {}), 30e3).unref();
  timers.every('casino: clean old rounds', () => { const cut = Date.now() - 3600e3; for (const [k, t] of lastPlay) if (t < cut) lastPlay.delete(k); cleanOldRounds(); }, 3600e3).unref();
}

module.exports = {
  GAMES, commands, components, init,
  _internal: { betOf, betAutocomplete, gate, takeBet, edgeOf, maxBetOf, hilowMove, bjMove, bjFinish, bjView, bjParts, spinTable, tables, tableBets, refundOpenRoulette, sweep, getRound, saveRound, lastPlay, plinkoBoard, footer, freshIdleTime, cleanOldRounds },
};
