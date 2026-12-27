/**
 * Fishing: /fish cast, /fish bag, /fish sell, /fish top. Catches go in a bag and are sold for Economy cash. Shop items
 * can act as better rods (more luck).
 */
const fmt = require('../fmt'); // shared, kept formatters
const crypto = require('node:crypto');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed } = require('../util');
const listedit = require('../listedit'); // which built-in fish are on in a server, and its own fish

db.exec(`CREATE TABLE IF NOT EXISTS fish_bag (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  fish     TEXT NOT NULL,
  qty      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, user_id, fish)
);
CREATE TABLE IF NOT EXISTS fish_stats (
  guild_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  caught    INTEGER NOT NULL DEFAULT 0,
  earned    INTEGER NOT NULL DEFAULT 0,
  last_cast INTEGER NOT NULL DEFAULT 0,
  best      TEXT,
  PRIMARY KEY (guild_id, user_id)
)`);

const RARITIES = ['junk', 'common', 'uncommon', 'rare', 'epic', 'legendary'];
const WEIGHTS = { junk: 15, common: 45, uncommon: 22, rare: 12, epic: 5, legendary: 1 };
const RARITY_ICON = { junk: '🗑️', common: '⚪', uncommon: '🟢', rare: '🔵', epic: '🟣', legendary: '🟡' };

/**
 * Built-in fish: [name, emoji, rarity, price], and for six of them a fifth item: when it bites ('night' 22:00–06:00,
 * 'morning' 05:00–09:00, in the member's time zone).
 * The 40 fish live in src/listdata.js now, each with an id that never changes, so a server can switch single fish off
 * in the list editor (src/listedit.js, the list `fish`). This is the same list in the shape this file reads.
 */
const FISH = require('../listdata').FISH.map(([, name, emoji, rarity, price, when]) => (when ? [name, emoji, rarity, price, when] : [name, emoji, rarity, price]));

/** When the time-of-day fish bite (whole hours, from inclusive, to exclusive; night runs past midnight). */
const WINDOWS = {
  night: { from: 22, to: 6, emoji: '🌙', text: 'a night fish: it only bites between 22:00 and 06:00' },
  morning: { from: 5, to: 9, emoji: '🌅', text: 'a morning fish: it only bites between 05:00 and 09:00' },
};
/** Is a fish of this window caught at this hour (0–23)? A fish without a window always bites. */
function bitesAt(when, hour) {
  const w = WINDOWS[when];
  if (!w) return true;
  if (!Number.isInteger(hour)) return false;
  return w.from < w.to ? hour >= w.from && hour < w.to : hour >= w.from || hour < w.to;
}
/** The member's time zone (/time set), else the server's (Time & time zones → Server time zone). */
function zoneOf(guildId, userId) {
  const { isValidTimezone } = require('../timeparse');
  let tz = null;
  try { tz = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(userId)?.tz || null; } catch { /* table made by the timezones module */ }
  if (tz && isValidTimezone(tz)) return tz;
  const server = getSettings(guildId).timezones?.defaultTimezone;
  return server && isValidTimezone(server) ? server : require('../homezone').ZONE;
}
/** The hour (0–23) right now for this member. */
function hourFor(guildId, userId, now = Date.now()) {
  const h = fmt.dateFormat('en-GB', { timeZone: zoneOf(guildId, userId), hour: '2-digit', hourCycle: 'h23' }).format(new Date(now));
  return Number(h) % 24;
}

const settingsOf = (guildId) => getSettings(guildId).fishing;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...(type ? { _type: type } : {}) });
const eco = () => require('./economy')._internal; // eslint-disable-line global-require
const economyOn = (guildId) => Boolean(getSettings(guildId).economy?.enabled);
const money = (guildId, n) => (economyOn(guildId) ? eco().money(guildId, n) : `${n} coins`);

/**
 * Every fish this server has in its water: the built-in ones that are on, then its own.
 * From the list editor (src/listedit.js `fish`; a server that never opened it: the old switch and table, read by the
 * list's legacy()). An own fish may have a time window now (f[4]), and carries its list item (f.item) so its name can
 * be checked again when it is caught. One array per saved state: don't change it.
 */
const made = new WeakMap();
function fishList(guildId) {
  const items = listedit.inUse(guildId, 'fish');
  let out = made.get(items);
  if (out) return out;
  out = [];
  const seen = new Set();
  for (const it of items) {
    const key = String(it.name).toLowerCase();
    if (seen.has(key)) continue; // a name twice: the first one counts (the built-in fish come first)
    seen.add(key);
    const f = it.when && it.when !== 'any' ? [it.name, it.emoji || '🐟', it.rarity, it.price, it.when] : [it.name, it.emoji || '🐟', it.rarity, it.price];
    if (it.own) f.item = it;
    out.push(f);
  }
  made.set(items, out);
  return out;
}
/**
 * Every fish a bag can be priced by, by its name in lower case: the server's fish, and the built-in fish it switched
 * off (they can't be caught any more, but the ones members hold keep their price). A fish the bot does not know at all
 * (an own fish that was deleted) still sells for 1.
 */
const knownMade = new WeakMap();
function knownFish(guildId) {
  const list = fishList(guildId);
  let map = knownMade.get(list);
  if (map) return map;
  map = new Map(list.map((f) => [f[0].toLowerCase(), f]));
  for (const f of FISH) if (!map.has(f[0].toLowerCase())) map.set(f[0].toLowerCase(), f);
  knownMade.set(list, map);
  return map;
}
/** An own fish's name may have become a problem since it was added (the server's blocked words changed): then it is passed over. */
const fine = (guildId, f) => !f.item || listedit.stillFine(guildId, listedit.LISTS.fish, f.item);
const priceOf = (guildId, fish) => Math.max(0, Math.round(fish[3] * (Number(settingsOf(guildId).priceMultiplier) || 100) / 100));

/** Luck from rods (shop items the member owns): the best one counts, in %. */
function luckOf(guildId, userId) {
  const rods = settingsOf(guildId).rods || [];
  let best = 0;
  for (const r of rods) {
    const owns = db.prepare('SELECT qty FROM economy_items WHERE guild_id = ? AND user_id = ? AND lower(item) = lower(?)').get(guildId, userId, r.item)?.qty || 0;
    if (owns > 0) best = Math.max(best, Number(r.luck) || 0);
  }
  return Math.min(300, best);
}

/**
 * Rolls a catch. Luck moves weight from junk/common to the rarer kinds.
 * hour = the member's hour (0–23); night and morning fish only bite in their window (no hour = they never bite).
 */
function roll(guildId, luck = 0, rng = Math.random, hour = null) {
  let list = fishList(guildId).filter((f) => bitesAt(f[4], hour));
  // An own fish that no longer passes the server's text check is taken out and the roll is made again
  for (let tries = 0; tries <= 200; tries += 1) {
    const kinds = RARITIES.filter((r) => list.some((f) => f[2] === r));
    if (!kinds.length) return null;
    const boost = 1 + luck / 100;
    const w = kinds.map((r) => (['junk', 'common'].includes(r) ? WEIGHTS[r] / boost : WEIGHTS[r] * boost));
    let x = rng() * w.reduce((a, b) => a + b, 0);
    let kind = kinds[kinds.length - 1];
    for (let n = 0; n < kinds.length; n++) { x -= w[n]; if (x <= 0) { kind = kinds[n]; break; } }
    const pool = list.filter((f) => f[2] === kind);
    const fish = pool[Math.floor(rng() * pool.length)];
    if (fine(guildId, fish)) return fish;
    list = list.filter((f) => f !== fish);
  }
  return null;
}

const stats = (g, u) => db.prepare('SELECT * FROM fish_stats WHERE guild_id = ? AND user_id = ?').get(g, u) || { caught: 0, earned: 0, last_cast: 0, best: null };
function saveStats(g, u, st) {
  db.prepare(`INSERT INTO fish_stats (guild_id, user_id, caught, earned, last_cast, best) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET caught = excluded.caught, earned = excluded.earned, last_cast = excluded.last_cast, best = excluded.best`)
    .run(g, u, st.caught, st.earned, st.last_cast, st.best);
}
const bag = (g, u) => db.prepare('SELECT fish, qty FROM fish_bag WHERE guild_id = ? AND user_id = ? AND qty > 0 ORDER BY fish').all(g, u);

/**
 * Sells fish from the bag ("all", or one fish by name). Returns { count, total, kept }.
 * A sale stops at the cash maximum. Only whole fish that still fit are sold; the rest stay in the bag (kept = how
 * many), so no fish is lost for 🪙 0.
 */
function sell(guild, userId, which) {
  const byName = knownFish(guild.id); // a built-in fish that is switched off keeps its price in a bag
  const rows = bag(guild.id, userId).filter((r) => (which === 'all' ? true : r.fish.toLowerCase() === String(which).toLowerCase()));
  let count = 0;
  let total = 0;
  let kept = 0;
  db.transaction(() => {
    let room = eco().cashRoom(guild.id, userId);
    for (const r of rows) {
      const f = byName.get(r.fish.toLowerCase());
      const price = f ? priceOf(guild.id, f) : 1; // a fish the bot no longer knows (an own fish that was deleted) still sells for 1
      const n = price > 0 ? Math.min(r.qty, Math.floor(room / price)) : r.qty;
      count += n;
      total += price * n;
      room -= price * n;
      kept += r.qty - n;
      if (n === r.qty) db.prepare('DELETE FROM fish_bag WHERE guild_id = ? AND user_id = ? AND fish = ?').run(guild.id, userId, r.fish);
      else if (n > 0) db.prepare('UPDATE fish_bag SET qty = qty - ? WHERE guild_id = ? AND user_id = ? AND fish = ?').run(n, guild.id, userId, r.fish);
    }
  })();
  if (total > 0) {
    const got = eco().change(guild.id, userId, { cash: total }).cash;
    eco().audit(guild, userId, { cash: got }, `Sold ${count} fish`).catch?.(() => {});
    const st = stats(guild.id, userId);
    saveStats(guild.id, userId, { ...st, earned: st.earned + got });
    total = got;
  }
  return kept ? { count, total, kept } : { count, total };
}

module.exports = {
  name: 'fishing',
  commands: [
    {
      data: new SlashCommandBuilder().setName('fish').setDescription('Go fishing: catch fish and sell them for coins')
        .setDMPermission(false)
        .addSubcommand((sc) => sc.setName('cast').setDescription('Cast your line'))
        .addSubcommand((sc) => sc.setName('bag').setDescription('See your catches')
          .addUserOption((o) => o.setName('member').setDescription('Someone else’s bag')))
        .addSubcommand((sc) => sc.setName('sell').setDescription('Sell your fish for cash')
          .addStringOption((o) => o.setName('fish').setDescription('One kind of fish, or “all” (default)').setAutocomplete(true).setMaxLength(60)))
        .addSubcommand((sc) => sc.setName('top').setDescription('The best anglers in this server'))
        .addSubcommand((sc) => sc.setName('list').setDescription('Every fish you can catch here, with prices')),
      async execute(i) {
        const sub = i.options.getSubcommand();
        const g = i.guildId;
        const s = settingsOf(g);
        if (sub === 'cast') {
          const st = stats(g, i.user.id);
          const cd = Math.max(0, Number(s.cooldownMinutes) || 0) * 60e3;
          if (Date.now() - st.last_cast < cd) return i.reply(eph(`🎣 Your line is still drying. You can fish again <t:${Math.floor((st.last_cast + cd) / 1000)}:R>.`, 'warning'));
          const fish = roll(g, luckOf(g, i.user.id), Math.random, hourFor(g, i.user.id));
          if (!fish) return i.reply(eph('There are no fish in this server’s water. An admin can add some in the Fishing settings.', 'warning'));
          db.prepare(`INSERT INTO fish_bag (guild_id, user_id, fish, qty) VALUES (?, ?, ?, 1)
            ON CONFLICT(guild_id, user_id, fish) DO UPDATE SET qty = qty + 1`).run(g, i.user.id, fish[0]);
          const price = priceOf(g, fish);
          const bestPrice = st.best ? priceOf(g, knownFish(g).get(String(st.best).toLowerCase()) || [st.best, '', 'junk', 0]) : -1;
          saveStats(g, i.user.id, { ...st, caught: st.caught + 1, last_cast: Date.now(), best: price > bestPrice ? fish[0] : st.best });
          const size = (crypto.randomInt(10, 120) / 10).toFixed(1);
          const e = embed(fish[2] === 'legendary' ? COLORS.warning : fish[2] === 'junk' ? COLORS.neutral : COLORS.primary)
            .setDescription(`🎣 <@${i.user.id}> caught ${fish[1]} **${fish[0]}**${fish[2] === 'junk' ? '' : ` (${size} kg)`}\n${RARITY_ICON[fish[2]]} ${fish[2]} · worth ${money(g, price)}${fish[2] === 'legendary' ? '\n✨ A legendary catch!' : ''}${WINDOWS[fish[4]] ? `\n${WINDOWS[fish[4]].emoji} A special catch: ${WINDOWS[fish[4]].text}.` : ''}`);
          if (fish[2] === 'legendary') require('../achievements').unlock(i, 'big_catch');
          return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
        }
        if (sub === 'bag') {
          const user = i.options.getUser('member') || i.user;
          const rows = bag(g, user.id);
          const byName = knownFish(g); // by name in lower case, as /fish sell prices them
          const total = rows.reduce((n, r) => n + (byName.get(r.fish.toLowerCase()) ? priceOf(g, byName.get(r.fish.toLowerCase())) : 1) * r.qty, 0);
          const st = stats(g, user.id);
          const lines = rows.map((r) => { const f = byName.get(r.fish.toLowerCase()); return `${f?.[1] || '🐟'} ${r.fish} ×${r.qty}${f ? ` · ${RARITY_ICON[f[2]]}` : ''}`; });
          return i.reply({
            embeds: [embed(COLORS.primary).setTitle(`🎒 ${user.globalName || user.username}’s bag`)
              .setDescription(`${lines.join('\n').slice(0, 3500) || '_Empty. Try /fish cast._'}\n\nWorth ${money(g, total)} · ${st.caught} caught in total${st.best ? ` · best: ${st.best}` : ''}`)],
            allowedMentions: { parse: [] },
          });
        }
        if (sub === 'sell') {
          if (!economyOn(g)) return i.reply(eph('Selling needs the Economy module, which is switched off here.', 'warning'));
          const which = (i.options.getString('fish') || 'all').trim();
          const { count, total, kept = 0 } = sell(i.guild, i.user.id, which.toLowerCase() === 'all' ? 'all' : which);
          const full = eco().cashFullText(g);
          if (!count && kept) return i.reply(eph(`${full} Your fish stay in your bag: put some coins in the bank with \`/money deposit\` and sell again.`, 'warning'));
          if (!count) return i.reply(eph(which.toLowerCase() === 'all' ? 'Your bag is empty.' : `You don’t have any “${which.slice(0, 40)}”.`, 'warning'));
          return i.reply({ content: `💰 Sold ${count} fish for ${money(g, total)}.${kept ? `\n-# ${full} ${kept} fish stay in your bag.` : ''}`, _type: 'success', allowedMentions: { parse: [] } });
        }
        if (sub === 'list') {
          const list = fishList(g).filter((f) => fine(g, f));
          const text = RARITIES.map((r) => {
            const fs = list.filter((f) => f[2] === r);
            return fs.length ? `**${RARITY_ICON[r]} ${r}**\n${fs.map((f) => `${f[1]} ${f[0]} · ${money(g, priceOf(g, f))}${WINDOWS[f[4]] ? ` · ${WINDOWS[f[4]].emoji} ${f[4]} only` : ''}`).join('\n')}` : null;
          }).filter(Boolean).join('\n\n');
          const luck = luckOf(g, i.user.id);
          return i.reply(eph(`${text.slice(0, 3600)}${luck ? `\n\n🎣 Your rod gives you +${luck}% luck.` : ''}`));
        }
        const rows = db.prepare('SELECT user_id, caught, earned, best FROM fish_stats WHERE guild_id = ? ORDER BY caught DESC LIMIT 10').all(g);
        return i.reply({ embeds: [embed(COLORS.primary).setTitle('🎣 Best anglers').setDescription(rows.map((r, n) => `${n + 1}. <@${r.user_id}>: ${r.caught} caught, earned ${money(g, r.earned)}${r.best ? ` · best: ${r.best}` : ''}`).join('\n') || '_Nobody has fished yet._')], allowedMentions: { parse: [] } });
      },
      async autocomplete(i) {
        const q = String(i.options.getFocused() || '').toLowerCase();
        const rows = bag(i.guildId, i.user.id).filter((r) => r.fish.toLowerCase().includes(q)).slice(0, 24);
        return i.respond([{ name: 'all (sell everything)', value: 'all' }, ...rows.map((r) => ({ name: `${r.fish} ×${r.qty}`.slice(0, 100), value: r.fish.slice(0, 100) }))]);
      },
    },
  ],
  // the "In use now" line of the fish list on this module's page (src/listedit.js)
  dashboard: { info: (guild) => listedit.infoFor(guild.id, 'fishing') },
  _internal: { roll, fishList, knownFish, priceOf, luckOf, sell, bag, stats, FISH, RARITIES, WINDOWS, bitesAt, zoneOf, hourFor },
};
