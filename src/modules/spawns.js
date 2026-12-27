/**
 * Spawns. Community, off by default.
 *
 *  - Only in the channels the admin picks (spawnChannels). One spawn at a time per channel.
 *  - Rate per channel: normally one every spawnEveryMinutes (120). With no member message for quietAfterMinutes (30) the
 *    next one comes after quietEveryMinutes (20), after veryQuietAfterMinutes (60) of quiet after veryQuietEveryMinutes (10).
 *    The wait is counted from the channel's last spawn (or from when the bot started); any member message brings the rate
 *    back to normal. See rateFor().
 *  - A spawn is a message with a Grab button; the first press wins (one atomic UPDATE). After 2 minutes it goes away and the
 *    message is edited (the module's one-minute tick, which also posts the spawns).
 *  - What drops: a perk pack about 1 in 100 (perkChance, only perks the perk shop sells: one purchase worth of uses), else an
 *    item itemChance % of the time (only store items with "can drop from spawns" that are kept in the inventory; the store's
 *    stock is not used, the item's "max per member" is), else coins (coinMin to coinMax).
 *  - Coins: economy.change() (cash maximum) and the money audit log, no coin booster (a lucky grab). Spawns need the
 *    Economy module (coins, items and perks all live there).
 *  - Never posted when the module is off, the channel is no longer picked (or gone), or the bot can't send there.
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const crypto = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed } = require('../util');
// The two messages a spawn posts by itself are custom responses (src/messages.js), worded per server on the Spawns
// page.
const SAY = require('../messages').defineMessages('spawns', {
  appear: { label: 'When something appears', default: '✨ **Something appeared!** {reward}\nFirst to press Grab gets it.\n-# Gone {time}.', vars: ['reward', 'time'] },
  gone: { label: 'When nobody grabbed it in time', default: '💨 Nobody grabbed it in time. It went away.', vars: [] },
});
const { isEnabled } = require('../commandrun');
const { reportError } = require('../errors');

db.exec(`CREATE TABLE IF NOT EXISTS spawns (
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL PRIMARY KEY,
  kind       TEXT NOT NULL,
  reward     TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  grabbed_by TEXT
)`);

const LIFETIME_MS = 2 * 60e3;
// crypto for real spawns; tests put a seeded generator here. rng.next() gives 0 ≤ x < 1.
const rng = { next: () => crypto.randomInt(2 ** 32) / 2 ** 32 };

const D = () => require('../schema').MODULES.spawns.defaults;
const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
function conf(guildId) {
  const s = getSettings(guildId).spawns || {};
  const d = D();
  const c = {
    channels: Array.isArray(s.spawnChannels) ? s.spawnChannels : [],
    every: num(s.spawnEveryMinutes, d.spawnEveryMinutes, 1, 10080),
    quietAfter: num(s.quietAfterMinutes, d.quietAfterMinutes, 1, 10080),
    quietEvery: num(s.quietEveryMinutes, d.quietEveryMinutes, 1, 10080),
    veryQuietAfter: num(s.veryQuietAfterMinutes, d.veryQuietAfterMinutes, 1, 10080),
    veryQuietEvery: num(s.veryQuietEveryMinutes, d.veryQuietEveryMinutes, 1, 10080),
    coinMin: Math.round(num(s.coinMin, d.coinMin, 0, 1e9)),
    coinMax: Math.round(num(s.coinMax, d.coinMax, 0, 1e9)),
    perkChance: num(s.perkChance, d.perkChance, 0, 100),
    itemChance: num(s.itemChance, d.itemChance, 0, 100),
  };
  if (c.coinMax < c.coinMin) [c.coinMin, c.coinMax] = [c.coinMax, c.coinMin];
  return c;
}

/** Wait (minutes) before the next spawn, for a channel that has been quiet for `quietMs`. */
function rateFor(c, quietMs) {
  const quiet = quietMs / 60e3;
  if (quiet >= c.veryQuietAfter) return c.veryQuietEvery;
  if (quiet >= c.quietAfter) return c.quietEvery;
  return c.every;
}

// guildId:channelId → { lastMessage, lastSpawn } (in memory; after a restart both start at the start time)
const state = perServer(new Map());
let startedAt = Date.now();
const stateOf = (g, ch, now) => {
  const k = `${g}:${ch}`;
  if (!state.has(k)) state.set(k, { lastMessage: startedAt, lastSpawn: startedAt });
  return state.get(k);
};

/** Is a spawn due in this channel now? */
function isDue(g, channelId, now = Date.now()) {
  const c = conf(g);
  const st = stateOf(g, channelId, now);
  return now - st.lastSpawn >= rateFor(c, now - st.lastMessage) * 60e3;
}

// ---------- what drops ----------
const perksForSale = (g) => {
  if (!isEnabled(g, 'troll') || !getSettings(g).troll?.perksOn) return [];
  const T = require('./troll')._internal;
  return Object.keys(T.PERKS).map((k) => T.perkInfo(g, k)).filter((p) => p.forSale);
};
const droppableItems = (g) => require('./economy')._internal.itemsOf(g).filter((it) => it.droppable && it.inventory);

/** Picks a drop: { kind: 'perk'|'item'|'coins', reward } . r: a generator with next(). */
function rollDrop(g, r = rng) {
  const c = conf(g);
  const perks = perksForSale(g);
  if (perks.length && r.next() * 100 < c.perkChance) return { kind: 'perk', reward: perks[Math.floor(r.next() * perks.length)].key };
  const items = droppableItems(g);
  if (items.length && r.next() * 100 < c.itemChance) return { kind: 'item', reward: items[Math.floor(r.next() * items.length)].name };
  return { kind: 'coins', reward: String(c.coinMin + Math.floor(r.next() * (c.coinMax - c.coinMin + 1))) };
}

const money = (g, n) => require('./economy')._internal.money(g, n);
function describe(g, kind, reward) {
  if (kind === 'coins') return money(g, Number(reward));
  if (kind === 'item') { const it = require('./economy')._internal.itemsOf(g).find((x) => x.name === reward); return `${it?.emoji ? `${it.emoji} ` : ''}**${reward}**`; }
  const p = require('./troll')._internal.perkInfo(g, reward);
  return `a perk pack: ${p.emoji} **${p.label}** ×${p.usesPer}`;
}

/** Can the bot post here? The shared check of src/util.js postProblem(). */
function canPost(guild, channel) {
  if (!channel?.isTextBased?.() || !channel.send) return false;
  return !require('../util').postProblem(guild, channel);
}
const live = (g, channelId, now) => db.prepare('SELECT 1 FROM spawns WHERE guild_id = ? AND channel_id = ? AND grabbed_by IS NULL AND expires_at > ?').get(g, channelId, now);

/** Posts a spawn in a channel (when everything allows it). Returns the row, or null. */
async function spawn(guild, channelId, now = Date.now()) {
  const g = guild.id;
  if (!isEnabled(g, 'spawns') || !getSettings(g).economy?.enabled) return null;
  if (!conf(g).channels.includes(channelId)) return null;
  const channel = guild.channels?.cache?.get(channelId);
  if (!canPost(guild, channel) || live(g, channelId, now)) return null;
  const drop = rollDrop(g);
  const expires = now + LIFETIME_MS;
  const sent = await channel.send({
    embeds: [embed(COLORS.primary).setDescription(SAY(g, 'appear', { reward: describe(g, drop.kind, drop.reward), time: `<t:${Math.floor(expires / 1000)}:R>` }))],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`spawns:grab:${channelId}`).setLabel('Grab').setEmoji('✋').setStyle(ButtonStyle.Success))],
    allowedMentions: { parse: [] },
  }).catch((err) => { reportError('spawns › post', err, guild); return null; });
  stateOf(g, channelId, now).lastSpawn = now; // also after a failed post, so a broken channel isn't retried every minute
  if (!sent?.id) return null;
  db.prepare('INSERT INTO spawns (guild_id, channel_id, message_id, kind, reward, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(g, channelId, sent.id, drop.kind, drop.reward, expires);
  return { guild_id: g, channel_id: channelId, message_id: sent.id, ...drop, expires_at: expires };
}

/** Edits spawns that nobody grabbed in time and removes them. */
async function expire(client, now = Date.now()) {
  await fairly.rows(client, 'spawns that nobody took', db.prepare('SELECT * FROM spawns WHERE grabbed_by IS NULL AND expires_at <= ?').all(now), async (row) => {
    if (!db.prepare('DELETE FROM spawns WHERE message_id = ? AND grabbed_by IS NULL').run(row.message_id).changes) return;
    const ch = client.guilds?.cache?.get(row.guild_id)?.channels?.cache?.get(row.channel_id);
    const msg = await ch?.messages?.fetch?.(row.message_id).catch(() => null);
    await msg?.edit?.({ embeds: [embed(COLORS.neutral).setDescription(SAY(row.guild_id, 'gone'))], components: [] }).catch(() => {});
  });
  db.prepare('DELETE FROM spawns WHERE grabbed_by IS NOT NULL AND expires_at < ?').run(now - 3600e3); // grabbed ones, kept an hour for "too late" answers
}

/** Every minute: clean up, then post where a spawn is due. */
async function tick(client, now = Date.now()) {
  await expire(client, now);
  await fairly.servers(client, 'spawns', async (guild) => {
    if (!isEnabled(guild.id, 'spawns')) return;
    for (const channelId of conf(guild.id).channels) if (isDue(guild.id, channelId, now)) await spawn(guild, channelId, now);
  }, { posts: true });
}

/** The Grab button. */
async function grab(i) {
  const g = i.guildId;
  const now = Date.now();
  const row = db.prepare('SELECT * FROM spawns WHERE message_id = ?').get(i.message?.id);
  const tooLate = () => i.reply({ content: row?.grabbed_by ? 'Too late: someone already grabbed it.' : 'It’s gone.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (!row || row.guild_id !== g || row.grabbed_by || row.expires_at <= now) return tooLate();
  const eco = require('./economy')._internal;
  if (row.kind === 'item') {
    const it = eco.itemsOf(g).find((x) => x.name === row.reward);
    const have = db.prepare('SELECT qty FROM economy_items WHERE guild_id = ? AND user_id = ? AND item = ?').get(g, i.user.id, row.reward)?.qty || 0;
    if (it && it.maxPerUser > 0 && have >= it.maxPerUser) return i.reply({ content: `You already have the most **${row.reward}** you can have, so leave this one for someone else.`, flags: MessageFlags.Ephemeral });
  }
  // With cash at the maximum a coin spawn is not used up: it stays for someone else
  if (row.kind === 'coins' && Number(row.reward) > 0 && !eco.cashRoom(g, i.user.id)) {
    return i.reply({ content: `${eco.cashFullText(g)} Leave this one for someone else, or put some coins in the bank with \`/money deposit\` first.`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  const won = db.prepare('UPDATE spawns SET grabbed_by = ? WHERE message_id = ? AND grabbed_by IS NULL AND expires_at > ?').run(i.user.id, row.message_id, now).changes > 0;
  if (!won) return tooLate();
  let what;
  if (row.kind === 'coins') {
    const got = eco.change(g, i.user.id, { cash: Number(row.reward) }).cash;
    eco.audit(i.guild, i.user.id, { cash: got }, 'spawn (coins)').catch?.(() => {});
    what = `${money(g, got)}${got < Number(row.reward) ? ` (their cash is full, so ${money(g, Number(row.reward) - got)} rolled away)` : ''}`;
  } else if (row.kind === 'item') {
    db.prepare(`INSERT INTO economy_items (guild_id, user_id, item, qty) VALUES (?, ?, ?, 1)
      ON CONFLICT(guild_id, user_id, item) DO UPDATE SET qty = qty + 1`).run(g, i.user.id, row.reward);
    what = describe(g, 'item', row.reward);
  } else {
    const T = require('./troll')._internal;
    const p = T.perkInfo(g, row.reward);
    T.addUses(g, i.user.id, row.reward, p.usesPer);
    what = describe(g, 'perk', row.reward);
  }
  return i.update({ embeds: [embed(COLORS.success).setDescription(`✋ <@${i.user.id}> grabbed ${what}!`)], components: [], allowedMentions: { parse: [] } });
}

/**
 * What can drop right now, in words, for the settings page (Spawns → Drops). Spawns have no built-in list of drops: a
 * drop is a perk pack (only perks the perk shop sells), else a store item (only items with "Can drop from spawns" that
 * are kept in the inventory), else coins. This says which of those exist at this moment and how often each comes, from
 * the same functions a real spawn uses.
 */
function dropsNow(guildId) {
  const g = String(guildId);
  const c = conf(g);
  const out = [];
  if (!getSettings(g).economy?.enabled) out.push('⚠️ Nothing spawns right now: Spawns needs the Economy module, which is switched off.');
  else if (!c.channels.length) out.push('⚠️ Nothing spawns right now: no channel is picked (Settings → Channels).');
  const pct = (n) => `${Math.round(n * 10) / 10}%`;
  const some = (names, n = 6) => `${names.slice(0, n).join(', ')}${names.length > n ? ` and ${names.length - n} more` : ''}`;
  const perks = perksForSale(g);
  let items = [];
  try { items = droppableItems(g); } catch { items = []; }
  const perkShare = perks.length ? c.perkChance : 0;
  const itemShare = items.length ? (100 - perkShare) * c.itemChance / 100 : 0;
  const coinShare = 100 - perkShare - itemShare;
  out.push(`Coins: ${c.coinMin === c.coinMax ? c.coinMin : `${c.coinMin} to ${c.coinMax}`} a spawn, about ${pct(coinShare)} of spawns.`);
  if (items.length) out.push(`Store items: ${items.length} can drop (${some(items.map((it) => it.name))}), about ${pct(itemShare)} of spawns${c.itemChance ? '' : ' (the chance of an item is 0)'}.`);
  else out.push(`Store items: none can drop. Tick “Can drop from spawns” on an item that is kept in the inventory (Economy → Store); until then ${c.itemChance ? `the ${pct(c.itemChance)} for items goes to coins` : 'nothing changes, the chance of an item is 0'}.`);
  if (perks.length) out.push(`Perk packs: ${perks.length} can drop (${some(perks.map((p) => p.label))}), about ${pct(perkShare)} of spawns${c.perkChance ? '' : ' (the chance of a perk pack is 0)'}. Every perk the perk shop sells can drop.`);
  else out.push('Perk packs: none can drop. They need Troll & locks switched on, its perk shop open and at least one perk for sale.');
  return out;
}

module.exports = {
  name: 'spawns',
  dashboard: { info: (guild) => ({ dropsNow: dropsNow(guild?.id || guild) }) },
  commands: [],
  events: {
    async messageCreate(message) {
      if (!message.guild || message.author?.bot) return;
      if (!conf(message.guild.id).channels.includes(message.channelId)) return;
      stateOf(message.guild.id, message.channelId, Date.now()).lastMessage = Date.now();
    },
  },
  components: { grab },
  init(client) {
    startedAt = Date.now();
    timers.every('spawns', () => tick(client).catch((err) => reportError('spawns › tick', err)), 60e3).unref();
  },
  _internal: {
    conf, rateFor, isDue, stateOf, state, rollDrop, perksForSale, droppableItems, spawn, expire, tick, grab, rng, LIFETIME_MS, dropsNow,
    setStart: (t) => { startedAt = t; state.clear(); },
  },
};
