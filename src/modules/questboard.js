'use strict';
/**
 * Questboard is a normal module, off by default (`questboard` in src/schema.js). Its one command, /quest, is one of the
 * bot's global commands (77): it goes the usual way of a module command (the module's switch, the Commands page's
 * rules, private replies: src/commandrun.js) and then to src/questdiscord.js run(). Its buttons, menus and pop-ups
 * ("quest:…") are routed by src/index.js to src/questdiscord.js handle(), which says "switched off" when the module is
 * off. The game itself is src/questboard.js and the files around it. The AI game master works only in a server where
 * the bot owner allows it (owner page, /owner).
 * /quest dive is Dungeon Diver (src/questdive.js, src/questdiveui.js); its settings are this module's too.
 */
const quest = require('../questdiscord');

// What a dive pays at the usual loot size, from a simulation of 120,000 dives with this version's rooms: a careful
// player (leaves when the next hit could end the dive), one who always goes deeper, and a dive that beats the boss.
// Measure them again when the rooms, events, riddles or class abilities change.
/** The settings page's line about extra dives: what they cost against what a dive pays. */
function extraLine(c, careful, bold) {
  const dive = require('../questdive');
  if (!c.extra) return 'Extra dives are not sold (0 a day).';
  const prices = Array.from({ length: c.extra }, (_, k) => dive.extraPrice(c, k));
  const list = prices.length > 4 ? `${prices.slice(0, 3).join(', ')} … ${prices[prices.length - 1]}` : prices.join(', ');
  const first = prices[0];
  const verdict = first >= bold ? 'more than a dive pays on average, however it is played: extra dives cost coins.'
    : first >= careful ? `more than a careful dive pays, less than one that always goes deeper (${bold}): a bold player gains a little on the first one.`
      : `⚠️ less than a careful dive pays (${careful}): members can earn coins by buying dives. Raise the price to at least ${bold}.`;
  return `Extra dives (Economy on): ${c.extra} a day at most, for ${list} coins. The first costs ${verdict}`;
}
const PAYS = { careful: 73, bold: 104, boss: 346, easy: 54, hard: 81 };

module.exports = {
  name: 'questboard',
  dashboard: {
    /** The settings page's line "What a dive pays at these settings" (from the SAVED settings). */
    info(guild) {
      const dive = require('../questdive');
      const c = dive.conf(guild?.id || guild);
      const k = c.loot / 100;
      const coins = (n) => Math.round(n * k);
      const dailies = [0, 1, 2].reduce((n, d) => n + dive.bountyPay(c, false, d), 0);
      const day = Math.round(c.runs * PAYS.careful * k + (c.bounties ? dailies * 0.7 + dive.bountyPay(c, true, 1) / 7 : 0));
      // The rooms and bounty types a server changed in the list editor (src/listedit.js)
      const listedit = require('../listedit');
      const gid = String(guild?.id || guild);
      const rooms = listedit.counts(gid, 'diverooms');
      const changed = rooms.off || rooms.tuned;
      return {
        ...listedit.infoFor(gid, 'questboard'),
        diveInfo: [
          `On Normal a careful player takes home about ${coins(PAYS.careful)} coins a dive, one who always goes deeper about ${coins(PAYS.bold)}.`,
          `A dive that beats the boss: about ${coins(PAYS.boss)} coins (about 1 dive in 9 for a careful player).`,
          `On Easy a careful dive pays about ${coins(PAYS.easy)} coins, on Hard about ${coins(PAYS.hard)} (and more than twice as many heroes go down).`,
          `With ${c.runs} dive${c.runs === 1 ? '' : 's'} a day${c.bounties ? ' and the bounties' : ''}, a keen member makes about ${day} coins a day.`,
          extraLine(c, coins(PAYS.careful), coins(PAYS.bold)),
          'From a simulation of 60,000 dives a kind of player; real players differ.',
          ...(changed ? [`⚠️ These numbers are for all 54 rooms at their usual loot. This server changed its rooms in the list editor (${[rooms.off ? `${rooms.off} off` : '', rooms.tuned ? `${rooms.tuned} with their own loot %` : ''].filter(Boolean).join(', ')}), so its dives can pay more or less.`] : []),
        ],
      };
    },
  },
  commands: [
    {
      data: quest.data,
      first: 'self', // Questboard answers first by itself (src/questdiscord.js FIRST)
      async execute(i) { return quest.run(i); },
    },
  ],
};
