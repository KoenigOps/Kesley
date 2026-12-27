'use strict';
/**
 * Questboard: changing your character. "Change character" on your own sheet (/quest sheet) and on the Dungeon Diver
 * menu, always private.
 *
 *   SMALL CHANGES  name, species, backstory: one pop-up, any time (a new name not during a fight: the fight's round
 *                  names its characters). In a campaign that runs, a new name gets a line in the thread
 *                  ("<old> is now known as <new>") so the story stays readable.
 *   START OVER     a new class and scores (and a name, species and backstory), at the PARTY'S LEVEL (a level belongs
 *                  to the party, as for a player who joins late), with the new class's Hit Points, gear, spells and
 *                  potions. It asks first and says what is lost.
 *                    - in the lobby, and for a character whose campaign has ended (only Dungeon Diver still uses
 *                      it): free
 *                    - once the campaign runs: with the HOST'S OK. The player asks; the game master answers in
 *                      /quest host → "Party: a start-over request"; the OK is good for one new character.
 *                    - never during a fight
 *                  /quest leave and /quest join again was a way around all of this (a new character at full Hit
 *                  Points, also in the middle of a fight): src/questplay.js join() and create() follow the same rule.
 *
 * WHICH CHARACTER: the member's character in this server's campaign when they are in the party; otherwise the one
 * Dungeon Diver uses (their newest living character in this server: src/questdiveui.js heroFor()).
 * A dive that is under way keeps the hero it started with (a run holds its own copy); the next dive uses the changed
 * character. Records (Deepest dive, today's top 5, achievements) belong to the member, not the character.
 *
 * KEPT: nothing new. No history of old names. A start-over request is one small note on the character itself
 * (`data.restart`), gone when it is answered and used. Every text a member types goes through the server's text check
 * (src/questposts.js textProblem()), as every Questboard text.
 *
 * ANSWER IN TIME: the panel is a deferred private reply that reads the character; the two pop-ups are opened from what
 * the panel remembered (memory only), never after a read.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, MessageFlags } = require('discord.js');
const { db } = require('./db');
const { COLORS, embed, cutText } = require('./util');
const Q = require('./questboard');
const R = require('./questrules');
const P = require('./questposts');

const eph = P.eph;
const KEEP_MS = 15 * 60e3;
const memo = perServer(new Map()); // "<server>:<member>" → { id, name, species, backstory, cls, at }: what the pop-ups are pre-filled with
const keyOf = (i) => `${i.guildId}:${i.user.id}`;
function remember(i, ch) {
  const now = Date.now();
  for (const [k, v] of memo) if (now - v.at > KEEP_MS) memo.delete(k);
  memo.set(keyOf(i), { id: ch.id, name: ch.name, species: ch.species, backstory: ch.backstory || '', cls: ch.class, at: now });
}
function recall(i) {
  const m = memo.get(keyOf(i));
  if (!m || Date.now() - m.at > KEEP_MS) { memo.delete(keyOf(i)); return null; }
  return m;
}
const filled = (input, value) => { const v = String(value ?? ''); return v.length ? input.setValue(v) : input; }; // an empty value is never sent
const GONE = 'That was a while ago. Open your sheet (`/quest sheet`) or `/quest dive` and press **Change character** again.';
const NONE = 'You have no character in this server. `/quest join` makes one while a campaign runs; `/quest dive` lets you pick a class without one.';

/**
 * The character "Change character" is about, and its campaign: { ch, c, where } or null.
 * where: 'party' (active in this server's campaign), 'left' (their character of a campaign that has not ended, while
 * they are out of the party), 'old' (a character whose campaign has ended: only Dungeon Diver uses it).
 */
function target(guildId, userId) {
  if (!Q.tables()) return null;
  const c = Q.activeCampaign(guildId);
  const mine = c ? Q.characterFor(c.id, userId) : null;
  if (mine?.state === 'active') return { ch: mine, c, where: 'party' };
  const row = db.prepare("SELECT id FROM quest_characters WHERE guild_id = ? AND user_id = ? AND state != 'dead' ORDER BY (state = 'active') DESC, id DESC").get(String(guildId), String(userId));
  const ch = row ? Q.characterById(row.id) : null;
  if (!ch) return null;
  const cc = Q.getCampaign(ch.campaign_id);
  return { ch, c: cc || null, where: cc && cc.state !== 'ended' ? 'left' : 'old' };
}
/** May this character start over now? 'free', 'fight', 'ask' (the host must say yes first), 'asked' (the request waits). */
function startOverRule(t) {
  if (!t.c || t.c.state === 'ended' || t.c.state === 'lobby') return 'free';
  if (t.where === 'party' && t.c.mode === 'combat') return 'fight';
  const r = t.ch.data.restart?.state;
  return r === 'ok' ? 'free' : r === 'asked' ? 'asked' : 'ask';
}
const pending = (chars) => chars.filter((ch) => ch.state !== 'dead' && ch.data?.restart?.state === 'asked');

// ---------------------------------------------------------------- the panel
function panelPayload(t, note = '') {
  const { ch, c, where } = t;
  const rule = startOverRule(t);
  const cls = R.CLASSES[ch.class].name;
  const lines = [];
  if (note) lines.push(note);
  lines.push(`**${P.cleanName(ch.name, 40)}**, ${ch.species} ${cls}, level ${ch.level}${where === 'old' ? ' (its campaign has ended: Dungeon Diver uses this character)' : where === 'left' ? ` (out of the party of **${cutText(c.title, 60)}**)` : ''}`);
  lines.push('**Name, species, backstory:** change them whenever you like. The numbers stay as they are.');
  const level = c && c.state !== 'ended' ? c.level : ch.level;
  const lost = `You keep nothing of the old character: you pick a class again and set the scores again, at level ${level}, with that class’s Hit Points, gear, spells, potions and gold.`;
  if (rule === 'free') lines.push(`**Start over:** a new class and new scores. ${lost}${ch.data.restart?.state === 'ok' ? ' The game master said yes: this is good for one new character.' : ''}`);
  else if (rule === 'fight') lines.push('**Start over:** not during a fight. Try again when it is over.');
  else if (rule === 'asked') lines.push('**Start over:** your request waits for the game master (`/quest host` → “Party: a start-over request”).');
  else lines.push(`**Start over:** the campaign is running, so the game master has to say yes first. ${lost}`);
  lines.push('-# A dive that is under way keeps the hero it started with; your next dive uses the changed character.');
  const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('quest:chsmall').setLabel('Name, species, backstory').setEmoji('✏️').setStyle(ButtonStyle.Primary));
  if (rule === 'free') row.addComponents(new ButtonBuilder().setCustomId('quest:chover').setLabel('Start over…').setEmoji('🔁').setStyle(ButtonStyle.Danger));
  else if (rule === 'ask') row.addComponents(new ButtonBuilder().setCustomId('quest:chask').setLabel('Ask the game master to start over').setEmoji('🙋').setStyle(ButtonStyle.Secondary));
  return { embeds: [embed(P.colorOf(ch.class)).setTitle('Change character').setDescription(lines.join('\n\n'))], components: [row], allowedMentions: P.NOPING };
}
/** "Change character" on the sheet and on the dive menu. */
async function panel(i) {
  const t = target(i.guildId, i.user.id);
  if (!t) return i.reply(eph(NONE, 'warning'));
  remember(i, t.ch);
  return i.reply({ ...panelPayload(t), flags: MessageFlags.Ephemeral });
}

// ---------------------------------------------------------------- small changes
/** The pop-up, from what the panel remembered (nothing is read before it opens). */
async function small(i) {
  const m = recall(i);
  if (!m) return i.reply(eph(GONE, 'warning'));
  const modal = new ModalBuilder().setCustomId('quest:chsave').setTitle(cutText(`Change ${m.name}`, 45));
  modal.addLabelComponents(
    new LabelBuilder().setLabel('Name').setTextInputComponent(filled(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(Q.LIMITS.name).setRequired(true), m.name)),
    new LabelBuilder().setLabel('Species').setDescription('Flavour only: it is shown on your card and told to the game master.')
      .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('species').setRequired(true).addOptions(R.SPECIES.map((s) => ({ label: s, value: s, default: s === m.species })))),
    new LabelBuilder().setLabel('Backstory (optional)').setDescription('A few lines: where your character comes from and what they want.')
      .setTextInputComponent(filled(new TextInputBuilder().setCustomId('backstory').setStyle(TextInputStyle.Paragraph).setMaxLength(Q.LIMITS.backstory).setRequired(false), m.backstory)),
  );
  return i.showModal(modal);
}
async function save(i) {
  const t = target(i.guildId, i.user.id);
  if (!t) return i.reply(eph(NONE, 'warning'));
  const { ch, c, where } = t;
  const name = P.cleanName(i.fields.getTextInputValue('name'), Q.LIMITS.name);
  const backstory = String(i.fields.getTextInputValue('backstory') || '').trim().slice(0, Q.LIMITS.backstory);
  let species = ch.species;
  try { species = i.fields.getStringSelectValues('species')?.[0] || ch.species; } catch { species = ch.species; }
  const bad = P.textProblem(i, 'name or backstory', name, backstory);
  if (bad) return i.reply(eph(bad, 'warning'));
  const renamed = name !== ch.name;
  if (renamed && where === 'party' && c.mode === 'combat') return i.reply(eph('A new name has to wait until the fight is over (the fight’s round names its characters). Nothing was changed.', 'warning'));
  const out = Q.retouchCharacter(ch, { name, species, backstory });
  if (out.error) return i.reply(eph(out.error, 'warning'));
  remember(i, out.character);
  const what = [renamed ? `the name is **${out.character.name}**` : null, species !== ch.species ? `the species is ${species}` : null, backstory !== (ch.backstory || '') ? 'the backstory is saved' : null].filter(Boolean);
  await i.reply(eph(what.length ? `✅ Changed: ${what.join(', ')}.` : 'Nothing was different, so nothing was changed.', what.length ? 'success' : 'info'));
  if (!what.length || where !== 'party' || c.state === 'ended') return undefined;
  if (renamed) {
    const thread = await P.threadOf(i.client, c);
    await P.post(thread, { embeds: [embed(P.colorOf(ch.class)).setDescription(`✏️ **${P.cleanName(ch.name, 40)}** is now known as **${P.cleanName(out.character.name, 40)}** (played by <@${ch.user_id}>).`)] });
  }
  await P.refreshCard(i.client, c);
  if (c.round_state === 'open') await P.updateRound(i.client, c);
  return undefined;
}

// ---------------------------------------------------------------- start over
function classMenu() {
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:chclass').setPlaceholder('Pick the new class')
    .addOptions(R.CLASS_KEYS.map((k) => ({ label: R.CLASSES[k].name, value: k, description: cutText(R.CLASSES[k].blurb, 100) }))));
}
/** "Start over…": says what is lost and shows the class menu (the confirm step: nothing changes until the pop-up is sent). */
async function over(i) {
  const t = target(i.guildId, i.user.id);
  if (!t) return i.update({ content: NONE, embeds: [], components: [] });
  const rule = startOverRule(t);
  if (rule !== 'free') return i.update(panelPayload(t, rule === 'fight' ? '⚠️ Not during a fight.' : '⚠️ The game master has to say yes first.'));
  remember(i, t.ch);
  const { ch, c } = t;
  const level = c && c.state !== 'ended' ? c.level : ch.level;
  const e = embed(COLORS.warning).setTitle(cutText(`Start over: ${ch.name} is replaced`, 250)).setDescription([
    `**${P.cleanName(ch.name, 40)}**, ${ch.species} ${R.CLASSES[ch.class].name} ${ch.level}, is replaced by a new character.`,
    `**Lost:** the old class and its scores, its gear, spells, potions and gold, and any effects on it. **Kept:** your place in the party and your records (Deepest dive, achievements).`,
    `**The new character** is level ${level} with full Hit Points${c && c.state !== 'ended' ? ' (the party’s level)' : ''}.`,
    'Pick the new class below; a pop-up then asks for the name, species, scores and backstory. **Nothing changes until you send that pop-up.** To keep your character, just close this message.',
  ].join('\n\n'));
  return i.update({ embeds: [e], components: [classMenu()], allowedMentions: P.NOPING });
}
/** The class is picked: the pop-up of a new character, with the old name, species and backstory filled in (from memory). */
async function pickClass(i) {
  const m = recall(i);
  const cls = i.values?.[0];
  if (!m) return i.reply(eph(GONE, 'warning'));
  if (!Object.hasOwn(R.CLASSES, cls)) return i.reply(eph('Pick one of the six classes.', 'warning'));
  const c = R.CLASSES[cls];
  const modal = new ModalBuilder().setCustomId(`quest:chmake:${cls}`).setTitle(cutText(`Start over as a ${c.name}`, 45));
  modal.addLabelComponents(
    new LabelBuilder().setLabel('Name').setTextInputComponent(filled(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(2).setMaxLength(Q.LIMITS.name).setRequired(true), m.name)),
    new LabelBuilder().setLabel('Species').setDescription('Flavour only: it is shown on your card and told to the game master.')
      .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('species').setRequired(true).addOptions(R.SPECIES.map((s) => ({ label: s, value: s, default: s === (m.species || 'Human') })))),
    new LabelBuilder().setLabel('Ability scores: STR DEX CON INT WIS CHA').setDescription(cutText(`Use ${R.STANDARD_ARRAY.join(', ')} once each. Filled in: the usual spread for a ${c.name}.`, 100))
      .setTextInputComponent(new TextInputBuilder().setCustomId('scores').setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(true).setValue(c.array.join(' '))),
    new LabelBuilder().setLabel('Backstory (optional)').setDescription('The old one is filled in: keep it, change it or clear it.')
      .setTextInputComponent(filled(new TextInputBuilder().setCustomId('backstory').setStyle(TextInputStyle.Paragraph).setMaxLength(Q.LIMITS.backstory).setRequired(false), m.backstory)),
  );
  return i.showModal(modal);
}
/** The pop-up came back: the new character takes the old one's place (every rule is asked again here, from the database). */
async function make(i, [cls]) {
  const t = target(i.guildId, i.user.id);
  if (!t) return i.reply(eph(NONE, 'warning'));
  const { ch, c, where } = t;
  const rule = startOverRule(t);
  if (rule === 'fight') return i.reply(eph('Not during a fight: nothing was changed. Try again when it is over.', 'warning'));
  if (rule !== 'free') return i.reply(eph('The campaign is running, so the game master has to say yes first: nothing was changed. Press **Change character** → **Ask the game master to start over**.', 'warning'));
  const name = P.cleanName(i.fields.getTextInputValue('name'), Q.LIMITS.name);
  const backstory = String(i.fields.getTextInputValue('backstory') || '').trim();
  const bad = P.textProblem(i, 'name or backstory', name, backstory);
  if (bad) return i.reply(eph(bad, 'warning'));
  let species = null;
  try { species = i.fields.getStringSelectValues('species')?.[0] || null; } catch { species = null; }
  const out = Q.remakeCharacter(ch, c, { name, cls, species, scores: R.parseScores(i.fields.getTextInputValue('scores')), backstory });
  if (out.error) return i.reply(eph(out.error, 'warning'));
  const now = out.character;
  remember(i, now);
  const sheet = where === 'party' ? await P.sheetPayload(now, { owner: c.state !== 'ended' }) : { embeds: [] };
  await i.reply({ ...sheet, content: `✅ **${P.cleanName(now.name, 40)}**, ${now.species} ${R.CLASSES[now.class].name} ${now.level}, takes the place of **${P.cleanName(ch.name, 40)}**.${where === 'party' ? ' Your new sheet is below.' : ' Your next dive uses this character.'}`, flags: MessageFlags.Ephemeral });
  if (where !== 'party' || c.state === 'ended') return undefined;
  const thread = await P.threadOf(i.client, c);
  await P.post(thread, { embeds: [embed(P.colorOf(now.class)).setDescription(`🔁 **${P.cleanName(ch.name, 40)}** makes way for **${P.cleanName(now.name, 40)}**, ${/^[aeiou]/i.test(now.species) ? 'an' : 'a'} ${now.species} ${R.CLASSES[now.class].name} (played by <@${now.user_id}>).`)] });
  await P.refreshCard(i.client, c);
  if (c.round_state === 'open') await P.updateRound(i.client, c);
  return undefined;
}

// ---------------------------------------------------------------- asking the game master
async function ask(i) {
  const t = target(i.guildId, i.user.id);
  if (!t) return i.update({ content: NONE, embeds: [], components: [] });
  const rule = startOverRule(t);
  if (rule !== 'ask') return i.update(panelPayload(t, rule === 'asked' ? 'Your request is already waiting.' : rule === 'fight' ? '⚠️ Not during a fight.' : ''));
  const { ch, c } = t;
  ch.data.restart = { state: 'asked', at: Date.now() };
  Q.saveCharacter(ch);
  await i.update(panelPayload(target(i.guildId, i.user.id), '🙋 Asked. The game master answers in `/quest host` → “Party: a start-over request”; you will see the answer in the campaign’s thread.'));
  const thread = await P.threadOf(i.client, c);
  await P.post(thread, { embeds: [embed(P.GOLD).setDescription(`🙋 **${P.cleanName(ch.name, 40)}** (<@${ch.user_id}>) asks the game master to start over with a new character. Game master tools → **Party: a start-over request**.`)] });
  return undefined;
}
/** The game master's answer (src/questhost.js submit('restart')). Returns { line } for the thread, or { error }. */
function answer(c, charId, allow) {
  const ch = Q.characterById(Number(charId));
  if (!ch || ch.campaign_id !== c.id || ch.data.restart?.state !== 'asked') return { error: 'That request is no longer waiting.' };
  if (allow) ch.data.restart = { state: 'ok', at: Date.now() };
  else delete ch.data.restart;
  Q.saveCharacter(ch);
  const who = `**${P.cleanName(ch.name, 40)}** (<@${ch.user_id}>)`;
  return { ch, line: allow ? `✅ ${who} may start over with a new character: \`/quest sheet\` → **Change character** → **Start over…**${ch.state === 'left' ? ' (or `/quest join`)' : ''}.` : `${who} keeps their character: the game master said no to starting over.` };
}

module.exports = { panel, small, save, over, pickClass, make, ask, answer, target, startOverRule, pending, panelPayload, _memo: memo };
