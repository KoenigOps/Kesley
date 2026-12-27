'use strict';
/**
 * Dungeon Diver: the Discord side of /quest dive. The game is src/questdive.js; the room card is drawn by
 * src/questcards.js roomCard(). Everything here is a private message (ephemeral) that is redrawn with every press; only
 * Share posts in the channel.
 *
 * Answer in time: /quest dive is deferred by src/questdiscord.js before this file runs; every press is deferred here
 * before anything is read (the "?" answers at once from what is in this file). A run's state is read, changed and saved
 * in one go without waiting in between, so two quick presses can never both count: the second one's step number is old,
 * and it gets the card as it stands now.
 *
 * Rewards: coins into the Economy wallet, perk packs as spawns give them (Troll & locks on and its perk shop open),
 * hidden achievements where that module is on. A module that is off: the reward is score only, never paid.
 *
 * A random dive asks its difficulty first (Easy, Normal, Hard; today's dungeon is always Normal); once the day's own
 * dives are used, "Dive again for N coins" buys an extra one (Economy on; the coins leave the economy); an event
 * between two rooms is a card of its own; a riddle room has answer buttons and a Hint.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, AttachmentBuilder, MessageFlags } = require('discord.js');
const { embed, COLORS, cutText } = require('./util');
const { reportError } = require('./errors');
const { db } = require('./db');
const { isEnabled } = require('./commandrun');
const Q = require('./questboard');
const R = require('./questrules');
const D = require('./questdice');
const P = require('./questposts');
const V = require('./questdive');
const cards = require('./questcards');

const NOPING = { parse: [] };
const OFF = 'Dungeon Diver is switched off on this server.';
const GOLD = 0xc9a227;
const colorOf = (cls) => parseInt(R.CLASSES[cls].color.slice(1), 16);
const levelTag = (run) => { const k = V.levelOf(run); return k === 'normal' ? '' : ` · ${V.LEVELS[k].emoji} ${V.LEVELS[k].name}`; };
const idOf = (act, run, arg) => `quest:dive:${act}${run ? `:${run.id}:${run.step}` : ''}${arg !== undefined ? `:${arg}` : ''}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ord = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const bar = (have, of) => { const n = Math.max(0, Math.min(8, Math.round((have / Math.max(1, of)) * 8))); return `${'▰'.repeat(n)}${'▱'.repeat(8 - n)}`; };

// ---------------------------------------------------------------- the rules in one line each ("?" and the first-run tips)
const HELP = {
  roll: '🎲 **How a choice works:** the bot rolls a 20-sided die (a d20) and adds your hero’s bonus. Reach the room’s number and it is a **success**; miss it by 1 to 4 and it is a **partial** success (you get through, at a price); lower is a **failure**. A natural 20 always succeeds, a natural 1 always fails. The chance on each button is exactly that.',
  between: '⬇️ **Go deeper or leave:** leaving keeps everything you carry. Deeper rooms pay more, but every roll gets harder and every hit heavier (the threat dots). At 0 Hit Points the dive ends: you keep about a quarter of your coins and lose what you found.',
  menu: '🕳️ **Dungeon Diver:** ten rooms, one hero. Each room is one choice and one roll of a d20. After every room you choose: go deeper, or leave with your loot. Room 5 has a guardian, room 10 the boss. Today’s dungeon is the same for everyone in this server; a random dive is different every time.',
  bounties: '📜 **Bounties:** three daily tasks (new at 00:00 UTC) and one weekly (new on Monday 00:00 UTC), the same for everyone in this server. Progress counts in every dive, also one that ends badly. A finished bounty pays once.',
  get level() { // written from the numbers themselves (questdive.LEVELS), so the two can't differ
    const L = V.LEVELS;
    const pct = (f) => `${Math.round(f * 100)}%`;
    const one = (k) => `every roll needs ${Math.abs(L[k].dc)} ${L[k].dc < 0 ? 'less' : 'more'}, hits are ${pct(L[k].hit)} of the usual and loot is ${pct(L[k].loot)}`;
    return `🎚️ **Difficulty:** you pick it when a random dive starts. **Easy**: ${one('easy')}: a learning mode. **Normal**: the dungeon as it is. **Hard**: ${one('hard')}, and a perk pack is ${L.hard.perk} times as likely. Today’s dungeon is always Normal, so its top 5 stays fair. Bounties and the Deepest dive board count every level.`;
  },
  event: '🧭 **On the way:** now and then something waits between two rooms. It is not one of the ten rooms: one choice, and then you walk on into the room. An event never ends a dive.',
  riddle: '🧩 **A riddle:** one answer is right, and there is no roll. A wrong answer costs a little and you go on. **Hint** strikes out one wrong answer for a tenth of the loot you carry (at least 2 coins; free with empty pockets, and always free for a Wizard or a Bard).',
  extra: '🪙 **Extra dives:** when the day’s own dives are used you can buy another with coins from your wallet. Each extra dive of a day costs twice the one before; the server sets the first price and how many a day. The coins are spent: nobody gets them.',
  done: '🏁 **The end of a dive:** out alive you keep all your loot; down you keep about a quarter of the coins. The score is the coins kept, 10 per room cleared and 100 for a beaten boss; your best dive is on the Deepest dive board.',
};
const TIPS = {
  d20: '💡 **The d20:** every choice is one roll of a 20-sided die. Each line below says what the die must show and how likely that is.',
  bonus: '💡 **Bonuses:** what your hero is good at is added to the die, so the same room is easier for one class than for another.',
  ac: '💡 **Armor Class:** how hard a creature is to hit. Your attack roll must reach it.',
  partial: '💡 **A partial success:** you missed by 4 or less. You still get through, at a price.',
  hp: '💡 **Hit Points:** your hero’s health. At 0 the dive ends and you keep only about a quarter of your coins.',
  deeper: '💡 **Push your luck:** leaving now keeps all your loot. Going deeper pays more, and bites harder.',
  threat: '💡 **Threat:** the dots on the card. Each step up makes every roll harder and every hit heavier.',
  ability: '💡 **Your class ability:** the blue button works once per dive. Keep it for a room that matters.',
  advantage: '💡 **Advantage:** two d20 are rolled and the higher one counts.',
  bless: '💡 **Blessed and cursed:** a bonus (or a penalty) on your rolls that lasts three rooms.',
  level: '💡 **Difficulty:** this dive is not on Normal, so every number you see already has the level in it.',
  event: '💡 **On the way:** this is not one of the ten rooms. Make one choice and you walk on; an event never ends a dive.',
  riddle: '💡 **A riddle:** no dice here. One answer is right; **Hint** strikes out a wrong one for a little loot.',
  potion: '💡 **A Potion of Healing:** drink it at any moment for 2d4 + 2 Hit Points. It is gone when the dive ends.',
};
const BAND = { success: '**Success!**', partial: '**A partial success.**', failure: '**Failure.**' };

// ---------------------------------------------------------------- who dives
/** The member's hero: their newest Questboard character in this server (not a dead one), else the class they picked, else null. */
function heroFor(guildId, userId) {
  if (Q.tables()) {
    const row = db.prepare("SELECT * FROM quest_characters WHERE guild_id = ? AND user_id = ? AND state != 'dead' ORDER BY (state = 'active') DESC, id DESC").get(String(guildId), String(userId));
    if (row) {
      let base = null;
      try { base = JSON.parse(row.data || '{}').base || null; } catch { base = null; }
      return { cls: row.class, name: row.name, species: row.species, level: row.level, base, own: true };
    }
  }
  const cls = V.member(guildId, userId).hero;
  return cls && Object.hasOwn(R.CLASSES, cls) ? { cls, name: '', species: '', level: 1, base: null, own: false } : null;
}
const heroLine = (h) => (h.own ? `**${P.cleanName(h.name, 40)}**, ${h.species} ${h.className} (your Questboard character)` : `a **${h.className}**`);
function heroMenu() {
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:dive:hero').setPlaceholder('Pick your hero').addOptions(R.CLASS_KEYS.map((k) => {
    const h = V.heroOf({ cls: k });
    return { label: `${R.CLASSES[k].name} · ${h.maxHp} Hit Points`, value: k, description: cutText(`${h.ability.name}: ${h.ability.line}`, 100) };
  })));
}

// ---------------------------------------------------------------- money and other rewards
const eco = () => require('./modules/economy')._internal;
const ecoOn = (g) => isEnabled(g, 'economy');
const money = (g, n) => { try { return eco().money(g, n); } catch { return `${n} coins`; } };
/** Pays coins into the wallet (Economy on). Returns what was really added (the cash maximum can stop some). */
function payCoins(i, amount, why) {
  if (!(amount > 0) || !ecoOn(i.guildId)) return 0;
  const got = eco().change(i.guildId, i.user.id, { cash: amount }).cash;
  if (got) eco().audit(i.guild, i.user.id, { cash: got }, why)?.catch?.(() => {});
  return got;
}
/** Gives a perk pack as a spawn does: one random perk the perk shop sells. Returns its words, or null (score only). */
function givePack(i) {
  let perks = [];
  try { perks = require('./modules/spawns')._internal.perksForSale(i.guildId); } catch { perks = []; }
  if (!perks.length) return null;
  const p = perks[D.rnd(perks.length) - 1];
  require('./modules/troll')._internal.addUses(i.guildId, i.user.id, p.key, p.usesPer);
  return `${p.emoji} **${p.label}** ×${p.usesPer}`;
}
/** The cash in the member's wallet (0 with Economy off). */
const cashOf = (g, u) => { try { return ecoOn(g) ? Number(eco().account(g, u).balance) || 0 : 0; } catch { return 0; } };
/** Takes the price of an extra dive out of the wallet. The coins go to nobody. true when taken. */
function takeCoins(i, amount, why) {
  if (!(amount > 0) || !ecoOn(i.guildId) || cashOf(i.guildId, i.user.id) < amount) return false;
  eco().change(i.guildId, i.user.id, { cash: -amount });
  eco().audit(i.guild, i.user.id, { cash: -amount }, why)?.catch?.(() => {});
  return true;
}
const unlock = (i, key) => { try { require('./achievements').unlock(i, key); } catch { /* the achievements never stop a dive */ } };

/**
 * Counts a run's events towards the member's bounties and pays the ones finished just now. Returns lines to show.
 */
function countBounties(i, events) {
  const lines = [];
  if (!events?.length) return lines;
  let out;
  try { out = V.progress(i.guildId, i.user.id, events); } catch (err) { reportError('questboard › dive bounties', err, i.guild); return lines; }
  for (const b of out.finished) {
    const paid = payCoins(i, b.pay, `Dungeon Diver (${b.weekly ? 'weekly' : 'daily'} bounty)`);
    V.markPaid(i.guildId, i.user.id, b, paid);
    const pay = !b.pay ? '' : ecoOn(i.guildId) ? ` **+${money(i.guildId, paid)}**${paid < b.pay ? ' (your cash is full, the rest rolled away)' : ''}` : ` (${b.pay} score: Economy is switched off here)`;
    lines.push(`✅ **${b.weekly ? 'Weekly bounty' : 'Bounty'} done:** ${b.text}.${pay}`);
  }
  for (const b of out.moved) if (!b.done) lines.push(`📜 ${b.weekly ? 'Weekly bounty' : 'Bounty'}: ${b.text}: **${b.progress}/${b.target}**`);
  if (out.allDailies) unlock(i, 'dive_bounty_hunter');
  return lines.slice(0, 6);
}

// ---------------------------------------------------------------- the optional AI line, asked ahead
const aiDaily = perServer(new Map()); // `${guild}:${day}:${depth}` → the line, so everyone gets the same one in today's dungeon
const aiAsked = perServer(new Set());
/**
 * While the player reads a room, asks the owner's AI box for ONE sentence about the next room, behind every campaign
 * request. Only in a server where the bot owner allows the AI game master. The run never waits for it: the sentence
 * is shown only if it is there when the player goes deeper. Nothing about the member goes to the box: the room's name
 * and written text, and the content level.
 */
function askAhead(run, guildId) {
  try {
    const ai = require('./questai');
    if (!ai.ready(guildId) || run.depth >= V.DEPTH || run.ended) return;
    const health = ai.status().health;
    if (health.state === 'away' && Date.now() - health.since < 10 * 60e3) return;
    const depth = run.depth + 1;
    const room = V.nextRoom(run);
    const dayKey = run.daily ? `${guildId}:${run.day}:${depth}` : null;
    if (run.ai?.[depth] || (dayKey && aiDaily.has(dayKey))) return;
    const askKey = dayKey || `${run.id}:${depth}`;
    if (aiAsked.has(askKey)) return;
    aiAsked.add(askKey);
    if (aiAsked.size > 500) aiAsked.delete(aiAsked.values().next().value);
    const c = V.conf(guildId);
    const gm = require('./questgm');
    ai.ask({
      kind: 'dive', label: `Dungeon Diver: a line for ${room.name}`, guildId, key: `dive${run.id}`, maxTokens: 60, temperature: 0.9, limitMs: 90e3,
      messages: [
        { role: 'system', content: `You add one short sentence of atmosphere to a room of a fantasy dungeon in a game. Content level: ${R.CONTENT[c.content].name}: ${R.CONTENT[c.content].line} Write exactly one sentence of at most 25 words about a sound, a smell or a small detail. Do not add creatures, people, treasure, exits or events, do not address the player, do not repeat the text you are given.` },
        { role: 'user', content: `${room.name}. ${V.textOf(room, c.content === 'family')}` },
      ],
    }).then((res) => {
      if (!res?.ok) return;
      const line = gm.oneLine(String(res.text || '').split('\n')[0], 220);
      if (line.length < 12 || gm.contentProblem(c.content, line) || require('./modules/automod').textProblem(guildId, null, line)) return;
      if (dayKey) { aiDaily.set(dayKey, line); if (aiDaily.size > 400) aiDaily.delete(aiDaily.keys().next().value); }
      const now = V.openRun(run.guildId, run.userId);
      if (now && now.id === run.id && now.depth <= depth) { now.ai = { ...(now.ai || {}), [depth]: line }; V.saveRun(now); }
    }).catch(() => {});
  } catch { /* the AI line is an extra: never in the way */ }
}
const aiLine = (run) => run.ai?.[run.depth] || (run.daily ? aiDaily.get(`${run.guildId}:${run.day}:${run.depth}`) : null) || null;

// ---------------------------------------------------------------- what a card says
/** The roll of the last choice in words. */
function rollText(last) {
  const head = `${last.emoji} **${last.label}**`;
  if (last.auto) return `${head}: no roll needed.`;
  if (last.face === null || last.face === undefined) return head;
  const dice = last.adv ? `🎲 **${last.faces[0]}** and **${last.faces[1]}**: the higher counts, **${last.face}**` : `🎲 **${last.face}**`;
  const sum = last.bonus ? ` ${last.bonus > 0 ? '+' : '−'} ${Math.abs(last.bonus)} = **${last.face + last.bonus}**` : '';
  const nat = last.face === 20 ? ' A natural 20!' : last.face === 1 ? ' A natural 1.' : '';
  return `${head}: ${dice}${sum} ${last.attack ? `against Armor Class ${last.target}` : `(${last.what === 'luck' ? 'luck' : last.what}: ${last.target} needed)`}.${nat} ${BAND[last.band]}`;
}
function resultBlock(last) {
  const lines = [rollText(last), last.text];
  if (last.lines?.length) lines.push(last.lines.map((l) => `• ${l}`).join('\n'));
  return lines.join('\n');
}
function statusLine(run, hero) {
  const out = [];
  if (run.potions) out.push(`🧪 ${plural(run.potions, 'potion')}`);
  for (const e of run.effects) out.push(`${e.bonus > 0 ? '✨ Blessed' : '🌑 Cursed'} ${R.signed(e.bonus)} (${plural(e.rooms, 'more room')})`);
  if (run.armed) out.push(`✨ ${hero.ability.name} is ready`);
  if (run.ready === run.depth && run.phase !== 'between') out.push('🔭 Scouted: Advantage on your first roll in this room');
  if (run.drops.length) out.push(`🎁 ${plural(run.drops.length, 'perk pack')} in your pack`);
  return out.join(' · ');
}
const footerOf = (run, hero) => `${V.levelOf(run) === 'normal' ? '' : `${V.LEVELS[V.levelOf(run)].name} · `}${run.phase === 'event' ? 'On the way to room' : 'Room'} ${run.depth} of ${V.DEPTH} · Threat ${V.threatOf(run.depth)} of 5 · ${run.hp}/${hero.maxHp} Hit Points · ${plural(run.coins, 'coin')} of loot · ${R.CREDIT_SHORT}`;

/** Which first-run tips this card brings (at most two new ones), and marks them as seen. */
function tipsFor(run, wanted) {
  if (!wanted.length) return [];
  const seen = V.member(run.guildId, run.userId).tips;
  const fresh = wanted.filter((k) => TIPS[k] && !seen.includes(k)).slice(0, 2);
  if (fresh.length) V.addTips(run.guildId, run.userId, fresh);
  return fresh.map((k) => TIPS[k]);
}

async function cardFile(run, hero, { state = 'room', coins = run.coins, picture, name, lootLabel } = {}) {
  const room = V.here(run);
  const onTheWay = run.phase === 'event' && room.slot === 'event';
  const level = V.levelOf(run);
  const jpg = await cards.roomCard({
    picture: picture || room.picture, name: name || room.name, depth: run.depth, of: V.DEPTH, threat: V.threatOf(run.depth), hp: run.hp, maxHp: hero.maxHp, coins,
    color: hero.color, state, lootLabel,
    // The difficulty as a small tag, "BEFORE ROOM 3" for an event, and the gentler picture at the Family level when there is one
    level: level === 'normal' ? null : V.LEVELS[level].name, line: onTheWay ? `BEFORE ROOM ${run.depth}` : null, family: V.conf(run.guildId).content === 'family',
  }).catch(() => null);
  if (!jpg) return null;
  const alt = `${name || room.name}: ${onTheWay ? 'on the way to ' : ''}room ${run.depth} of ${V.DEPTH}${level === 'normal' ? '' : `, ${V.LEVELS[level].name}`}, threat ${V.threatOf(run.depth)} of 5, ${state === 'down' ? 'down' : `${run.hp} of ${hero.maxHp} Hit Points`}, ${plural(coins, 'coin')}`;
  return new AttachmentBuilder(jpg, { name: 'room.jpg', description: alt });
}
function withCard(e, file) {
  if (file) e.setImage('attachment://room.jpg');
  return { embeds: [e], files: file ? [file] : [], attachments: [], allowedMentions: NOPING };
}
function extraRow(run, hero, topic) {
  const row = new ActionRowBuilder();
  const a = hero.ability;
  if (!run.ability && !run.ended && (a.kind !== 'scout' || (run.phase === 'between' && run.depth < V.DEPTH))) {
    row.addComponents(new ButtonBuilder().setCustomId(idOf('ability', run)).setLabel(a.name).setEmoji('✨').setStyle(ButtonStyle.Primary).setDisabled(Boolean(V.abilityProblem(run))));
  }
  if (topic === 'riddle' && !V.hintProblem(run)) { // a riddle's hint
    const cost = V.hintCost(run);
    row.addComponents(new ButtonBuilder().setCustomId(idOf('hint', run)).setLabel(cost ? `Hint (−${plural(cost, 'coin')})` : 'Hint (free)').setEmoji('💡').setStyle(ButtonStyle.Secondary));
  }
  if (run.potions > 0 && !run.ended) row.addComponents(new ButtonBuilder().setCustomId(idOf('potion', run)).setLabel(`Drink a potion (${run.potions})`).setEmoji('🧪').setStyle(ButtonStyle.Secondary).setDisabled(run.hp >= hero.maxHp));
  row.addComponents(new ButtonBuilder().setCustomId(`quest:dive:help:${topic}`).setLabel('?').setStyle(ButtonStyle.Secondary));
  return row;
}

/** The room card: the picture, the story, the odds, the choices. */
async function roomView(run, { note = '', extra = [] } = {}) {
  const hero = V.heroOf(run.hero);
  const room = V.here(run);
  const onTheWay = run.phase === 'event' && room.slot === 'event'; // an event between two rooms
  const riddle = onTheWay ? null : V.riddleOf(run, room);
  const family = V.conf(run.guildId).content === 'family';
  const choices = V.choicesFor(run, room);
  const again = run.last && run.last.depth === run.depth && run.last.room === room.id; // a boss fight that goes on
  const walkedOn = !onTheWay && run.last?.event && run.last.depth === run.depth && !again; // the event just behind the hero
  const want = onTheWay ? ['event'] : riddle ? ['riddle'] : ['d20'];
  if (V.levelOf(run) !== 'normal' && run.depth === 1) want.unshift('level');
  if (choices.some((c) => c.roll?.bonus)) want.push('bonus');
  if (choices.some((c) => c.roll?.attack)) want.push('ac');
  if (V.threatOf(run.depth) > 1) want.push('threat');
  if (run.depth >= 2 && !run.ability) want.push('ability');
  if (choices.some((c) => c.roll?.adv)) want.push('advantage');
  if (run.effects.length) want.push('bless');
  if (run.potions) want.push('potion');
  const tips = tipsFor(run, want);
  const ai = aiLine(run);
  const parts = [];
  if (note) parts.push(note);
  if (again) parts.push(resultBlock(run.last), ...extra, '**The fight goes on.**');
  else if (walkedOn) parts.push(resultBlock(run.last), ...extra, `**You walk on, into room ${run.depth}.**`);
  else parts.push(...extra);
  if (onTheWay) parts.push(`🧭 **On the way to room ${run.depth}**, something else first.`);
  parts.push(V.textOf(room, family) + (ai && !again && !onTheWay ? `\n*${ai}*` : ''));
  if (riddle) parts.push(`> ${V.textOf(riddle, family)}`);
  if (tips.length) parts.push(tips.join('\n'));
  if (riddle) {
    const answers = choices.filter((c) => c.answer);
    const others = choices.filter((c) => !c.answer);
    parts.push(`**Your answer?** One is right, and there is no roll.\n${answers.map((c) => V.oddsLine(c)).join('\n')}${others.length ? `\n**Or:**\n${others.map((c) => V.oddsLine(c)).join('\n')}` : ''}`);
  } else parts.push(`**What do you do?**\n${choices.map((c) => V.oddsLine(c)).join('\n')}`);
  const status = statusLine(run, hero);
  if (status) parts.push(status);
  const e = embed(colorOf(hero.cls)).setTitle(cutText(room.name, 250)).setDescription(cutText(parts.filter(Boolean).join('\n\n'), 4000)).setFooter({ text: cutText(footerOf(run, hero), 2000) });
  const row = new ActionRowBuilder().addComponents(choices.map((c) => new ButtonBuilder().setCustomId(idOf('pick', run, c.id))
    .setLabel(cutText(`${c.label}${c.roll ? ` · ${c.roll.pct}%` : ''}`, 80)).setEmoji(c.emoji).setStyle(c.only ? ButtonStyle.Success : c.answer ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(Boolean(c.blocked))));
  const payload = withCard(e, await cardFile(run, hero));
  payload.components = [row, extraRow(run, hero, onTheWay ? 'event' : riddle ? 'riddle' : 'roll')];
  return payload;
}

/** Between two rooms: what happened, and the choice to go deeper or leave. */
async function betweenView(run, { note = '', extra = [] } = {}) {
  const hero = V.heroOf(run.hero);
  const next = V.nextRoom(run);
  const want = ['deeper'];
  if (run.last?.band === 'partial') want.push('partial');
  if (run.last?.lines?.some((l) => /Hit Points/.test(l) && l.startsWith('−'))) want.push('hp');
  if (run.potions) want.push('potion');
  if (run.effects.length) want.push('bless');
  const tips = tipsFor(run, want);
  const parts = [];
  if (note) parts.push(note);
  if (run.last && run.last.depth === run.depth) parts.push(resultBlock(run.last));
  parts.push(...extra);
  if (run.scouted && next) {
    const family = V.conf(run.guildId).content === 'family';
    const ahead = V.choicesFor(run, next, run.depth + 1);
    const way = V.eventAt(run, run.depth + 1); // what waits on the way there is seen too
    if (way) parts.push(`🔭 **Scouted, on the way: ${way.name}**\n${V.textOf(way, family)}\n${V.choicesFor(run, way, run.depth + 1).map((c) => V.oddsLine(c)).join('\n')}`);
    const asked = V.riddleOf(run, next, run.depth + 1);
    parts.push(`🔭 **Scouted: ${next.name}** (${V.KIND_NAMES[next.kind]})\n${V.textOf(next, family)}${asked ? `\n> ${V.textOf(asked, family)}` : ''}\n${ahead.map((c) => V.oddsLine(c)).join('\n')}`);
  }
  if (tips.length) parts.push(tips.join('\n'));
  const t = V.threatOf(run.depth + 1);
  parts.push(`**Go deeper or leave?** Room ${run.depth + 1}${run.depth + 1 === V.GUARDIAN_AT ? ' has a guardian' : run.depth + 1 === V.DEPTH ? ' is the boss’s' : ''}: threat ${t} of 5${t > V.threatOf(run.depth) ? ' (harder rolls, heavier hits, better loot)' : ''}. Leaving keeps your ${plural(run.coins, 'coin')}${run.drops.length ? ` and your ${plural(run.drops.length, 'perk pack')}` : ''}.`);
  const status = statusLine(run, hero);
  if (status) parts.push(status);
  const e = embed(colorOf(hero.cls)).setTitle(cutText(V.currentRoom(run).name, 250)).setDescription(cutText(parts.filter(Boolean).join('\n\n'), 4000)).setFooter({ text: cutText(footerOf(run, hero), 2000) });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(idOf('deeper', run)).setLabel(`Go deeper (room ${run.depth + 1})`).setEmoji('⬇️').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(idOf('leave', run)).setLabel(cutText(`Leave with ${plural(run.coins, 'coin')}`, 80)).setEmoji('🚪').setStyle(ButtonStyle.Success),
  );
  const payload = withCard(e, await cardFile(run, hero));
  payload.components = [row, extraRow(run, hero, 'between')];
  return payload;
}

const END_TITLE = { cleared: '🏆 You beat the dungeon!', out: '🚪 You got out alive', down: '💀 Down' };
/** The end of a dive: the result card with what was kept and paid. end: what settle() returned (kept in the run). */
async function doneView(run, { extra = [], shared = false } = {}) {
  const hero = V.heroOf(run.hero);
  const end = run.end || { sum: V.summary(run, { keep: V.conf(run.guildId).keep }), lines: [] };
  const sum = end.sum;
  const parts = [];
  if (run.last && run.last.depth === run.depth && !shared) parts.push(resultBlock(run.last));
  parts.push(...extra);
  parts.push(end.lines.join('\n'));
  const title = sum.how === 'down' ? `💀 Down in room ${sum.depth}` : END_TITLE[sum.how];
  const e = embed(sum.how === 'down' ? COLORS.danger : sum.how === 'cleared' ? GOLD : COLORS.success).setTitle(title).setDescription(cutText(parts.filter(Boolean).join('\n\n'), 4000))
    .setFooter({ text: cutText(`${run.daily ? 'Today’s dungeon' : `A random dive${levelTag(run)}`} · ${hero.own ? `${hero.name}, ` : ''}${hero.className} · ${R.CREDIT_SHORT}`, 2000) });
  const down = sum.how === 'down';
  const file = await cardFile(run, hero, { state: sum.how, coins: sum.coins, picture: down ? undefined : 'exit', name: down ? undefined : sum.how === 'cleared' ? 'Dungeon cleared' : 'Out alive', lootLabel: 'LOOT KEPT' });
  const payload = withCard(e, file);
  if (!shared) {
    payload.components = [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`quest:dive:share:${run.id}`).setLabel('Share').setEmoji('📣').setStyle(ButtonStyle.Primary).setDisabled(Boolean(run.sharedAt)),
      new ButtonBuilder().setCustomId('quest:dive:menu').setLabel('Dive menu').setEmoji('🕳️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('quest:dive:help:done').setLabel('?').setStyle(ButtonStyle.Secondary),
    )];
  }
  return payload;
}
const viewOf = (run, opts) => (run.phase === 'done' ? doneView(run, opts) : run.phase === 'between' ? betweenView(run, opts) : roomView(run, opts));

/**
 * A run has ended: closes its row (once), pays the coins and the perk packs, counts the bounties, unlocks the
 * achievements and keeps what to show in the run (run.end), so the card can be drawn again later and shared.
 */
function settle(i, run, events = []) {
  const g = i.guildId;
  const c = V.conf(g);
  const sum = V.summary(run, { keep: c.keep });
  const all = [...events, ...V.endEvents(run, sum)];
  const lines = [];
  const eOn = ecoOn(g);
  if (sum.how === 'down') lines.push(`Your hero is carried out by the next party through. ${run.coins ? `Of your ${plural(run.coins, 'coin')} of loot you keep **${sum.coins}**.` : 'There was no loot to lose.'}${sum.lostDrops ? ` Your ${plural(sum.lostDrops, 'perk pack')} stayed down there.` : ''}`);
  let paid = 0;
  if (sum.coins) {
    if (eOn) {
      paid = payCoins(i, sum.coins, `Dungeon Diver (${sum.how === 'down' ? 'what was kept' : 'loot'})`);
      lines.push(`🪙 **+${money(g, paid)}** in your wallet.${paid < sum.coins ? ` Your cash is full, so ${money(g, sum.coins - paid)} rolled away.` : ''}`);
    } else lines.push(`🪙 ${plural(sum.coins, 'coin')} of loot, as score only: Economy is switched off on this server.`);
  }
  const packs = [];
  for (let k = 0; k < sum.drops; k += 1) {
    const what = givePack(i);
    packs.push(what);
    lines.push(what ? `🎁 A perk pack: ${what} (see \`/perk\`).` : '🎁 A perk pack, as score only: the perk shop is closed on this server.');
  }
  const before = V.member(g, i.user.id);
  const { better } = V.finish(run, sum);
  lines.push(`⭐ Score **${sum.score}** · ${plural(sum.cleared, 'room')} cleared${sum.boss ? ' · the boss beaten' : ''}.${better && before.best_depth > 0 ? ' 🏅 A new personal best!' : ''}`);
  if (run.daily) {
    const top = V.dailyTop(g, run.day, 50);
    const place = top.findIndex((r) => r.user_id === String(i.user.id)) + 1;
    if (place) lines.push(`🗓️ Today’s dungeon: you are **${ord(place)}** of ${top.length} so far.`);
  }
  const t = V.today(g, i.user.id);
  lines.push(`Dives today: ${Math.min(t.own, c.runs)} of ${c.runs} used${t.extra ? `, and ${plural(t.extra, 'extra dive')} bought` : ''}.`);
  const bountyLines = countBounties(i, all);
  // hidden achievements (the Achievements module decides whether anything happens)
  if (sum.how === 'cleared') { unlock(i, 'dive_kingslayer'); if (run.daily) unlock(i, 'dive_daily'); }
  if (sum.how !== 'down' && run.hp === 1) unlock(i, 'dive_by_a_thread');
  if (sum.how === 'down' && run.coins >= 100 && run.depth > 1) unlock(i, 'dive_too_greedy');
  run.end = { sum, lines: [...lines, ...bountyLines], paid, packs };
  run.ended = sum.how;
  const { id, guildId, userId, ...state } = run;
  db.prepare('UPDATE quest_dive_runs SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  return run.end;
}

// ---------------------------------------------------------------- the menu
async function menuView(i, { note = '' } = {}) {
  const g = i.guildId;
  const c = V.conf(g);
  const hero0 = heroFor(g, i.user.id);
  if (!hero0) {
    const e = embed(GOLD).setTitle('🕳️ Dungeon Diver: pick your hero').setDescription(`${note ? `${note}\n\n` : ''}${HELP.menu}\n\n**Pick a class to dive with.** Its numbers are ready-made, there is nothing to fill in, and you can change it between dives. (A member with a Questboard character in this server dives with that character.)`).setFooter({ text: R.CREDIT_SHORT });
    return { embeds: [e], components: [heroMenu()], files: [], attachments: [], allowedMentions: NOPING };
  }
  const hero = V.heroOf(hero0);
  const m = V.member(g, i.user.id);
  const t = V.today(g, i.user.id);
  const left = Math.max(0, c.runs - t.own);
  // The day's own dives are used: another one can be bought (Economy on; the price doubles per extra)
  const offer = left ? null : V.extraOffer(g, u0(i));
  const cash = offer && !offer.error ? cashOf(g, i.user.id) : 0;
  const lines = [];
  if (note) lines.push(note);
  lines.push('Ten rooms, one hero, and a choice after every room: go deeper, or leave with your loot.');
  lines.push([
    `**Your hero:** ${heroLine(hero)} · ${hero.maxHp} Hit Points · ability: ${hero.ability.name}`,
    `**Dives today:** ${Math.min(t.own, c.runs)} of ${c.runs} used${left ? '' : ' (new ones at 00:00 UTC)'}${t.extra ? ` · ${plural(t.extra, 'extra dive')} bought` : ''}${c.daily ? ` · today’s dungeon: ${t.daily ? 'played' : 'not played yet'}` : ''}`,
    extraLine(g, c, t, offer, cash),
    m.best_depth ? `**Your best dive:** room ${m.best_depth} · score ${m.best_score}` : null,
    !ecoOn(g) ? '-# Economy is switched off on this server: you play for score.' : null,
  ].filter(Boolean).join('\n'));
  // In the member's Message style New, the menu goes through the helper (src/fold.js): the hero, today's dives and the
  // buttons outside the fold, the bounties and today's top 5 folded
  if (require('./fold').replyStyle(i.user.id) === 'new') return menuParts(i, { lines, c, t, left, offer, hero });
  if (c.bounties) lines.push(`📜 **Bounties**\n${bountyLines(i).join('\n')}`);
  const e = embed(GOLD).setTitle('🕳️ Dungeon Diver').setDescription(cutText(lines.join('\n\n'), 4000)).setFooter({ text: R.CREDIT_SHORT });
  const row1 = new ActionRowBuilder();
  if (c.daily) row1.addComponents(new ButtonBuilder().setCustomId('quest:dive:start:d').setLabel('Today’s dungeon').setEmoji('🗓️').setStyle(ButtonStyle.Success).setDisabled(!left || t.daily));
  row1.addComponents(new ButtonBuilder().setCustomId('quest:dive:level').setLabel('A random dive').setEmoji('🎲').setStyle(ButtonStyle.Primary).setDisabled(!left));
  if (offer && !offer.error && ecoOn(g)) row1.addComponents(new ButtonBuilder().setCustomId(`quest:dive:extra:${offer.price}`).setLabel(cutText(`Dive again for ${plural(offer.price, 'coin')}`, 80)).setEmoji('🪙').setStyle(ButtonStyle.Secondary).setDisabled(cash < offer.price));
  const row2 = new ActionRowBuilder();
  if (c.bounties) row2.addComponents(new ButtonBuilder().setCustomId('quest:dive:bounties').setLabel('Bounties').setEmoji('📜').setStyle(ButtonStyle.Secondary));
  row2.addComponents(new ButtonBuilder().setCustomId('quest:dive:top').setLabel('Top 5').setEmoji('🏅').setStyle(ButtonStyle.Secondary));
  if (!hero.own) row2.addComponents(new ButtonBuilder().setCustomId('quest:dive:heroask').setLabel('Change hero').setEmoji('🧙').setStyle(ButtonStyle.Secondary));
  else row2.addComponents(new ButtonBuilder().setCustomId('quest:change').setLabel('Change character').setEmoji('🧙').setStyle(ButtonStyle.Secondary)); // the Questboard character a dive uses (src/questchange.js)
  row2.addComponents(new ButtonBuilder().setCustomId('quest:dive:help:menu').setLabel('How it works').setEmoji('❔').setStyle(ButtonStyle.Secondary));
  return { embeds: [e], components: [row1, row2], files: [], attachments: [], allowedMentions: NOPING };
}
const u0 = (i) => i.user.id;
/** The menu in the new layout (the same buttons as menuView's two rows). */
function menuParts(i, { lines, c, t, left, offer, hero }) {
  const g = i.guildId;
  const fold = require('./fold');
  const medal = (k) => ['🥇', '🥈', '🥉'][k] || `**${k + 1}.**`;
  const daily = c.daily ? V.dailyTop(g, V.dayOf(), 5).map((r, k) => `${medal(k)} <@${r.user_id}> · room ${r.depth}${r.status === 'cleared' ? ' (cleared)' : r.status === 'down' ? ' (down)' : ''} · score ${r.score}`) : [];
  const sections = [];
  if (c.bounties) { const b = bountyLines(i); sections.push({ label: '📜 Bounties', description: `${b.length} for everyone in this server · new dailies at 00:00 UTC`, lines: [b.join('\n') || 'No bounties right now.'] }); }
  if (c.daily) sections.push({ label: '🏅 Today’s top 5', description: 'Today’s dungeon, the same ten rooms for everyone', lines: [daily.join('\n') || 'Nobody has finished today’s dungeon yet.'] });
  const buttons = [];
  if (c.daily) buttons.push({ id: 'quest:dive:start:d', label: 'Today’s dungeon', emoji: '🗓️', style: 'success', disabled: !left || t.daily });
  buttons.push({ id: 'quest:dive:level', label: 'A random dive', emoji: '🎲', style: 'primary', disabled: !left });
  if (offer && !offer.error && ecoOn(g)) buttons.push({ id: `quest:dive:extra:${offer.price}`, label: cutText(`Dive again for ${plural(offer.price, 'coin')}`, 80), emoji: '🪙', style: 'success' });
  if (c.bounties) buttons.push({ id: 'quest:dive:bounties', label: 'Bounties', emoji: '📜' });
  buttons.push({ id: 'quest:dive:top', label: 'Top 5', emoji: '🏅' });
  if (!hero.own) buttons.push({ id: 'quest:dive:heroask', label: 'Change hero', emoji: '🧙' });
  else buttons.push({ id: 'quest:change', label: 'Change character', emoji: '🧙' });
  buttons.push({ id: 'quest:dive:help:menu', label: 'How it works', emoji: '❔' });
  const parts = { title: '🕳️ Dungeon Diver', accent: GOLD, lines: [cutText(lines.join('\n\n'), 3000)], sections, buttons, footer: R.CREDIT_SHORT };
  const out = fold.payload(parts, 'new', fold.plainId('divemenu', []));
  return { ...fold.options(out.bodies[0]), files: [], attachments: [] };
}
require('./fold').define('divemenu', {
  async build(ctx) {
    if (!ctx.guildId || !ctx.user || !V.conf(ctx.guildId).on) return null;
    const fake = { guildId: ctx.guildId, user: ctx.user, member: ctx.member, guild: ctx.guild, client: ctx.client };
    const hero0 = heroFor(ctx.guildId, ctx.user.id);
    if (!hero0) return null;
    const c = V.conf(ctx.guildId);
    const t = V.today(ctx.guildId, ctx.user.id);
    const hero = V.heroOf(hero0);
    const lines = [`**Your hero:** ${heroLine(hero)} · ${hero.maxHp} Hit Points · ability: ${hero.ability.name}`, `**Dives today:** ${Math.min(t.own, c.runs)} of ${c.runs} used`];
    const sections = [];
    if (c.bounties) sections.push({ label: '📜 Bounties', lines: [bountyLines(fake).join('\n') || 'No bounties right now.'] });
    if (c.daily) {
      const medal = (k) => ['🥇', '🥈', '🥉'][k] || `**${k + 1}.**`;
      sections.push({ label: '🏅 Today’s top 5', lines: [V.dailyTop(ctx.guildId, V.dayOf(), 5).map((r, k) => `${medal(k)} <@${r.user_id}> · room ${r.depth} · score ${r.score}`).join('\n') || 'Nobody has finished today’s dungeon yet.'] });
    }
    return { title: '🕳️ Dungeon Diver', accent: GOLD, lines, sections, footer: R.CREDIT_SHORT };
  },
});
/** The menu's line about extra dives, once the day's own are used (null: nothing to say). */
function extraLine(g, c, t, offer, cash) {
  if (!offer || !c.extra) return null;
  if (!ecoOn(g)) return '-# Extra dives are bought with coins, and Economy is switched off on this server.';
  if (offer.error) return `-# ${offer.error}`;
  return `**An extra dive:** ${money(g, offer.price)} from your wallet (${offer.used + 1} of ${offer.of} today; you have ${money(g, cash)} in cash)${cash < offer.price ? ': not enough' : ''}.`;
}
/**
 * The difficulty of a random dive, asked before it starts. extra: the price of an extra dive the member is about to buy
 * (then today's dungeon can be the extra dive too, when it was not played yet).
 */
function levelView(i, { extra = 0, note = '' } = {}) {
  const g = i.guildId;
  const c = V.conf(g);
  const t = V.today(g, i.user.id);
  const L = V.LEVELS;
  const pct = (f) => `${Math.round(f * 100)}%`;
  const lines = [];
  if (note) lines.push(note);
  if (extra) lines.push(`🪙 **An extra dive for ${money(g, extra)}.** The coins are taken when the dive starts, and they are spent: nobody gets them.`);
  lines.push('**How hard should it be?**');
  lines.push(V.LEVEL_KEYS.map((k) => `${L[k].emoji} **${L[k].name}**: ${k === 'normal' ? 'the dungeon as it is.' : `every roll needs ${Math.abs(L[k].dc)} ${L[k].dc < 0 ? 'less' : 'more'}, hits are ${pct(L[k].hit)} of the usual, loot ${pct(L[k].loot)}${k === 'hard' ? ', and a perk pack is more likely' : ''}. ${k === 'easy' ? 'A good first dive.' : 'For heroes who know the rooms.'}`}`).join('\n'));
  lines.push('-# Today’s dungeon is always Normal. Bounties and the Deepest dive board count every level.');
  const e = embed(GOLD).setTitle(extra ? '🪙 An extra dive' : '🎲 A random dive').setDescription(cutText(lines.join('\n\n'), 4000)).setFooter({ text: R.CREDIT_SHORT });
  const tail = extra ? `:${extra}` : '';
  const row = new ActionRowBuilder().addComponents(V.LEVEL_KEYS.map((k) => new ButtonBuilder().setCustomId(`quest:dive:start:${extra ? 'x' : 'r'}:${k}${tail}`).setLabel(L[k].name).setEmoji(L[k].emoji).setStyle(k === 'normal' ? ButtonStyle.Primary : ButtonStyle.Secondary)));
  if (extra && c.daily && !t.daily) row.addComponents(new ButtonBuilder().setCustomId(`quest:dive:start:xd:normal${tail}`).setLabel('Today’s dungeon').setEmoji('🗓️').setStyle(ButtonStyle.Success));
  const back = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:dive:menu').setLabel('Back').setEmoji('↩️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`quest:dive:help:${extra ? 'extra' : 'level'}`).setLabel('?').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [e], components: [row, back], files: [], attachments: [], allowedMentions: NOPING };
}
function bountyLines(i) {
  const g = i.guildId;
  const list = V.bounties(g, i.user.id);
  const on = ecoOn(g);
  return list.map((b) => `${b.done ? '✅' : '▫️'} ${b.weekly ? '**Weekly**' : `**${V.DIFF_NAMES[b.diff][0].toUpperCase()}${V.DIFF_NAMES[b.diff].slice(1)}**`}: ${b.text} · ${bar(b.progress, b.target)} ${b.progress}/${b.target} · ${on ? money(g, b.pay) : `${b.pay} score`}`);
}
const backRow = (topic) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('quest:dive:menu').setLabel('Back').setEmoji('↩️').setStyle(ButtonStyle.Secondary),
  ...(topic ? [new ButtonBuilder().setCustomId(`quest:dive:help:${topic}`).setLabel('?').setStyle(ButtonStyle.Secondary)] : []),
);
function bountiesView(i) {
  const day = new Date();
  const nextDay = Math.floor(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1) / 1000);
  const nextWeek = Math.floor((new Date(`${V.weekOf()}T00:00:00Z`).getTime() + 7 * 86400e3) / 1000);
  const e = embed(GOLD).setTitle('📜 The bounty board').setDescription(cutText(`${bountyLines(i).join('\n')}\n\nThe same bounties for everyone in this server. New dailies <t:${nextDay}:R>, a new weekly <t:${nextWeek}:R>. Progress counts in every dive; a finished bounty pays once, at once.`, 4000));
  return { embeds: [e], components: [backRow('bounties')], files: [], attachments: [], allowedMentions: NOPING };
}
function topView(i) {
  const g = i.guildId;
  const medal = (k) => ['🥇', '🥈', '🥉'][k] || `**${k + 1}.**`;
  const daily = V.dailyTop(g, V.dayOf(), 5).map((r, k) => `${medal(k)} <@${r.user_id}> · room ${r.depth}${r.status === 'cleared' ? ' (cleared)' : r.status === 'down' ? ' (down)' : ''} · score ${r.score}`);
  const best = V.best(g, 5).map((r, k) => `${medal(k)} <@${r.user_id}> · room ${r.best_depth} · score ${r.best_score}`);
  const e = embed(GOLD).setTitle('🏅 Dungeon Diver: the top 5').addFields(
    { name: '🗓️ Today’s dungeon', value: cutText(V.conf(g).daily ? (daily.join('\n') || 'Nobody has finished today’s dungeon yet.') : 'Today’s dungeon is switched off on this server.', 1024) },
    { name: '🕳️ Deepest dive ever', value: cutText(best.join('\n') || 'Nobody has finished a dive yet.', 1024) },
  ).setFooter({ text: 'The whole Deepest dive board: /stats leaderboard board:Deepest dive (where Leveling is on)' });
  return { embeds: [e], components: [backRow(null)], files: [], attachments: [], allowedMentions: NOPING };
}

// ---------------------------------------------------------------- /quest dive and its buttons
/** /quest dive (already deferred privately by questdiscord.run()): the saved run goes on, else the menu. */
async function menu(i) {
  if (!V.conf(i.guildId).on) return i.reply({ content: OFF, _type: 'info', flags: MessageFlags.Ephemeral });
  V.ensure();
  const run = V.openRun(i.guildId, i.user.id);
  if (run) {
    askAhead(run, i.guildId);
    return i.reply({ ...(await viewOf(run, { note: '↩️ **Your dive goes on where you left it.**' })), flags: MessageFlags.Ephemeral });
  }
  const v = await menuView(i);
  return i.reply({ ...v, flags: (Number(v.flags) || 0) | MessageFlags.Ephemeral }); // the new layout keeps its flag
}

/**
 * The dive's views are of two kinds now (the menu in the new layout for a member on Message style New, the rooms as
 * before). A message may not change between the two kinds, so a view of the other kind replaces the message: the old
 * one goes and the new one comes as a private message of its own. The same kind is an edit, as before.
 */
function kindSafe(i) {
  const V2F = MessageFlags.IsComponentsV2;
  const upd = i.update;
  i.update = async (p) => {
    const was = require('./fold').styleOfMessage(i.message);
    const now = (Number(p?.flags) & V2F) === V2F ? 'new' : 'simple';
    if (was === now || !i.message) return now === 'new' ? i.editReply({ ...p, flags: V2F }) : upd(p);
    await i.deleteReply().catch(() => {});
    const { attachments, ...rest } = p || {}; // eslint-disable-line no-unused-vars
    return i.followUp({ ...rest, flags: (Number(rest.flags) || 0) | MessageFlags.Ephemeral });
  };
}

/** A button or the hero menu: quest:dive:<act>[:<run id>:<step>][:<arg>]. */
async function press(i, [act, a1, a2, a3]) {
  if (act === 'help') return i.reply({ content: HELP[a1] || HELP.menu, flags: MessageFlags.Ephemeral, allowedMentions: NOPING });
  await P.first(i, 'update');
  kindSafe(i);
  const g = i.guildId;
  const u = i.user.id;
  if (!V.conf(g).on) return i.update({ content: OFF, embeds: [], components: [], files: [], attachments: [] });
  V.ensure();
  try {
    if (act === 'menu') { const run = V.openRun(g, u); return i.update(run ? await viewOf(run, { note: '↩️ **Your dive goes on where you left it.**' }) : await menuView(i)); }
    if (act === 'bounties') return i.update(bountiesView(i));
    if (act === 'top') return i.update(topView(i));
    if (act === 'heroask') {
      const e = embed(GOLD).setTitle('🧙 Pick your hero').setDescription('Pick a class to dive with. You can change it again between dives.');
      return i.update({ embeds: [e], components: [heroMenu(), backRow(null)], files: [], attachments: [], allowedMentions: NOPING });
    }
    if (act === 'hero') {
      const cls = i.values?.[0];
      if (!Object.hasOwn(R.CLASSES, cls)) return i.update(await menuView(i, { note: 'Pick one of the six classes.' }));
      if (V.openRun(g, u)) return i.update(await viewOf(V.openRun(g, u), { note: 'You can change your hero between dives.' }));
      V.setHero(g, u, cls);
      return i.update(await menuView(i, { note: `🧙 You dive as a **${R.CLASSES[cls].name}** now.` }));
    }
    if (act === 'level' || act === 'extra') { // the difficulty first; "extra": the member is about to buy a dive
      const open = V.openRun(g, u);
      if (open) return i.update(await viewOf(open, { note: '↩️ **You have a dive under way.** It goes on here.' }));
      if (act === 'level') return i.update(V.today(g, u).own >= V.conf(g).runs ? await menuView(i, { note: '⚠️ You have used today’s dives.' }) : levelView(i));
      const offer = V.extraOffer(g, u);
      if (offer.error || !ecoOn(g)) return i.update(await menuView(i, { note: `⚠️ ${offer.error || 'Extra dives are bought with coins, and Economy is switched off on this server.'}` }));
      if (String(offer.price) !== String(a1)) return i.update(await menuView(i, { note: `⚠️ The next extra dive costs **${money(g, offer.price)}** now.` }));
      return i.update(levelView(i, { extra: offer.price }));
    }
    if (act === 'start') {
      const open = V.openRun(g, u);
      if (open) return i.update(await viewOf(open, { note: '↩️ **You have a dive under way.** It goes on here.' }));
      const hero = heroFor(g, u);
      if (!hero) return i.update(await menuView(i));
      // quest:dive:start:d (today's dungeon) · :r[:level] (a random dive) · :x:<level>:<price> and :xd:normal:<price> (an extra dive)
      const bought = a1 === 'x' || a1 === 'xd';
      const daily = a1 === 'd' || a1 === 'xd';
      const level = V.LEVEL_KEYS.includes(a2) && !daily ? a2 : 'normal';
      let paid = 0;
      if (bought) {
        const offer = V.extraOffer(g, u);
        if (offer.error || !ecoOn(g)) return i.update(await menuView(i, { note: `⚠️ ${offer.error || 'Extra dives are bought with coins, and Economy is switched off on this server.'}` }));
        if (String(offer.price) !== String(a3)) return i.update(await menuView(i, { note: `⚠️ The next extra dive costs **${money(g, offer.price)}** now.` }));
        if (!takeCoins(i, offer.price, 'Dungeon Diver (an extra dive)')) return i.update(await menuView(i, { note: `⚠️ An extra dive costs **${money(g, offer.price)}**, and you have ${money(g, cashOf(g, u))} in cash.` }));
        paid = offer.price;
      }
      const got = V.start(g, u, { hero, daily, level, paid });
      if (got.error) {
        if (paid) { eco().change(g, u, { cash: paid }); eco().audit(i.guild, u, { cash: paid }, 'Dungeon Diver (an extra dive that did not start: given back)')?.catch?.(() => {}); }
        return i.update(await menuView(i, { note: `⚠️ ${got.error}${paid ? ' Your coins are back in your wallet.' : ''}` }));
      }
      const extra = countBounties(i, got.events);
      askAhead(got.run, g);
      const L = V.LEVELS[V.levelOf(got.run)];
      const head = got.run.daily ? '🗓️ **Today’s dungeon:** the same ten rooms for everyone in this server today.' : `🎲 **A random dive, ${L.name}:** ${V.levelOf(got.run) === 'normal' ? 'ten rooms nobody has seen in this order.' : `${L.line}.`}`;
      return i.update(await roomView(got.run, { extra, note: `${head}${paid ? `\n🪙 An extra dive: −${money(g, paid)} from your wallet.` : ''}` }));
    }
    if (act === 'share') return share(i, a1);

    // everything else belongs to the run under way, at the step the button was made for
    const run = V.openRun(g, u);
    if (!run) return i.update(await menuView(i, { note: 'That dive is over.' }));
    if (String(run.id) !== String(a1) || String(run.step) !== String(a2)) return i.update(await viewOf(run, { note: '↩️ **That was an old message.** Your dive goes on here.' }));
    const c = V.conf(g);
    let out;
    let events = [];
    if (act === 'pick') {
      out = V.choose(run, a3, { family: c.content === 'family', loot: c.loot, perk: c.perk, roomLoot: V.roomPay(i.guildId, V.here(run)?.id) }); // the server's own loot % of this room
      if (!out.ok) return i.update(await viewOf(run, { note: `⚠️ ${out.error}` }));
      events = out.events;
      if (events.some((e) => e.name === 'nat20_boss')) unlock(i, 'dive_natural');
    } else if (act === 'deeper') {
      out = V.deeper(run);
      if (!out.ok) return i.update(await viewOf(run, { note: `⚠️ ${out.error}` }));
      events = out.events;
      if (run.depth === V.DEPTH) { unlock(i, 'dive_rock_bottom'); if (!run.fought) unlock(i, 'dive_no_blade'); }
    } else if (act === 'leave') {
      out = V.leave(run);
      if (!out.ok) return i.update(await viewOf(run, { note: `⚠️ ${out.error}` }));
    } else if (act === 'ability' || act === 'potion' || act === 'hint') {
      out = act === 'ability' ? V.useAbility(run) : act === 'hint' ? V.hint(run) : V.drink(run);
      if (!out.ok) return i.update(await viewOf(run, { note: `⚠️ ${out.error}` }));
      events = out.events;
      V.saveRun(run);
      const extra = countBounties(i, events);
      return i.update(await viewOf(run, { note: out.lines.join('\n'), extra }));
    } else return i.update(await viewOf(run));

    if (run.ended) {
      settle(i, run, events);
      return i.update(await doneView(run));
    }
    V.saveRun(run);
    const extra = countBounties(i, events);
    if (run.phase === 'room') askAhead(run, g);
    return i.update(await viewOf(run, { extra }));
  } catch (err) {
    reportError('questboard › dive', err, i.guild);
    return i.update({ content: 'Something went wrong with that step. Your dive is saved: `/quest dive` goes on with it.', embeds: [], components: [], files: [], attachments: [] }).catch(() => {});
  }
}

/** Share: the result card of a finished dive, posted in the channel (once). */
async function share(i, runId) {
  const row = V.tables() ? db.prepare("SELECT * FROM quest_dive_runs WHERE id = ? AND guild_id = ? AND user_id = ? AND status != 'open'").get(Number(runId) || 0, String(i.guildId), String(i.user.id)) : null;
  if (!row) return i.update(await menuView(i, { note: 'That dive is no longer kept, so it can’t be shared.' }));
  const run = JSON.parse(row.state);
  run.id = row.id; run.guildId = row.guild_id; run.userId = row.user_id;
  if (run.sharedAt) return i.update(await doneView(run));
  const hero = V.heroOf(run.hero);
  const sum = run.end?.sum || V.summary(run, { keep: V.conf(i.guildId).keep });
  const who = `<@${i.user.id}>${hero.own ? ` as **${P.cleanName(hero.name, 40)}** the ${hero.className}` : `, a ${hero.className},`}`;
  const where = run.daily ? 'today’s dungeon' : V.levelOf(run) === 'normal' ? 'a dungeon' : `a dungeon on ${V.LEVELS[V.levelOf(run)].name}`; // the level
  const what = sum.how === 'cleared' ? `beat ${where}: all ten rooms and the boss` : sum.how === 'down' ? `went down in room ${sum.depth} of ${where}` : `dived ${plural(sum.depth, 'room')} deep into ${where} and got out alive`;
  const e = embed(sum.how === 'down' ? COLORS.danger : sum.how === 'cleared' ? GOLD : COLORS.success).setTitle('🕳️ Dungeon Diver')
    .setDescription(`${who} ${what}.\n⭐ Score **${sum.score}** · ${plural(sum.coins, 'coin')} kept${sum.drops ? ` · ${plural(sum.drops, 'perk pack')}` : ''}`).setFooter({ text: 'Try it yourself: /quest dive' });
  const down = sum.how === 'down';
  const file = await cardFile(run, hero, { state: sum.how, coins: sum.coins, picture: down ? undefined : 'exit', name: down ? undefined : sum.how === 'cleared' ? 'Dungeon cleared' : 'Out alive', lootLabel: 'LOOT KEPT' });
  if (file) e.setImage('attachment://room.jpg');
  await i.followUp({ embeds: [e], files: file ? [file] : [], allowedMentions: NOPING });
  run.sharedAt = Date.now();
  const { id, guildId, userId, ...state } = run;
  db.prepare('UPDATE quest_dive_runs SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  return i.update(await doneView(run));
}

module.exports = { menu, press, HELP, TIPS, heroFor, settle, askAhead, menuView, levelView, roomView, betweenView, doneView, bountiesView, topView, takeCoins, cashOf, _ai: { aiDaily, aiAsked } };
