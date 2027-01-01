/**
 * Economy (like UnbelievaBoat): cash + bank, a currency symbol (emoji allowed), starting balance, maximum cash and
 * bank, a money audit log, /work /crime /rob /collect (role income), /deposit /withdraw, games and a store with
 * categories, stock, role requirements, roles to give or take, a reply message and usable items (/shop use).
 */
const fmt = require('../fmt'); // shared, kept formatters
const amounts = require('../amounts'); // one way to read a typed amount
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { db, getSettings } = require('../db');
const crypto = require('node:crypto');
const { COLORS, embed, canManageRole, fill, getTextChannel } = require('../util');
const { confirm } = require('../confirm');
const { defineMessages } = require('../messages');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)

// Every draw that decides coins (/work, /crime, /rob) uses crypto.randomInt, like the casino (it was the plain
// JavaScript random). rng.int(n) gives 0 … n−1; tests replace it to fix the outcome.
const rng = { int: (n) => crypto.randomInt(n) };
const randInt = (min, max) => min + rng.int(Math.max(1, Math.floor(max - min) + 1));
/** True with a chance of `percent` in 100 (decimals allowed). */
const chance = (percent) => rng.int(10000) < Number(percent) * 100;

// columns and tables that came later
for (const [col, def] of [['streak', 'INTEGER NOT NULL DEFAULT 0'], ['last_work', 'INTEGER NOT NULL DEFAULT 0'], ['last_msg', 'INTEGER NOT NULL DEFAULT 0'],
  ['bank', 'INTEGER NOT NULL DEFAULT 0'], ['last_crime', 'INTEGER NOT NULL DEFAULT 0'], ['last_rob', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(economy)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE economy ADD COLUMN ${col} ${def}`);
}
db.exec(`CREATE TABLE IF NOT EXISTS economy_items (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  item     TEXT NOT NULL,
  qty      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, item)
);
CREATE TABLE IF NOT EXISTS economy_income (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  role_id  TEXT NOT NULL,
  last     INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, role_id)
)`);

// How many of a store item each member bought, for items that are not kept in the inventory (a shout-out, a role given
// at once). "Max per member" counts these purchases; kept items count the inventory.
db.exec(`CREATE TABLE IF NOT EXISTS shop_bought (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  item     TEXT NOT NULL,
  qty      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, item)
)`);

const wealth = require('../wealthprices'); // who has far more than most pays more (after the table above has its columns)

const T = defineMessages('economy', {
  'daily.reply': { command: 'daily', label: 'After claiming the daily reward', default: '🎁 You claimed **{amount}**!{streakText}', vars: ['amount', 'currency', 'streak', 'streakText', 'bonus'] },
  'daily.wait': { command: 'daily', label: 'When the daily reward was already claimed', default: 'You already claimed today. Come back {when}.', vars: ['when'] },
  'work.wait': { command: 'work', label: 'When someone has to wait before working again', default: '😮‍💨 You’re still tired. You can work again {when}.', vars: ['when'] },
  'pay.reply': { command: 'pay', label: 'After paying someone', default: '💸 {user} sent **{amount}** to {target}.', vars: ['user', 'target', 'amount', 'currency'] },
  'shop.bought': { command: 'shop', label: 'After buying something (when the item has no own reply)', default: '🛍️ You bought **{item}** for **{price}**!', vars: ['item', 'price', 'currency', 'balance'] },
});

const restarts = require('../restarts'); // who deleted their data gets no second starting balance
const DAY = 86400e3;
const settingsOf = (guildId) => getSettings(guildId).economy;
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const expose = (text) => Object.assign(new Error(text), { expose: true });

/** "🪙 1,000" with a symbol, or "1,000 coins" when the currency is a word. */
/** The /daily answer (its lines as a function; the home page's demo shows the same). */
function dailyReply(guildId, s, { added, reward, streak, bonus }) {
  const streakText = s.streakBonus > 0 && streak > 1 ? `\n🔥 ${streak}-day streak (+${money(guildId, bonus)} bonus)` : '';
  const fullText = added < reward ? `\n-# ${cashFullText(guildId)} ${money(guildId, reward - added)} didn’t fit.` : '';
  return { embeds: [embed(COLORS.success).setDescription(T(guildId, 'daily.reply', { amount: money(guildId, added), currency: s.currency, streak, streakText, bonus }) + fullText)] };
}

/**
 * A line of /earn work or /earn crime as this server set its list (src/listedit.js, the list `earn`: the built-in lines
 * that are on and its own). kind: work | crimewin | crimelose. A kind left with nothing to say (only possible in
 * settings from before the editor) says the plain line it always fell back to.
 */
const EARN_PLAIN = { work: 'You worked hard and earned **{amount}**.', crimewin: 'You pulled it off and got **{amount}**!', crimelose: 'You got caught and paid a fine of **{amount}**.' };
function earnLine(guildId, kind, channel = null) {
  try { return require('../listedit').pick(guildId, 'earn', { where: (x) => x.use === kind, channel })?.text || EARN_PLAIN[kind]; } catch { return EARN_PLAIN[kind]; }
}

function money(guildId, amount) {
  const sym = String(settingsOf(guildId).currency || '🪙').trim();
  const n = fmt.num(Math.round(amount), 'en');
  return /^[\p{L} ]{3,}$/u.test(sym) ? `${n} ${sym}` : `${sym} ${n}`;
}

function account(guildId, userId) {
  let row = db.prepare('SELECT * FROM economy WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
  if (!row) {
    // UnbelievaBoat style: the starting balance goes to the bank
    const before = restarts.since(guildId, userId); // deleted their data a short while ago: no second start
    db.prepare('INSERT INTO economy (guild_id, user_id, balance, bank) VALUES (?, ?, 0, ?)').run(guildId, userId, before ? 0 : settingsOf(guildId).startingBalance || 0);
    if (before) {
      const waits = db.prepare('PRAGMA table_info(economy)').all().map((c) => c.name).filter((c) => c.startsWith('last_'));
      db.prepare(`UPDATE economy SET ${waits.map((c) => `${c} = ?`).join(', ')} WHERE guild_id = ? AND user_id = ?`).run(...waits.map(() => before), guildId, userId);
    }
    row = db.prepare('SELECT * FROM economy WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
  }
  return row;
}

/** Money audit log (Economy → Money audit log). */
async function audit(guild, userId, change, reason, by = null) {
  const channelId = settingsOf(guild.id).auditChannel;
  if (!channelId || !guild?.channels) return;
  const parts = [];
  if (change.cash) parts.push(`Cash: **${change.cash > 0 ? '+' : ''}${money(guild.id, change.cash)}**`);
  if (change.bank) parts.push(`Bank: **${change.bank > 0 ? '+' : ''}${money(guild.id, change.bank)}**`);
  if (!parts.length) return;
  const a = account(guild.id, userId);
  const LC = require('../logcard');
  const actionlog = require('../actionlog');
  await actionlog.sendDirectCard(guild, channelId, 'moneyAudit', {
    key: 'money', guild, short: true,
    byId: by || null,
    head: `${LC.Bid(userId, guild)} · ${reason}${by ? ` · by ${LC.Bid(by, guild)}` : ''}`,
    lines: [`${parts.join(' · ')} · Now: cash ${money(guild.id, a.balance)}, bank ${money(guild.id, a.bank)}`],
    footer: { user: String(userId) },
  }, null, { category: 'server', targetId: String(userId), actorId: by ? String(by) : null });
}

/**
 * Adds (or removes) cash and/or bank money, respecting the maximums. Returns what was really added.
 * Positive amounts are capped at the maximum; negative amounts can go below 0 only for fines.
 */
function change(guildId, userId, { cash = 0, bank = 0 }) {
  const s = settingsOf(guildId);
  const a = account(guildId, userId);
  const cap = (cur, add, max) => (max > 0 && add > 0 ? Math.max(cur, Math.min(cur + add, max)) : cur + add);
  const nextCash = cap(a.balance, cash, s.maxBalance || 0);
  const nextBank = cap(a.bank, bank, s.maxBank || 0);
  db.prepare('UPDATE economy SET balance = ?, bank = ? WHERE guild_id = ? AND user_id = ?').run(nextCash, nextBank, guildId, userId);
  return { cash: nextCash - a.balance, bank: nextBank - a.bank };
}
/** Older code paths: cash only. */
const addBalance = (guildId, userId, amount) => change(guildId, userId, { cash: amount }).cash;

/**
 * Coins that must land in full, past the cash maximum: a player's own stake coming back (board games: win, draw,
 * start-up refund) and coins taken from another member (/earn rob). The casino does the same for its stakes (casino.js
 * pay()). Returns what was added.
 */
function landInFull(guildId, userId, amount) {
  if (!(amount > 0)) return 0;
  account(guildId, userId);
  db.prepare('UPDATE economy SET balance = balance + ? WHERE guild_id = ? AND user_id = ?').run(amount, guildId, userId);
  return amount;
}
/** How much more cash fits under the maximum (Infinity when there is no maximum; 0 when cash is at or above it). */
function cashRoom(guildId, userId) {
  const max = settingsOf(guildId).maxBalance || 0;
  return max > 0 ? Math.max(0, max - account(guildId, userId).balance) : Infinity;
}
/** The words for a reward that didn't (all) fit (rewards stop at the maximum and say so). */
const cashFullText = (guildId) => `Your cash is full (max ${money(guildId, settingsOf(guildId).maxBalance || 0)}).`;

const transfer = db.transaction((guildId, from, to, amount) => {
  const a = account(guildId, from);
  if (a.balance < amount) return 'poor';
  const max = settingsOf(guildId).maxBalance || 0;
  if (max > 0 && account(guildId, to).balance + amount > max) return 'full';
  wealth.beforePaying(guildId, from);
  change(guildId, from, { cash: -amount });
  change(guildId, to, { cash: amount });
  return 'ok';
});

const cooldownLeft = (last, minutes) => {
  const next = (last || 0) + minutes * 60e3;
  return next > Date.now() ? next : 0;
};
const boosts = require('../boosts');
/** Adds the member's coin booster to an amount. */
const withCoinBoost = (guildId, userId, n) => (n > 0 ? Math.round(n * (1 + boosts.percent(guildId, userId, 'coins') / 100)) : n);
/** Shortens a wait (minutes) with the member's cooldown cutter. */
const waitMinutes = (guildId, userId, minutes) => minutes * (1 - Math.min(90, boosts.percent(guildId, userId, 'cooldown')) / 100);
const when = (ts) => `<t:${Math.floor(ts / 1000)}:R>`;


// ---------- Store ----------
const ID = /^\d{17,20}$/;
/** A safe store item (from the website or an import). */
function cleanItem(it = {}, old = {}) {
  const o = (k, d) => (it[k] !== undefined ? it[k] : old[k] !== undefined ? old[k] : d);
  const num = (v, min, max, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const bool = (v) => { const x = Array.isArray(v) ? v[v.length - 1] : v; return x === true || x === 'on' || x === 'true'; };
  const role = (v) => (ID.test(String(v || '')) ? String(v) : null);
  const stockRaw = o('stock', -1);
  return {
    id: /^[a-z0-9]{6,12}$/.test(String(old.id || it.id || '')) ? String(old.id || it.id) : require('node:crypto').randomBytes(4).toString('hex'),
    name: String(o('name', 'Item')).trim().slice(0, 50) || 'Item',
    emoji: String(o('emoji', '')).trim().slice(0, 64),
    price: num(o('price', 0), 0, 1e12, 0),
    description: String(o('description', '')).trim().slice(0, 200),
    category: String(o('category', '')).trim().slice(0, 30),
    stock: stockRaw === '' || stockRaw === null || Number(stockRaw) < 0 ? -1 : num(stockRaw, 0, 1e6, -1),
    requiredRole: role(o('requiredRole', null)),
    role: role(o('role', null)),
    removeRole: role(o('removeRole', null)),
    roleLasts: require('../timedroles').clean(o('roleLasts', '')), // a rental ("30 days"); '' = for good
    requiredBalance: num(o('requiredBalance', 0), 0, 1e12, 0),
    reply: String(o('reply', '')).slice(0, 500),
    // A save goes straight into the member's pocket (counting_users.saves), never into the inventory
    inventory: String(o('effect', '')) === 'save' ? false : ['xp', 'coins', 'cooldown', 'immunity'].includes(String(o('effect', ''))) || (it.inventory !== undefined ? bool(it.inventory) : old.inventory !== undefined ? Boolean(old.inventory) : !old.role),
    usable: String(o('effect', '')) === 'save' ? false : (['xp', 'coins', 'cooldown', 'immunity'].includes(String(o('effect', '')))) || (it.usable !== undefined ? bool(it.usable) : Boolean(old.usable)),
    useReply: String(o('useReply', '')).slice(0, 500),
    maxPerUser: num(o('maxPerUser', 0), 0, 1000, 0),
    // A temporary effect that starts when the member uses the item (/shop use)
    effect: ['xp', 'coins', 'cooldown', 'immunity', 'save'].includes(String(o('effect', ''))) ? String(o('effect', '')) : '', // save
    effectPercent: num(o('effectPercent', 50), 1, boosts.MAX_PERCENT[String(o('effect', ''))] || 500, 50), // a cooldown cutter stops at 90%
    effectHours: num(o('effectHours', 24), 1, 720, 24),
    // Spawns may drop this item (only items kept in the inventory)
    droppable: it.droppable !== undefined ? bool(it.droppable) : Boolean(old.droppable),
    // Never dearer for members with much money (src/wealthprices.js)
    fixedPrice: it.fixedPrice !== undefined ? bool(it.fixedPrice) : Boolean(old.fixedPrice),
  };
}

const itemsOf = (guildId) => (settingsOf(guildId).shop || []).map((it) => cleanItem({}, { ...it, id: it.id || `x${Buffer.from(it.name || '').toString('hex').slice(0, 10).padEnd(6, '0')}` }));
const findItem = (guildId, name) => itemsOf(guildId).find((it) => it.id === name || it.name.toLowerCase() === String(name || '').toLowerCase());
const bought = (guildId, userId, item) => db.prepare('SELECT qty FROM shop_bought WHERE guild_id = ? AND user_id = ? AND item = ?').get(guildId, userId, item.name)?.qty || 0;
const owned = (guildId, userId, item) => db.prepare('SELECT qty FROM economy_items WHERE guild_id = ? AND user_id = ? AND item = ?').get(guildId, userId, item.name)?.qty || 0;
const itemLine = (guildId, it) => `${it.emoji ? `${it.emoji} ` : ''}**${it.name}** — ${money(guildId, it.price)}${it.stock >= 0 ? ` · ${it.stock} left` : ''}${it.effect === 'save' ? ' · a save for counting and the word chain' : it.effect ? ` · ${boosts.describe(it.effect, it.effectPercent, it.effectHours)}` : ''}${it.role && it.roleLasts ? ` · role for ${it.roleLasts}` : ''}`; // a rental
/** What this member pays for one: { times, price } (src/wealthprices.js). */
function priceFor(guildId, userId, item) {
  const times = item.fixedPrice ? 1 : wealth.times(guildId, userId);
  return { times, price: wealth.priceAt(item.price, times) };
}
/** The store as the helper's parts: a folded item per category (one category: no fold). */
function storeParts(guildId, byCat) {
  const cats = [...byCat];
  const block = (list) => list.map((it) => `${itemLine(guildId, it)}${it.description ? `\n> ${it.description}` : ''}`).join('\n').slice(0, 1024);
  const n = cats.reduce((x, [, l]) => x + l.length, 0);
  const lines = [`${n} item${n === 1 ? '' : 's'}${cats.length > 1 ? ` in ${cats.length} categories: ${cats.map(([k]) => k).join(', ').slice(0, 300)}` : ''}.`];
  let sections = [];
  if (cats.length > 1) {
    const own = cats.length > 10 ? cats.slice(0, 9) : cats;
    sections = own.map(([k, list]) => ({ label: String(k).slice(0, 100), description: `${list.length} item${list.length === 1 ? '' : 's'}`, lines: [block(list)] }));
    if (cats.length > 10) sections.push({ label: `More categories (${cats.length - 9})`, lines: cats.slice(9).map(([k, list]) => `**${k}**\n${block(list)}`) });
  } else if (cats.length) lines.push(`**${cats[0][0]}**\n${block(cats[0][1])}`);
  if (wealth.on(guildId)) lines.push('-# These are the normal prices. Members with much more money than most pay more: you see your own price while you pick an item with /item buy.');
  return { title: '🛒 Store', accent: COLORS.success, lines, sections, footer: 'Buy with /item buy' };
}
require('../fold').define('store', {
  build(ctx, [cat]) {
    const items = itemsOf(ctx.guildId).filter((it) => !cat || it.category.toLowerCase().startsWith(String(cat).toLowerCase()));
    if (!items.length) return null;
    const byCat = new Map();
    for (const it of items) { const k = it.category || 'Items'; if (!byCat.has(k)) byCat.set(k, []); byCat.get(k).push(it); }
    return storeParts(ctx.guildId, byCat);
  },
});

/** Buys an item. Returns the reply text or throws an exposed error. */
async function buy(i, item, qty = 1) {
  const g = i.guildId;
  const member = i.member;
  if (item.stock === 0) throw expose('That item is sold out.');
  if (item.stock > 0 && qty > item.stock) throw expose(`Only ${item.stock} left.`);
  if (item.requiredRole && !member.roles.cache.has(item.requiredRole)) throw expose(`You need the <@&${item.requiredRole}> role to buy this.`);
  if (item.maxPerUser > 0 && item.inventory && owned(g, i.user.id, item) + qty > item.maxPerUser) throw expose(`You can have at most ${item.maxPerUser} of this.`);
  // An item that is not kept counts purchases, so "max 1" means "buy once"
  if (item.maxPerUser > 0 && !item.inventory) {
    const before = bought(g, i.user.id, item);
    if (before + qty > item.maxPerUser) throw expose(before >= item.maxPerUser ? `You can buy this at most ${item.maxPerUser} time${item.maxPerUser === 1 ? '' : 's'}, and you already did.` : `You can buy at most ${item.maxPerUser - before} more of this.`);
  }
  const a = account(g, i.user.id);
  if (item.requiredBalance > 0 && a.balance + a.bank < item.requiredBalance) throw expose(`You need at least ${money(g, item.requiredBalance)} in total to buy this.`);
  const role = item.role && i.guild.roles.cache.get(item.role);
  const removeRole = item.removeRole && i.guild.roles.cache.get(item.removeRole);
  const instant = !item.inventory || !item.usable; // roles are given right away unless the item is kept and used later
  if (instant && role) {
    if (!canManageRole(i.guild, role)) throw expose('The bot can’t give that role right now. Please tell a staff member.');
    // A rental that still runs may be bought again: the time is added
    const renting = item.roleLasts && require('../timedroles').rowOf(g, i.user.id, role.id);
    if (member.roles.cache.has(role.id) && !item.inventory && !renting) throw expose(`You already have <@&${role.id}>.`);
  }
  const own = priceFor(g, i.user.id, item);
  const price = own.price * qty;
  const whyPrice = wealth.why(own.times, money(g, item.price * qty));
  // Checked before anything is paid
  const saves = item.effect === 'save' ? require('../twists').saveRoom(g, i.user.id, qty) : null;
  if (saves?.refused) throw expose(saves.refused);
  if (a.balance < price) throw expose(`That costs **${money(g, price)}**, you have **${money(g, a.balance)}** in cash. Use /money withdraw to take money from the bank.${whyPrice ? `\n${whyPrice}` : ''}`);
  change(g, i.user.id, { cash: -price });
  wealth.spent(g, i.user.id, price);
  if (saves) require('../twists').addSaves(g, i.user.id, qty);
  if (item.stock > 0) {
    const s = settingsOf(g);
    const { setModuleSettings } = require('../db');
    // The stock going down is the bot's own bookkeeping, not a change someone made to the settings (not in the Changes history)
    require('../changes').silent(() => setModuleSettings(g, 'economy', { shop: s.shop.map((x) => (x.id === item.id || x.name === item.name ? { ...x, stock: Math.max(0, (x.stock ?? -1) - qty) } : x)) }));
  }
  if (item.inventory) {
    db.prepare(`INSERT INTO economy_items (guild_id, user_id, item, qty) VALUES (?, ?, ?, ?)
      ON CONFLICT(guild_id, user_id, item) DO UPDATE SET qty = qty + excluded.qty`).run(g, i.user.id, item.name, qty);
  } else {
    db.prepare(`INSERT INTO shop_bought (guild_id, user_id, item, qty) VALUES (?, ?, ?, ?)
      ON CONFLICT(guild_id, user_id, item) DO UPDATE SET qty = qty + excluded.qty`).run(g, i.user.id, item.name, qty);
  }
  if (instant) await giveItemRoles(member, item, role, removeRole);
  await audit(i.guild, i.user.id, { cash: -price }, `bought ${qty} × ${item.name}`);
  const vars = { item: item.name, price: money(g, price), currency: settingsOf(g).currency, balance: money(g, a.balance - price), user: `${i.user}` };
  const text = `${item.reply ? fill(item.reply, vars) : T(g, 'shop.bought', vars)}${whyPrice ? `\n${whyPrice}` : ''}`;
  return saves ? `${text}\n🛟 You have ${saves.after} of 3 saves now. One is used by itself on your own mistake in the counting${require('../twists').conf(g, 'wordchain').saves ? ' or word chain' : ''} channel.` : text;
}
async function giveItemRoles(member, item, role, removeRole) {
  // A rental's end is kept in src/timedroles.js; buying it again adds the time
  const timed = require('../timedroles');
  const ms = timed.msOf(item.roleLasts);
  if (role && ms && !timed.refusal(member.guild, role)) {
    await timed.give(member.guild, member, role, ms, { source: 'shop', ref: item.name, add: true, reason: `Store item: ${item.name} (${item.roleLasts})` });
  } else if (role && canManageRole(member.guild, role) && !member.roles.cache.has(role.id)) await member.roles.add(role, `Store item: ${item.name}`).catch(() => {});
  if (removeRole && canManageRole(member.guild, removeRole) && member.roles.cache.has(removeRole.id)) await member.roles.remove(removeRole, `Store item: ${item.name}`).catch(() => {});
}

// ---------- Commands ----------
const amountOption = (o) => o.setName('amount').setDescription('An amount, or “all”').setRequired(true);
/**
 * A typed amount: "all"/"max", or a number read by src/amounts.js ("1.5k" = 1,500, a plain decimal is refused). Returns
 * the number, or null when it can't be read; amountProblem() gives the reply for that.
 */
function parseAmount(text, max) {
  const t = String(text || '').trim().toLowerCase();
  if (t === 'all' || t === 'max') return max;
  const r = amounts.read(t);
  return r.error ? null : r.value;
}
const amountProblem = (text) => {
  const r = amounts.read(text);
  return r.error ? amounts.problem(r) : 'Type an amount like `500`, `2k`, `1.5k` or `all`.';
};

module.exports = {
  name: 'economy',
  // the "In use now" line of the work and crime lines on this module's page (src/listedit.js)
  dashboard: { info: (guild) => ({ ...require('../listedit').infoFor(guild.id, 'economy'), wealthInfo: wealth.info(guild.id) }) }, // wealthInfo
  commands: [
    {
      data: new SlashCommandBuilder().setName('balance').setDescription('Check a balance (cash and bank)')
        .addUserOption((o) => o.setName('user').setDescription('Someone else (default: you)')),
      async execute(i) {
        const user = i.options.getUser('user') || i.user;
        const a = account(i.guildId, user.id);
        const { pos } = db.prepare('SELECT COUNT(*) + 1 AS pos FROM economy WHERE guild_id = ? AND balance + bank > ?').get(i.guildId, a.balance + a.bank);
        await i.reply({
          embeds: [embed(0x3498db).setAuthor({ name: user.username, iconURL: user.displayAvatarURL() })
            .addFields(
              { name: 'Cash:', value: money(i.guildId, a.balance), inline: true },
              { name: 'Bank:', value: money(i.guildId, a.bank), inline: true },
              { name: 'Total:', value: money(i.guildId, a.balance + a.bank), inline: true },
            ).setFooter({ text: `Leaderboard rank: #${pos}` })],
        });
      },
    },
    {
      // The amount may be left empty, and then all your cash goes in; "all", 500, 1,500 and 1.5k keep working. When the
      // bank can't take everything, the reply says what went in and what stayed in your cash. Also typed: k!deposit (all
      // your cash) and k!deposit 500.
      data: new SlashCommandBuilder().setName('deposit').setDescription('Put cash in the bank (safe from /earn rob); leave the amount empty to deposit all your cash')
        .addStringOption((o) => o.setName('amount').setDescription('Leave empty to deposit all your cash, or type an amount like 500, 1.5k or “all”').setMaxLength(30)),
      async execute(i) {
        const a = account(i.guildId, i.user.id);
        const typed = (i.options.getString('amount') || '').trim();
        const all = !typed;
        if (all && a.balance < 1) return i.reply(eph('You have no cash to deposit.'));
        const amount = all ? a.balance : parseAmount(typed, a.balance);
        if (!amount || amount < 1) return i.reply(eph(/^(all|max)$/i.test(typed) ? 'You have no cash to deposit.' : amountProblem(typed)));
        if (amount > a.balance) return i.reply(eph(`You only have ${money(i.guildId, a.balance)} in cash.`));
        const max = settingsOf(i.guildId).maxBank || 0;
        const room = max > 0 ? Math.max(0, max - a.bank) : amount;
        const moved = Math.min(amount, room);
        if (!moved) return i.reply(eph(`Your bank is full (max ${money(i.guildId, max)}), so all ${money(i.guildId, amount)} stayed in your cash.`));
        change(i.guildId, i.user.id, { cash: -moved, bank: moved });
        await audit(i.guild, i.user.id, { cash: -moved, bank: moved }, 'deposit');
        const stayed = amount - moved;
        const rest = stayed > 0 ? `\n${money(i.guildId, stayed)} stayed in your cash: your bank holds at most ${money(i.guildId, max)}.` : '';
        return i.reply({ embeds: [embed(COLORS.success).setDescription(`🏦 Deposited **${money(i.guildId, moved)}**${all && !stayed ? ' (all your cash)' : ''} to your bank.${rest}`)] });
      },
    },
    {
      data: new SlashCommandBuilder().setName('withdraw').setDescription('Take money out of the bank').addStringOption(amountOption),
      async execute(i) {
        const a = account(i.guildId, i.user.id);
        const amount = parseAmount(i.options.getString('amount'), a.bank);
        if (!amount || amount < 1) return i.reply(eph(amountProblem(i.options.getString('amount'))));
        if (amount > a.bank) return i.reply(eph(`You only have ${money(i.guildId, a.bank)} in the bank.`));
        const max = settingsOf(i.guildId).maxBalance || 0;
        const room = max > 0 ? Math.max(0, max - a.balance) : amount;
        const moved = Math.min(amount, room);
        if (!moved) return i.reply(eph(`You can’t carry more cash (max ${money(i.guildId, max)}).`));
        change(i.guildId, i.user.id, { cash: moved, bank: -moved });
        await audit(i.guild, i.user.id, { cash: moved, bank: -moved }, 'withdraw');
        return i.reply({ embeds: [embed(COLORS.success).setDescription(`💵 Withdrew **${money(i.guildId, moved)}** from your bank.`)] });
      },
    },
    {
      data: new SlashCommandBuilder().setName('daily').setDescription('Claim your daily reward'),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const a = account(i.guildId, i.user.id);
        const next = a.last_daily + DAY;
        if (Date.now() < next) return i.reply(eph(T(i.guildId, 'daily.wait', { when: when(next) })));
        // A streak continues when you claim again within 48 hours
        const streak = a.last_daily && Date.now() - a.last_daily < 2 * DAY ? (a.streak || 0) + 1 : 1;
        const bonusDays = Math.min(streak - 1, s.streakMaxDays || 0);
        const bonus = s.streakBonus > 0 ? bonusDays * s.streakBonus : 0;
        const reward = withCoinBoost(i.guildId, i.user.id, s.dailyAmount + bonus);
        // With cash at the maximum nothing is paid and the daily stays waiting (not used up)
        if (reward > 0 && !cashRoom(i.guildId, i.user.id)) return i.reply(eph(`${cashFullText(i.guildId)} Put some in the bank with \`/money deposit\` and claim again: your daily is still waiting.`));
        const added = change(i.guildId, i.user.id, { cash: reward }).cash;
        db.prepare('UPDATE economy SET last_daily = ?, streak = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), streak, i.guildId, i.user.id);
        await audit(i.guild, i.user.id, { cash: added }, 'daily');
        await i.reply(dailyReply(i.guildId, s, { added, reward, streak, bonus }));
      },
    },
    {
      data: new SlashCommandBuilder().setName('work').setDescription('Work for some money'),
      async execute(i) {
        const s = settingsOf(i.guildId);
        if (!(s.workMax > 0)) return i.reply(eph('Working is switched off on this server.'));
        const a = account(i.guildId, i.user.id);
        const next = cooldownLeft(a.last_work, waitMinutes(i.guildId, i.user.id, s.workCooldownMinutes));
        if (next) return i.reply(eph(T(i.guildId, 'work.wait', { when: when(next) })));
        // With cash at the maximum nothing is paid and the wait is not used up
        if (!cashRoom(i.guildId, i.user.id)) return i.reply(eph(`${cashFullText(i.guildId)} Put some in the bank with \`/money deposit\` and work again: no wait was used up.`));
        const amount = withCoinBoost(i.guildId, i.user.id, randInt(Math.min(s.workMin, s.workMax), s.workMax));
        const added = change(i.guildId, i.user.id, { cash: amount }).cash;
        db.prepare('UPDATE economy SET last_work = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), i.guildId, i.user.id);
        await audit(i.guild, i.user.id, { cash: added }, 'work');
        const line = earnLine(i.guildId, 'work', i.channel); // this server's list
        const fullText = added < amount ? `\n-# ${cashFullText(i.guildId)} ${money(i.guildId, amount - added)} didn’t fit.` : '';
        await i.reply({ embeds: [embed(COLORS.success).setDescription(`💼 ${fill(line, { amount: money(i.guildId, added), currency: '', user: `${i.user}` })}${fullText}`)] });
      },
    },
    {
      data: new SlashCommandBuilder().setName('crime').setDescription('Commit a crime: win big, or pay a fine'),
      async execute(i) {
        const s = settingsOf(i.guildId);
        if (!s.crimeEnabled) return i.reply(eph('/earn crime is switched off on this server.'));
        const a = account(i.guildId, i.user.id);
        const next = cooldownLeft(a.last_crime, waitMinutes(i.guildId, i.user.id, s.crimeCooldownMinutes));
        if (next) return i.reply(eph(`🚓 Lie low for a bit. You can try again ${when(next)}.`));
        db.prepare('UPDATE economy SET last_crime = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), i.guildId, i.user.id);
        if (chance(s.crimeChance)) {
          const added = change(i.guildId, i.user.id, { cash: withCoinBoost(i.guildId, i.user.id, randInt(Math.min(s.crimeMin, s.crimeMax), s.crimeMax)) }).cash;
          await audit(i.guild, i.user.id, { cash: added }, 'crime (success)');
          return i.reply({ embeds: [embed(COLORS.success).setDescription(`🦹 ${fill(earnLine(i.guildId, 'crimewin', i.channel), { amount: money(i.guildId, added), currency: '', user: `${i.user}` })}`)] });
        }
        const fine = randInt(Math.min(s.crimeFineMin, s.crimeFineMax), s.crimeFineMax);
        change(i.guildId, i.user.id, { cash: -fine });
        await audit(i.guild, i.user.id, { cash: -fine }, 'crime (caught)');
        return i.reply({ embeds: [embed(COLORS.danger).setDescription(`🚔 ${fill(earnLine(i.guildId, 'crimelose', i.channel), { amount: money(i.guildId, fine), currency: '', user: `${i.user}` })}`)] });
      },
    },
    {
      data: new SlashCommandBuilder().setName('rob').setDescription('Try to steal cash from someone')
        .addUserOption((o) => o.setName('user').setDescription('Who to rob').setRequired(true)),
      async execute(i) {
        const s = settingsOf(i.guildId);
        if (!s.robEnabled) return i.reply(eph('/earn rob is switched off on this server.'));
        const target = i.options.getUser('user');
        if (target.bot || target.id === i.user.id) return i.reply(eph('Pick another (human) member.'));
        const a = account(i.guildId, i.user.id);
        const next = cooldownLeft(a.last_rob, waitMinutes(i.guildId, i.user.id, s.robCooldownMinutes));
        if (next) return i.reply(eph(`🕵️ Too risky right now. Try again ${when(next)}.`));
        const t = account(i.guildId, target.id);
        if (t.balance <= 0) return i.reply(eph(`${target.username} has no cash on them. Money in the bank is safe.`));
        db.prepare('UPDATE economy SET last_rob = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), i.guildId, i.user.id);
        if (chance(s.robChance)) {
          const stolen = Math.max(1, Math.floor(t.balance * (randInt(10, Math.max(10, s.robMaxPercent)) / 100)));
          change(i.guildId, target.id, { cash: -stolen });
          const got = landInFull(i.guildId, i.user.id, stolen); // coins taken from a member land in full
          await audit(i.guild, i.user.id, { cash: got }, `robbed <@${target.id}>`);
          await audit(i.guild, target.id, { cash: -stolen }, `robbed by <@${i.user.id}>`);
          return i.reply({ embeds: [embed(COLORS.success).setDescription(`💰 You robbed ${target} and got **${money(i.guildId, got)}**!`)], allowedMentions: mentions.forMembers([target.id], s, {}, i.guildId) }); // s.notifyMember
        }
        const fine = Math.max(1, Math.floor((a.balance + a.bank) * (s.robFinePercent / 100)));
        change(i.guildId, i.user.id, { cash: -fine });
        await audit(i.guild, i.user.id, { cash: -fine }, `failed to rob <@${target.id}>`);
        return i.reply({ embeds: [embed(COLORS.danger).setDescription(`🚨 You got caught trying to rob ${target} and paid **${money(i.guildId, fine)}**.`)], allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('collect').setDescription('Collect income from your roles'),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const incomes = (s.incomeRoles || []).filter((r) => r.role && i.member.roles.cache.has(r.role));
        if (!incomes.length) return i.reply(eph('None of your roles give income.'));
        const lines = [];
        let total = 0;
        const moved = { cash: 0, bank: 0 }; // bank income is written to the audit as bank, not as cash
        const before = restarts.since(i.guildId, i.user.id) || 0; // deleted their data a short while ago: the wait goes on
        for (const r of incomes) {
          const last = Math.max(before, db.prepare('SELECT last FROM economy_income WHERE guild_id = ? AND user_id = ? AND role_id = ?').get(i.guildId, i.user.id, r.role)?.last || 0);
          const next = last + (r.hours || 24) * 3600e3;
          if (next > Date.now()) { lines.push(`⏳ <@&${r.role}>: again ${when(next)}`); continue; }
          const got = change(i.guildId, i.user.id, { [r.toBank ? 'bank' : 'cash']: withCoinBoost(i.guildId, i.user.id, r.amount) })[r.toBank ? 'bank' : 'cash'];
          db.prepare('INSERT OR REPLACE INTO economy_income (guild_id, user_id, role_id, last) VALUES (?, ?, ?, ?)').run(i.guildId, i.user.id, r.role, Date.now());
          total += got;
          moved[r.toBank ? 'bank' : 'cash'] += got;
          lines.push(`✅ <@&${r.role}>: **${money(i.guildId, got)}**${r.toBank ? ' (to bank)' : ''}`);
        }
        if (total) await audit(i.guild, i.user.id, Object.fromEntries(Object.entries(moved).filter(([, v]) => v)), 'role income');
        return i.reply({ embeds: [embed(total ? COLORS.success : COLORS.neutral).setTitle('💼 Role income').setDescription(lines.join('\n'))], allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('pay').setDescription('Send cash to someone')
        .addUserOption((o) => o.setName('user').setDescription('Who gets the money').setRequired(true))
        .addIntegerOption((o) => o.setName('amount').setDescription('How much').setRequired(true).setMinValue(1)),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const to = i.options.getUser('user');
        const amount = i.options.getInteger('amount');
        if (to.bot || to.id === i.user.id) return i.reply(eph('Pick another (human) member.'));
        if (s.maxTransfer > 0 && amount > s.maxTransfer) return i.reply(eph(`You can send at most **${money(i.guildId, s.maxTransfer)}** at a time.`));
        const r = transfer(i.guildId, i.user.id, to.id, amount);
        if (r === 'poor') return i.reply(eph('You don’t have enough cash. Use /money withdraw first.'));
        if (r === 'full') return i.reply(eph(`${to.username} can’t carry that much cash.`));
        await audit(i.guild, i.user.id, { cash: -amount }, `paid <@${to.id}>`);
        await audit(i.guild, to.id, { cash: amount }, `paid by <@${i.user.id}>`);
        await i.reply({ embeds: [embed(COLORS.success).setDescription(T(i.guildId, 'pay.reply', { user: `${i.user}`, target: `${to}`, amount: money(i.guildId, amount), currency: s.currency }))] });
      },
    },
    ...require('../casino').commands, // slots, coinflip and the other /gamble games
    {
      data: new SlashCommandBuilder().setName('richest').setDescription('Top 10 richest members')
        .addStringOption((o) => o.setName('by').setDescription('Sort by').addChoices({ name: 'Total', value: 'total' }, { name: 'Cash', value: 'cash' }, { name: 'Bank', value: 'bank' })),
      async execute(i) {
        const by = i.options.getString('by') || 'total';
        const expr = by === 'cash' ? 'balance' : by === 'bank' ? 'bank' : 'balance + bank';
        const rows = db.prepare(`SELECT user_id, ${expr} AS v FROM economy WHERE guild_id = ? ORDER BY v DESC LIMIT 10`).all(i.guildId);
        if (!rows.length) return i.reply(eph('Nobody has any money yet.'));
        await i.reply({
          embeds: [embed(COLORS.success).setTitle(`💰 Richest members${by === 'total' ? '' : ` (${by})`}`)
            .setDescription(rows.map((r, n) => `**${n + 1}.** <@${r.user_id}> — ${money(i.guildId, r.v)}`).join('\n'))],
          allowedMentions: { parse: [] },
        });
      },
    },
    {
      data: new SlashCommandBuilder().setName('shop').setDescription('The server store')
        .addSubcommand((c) => c.setName('list').setDescription('See what you can buy')
          .addStringOption((o) => o.setName('category').setDescription('Only one category').setAutocomplete(true)))
        .addSubcommand((c) => c.setName('buy').setDescription('Buy something')
          .addStringOption((o) => o.setName('item').setDescription('What to buy (start typing to search)').setRequired(true).setAutocomplete(true))
          .addIntegerOption((o) => o.setName('amount').setDescription('How many (default 1)').setMinValue(1).setMaxValue(100)))
        .addSubcommand((c) => c.setName('use').setDescription('Use an item from your inventory')
          .addStringOption((o) => o.setName('item').setDescription('Which of your items (start typing to search)').setRequired(true).setAutocomplete(true)))
        .addSubcommand((c) => c.setName('inventory').setDescription('What you (or someone else) bought')
          .addUserOption((o) => o.setName('user').setDescription('Someone else (default: you)'))),
      async autocomplete(i) {
        const focused = i.options.getFocused(true);
        const q = String(focused.value || '').toLowerCase();
        if (focused.name === 'category') {
          const cats = [...new Set(itemsOf(i.guildId).map((it) => it.category).filter(Boolean))];
          return i.respond(cats.filter((c) => c.toLowerCase().includes(q)).slice(0, 25).map((c) => ({ name: c, value: c })));
        }
        const sub = i.options.getSubcommand();
        const plainEmoji = (e) => (e && !/^<a?:/.test(e) ? `${e} ` : '');
        const owned = new Map(db.prepare('SELECT item, qty FROM economy_items WHERE guild_id = ? AND user_id = ? AND qty > 0').all(i.guildId, i.user.id).map((r) => [r.item, r.qty]));
        let items = itemsOf(i.guildId).filter((it) => it.name.toLowerCase().includes(q) || (it.category || '').toLowerCase().includes(q));
        let rows;
        if (sub === 'use') {
          // Only what you own and can use, with how many you have
          rows = items.filter((it) => it.usable && owned.has(it.name))
            .map((it) => ({ name: `${plainEmoji(it.emoji)}${it.name} · you have ${owned.get(it.name)}`, value: it.name }));
          if (!rows.length) rows = [{ name: q ? 'None of your usable items match. See /item inventory' : 'You don’t have usable items yet. See /item shop', value: q || '-' }];
        } else {
          // Buyable first; sold out and locked items at the end, with the reason
          const cash = account(i.guildId, i.user.id).balance;
          const own = wealth.times(i.guildId, i.user.id); // your price
          const priceOf = (it) => wealth.priceAt(it.price, it.fixedPrice ? 1 : own);
          const note = (it) => {
            if (it.stock === 0) return ' · sold out';
            if (it.requiredRole && !i.member.roles.cache.has(it.requiredRole)) return ` · needs @${i.guild.roles.cache.get(it.requiredRole)?.name || 'a role'}`;
            if (priceOf(it) > cash) return ' · not enough cash';
            return it.stock > 0 ? ` · ${it.stock} left` : '';
          };
          items = items.sort((a, b) => (note(a) && !note(a).includes('left')) - (note(b) && !note(b).includes('left')) || priceOf(a) - priceOf(b));
          rows = items.map((it) => ({ name: `${plainEmoji(it.emoji)}${it.name} · ${money(i.guildId, priceOf(it))}${note(it)}`, value: it.name }));
          if (!rows.length) rows = [{ name: q ? 'Nothing in the store matches. See /item shop' : 'The store is empty', value: q || '-' }];
        }
        await i.respond(rows.slice(0, 25).map((r) => ({ name: r.name.length > 100 ? `${r.name.slice(0, 99)}…` : r.name, value: String(r.value).slice(0, 100) })));
      },
      async execute(i) {
        const sub = i.options.getSubcommand();
        if (sub === 'list') {
          const cat = i.options.getString('category');
          const items = itemsOf(i.guildId).filter((it) => !cat || it.category.toLowerCase() === cat.toLowerCase());
          if (!items.length) return i.reply(eph('The store is empty. Admins can add items on the website (Economy → Store).'));
          const byCat = new Map();
          for (const it of items) {
            const k = it.category || 'Items';
            if (!byCat.has(k)) byCat.set(k, []);
            byCat.get(k).push(it);
          }
          // Through the helper (src/fold.js), a shared post (New with Plain text: the list is public): a folded item
          // per category, the categories and how to buy outside the fold
          return require('../fold').reply(i, 'store', [cat ? cat.slice(0, 40) : ''].filter(Boolean), { private: false, shared: true, parts: storeParts(i.guildId, byCat) });
        }
        if (sub === 'inventory') {
          const user = i.options.getUser('user') || i.user;
          const rows = db.prepare('SELECT item, qty FROM economy_items WHERE guild_id = ? AND user_id = ? AND qty > 0 ORDER BY item').all(i.guildId, user.id);
          const items = itemsOf(i.guildId);
          return i.reply({ embeds: [embed(COLORS.neutral).setTitle(`🎒 ${user.username}’s inventory`)
            .setDescription(rows.length ? rows.map((r) => {
              const it = items.find((x) => x.name === r.item);
              return `${it?.emoji ? `${it.emoji} ` : ''}**${r.item}** × ${r.qty}${it?.usable ? ' · usable' : ''}`;
            }).join('\n') : '*Nothing yet.*')
            .addFields(...(boosts.list(i.guildId, user.id).length ? [{ name: 'Running now', value: boosts.list(i.guildId, user.id).map(boosts.line).join('\n').slice(0, 1024) }] : []))] });
        }
        const item = findItem(i.guildId, i.options.getString('item'));
        if (!item) return i.reply(eph('That item isn’t in the store. See /item shop.'));
        if (sub === 'use') {
          if (!item.usable) return i.reply(eph('That item can’t be used.'));
          const n = owned(i.guildId, i.user.id, item);
          if (n < 1) return i.reply(eph('You don’t have that item.'));
          // A booster of another strength can't be added to a running one (the member keeps the item)
          const running = item.effect ? boosts.clash(i.guildId, i.user.id, item.effect, item.effectPercent) : null;
          if (running) return i.reply(eph(`You already have this running: ${boosts.line({ kind: item.effect, ...running })}\nA booster of a different strength can’t be added to it. Use **${item.name}** when that one has ended. You keep the item.`));
          // At the 30-day limit an item would add nothing, so it isn't used up
          const full = item.effect ? boosts.atLimit(i.guildId, i.user.id, item.effect) : null;
          if (full) return i.reply(eph(`You already have this running for the full ${boosts.MAX_DAYS} days: ${boosts.line({ kind: item.effect, ...full })}\nNo more time can be added right now. You keep the item.`));
          db.prepare('UPDATE economy_items SET qty = qty - 1 WHERE guild_id = ? AND user_id = ? AND item = ?').run(i.guildId, i.user.id, item.name);
          await giveItemRoles(i.member, item, item.role && i.guild.roles.cache.get(item.role), item.removeRole && i.guild.roles.cache.get(item.removeRole));
          let extra = '';
          if (item.effect) {
            const r = boosts.add(i.guildId, i.user.id, item.effect, item.effectPercent, item.effectHours);
            extra = `\n${boosts.line({ kind: item.effect, percent: r.percent, until: r.until })}${r.extended ? '\n-# Added to the one that was already running.' : ''}`;
            // A shield takes a running joke nickname off at once (the joke name may come back when the shield ends)
            if (item.effect === 'immunity') await require('./troll')._internal.pauseNick(i.member).catch(() => {});
          }
          return i.reply({ embeds: [embed(COLORS.success).setDescription(fill(item.useReply || `✨ You used **{item}**.`, { item: item.name, user: `${i.user}` }) + extra)] });
        }
        try {
          const text = await buy(i, item, i.options.getInteger('amount') || 1);
          return i.reply({ embeds: [embed(COLORS.success).setDescription(text)] });
        } catch (err) {
          if (err.expose) return i.reply(eph(err.message));
          throw err;
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('economy-admin').setDescription('Admin: change someone’s money')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((c) => c.setName('add').setDescription('Give money')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
          .addIntegerOption((o) => o.setName('amount').setDescription('How much').setRequired(true).setMinValue(1))
          .addStringOption((o) => o.setName('to').setDescription('Cash or bank (default cash)').addChoices({ name: 'Cash', value: 'cash' }, { name: 'Bank', value: 'bank' })))
        .addSubcommand((c) => c.setName('remove').setDescription('Take money')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
          .addIntegerOption((o) => o.setName('amount').setDescription('How much').setRequired(true).setMinValue(1))
          .addStringOption((o) => o.setName('from').setDescription('Cash or bank (default cash)').addChoices({ name: 'Cash', value: 'cash' }, { name: 'Bank', value: 'bank' })))
        .addSubcommand((c) => c.setName('reset').setDescription('Set someone back to the starting balance')
          .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))),
      async execute(i) {
        const sub = i.options.getSubcommand();
        const user = i.options.getUser('user');
        if (sub === 'reset') {
          if (!(await confirm(i, { text: `Reset **${user.tag}**? Their cash, bank and items are removed and they get the starting balance again.`, label: 'Reset' }))) return undefined;
          db.prepare('DELETE FROM economy WHERE guild_id = ? AND user_id = ?').run(i.guildId, user.id);
          db.prepare('DELETE FROM economy_items WHERE guild_id = ? AND user_id = ?').run(i.guildId, user.id);
          account(i.guildId, user.id);
          await audit(i.guild, user.id, { bank: settingsOf(i.guildId).startingBalance || 0 }, 'reset to the starting balance', i.user.id);
          return i.reply(eph(`${user.tag} was reset.`));
        }
        const where = i.options.getString(sub === 'add' ? 'to' : 'from') || 'cash';
        const amount = i.options.getInteger('amount') * (sub === 'add' ? 1 : -1);
        const done = change(i.guildId, user.id, { [where]: amount });
        if (sub === 'remove') wealth.spent(i.guildId, user.id, -(done.cash + done.bank)); // taken away is gone, also for the store's prices
        await audit(i.guild, user.id, done, sub === 'add' ? 'given by an admin' : 'taken by an admin', i.user.id);
        const a = account(i.guildId, user.id);
        return i.reply(eph(`${user.tag} now has ${money(i.guildId, a.balance)} cash and ${money(i.guildId, a.bank)} in the bank.`));
      },
    },
  ],
  components: require('../casino').components,
  init: (client) => require('../casino').init(client),
  events: {
    async messageCreate(message) {
      if (message.author.bot || !message.guild) return;
      const s = settingsOf(message.guild.id);
      if (!(s.coinsPerMessage > 0)) return;
      const a = account(message.guild.id, message.author.id);
      if (Date.now() - a.last_msg < waitMinutes(message.guild.id, message.author.id, s.coinsCooldownSeconds / 60) * 60e3) return;
      change(message.guild.id, message.author.id, { cash: withCoinBoost(message.guild.id, message.author.id, s.coinsPerMessage) });
      db.prepare('UPDATE economy SET last_msg = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), message.guild.id, message.author.id);
    },
  },
  _internal: {
    dailyReply, account, addBalance, change, transfer, money, earnLine, parseAmount, amountProblem, landInFull, cashRoom, cashFullText, itemsOf, buy, priceFor, audit, cleanItem, withCoinBoost, waitMinutes, rng,
  },
};
