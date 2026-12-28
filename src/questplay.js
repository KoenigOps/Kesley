'use strict';
/**
 * Questboard: the players' side. /quest join, leave, sheet, roll, check, act, story and rules, and the buttons, menus
 * and pop-ups behind them. Everything a member types is checked (questposts.textProblem()) before it is kept. The game
 * is src/questboard.js; the posts are src/questposts.js.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, MessageFlags, PermissionFlagsBits,
} = require('discord.js');
const { embed, COLORS, cutText } = require('./util');
const Q = require('./questboard');
const R = require('./questrules');
const D = require('./questdice');
const P = require('./questposts');

const { eph } = P;
const NONE = 'There is no Questboard campaign in this server right now.';

/** The campaign a command is about: the thread's own (also an ended one, for the sheet and the story), else the server's running one. */
function campaignFor(i, { ended = false } = {}) {
  const here = Q.byThread(i.channelId);
  if (here && (ended || here.state !== 'ended')) return here;
  return forEyes(i, Q.activeCampaign(i.guildId));
}
/** A campaign in a forum that this member can't open isn't there for them (unless they play in it or host it). */
function forEyes(i, c) {
  if (!c || !c.thread_id || c.host_id === i.user.id || myCharacter(c, i.user.id)) return c;
  const thread = i.guild.channels.cache.get(c.thread_id);
  const place = thread || i.guild.channels.cache.get(Q.settings(i.guildId).forum || '');
  return !place || place.permissionsFor(i.member)?.has(PermissionFlagsBits.ViewChannel) ? c : null;
}
const myCharacter = (campaign, userId) => { const ch = campaign ? Q.characterFor(campaign.id, userId) : null; return ch && ch.state === 'active' ? ch : null; };

// ---------------------------------------------------------------- joining
function classMenu(old) {
  const menu = new StringSelectMenuBuilder().setCustomId('quest:class').setPlaceholder('Pick a class').addOptions(R.CLASS_KEYS.map((k) => ({ label: R.CLASSES[k].name, value: k, description: cutText(R.CLASSES[k].blurb, 100) })));
  const rows = [new ActionRowBuilder().addComponents(menu)];
  if (old) rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('quest:rejoin').setLabel(cutText(`Come back as ${old.name}`, 80)).setStyle(ButtonStyle.Success)));
  return rows;
}
async function join(i) {
  const c = forEyes(i, Q.activeCampaign(i.guildId));
  if (!c) return i.reply(eph(NONE, 'warning'));
  const old = Q.characterFor(c.id, i.user.id);
  if (old?.state === 'active') return i.reply(eph(`You are already in **${c.title}** as **${old.name}**. \`/quest sheet\` shows your character.`, 'info'));
  if (old?.state === 'dead') return i.reply({ ...eph(`**${old.name}** died in this campaign. Pick a class to make a new character.`, 'info'), components: classMenu(null) });
  if (Q.characters(c.id).length >= R.MAX_PLAYERS) return i.reply(eph(`**${c.title}** is full (${R.MAX_PLAYERS} players).`, 'warning'));
  // Leaving and joining again was a way to start over with a fresh character at full Hit Points, also in the middle of
  // a fight. Once the campaign runs, a member who left comes back as the character they had; a new one needs the game
  // master's OK (src/questchange.js), as "Start over" on the sheet does.
  if (old?.state === 'left' && !mayRemake(c, old)) {
    return i.reply({ ...eph(`**${c.title}** is under way and you left it as **${old.name}**: you can come back as that character. To come back with a new one, the game master has to say yes first: come back, then \`/quest sheet\` → **Change character**.`, 'info'), components: [classMenu(old)[1]] });
  }
  return i.reply({ ...eph(`**${c.title}**: pick a class for your character. A pop-up then asks for the name, the species, the ability scores and a short backstory.`, 'info'), components: classMenu(old?.state === 'left' ? old : null) });
}
/** May a member who left make a NEW character in this campaign? In the lobby, or with the game master's OK. */
const mayRemake = (c, old) => c.state === 'lobby' || old?.data?.restart?.state === 'ok';
/**
 * A pop-up's text field with what is already known filled in. An empty value is never sent. Discord checks a pre-filled
 * value against the field's minimum length, so "" on a field with a minimum of 2 refused the whole pop-up ("Invalid
 * Form Body … value: Must be 2 or more in length").
 */
const filled = (input, value) => { const v = String(value ?? ''); return v.length ? input.setValue(v) : input; };
function createModal(cls, keep = {}) {
  const c = R.CLASSES[cls];
  const modal = new ModalBuilder().setCustomId(`quest:create:${cls}`).setTitle(`A new ${c.name}`);
  modal.addLabelComponents(
    new LabelBuilder().setLabel('Name').setTextInputComponent(filled(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(Q.LIMITS.name).setRequired(true), keep.name)),
    new LabelBuilder().setLabel('Species').setDescription('Flavour only: it is shown on your card and told to the game master.')
      .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('species').setRequired(true).addOptions(R.SPECIES.map((s) => ({ label: s, value: s, default: s === (keep.species || 'Human') })))),
    new LabelBuilder().setLabel('Ability scores: STR DEX CON INT WIS CHA').setDescription(cutText(`Use ${R.STANDARD_ARRAY.join(', ')} once each. Filled in: the usual spread for a ${c.name}.`, 100))
      .setTextInputComponent(new TextInputBuilder().setCustomId('scores').setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(true).setValue(keep.scores || c.array.join(' '))),
    new LabelBuilder().setLabel('Backstory (optional)').setDescription('A few lines: where your character comes from and what they want.')
      .setTextInputComponent(filled(new TextInputBuilder().setCustomId('backstory').setStyle(TextInputStyle.Paragraph).setMaxLength(Q.LIMITS.backstory).setRequired(false), keep.backstory)),
  );
  return modal;
}
async function pickClass(i) {
  const cls = i.values?.[0];
  if (!Object.hasOwn(R.CLASSES, cls)) return i.reply(eph('Pick one of the six classes.', 'warning'));
  // nothing is read before the pop-up is there (it can't wait); create() asks whether the campaign is still theirs to see
  return i.showModal(createModal(cls));
}
async function announceJoin(i, c, ch, back) {
  const thread = await P.threadOf(i.client, c);
  Q.enterFight(c, ch);
  if (thread) {
    await thread.members?.add?.(i.user.id).catch(() => {});
    await P.post(thread, { embeds: [embed(P.colorOf(ch.class)).setDescription(`${back ? '🔁' : '⚔️'} **${ch.name}**, ${/^[aeiou]/i.test(ch.species) ? 'an' : 'a'} ${ch.species} ${R.CLASSES[ch.class].name}, ${back ? 'is back with' : 'joins'} the party (played by <@${ch.user_id}>).`)] });
  }
  await P.refreshCard(i.client, c);
  if (c.round_state === 'open') await P.updateRound(i.client, c);
}
async function create(i, [cls]) {
  const c = forEyes(i, Q.activeCampaign(i.guildId)); // asked again: the menu may be older than a role they lost
  if (!c) return i.reply(eph(NONE, 'warning'));
  const name = P.cleanName(i.fields.getTextInputValue('name'), Q.LIMITS.name);
  const backstory = String(i.fields.getTextInputValue('backstory') || '').trim();
  const bad = P.textProblem(i, 'name or backstory', name, backstory);
  if (bad) return i.reply(eph(bad, 'warning'));
  const scores = R.parseScores(i.fields.getTextInputValue('scores'));
  // A member who left a campaign that runs can't replace their character by joining again (see join())
  const had = Q.characterFor(c.id, i.user.id);
  if (had?.state === 'left' && !mayRemake(c, had)) return i.reply(eph(`You left **${c.title}** as **${had.name}**: \`/quest join\` brings that character back. A new character needs the game master’s OK once the campaign runs.`, 'warning'));
  const out = Q.createCharacter(c, i.user.id, { name, cls, species: i.fields.getStringSelectValues('species')?.[0], scores, backstory });
  if (out.error) return i.reply(eph(out.error, 'warning'));
  const sheet = await P.sheetPayload(out.character, { owner: true });
  const offer = require('./questai').ready(i.guildId) ? ` **Draft a backstory** lets the AI write ${backstory ? 'a new one from yours' : 'one for you'}: you decide whether to keep it.` : '';
  await i.reply({ ...sheet, content: `✅ **${out.character.name}** is in **${c.title}**. Your sheet is below; \`/quest sheet\` shows it again.${offer}`, flags: MessageFlags.Ephemeral });
  return announceJoin(i, c, out.character, false);
}
async function rejoin(i) {
  const c = forEyes(i, Q.activeCampaign(i.guildId));
  const old = c ? Q.characterFor(c.id, i.user.id) : null;
  if (!c || !old || old.state !== 'left') return i.reply(eph('There is no character of yours to come back as. Use `/quest join`.', 'warning'));
  if (Q.characters(c.id).length >= R.MAX_PLAYERS) return i.reply(eph(`**${c.title}** is full (${R.MAX_PLAYERS} players).`, 'warning'));
  old.state = 'active';
  old.missed = 0;
  old.away = 0;
  if (old.level !== c.level) { const lost = Q.sheet(old).maxHp - old.hp; old.level = c.level; old.hp = Math.max(1, Q.sheet(old).maxHp - lost); }
  Q.saveCharacter(old);
  await i.reply(eph(`✅ Welcome back: **${old.name}** is in the party again.`, 'success'));
  return announceJoin(i, c, old, true);
}
async function leave(i) {
  const c = Q.activeCampaign(i.guildId);
  const ch = c ? Q.leave(c, i.user.id) : null;
  if (!ch) return i.reply(eph('You have no character in a running campaign here.', 'warning'));
  await i.reply(eph(`**${ch.name}** has left the party. Your character is kept: \`/quest join\` brings them back while the campaign runs.`, 'info'));
  const thread = await P.threadOf(i.client, c);
  await P.post(thread, { embeds: [embed(COLORS.neutral).setDescription(`👋 **${ch.name}** has left the party.`)] });
  await P.refreshCard(i.client, c);
  return P.afterAct(i.client, c);
}

// ---------------------------------------------------------------- the sheet
async function sheet(i) {
  const c = campaignFor(i, { ended: true });
  if (!c) return i.reply(eph(NONE, 'warning'));
  const other = i.options?.getUser?.('member') || null;
  const mine = Q.characterFor(c.id, i.user.id);
  if (other && other.id !== i.user.id) {
    const inside = mine?.state === 'active' || P.canControl(i, c);
    if (!inside) return i.reply(eph('Only the party and the game master can look at another player’s sheet.', 'warning'));
    const theirs = Q.characterFor(c.id, other.id);
    if (!theirs) return i.reply(eph(`${other.username} has no character in **${c.title}**.`, 'warning'));
    return i.reply({ ...(await P.sheetPayload(theirs)), flags: MessageFlags.Ephemeral });
  }
  if (!mine) return i.reply(eph(`You have no character in **${c.title}**${c.state === 'ended' ? '' : '. Use `/quest join` to make one'}.`, 'warning'));
  return i.reply({ ...(await P.sheetPayload(mine, { owner: mine.state === 'active' && c.state !== 'ended' })), flags: MessageFlags.Ephemeral });
}
async function share(i) {
  const c = campaignFor(i, { ended: true });
  const ch = c ? Q.characterFor(c.id, i.user.id) : null;
  if (!ch) return i.reply(eph('You have no character to share.', 'warning'));
  const payload = await P.sheetPayload(ch, { shared: true });
  return i.reply({ ...payload, embeds: [payload.embeds[0].setFields(payload.embeds[0].data.fields.filter((f) => ['Attacks', 'Backstory'].some((n) => f.name.startsWith(n))))] });
}
/** The member's own active character from memory (a pop-up opens before anything is read). */
const mineFast = (i) => { const m = Q.peek(i.guildId); const ch = m.c ? m.chars.find((x) => x.user_id === i.user.id && x.state === 'active') : null; return { m, c: m.c, ch: ch || null }; };
async function backstory(i) {
  const { ch } = mineFast(i);
  if (!ch) return i.reply(eph('You have no character in a running campaign here.', 'warning'));
  const modal = new ModalBuilder().setCustomId('quest:backsave').setTitle(cutText(`${ch.name}’s backstory`, 45));
  modal.addLabelComponents(new LabelBuilder().setLabel('Backstory').setTextInputComponent(filled(new TextInputBuilder().setCustomId('backstory').setStyle(TextInputStyle.Paragraph).setMaxLength(Q.LIMITS.backstory).setRequired(false), ch.backstory)));
  return i.showModal(modal);
}
/** “Edit first” under a backstory draft: the same pop-up, filled in with the draft (from memory). */
async function draftEdit(i) {
  const text = require('./questgmflow').draftOf(i.guildId, i.user.id);
  const { ch } = mineFast(i);
  if (!ch || !text) return i.reply(eph('That draft is gone. Press **Draft a backstory** on your sheet again.', 'warning'));
  const modal = new ModalBuilder().setCustomId('quest:backsave').setTitle(cutText(`${ch.name}’s backstory`, 45));
  modal.addLabelComponents(new LabelBuilder().setLabel('Backstory').setTextInputComponent(filled(new TextInputBuilder().setCustomId('backstory').setStyle(TextInputStyle.Paragraph).setMaxLength(Q.LIMITS.backstory).setRequired(false), text.slice(0, Q.LIMITS.backstory))));
  return i.showModal(modal);
}
async function backsave(i) {
  const c = Q.activeCampaign(i.guildId);
  const ch = myCharacter(c, i.user.id);
  if (!ch) return i.reply(eph('You have no character in a running campaign here.', 'warning'));
  const text = String(i.fields.getTextInputValue('backstory') || '').trim().slice(0, Q.LIMITS.backstory);
  const bad = P.textProblem(i, 'backstory', text);
  if (bad) return i.reply(eph(bad, 'warning'));
  ch.backstory = text;
  Q.saveCharacter(ch);
  return i.reply(eph('✅ Backstory saved.', 'success'));
}

// ---------------------------------------------------------------- what a character can pick
const partyOptions = (c, { not = null } = {}) => Q.characters(c.id).filter((p) => p.id !== not).map((p) => { const s = Q.sheet(p); return { label: cutText(p.name, 100), value: `c${p.id}`, description: `${s.hp}/${s.maxHp} Hit Points${s.down ? ' · down' : ''}` }; });
const enemyOptions = (c, only = null) => (c.combat?.enemies || []).filter((e) => e.hp > 0 && (!only || e.type === only)).map((e) => ({ label: cutText(e.name, 100), value: e.id, description: `${e.hp}/${e.max} Hit Points · Armor Class ${e.ac}` }));

/** The spells, features and the potion a character can use now. fight: inside a fight (everything) or outside (helping things only). */
function things(c, ch, fight) {
  const s = Q.sheet(ch);
  const out = [];
  for (const key of s.spells) {
    const sp = R.SPELLS[key];
    const offensive = ['attack', 'save', 'auto', 'debuff', 'mark', 'rider'].includes(sp.kind);
    if (!fight && offensive) continue;
    const free = !Q.spendsSlot(ch, { k: 'spell', spell: key });
    const left = s.slots.some((x) => x.level >= sp.level && x.left > 0);
    if (!free && !left) continue;
    out.push({ label: cutText(`${sp.name}${sp.level === 0 ? ' (cantrip)' : free ? ' (no slot needed)' : ` (level ${sp.level})`}${sp.time === 'bonus' ? ' · bonus action' : ''}`, 100), value: `s.${key}`, description: cutText(sp.text, 100) });
  }
  const feat = (key, text) => {
    if (!R.hasFeature(ch.class, ch.level, key)) return;
    const pool = Q.FEATURE_POOL[key];
    if (pool && !(s.uses[pool]?.left > 0)) return;
    out.push({ label: cutText(`${Q.FEATURE_NAMES[key]}${pool ? ` (${s.uses[pool].left} left)` : ''}${Q.FEATURE_TIME[key] === 'bonus' ? ' · bonus action' : ''}`, 100), value: `f.${key}`, description: cutText(text, 100) });
  };
  feat('second_wind', 'Regain 1d10 + your level Hit Points.');
  if (fight) feat('action_surge', 'Make your Attack action twice this round.');
  if (fight) feat('steady_aim', 'Advantage on your attack this round.');
  feat('bardic_inspiration', 'An ally adds a die to their next failed attack, check or save.');
  feat('divine_spark', fight ? 'Heal one creature, or harm one enemy.' : 'Heal one creature 1d8 + Wisdom.');
  if (fight) feat('turn_undead', 'Undead enemies save or can’t attack until damaged.');
  feat('preserve_life', 'Share 5 × your level Hit Points among badly wounded allies.');
  if (s.potions > 0) out.push({ label: `Potion of Healing (${s.potions}) · bonus action`, value: 'i.potion', description: 'You or an ally regains 2d4 + 2 Hit Points.' });
  return out.slice(0, 25);
}
/** Who a picked thing can be aimed at: 'enemy' | 'ally' | 'other' (an ally that isn't you) | 'any' (ally or enemy) | null (nobody to pick). */
function aim(value, fight) {
  const [kind, key] = String(value).split('.');
  if (kind === 'i') return 'ally';
  if (kind === 'f') return key === 'bardic_inspiration' ? 'other' : key === 'divine_spark' ? (fight ? 'any' : 'ally') : null;
  const sp = R.SPELLS[key];
  if (!sp) return null;
  if (['attack', 'save', 'auto', 'debuff', 'mark'].includes(sp.kind)) return 'enemy';
  if (sp.self || sp.kind === 'pool' || sp.kind === 'utility' || sp.kind === 'rider') return null;
  return 'ally'; // heal, buff, cleanse: the one picked comes first
}
/** A picked thing and its target as an action of the engine: { slot, act }. */
function toAction(value, ref) {
  const [kind, key] = String(value).split('.');
  const target = /^c\d+$/.test(String(ref)) ? Number(String(ref).slice(1)) : ref || null;
  if (kind === 'i') return { slot: 'bonus', act: { k: 'item', item: key, target } };
  if (kind === 'f') return { slot: Q.FEATURE_TIME[key] === 'bonus' ? 'bonus' : 'main', act: { k: 'feature', feature: key, target } };
  return { slot: R.SPELLS[key]?.time === 'bonus' ? 'bonus' : 'main', act: { k: 'spell', spell: key, target } };
}
const WEAPON_NAMES = Object.fromEntries(R.CLASS_KEYS.flatMap((k) => R.CLASSES[k].weapons.map((w) => [w.key, w.name])));
function describe(c, act) {
  if (!act) return '—';
  const who = (t) => (typeof t === 'number' ? Q.characterById(t)?.name : c.combat?.enemies.find((e) => e.id === t)?.name) || null;
  if (act.k === 'attack') return `Attack ${who(act.target) || 'an enemy'} with the ${WEAPON_NAMES[act.weapon] || 'weapon'}`;
  if (act.k === 'spell') return `${R.SPELLS[act.spell]?.name}${who(act.target) ? ` → ${who(act.target)}` : ''}`;
  if (act.k === 'feature') return `${Q.FEATURE_NAMES[act.feature]}${who(act.target) ? ` → ${who(act.target)}` : ''}`;
  if (act.k === 'item') return `Potion of Healing${who(act.target) ? ` → ${who(act.target)}` : ''}`;
  if (act.k === 'other') return `“${cutText(act.text, 150)}”`;
  return '—';
}
function targetMenu(c, ch, value, id) {
  const fight = c.mode === 'combat';
  const want = aim(value, fight);
  const sp = value.startsWith('s.') ? R.SPELLS[value.slice(2)] : null;
  let options = [];
  if (want === 'enemy') options = enemyOptions(c, sp?.only);
  else if (want === 'ally') options = [...partyOptions(c).filter((o) => o.value === `c${ch.id}`), ...partyOptions(c, { not: ch.id })];
  else if (want === 'other') options = partyOptions(c, { not: ch.id });
  else if (want === 'any') options = [...partyOptions(c), ...enemyOptions(c)];
  if (!options.length) return null;
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`${id}:${value}`).setPlaceholder(want === 'enemy' ? 'Pick an enemy' : 'Pick who').addOptions(options.slice(0, 25)));
}

// ---------------------------------------------------------------- acting
function sayModal(ch, text = '') {
  const modal = new ModalBuilder().setCustomId('quest:say').setTitle(cutText(`What does ${ch.name} do?`, 45));
  modal.addLabelComponents(new LabelBuilder().setLabel('Your action this round').setDescription('One or two sentences. The game master tells what comes of it.')
    .setTextInputComponent(filled(new TextInputBuilder().setCustomId('text').setStyle(TextInputStyle.Paragraph).setMinLength(2).setMaxLength(Q.LIMITS.action).setRequired(true), text)));
  return modal;
}
/** The fight's panel for one player: what they chose so far, and the four buttons (Attack / Spell / Item / Other). */
function fightPanel(c, ch, note = null) {
  const cur = Q.actionsOf(c.id, c.round).get(ch.user_id) || {};
  const s = Q.sheet(ch);
  const lines = [
    note,
    `**${ch.name}** · round ${c.round} · ${s.hp}/${s.maxHp} Hit Points`,
    `**Action:** ${describe(c, cur.main)}`,
    `**Bonus action:** ${describe(c, cur.bonus)}`,
    s.slots.length ? `Spell slots: ${s.slots.map((x) => `level ${x.level}: ${x.left}/${x.max}`).join(' · ')}` : null,
    Q.acted(cur) ? '✅ You have acted. You can still change it until the round ends.' : 'Pick your action. A bonus action alone doesn’t end your turn: press **Done** if that is all you do.',
  ].filter(Boolean);
  const down = ch.hp <= 0;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:fa').setLabel('Attack').setStyle(ButtonStyle.Danger).setDisabled(down),
    new ButtonBuilder().setCustomId('quest:fs').setLabel('Spell or feature').setStyle(ButtonStyle.Primary).setDisabled(down),
    new ButtonBuilder().setCustomId('quest:fi').setLabel('Potion').setStyle(ButtonStyle.Primary).setDisabled(down || s.potions < 1),
    new ButtonBuilder().setCustomId('quest:fo').setLabel('Other').setStyle(ButtonStyle.Secondary).setDisabled(down),
    new ButtonBuilder().setCustomId('quest:fd').setLabel('Done').setStyle(ButtonStyle.Success).setDisabled(down || Q.acted(cur)),
  );
  return { content: down ? `💥 **${ch.name}** is down and can’t act until healed.` : lines.join('\n'), components: [row], embeds: [] };
}
/** The open round and the player's character, or the reason there is nothing to do: { c, ch } | { error }. */
function turn(i, { fast = false } = {}) {
  const m = fast ? Q.peek(i.guildId) : null; // fast: from memory, before the first answer
  const c = fast ? m.c : Q.activeCampaign(i.guildId);
  if (!c) return { error: NONE };
  const ch = fast ? m.chars.find((x) => x.user_id === i.user.id && x.state === 'active') || null : myCharacter(c, i.user.id);
  if (!ch) return { error: `You have no character in **${c.title}**. Use \`/quest join\` to make one.` };
  if (c.state === 'paused') return { error: 'The campaign is paused.' };
  if (c.state !== 'running') return { error: 'The adventure has not begun yet: the host starts it.' };
  if (c.round_state !== 'open') return { error: 'No round is open: the game master is telling what happens.' };
  return { c, ch, m };
}
async function act(i) {
  // The pop-up opens from what is in memory; the fight's panel answers Discord first, then reads
  const fast = turn(i, { fast: true });
  if (fast.error) return i.reply(eph(fast.error, 'warning'));
  if (fast.c.mode !== 'combat') {
    const cur = fast.m.acts.get(fast.ch.user_id);
    return i.showModal(sayModal(fast.ch, cur?.main?.k === 'other' ? cur.main.text : ''));
  }
  await P.first(i, 'reply');
  const t = turn(i);
  if (t.error) return i.reply(eph(t.error, 'warning'));
  return i.reply({ ...fightPanel(t.c, t.ch), flags: MessageFlags.Ephemeral, _type: 'info' });
}
async function say(i) {
  const t = turn(i);
  if (t.error) return i.reply(eph(t.error, 'warning'));
  const text = String(i.fields.getTextInputValue('text') || '').trim().slice(0, Q.LIMITS.action);
  const bad = P.textProblem(i, 'action', text);
  if (bad) return i.reply(eph(bad, 'warning'));
  const out = Q.setAction(t.c, t.ch, 'main', { k: 'other', text });
  if (out.error) return i.reply(eph(out.error, 'warning'));
  if (t.c.mode === 'combat' && i.isFromMessage?.()) await i.update(fightPanel(t.c, t.ch, '✅ Noted.'));
  else await i.reply(eph(`✅ Noted for round ${t.c.round}: “${cutText(text, 300)}”. You can change it until the round ends.`, 'success'));
  return P.afterAct(i.client, t.c);
}
/** One of the fight panel's buttons. */
async function fightButton(i, which) {
  if (which === 'o') { // “Other”: a pop-up, opened from memory
    const fast = turn(i, { fast: true });
    if (!fast.error && fast.c.mode === 'combat') { const cur = fast.m.acts.get(fast.ch.user_id); return i.showModal(sayModal(fast.ch, cur?.main?.k === 'other' ? cur.main.text : '')); }
  }
  await P.first(i, 'update');
  const t = turn(i);
  if (t.error) return i.update({ content: t.error, components: [], embeds: [] });
  const { c, ch } = t;
  if (c.mode !== 'combat') return i.update({ content: 'The fight is over. Press **Act** on the round’s post to say what you do.', components: [], embeds: [] });
  if (which === 'o') return i.update(fightPanel(c, ch, 'Press **Other** once more.')); // the pop-up could not open from memory a moment ago
  if (which === 'd') {
    const out = Q.setAction(c, ch, 'done');
    await i.update(fightPanel(c, ch, out.error ? `⚠️ ${out.error}` : '✅ Done for this round.'));
    return P.afterAct(i.client, c);
  }
  const back = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('quest:fb').setLabel('Back').setStyle(ButtonStyle.Secondary));
  if (which === 'a') {
    const s = Q.sheet(ch);
    const options = [];
    for (const w of s.attacks) for (const e of enemyOptions(c)) options.push({ label: cutText(`${w.name} → ${e.label}`, 100), value: `${w.key}|${e.value}`, description: `${R.signed(w.bonus)} to hit, ${w.dice}${w.mod ? ` ${R.signed(w.mod)}` : ''} · ${e.description}` });
    if (!options.length) return i.update(fightPanel(c, ch, '⚠️ No enemy is left standing.'));
    return i.update({ content: `**${ch.name}** attacks${s.attacksPerAction > 1 ? ` (${s.attacksPerAction} attacks)` : ''}: pick a weapon and a target.`, components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:atk').setPlaceholder('Weapon → enemy').addOptions(options.slice(0, 25))), back] });
  }
  if (which === 's') {
    const options = things(c, ch, true).filter((o) => o.value !== 'i.potion');
    if (!options.length) return i.update(fightPanel(c, ch, '⚠️ You have no spell or feature to use right now.'));
    return i.update({ content: `**${ch.name}**: pick a spell or a feature.`, components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:pick').setPlaceholder('Spell or feature').addOptions(options)), back] });
  }
  if (which === 'i') {
    const menu = targetMenu(c, ch, 'i.potion', 'quest:aim');
    return i.update({ content: `**${ch.name}** drinks a Potion of Healing, or gives it to an ally: pick who.`, components: [menu, back] });
  }
  return i.update(fightPanel(c, ch));
}
async function setAndShow(i, c, ch, slot, action) {
  const out = Q.setAction(c, ch, slot, action);
  await i.update(fightPanel(Q.getCampaign(c.id), Q.characterById(ch.id), out.error ? `⚠️ ${out.error}` : '✅ Noted.'));
  if (!out.error) await P.afterAct(i.client, c);
}
async function attackPick(i) {
  const t = turn(i);
  if (t.error) return i.update({ content: t.error, components: [], embeds: [] });
  const [weapon, target] = String(i.values?.[0] || '').split('|');
  return setAndShow(i, t.c, t.ch, 'main', { k: 'attack', weapon, target });
}
async function thingPick(i) {
  const t = turn(i);
  if (t.error) return i.update({ content: t.error, components: [], embeds: [] });
  const value = String(i.values?.[0] || '');
  const menu = targetMenu(t.c, t.ch, value, 'quest:aim');
  if (menu && aim(value, true)) {
    const back = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('quest:fb').setLabel('Back').setStyle(ButtonStyle.Secondary));
    return i.update({ content: `**${t.ch.name}**: ${describe(t.c, toAction(value, null).act)}. Pick the target.`, components: [menu, back] });
  }
  if (aim(value, true) === 'enemy') return i.update(fightPanel(t.c, t.ch, '⚠️ No enemy it works on is standing.'));
  const { slot, act: action } = toAction(value, null);
  return setAndShow(i, t.c, t.ch, slot, action);
}
async function aimPick(i, args) {
  const t = turn(i);
  if (t.error) return i.update({ content: t.error, components: [], embeds: [] });
  const { slot, act: action } = toAction(args.join(':'), i.values?.[0]);
  return setAndShow(i, t.c, t.ch, slot, action);
}

// ---------------------------------------------------------------- outside a fight: use a spell, feature or potion now
async function use(i) {
  const c = Q.activeCampaign(i.guildId);
  const ch = myCharacter(c, i.user.id);
  if (!ch) return i.reply(eph('You have no character in a running campaign here.', 'warning'));
  if (c.mode === 'combat') return i.reply(eph('In a fight, press **Act** on the round’s post: spells, features and potions are part of your turn.', 'info'));
  const options = things(c, ch, false);
  if (!options.length) return i.reply(eph(`**${ch.name}** has nothing to use right now (no spell slot, feature or potion left).`, 'info'));
  return i.reply({ ...eph(`**${ch.name}**: what do you use? It happens at once and is posted in the campaign’s thread.`, 'info'), components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:usepick').setPlaceholder('Spell, feature or potion').addOptions(options))] });
}
async function useDo(i, c, ch, value, ref) {
  const { act: action } = toAction(value, ref);
  const out = Q.useNow(c, ch, action);
  if (out.error) return i.update({ content: `⚠️ ${out.error}`, components: [], embeds: [] });
  await i.update({ content: `✅ ${cutText(out.lines.join('\n'), 1800)}`, components: [], embeds: [] });
  const thread = await P.threadOf(i.client, c);
  await P.postLines(thread, null, out.lines, P.colorOf(ch.class));
  return P.refreshCard(i.client, c);
}
async function usePick(i) {
  const c = Q.activeCampaign(i.guildId);
  const ch = myCharacter(c, i.user.id);
  if (!ch) return i.update({ content: 'You have no character in a running campaign here.', components: [], embeds: [] });
  const value = String(i.values?.[0] || '');
  const menu = aim(value, false) ? targetMenu(c, ch, value, 'quest:useaim') : null;
  if (menu) return i.update({ content: `**${ch.name}**: ${describe(c, toAction(value, null).act)}. Pick who.`, components: [menu] });
  return useDo(i, c, ch, value, null);
}
async function useAim(i, args) {
  const c = Q.activeCampaign(i.guildId);
  const ch = myCharacter(c, i.user.id);
  if (!ch) return i.update({ content: 'You have no character in a running campaign here.', components: [], embeds: [] });
  return useDo(i, c, ch, args.join(':'), i.values?.[0]);
}

// ---------------------------------------------------------------- dice
async function roll(i) {
  const text = i.options.getString('dice') || '1d20';
  const mode = i.options.getString('mode') || 'normal';
  const parsed = D.parse(text);
  if (!parsed) return i.reply(eph(`I can’t read “${cutText(text, 60)}” as dice. Examples: \`1d20+3\`, \`2d6\`, \`1d8+1d4+2\` (at most ${D.MAX_DICE} dice, up to d${D.MAX_SIDES}).`, 'warning'));
  const c = campaignFor(i);
  const ch = myCharacter(c, i.user.id);
  const who = ch ? `**${ch.name}**` : `**${P.cleanName(i.member?.displayName || i.user.username, 40)}**`;
  const single = parsed.terms.length === 1 && parsed.terms[0].n === 1 && parsed.terms[0].sides === 20 && parsed.terms[0].sign === 1;
  let line;
  if (single) {
    const t = D.d20({ bonus: parsed.flat, mode });
    line = `🎲 ${who} rolls ${D.show(parsed)}: ${D.showD20(t)}${t.natural20 ? ' · a natural 20!' : t.natural1 ? ' · a natural 1.' : ''}`;
  } else {
    const r = D.roll(parsed);
    line = `🎲 ${who} rolls ${r.expr}: ${r.text} = **${r.total}**${mode !== 'normal' ? '\n-# Advantage and Disadvantage only work on a single d20.' : ''}`;
  }
  return i.reply({ embeds: [embed(COLORS.primary).setDescription(line)], allowedMentions: P.NOPING });
}
const WHAT_OF = (i) => {
  const skill = i.options.getString('skill');
  const ability = i.options.getString('ability');
  const save = i.options.getString('save');
  const given = [skill, ability, save].filter(Boolean).length;
  if (given !== 1) return null;
  return skill ? { skill } : ability ? { ability } : { save };
};
async function check(i) {
  const c = campaignFor(i);
  if (!c) return i.reply(eph(NONE, 'warning'));
  const ch = myCharacter(c, i.user.id);
  if (!ch) return i.reply(eph(`You have no character in **${c.title}**. \`/quest roll\` rolls plain dice.`, 'warning'));
  const what = WHAT_OF(i);
  if (!what) return i.reply(eph('Pick exactly one: a **skill**, an **ability** or a **save**.', 'warning'));
  const mode = i.options.getString('mode') || 'normal';
  // a check the game master asked for counts once, against its DC
  const ask = c.ask;
  const same = ask && ((what.skill && ask.what.skill === what.skill) || (what.save && ask.what.save === what.save)) && (ask.who === 'all' || ask.who === ch.id) && !ask.done[ch.id];
  if (same) {
    const out = Q.answerAsk(c, ch, { mode });
    if (!out.error) return i.reply({ embeds: [embed(out.result.success ? COLORS.success : COLORS.danger).setDescription(`🎲 **${ch.name}**, ${out.result.label}: ${out.result.text}`)], allowedMentions: P.NOPING });
  }
  const res = Q.rollCheck(ch, what, { mode });
  return i.reply({ embeds: [embed(COLORS.primary).setDescription(`🎲 **${ch.name}**, ${res.label}: ${res.text}`)], allowedMentions: P.NOPING });
}
/** The Roll button under a check the game master asked for. */
async function askRoll(i) {
  const c = Q.byThread(i.channelId) || Q.activeCampaign(i.guildId);
  const ch = myCharacter(c, i.user.id);
  if (!c || !ch) return i.reply(eph('You have no character in this campaign.', 'warning'));
  const out = Q.answerAsk(c, ch);
  if (out.error) return i.reply(eph(out.error, 'warning'));
  return i.reply({ embeds: [embed(out.result.success ? COLORS.success : COLORS.danger).setDescription(`🎲 **${ch.name}**, ${out.result.label}: ${out.result.text}`)], allowedMentions: P.NOPING });
}

// ---------------------------------------------------------------- the story and the rules
async function story(i) {
  const c = campaignFor(i, { ended: true }) || forEyes(i, Q.lastCampaigns(i.guildId, 1)[0]);
  if (!c) return i.reply(eph(NONE, 'warning'));
  const e = embed(P.GOLD).setTitle(`📖 ${c.title}`)
    .setDescription(cutText(c.summary || 'No summary yet: the game master writes it as the story goes.', 2000)) // Discord: 6,000 characters of embeds in one message
    .addFields({ name: 'State', value: `${P.STATE_TEXT[c.state]}${c.state !== 'lobby' ? ` · round ${c.round}` : ''} · party level ${c.level}${c.thread_id ? ` · <#${c.thread_id}>` : ''}` });
  // the key facts, by kind. A message holds 6,000 characters of embeds: a short list sits in this one, a long list
  // (up to 40 facts of 160 characters) follows in messages of its own
  const blocks = Q.FACT_KINDS.map((kind) => { const list = c.facts.filter((f) => f.kind === kind).map((f) => `• ${f.text}`); return list.length ? [`**${{ person: 'People', place: 'Places', quest: 'Quests', item: 'Items' }[kind]}**`, ...list] : []; }).filter((b) => b.length);
  const factLines = blocks.flatMap((b, k) => (k ? ['', ...b] : b));
  const short = factLines.join('\n').length <= 1000;
  if (factLines.length && short) e.addFields({ name: 'Key facts', value: factLines.join('\n') });
  const last = Q.recentLog(c.id, 20).filter((l) => l.kind === 'gm').pop();
  if (last) e.addFields({ name: `The game master’s last words (round ${last.round})`, value: cutText(last.text, 700) });
  const payload = { embeds: [e], flags: MessageFlags.Ephemeral, allowedMentions: P.NOPING };
  if (c.state !== 'ended' && P.canControl(i, c)) {
    payload.components = [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('quest:tool:summary').setLabel('Edit the summary').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('quest:tool:facts').setLabel('Edit the key facts').setStyle(ButtonStyle.Secondary),
    )];
  }
  await i.reply(payload);
  if (factLines.length && !short) for (const fe of P.linesEmbeds('Key facts', factLines, P.GOLD)) await i.followUp({ embeds: [fe], flags: MessageFlags.Ephemeral, allowedMentions: P.NOPING });
  return undefined;
}
async function rules(i) {
  const classes = R.CLASS_KEYS.map((k) => `**${R.CLASSES[k].name}**: ${R.CLASSES[k].blurb}`).join('\n');
  const e1 = embed(P.GOLD).setTitle('📜 Questboard: how to play')
    .setDescription([
      'Questboard is a tabletop adventure in a thread: a **game master** tells the story, you play one character.',
      'The game master is the campaign’s host or, in a server where the bot owner allows one, an **AI**. Either way the bot keeps every number and rolls every die; the AI can only propose, and can’t let a character die.',
      '',
      '**Join:** `/quest join` (or the button on the campaign’s card): pick a class, then a pop-up asks for a name, a species, the six ability scores and a backstory. Up to six players; one campaign per server.',
      '**Rounds:** every round each player presses **Act** and says what their character does. The round ends when everyone has acted or the timer runs out; then the game master tells what happens. Miss a round and your character follows the party and defends; after three missed rounds in a row you are marked away until you act again.',
      '**Dice:** `/quest roll 1d20+3` rolls any dice (`mode` gives Advantage or Disadvantage on a d20). `/quest check` rolls a skill, an ability or a save with your character’s own bonus. When the game master asks for a check, press **Roll** under it.',
      '**Fights:** you pick **Attack**, **Spell or feature**, **Potion** or **Other**. When the round ends the bot rolls everything in Initiative order, the enemies too, and posts a card with everyone’s Hit Points. At 0 Hit Points a character is down until healed, and gets up with 1 Hit Point when the fight ends.',
      '**Your sheet:** `/quest sheet` (private, with a Share button). Outside a fight its button lets you use a healing spell, a feature or a potion at once. **Change character** changes your name, species or backstory, or lets you start over with a new class (once the adventure has begun: with the game master’s OK).',
      '**The story so far:** `/quest story`.',
      '**On your own:** `/quest dive` is Dungeon Diver, a solo run through ten rooms with the same dice and the same classes: one roll per choice, the odds shown first, and after every room the choice to go deeper or leave with your loot. A random dive can be Easy, Normal or Hard.',
    ].join('\n'))
    .addFields({ name: 'The six classes', value: classes });
  const e2 = embed(P.GOLD).setTitle('The rules in short')
    .setDescription([
      '• A check, a save or an attack is a **d20 + a bonus** against a number to reach (a DC, or the target’s Armor Class).',
      '• **Advantage:** roll two d20 and keep the higher; **Disadvantage:** the lower. A natural 20 on an attack is a critical hit (the damage dice are rolled twice); a natural 1 misses.',
      '• Your **proficiency bonus** (+2, +3 at level 5) is added to what your class is trained in.',
      '• Spells use **spell slots**; cantrips don’t. One spell with a slot per round. A **long rest** gives everything back; a **short rest** heals a little and returns some features.',
      '• The party gains levels together when the game master says so, up to level 5.',
      '• These are light rules: no grid, no reactions, fixed spells and skills per class.',
    ].join('\n'))
    .addFields({ name: 'Credit', value: R.CREDIT });
  return i.reply({ embeds: [e1, e2], flags: MessageFlags.Ephemeral, allowedMentions: P.NOPING });
}

module.exports = {
  NONE, campaignFor, myCharacter, join, pickClass, create, rejoin, leave, sheet, share, backstory, backsave, draftEdit, act, say, fightButton, attackPick, thingPick, aimPick,
  use, usePick, useAim, roll, check, askRoll, story, rules, things, aim, toAction, describe, partyOptions, enemyOptions, fightPanel, createModal,
};
