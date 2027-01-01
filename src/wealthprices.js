'use strict';
/**
 * Somebody who has far more than most members of the server pays more in the store and the perk shop. Economy → Store, off by default.
 * Bets, /money pay and everything else keep their amounts. An item ticked "always the normal price" does too.
 *
 *   typical   the middle one of all totals (cash + bank) above 0 in this server, but at least ten daily rewards: in a young
 *             server nobody is rich yet. With fewer than five members with money everybody pays the normal price.
 *   times     1 up to the typical total; from there it rises with every doubling, up to the server's most (3 by default)
 *             at 20 times the typical total and more. In steps of 0.05, so a price doesn't change with every coin.
 *   total     cash + bank now, or what the member had just before a /money pay in the last seven days when that was more:
 *             else a friend holds the coins for a minute. Coins spent here come off it. Only a payment counts: coins lost
 *             in a game, to a robber or as a fine are really gone.
 *
 * `economy.highs` holds those totals as "total:time total:time", each lower and later than the one before it (so the first
 * that is not a week old is the highest of the week). Nothing is written while the setting is off.
 */
const { db, getSettings } = require('./db');
const { perServer } = require('./servermem');

const WEEK = 7 * 24 * 3600e3;
const FULL_AT = 20; // times the typical total
const STEP = 0.05;
const MIN_PEOPLE = 5;
const KEEP_MS = 10 * 60e3; // the typical total is counted again after this
const MAX_HIGHS = 8;

if (!db.prepare('PRAGMA table_info(economy)').all().some((c) => c.name === 'highs')) db.exec("ALTER TABLE economy ADD COLUMN highs TEXT NOT NULL DEFAULT ''");

const settingsOf = (guildId) => getSettings(guildId).economy || {};
const on = (guildId) => Boolean(settingsOf(guildId).wealthPrices);
const most = (guildId) => Math.min(10, Math.max(1, Number(settingsOf(guildId).wealthMax) || 3));

const read = (text, now) => String(text || '').split(' ').map((x) => x.split(':').map(Number)).filter(([v, t]) => v > 0 && t > now - WEEK);
const write = (list) => list.map((x) => x.join(':')).join(' ');
const rowOf = (guildId, userId) => db.prepare('SELECT balance, bank, highs FROM economy WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
const save = (guildId, userId, list) => db.prepare('UPDATE economy SET highs = ? WHERE guild_id = ? AND user_id = ?').run(write(list), guildId, userId);

/** Just before a member pays somebody: what they have now is remembered for a week. */
function beforePaying(guildId, userId, now = Date.now()) {
  if (!on(guildId)) return;
  const r = rowOf(guildId, userId); if (!r) return;
  const total = r.balance + r.bank; if (!(total > 0)) return;
  const list = read(r.highs, now).filter(([v]) => v > total);
  // full: the last one makes room by counting as long as the new one (never less than it should)
  if (list.length >= MAX_HIGHS) list[list.length - 1][1] = now; else list.push([total, now]);
  save(guildId, userId, list);
}
/** Coins spent in the store or the perk shop are gone: they no longer count for the week. */
function spent(guildId, userId, amount, now = Date.now()) {
  if (!(amount > 0)) return;
  const r = rowOf(guildId, userId); if (!r?.highs) return;
  const list = read(r.highs, now).map(([v, t]) => [v - amount, t]).filter(([v]) => v > 0);
  save(guildId, userId, list);
}
function totalOf(guildId, userId, now = Date.now()) {
  const r = rowOf(guildId, userId); if (!r) return 0;
  return Math.max(r.balance + r.bank, read(r.highs, now)[0]?.[0] || 0);
}

const kept = perServer(new Map()); // guildId → { at, middle, people }
/** What a typical member of this server has, or null while too few have money. */
function typical(guildId, now = Date.now()) {
  let k = kept.get(guildId);
  if (!k || now - k.at > KEEP_MS || now < k.at) {
    const people = db.prepare('SELECT COUNT(*) n FROM economy WHERE guild_id = ? AND balance + bank > 0').get(guildId).n;
    const middle = people ? db.prepare('SELECT balance + bank AS v FROM economy WHERE guild_id = ? AND balance + bank > 0 ORDER BY v LIMIT 1 OFFSET ?').get(guildId, Math.floor((people - 1) / 2)).v : 0;
    k = { at: now, middle, people }; kept.set(guildId, k);
    if (kept.size > 500) kept.delete(kept.keys().next().value);
  }
  return k.people < MIN_PEOPLE ? null : Math.max(k.middle, 10 * (Number(settingsOf(guildId).dailyAmount) || 100));
}
/** The times for a total: 1 … most. */
function timesFor(total, middle, max) {
  if (!(middle > 0) || !(total > middle) || max <= 1) return 1;
  const t = 1 + (max - 1) * Math.min(1, Math.log(total / middle) / Math.log(FULL_AT));
  return Math.min(max, Math.round(t / STEP) * STEP);
}
/** How many times the normal price this member pays in this server now (1 = the normal price). */
function times(guildId, userId, { perk = false, now = Date.now() } = {}) {
  if (!userId || !on(guildId) || (perk && settingsOf(guildId).wealthPerks === false)) return 1;
  try { const middle = typical(guildId, now); return middle ? timesFor(totalOf(guildId, userId, now), middle, most(guildId)) : 1; } catch { return 1; }
}
const priceAt = (price, n) => (n > 1 ? Math.round(price * n) : price);
const shown = (n) => String(Math.round(n * 100) / 100);
/** The small line that explains a higher price ('' for the normal one). */
const why = (n, normal) => (n > 1 ? `-# The normal price is ${normal}. You pay ${shown(n)} times that, because you have more than most members here.` : '');

/** The settings page: what the rule does in this server right now. */
function info(guildId) {
  const { money } = require('./modules/economy')._internal;
  const middle = typical(guildId); const max = most(guildId);
  if (!middle) return [`Fewer than ${MIN_PEOPLE} members have money, so everybody pays the normal price for now.`];
  return [`Normal price up to ${money(guildId, middle)} (cash and bank together).`,
    ...[2, 5, 10, FULL_AT].map((k) => `With ${money(guildId, middle * k)}${k === FULL_AT ? ' or more' : ''}: ${shown(timesFor(middle * k, middle, max))} times the normal price.`)];
}
module.exports = { on, times, priceAt, why, shown, beforePaying, spent, typical, timesFor, totalOf, info, _internal: { kept, WEEK, FULL_AT, MIN_PEOPLE } };
