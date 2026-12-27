'use strict';
/**
 * Questboard: the host's side. /quest start and /quest host, and the game master's tools (for a human game master; with
 * the AI it stays as the fallback when the AI's machine is away).
 *
 * Who: /quest start needs Manage Server or the server's host role (the bot owner always may). The tools of a running
 * campaign are for its host and the bot owner; a campaign whose host is gone (left Discord, or used /privacy delete)
 * can be taken over by anyone who may host.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, UserSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder,
  MessageFlags, ChannelType, AttachmentBuilder,
} = require('discord.js');
const { embed, COLORS, cutText, needProblem } = require('./util');
const { reportError } = require('./errors');
const Q = require('./questboard');
const R = require('./questrules');
const P = require('./questposts');
const cards = require('./questcards');
const AI = require('./questai');
const gmflow = () => require('./questgmflow'); // the AI game master

const { eph } = P;
const NEEDS = ['ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'ManageThreads'];

// ---------------------------------------------------------------- /quest start
/** Does this forum ask for a tag on every post? (Discord's channel flag REQUIRE_TAG, 1 << 4.) */
const needsTag = (forum) => Boolean(forum?.flags?.has?.(1 << 4));
/**
 * The tag a campaign's post gets in this forum. { id, name, how } or null (no tag): how = 'set' (the Questboard setting
 * "Tag for campaign posts" names it), 'first' (the forum asks for a tag and none is set, or the set one is gone: its
 * first tag), or null with { missing: true } when the forum asks for a tag and has none at all.
 */
function campaignTag(forum, wanted) {
  const tags = forum?.availableTags || [];
  const name = String(wanted || '').trim().toLowerCase();
  const set = name ? tags.find((t) => String(t.name).trim().toLowerCase() === name) : null;
  if (set) return { id: set.id, name: set.name, how: 'set' };
  if (!needsTag(forum)) return null;
  if (!tags.length) return { missing: true };
  return { id: tags[0].id, name: tags[0].name, how: 'first', wanted: name ? String(wanted).trim() : '' };
}
async function start(i) {
  if (!P.mayHost(i.member, i.guildId, i.memberPermissions)) return i.reply(eph(`Starting a campaign needs **Manage Server**${Q.settings(i.guildId).hostRole ? ` or the role <@&${Q.settings(i.guildId).hostRole}>` : ''}.`, 'warning'));
  const s = Q.settings(i.guildId);
  const title = P.cleanName(i.options.getString('title'), Q.LIMITS.title);
  if (title.length < 3) return i.reply(eph('Give the campaign a title of at least 3 characters.', 'warning'));
  const bad = P.textProblem(i, 'title', title);
  if (bad) return i.reply(eph(bad, 'warning'));
  const timerText = i.options.getString('timer');
  const timer = timerText ? Q.parseTimer(timerText) : s.timer;
  if (!timer) return i.reply(eph('The round timer is a time from 5 minutes to 24 hours, like `30m`, `2h` or `1d`.', 'warning'));
  const forum = s.forum ? i.guild.channels.cache.get(s.forum) || (await i.guild.channels.fetch(s.forum).catch(() => null)) : null;
  if (!forum || forum.type !== ChannelType.GuildForum) return i.reply(eph('Questboard has no forum channel yet. An admin picks one on the website: this server → Questboard.', 'warning'));
  const missing = needProblem(i.guild, forum, NEEDS, 'run a campaign in');
  if (missing) return i.reply(eph(missing, 'warning'));
  // A forum that asks for a tag on every post gets the tag of the Questboard settings, or its first tag
  const tag = campaignTag(forum, s.forumTag);
  if (tag?.missing) return i.reply(eph(`<#${forum.id}> asks for a tag on every post and has no tags to pick from. Add a tag to that forum, or switch off **Require people to select tags when posting** in its settings.`, 'warning'));
  if (Q.activeCampaign(i.guildId)) return i.reply(eph(`This server already has a campaign${Q.activeCampaign(i.guildId).thread_id ? `: <#${Q.activeCampaign(i.guildId).thread_id}>` : ''}. It has to end before a new one starts (\`/quest host\` → End the campaign).`, 'warning'));
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const made = Q.createCampaign({ guildId: i.guildId, hostId: i.user.id, title, content: i.options.getString('content') || s.content, timer });
  if (made.error) return i.editReply({ content: made.error, _type: 'warning' });
  let thread;
  try {
    thread = await forum.threads.create({ name: cutText(title, 100), message: P.cardPayload(made.campaign), ...(tag ? { appliedTags: [tag.id] } : {}), reason: `Questboard campaign started by ${i.user.username}` });
  } catch (err) {
    Q.dropCampaign(made.campaign.id);
    reportError('questboard › start', err, i.guild);
    return i.editReply({ content: `I could not make the campaign’s post in <#${forum.id}>: ${cutText(err.message, 200)}. Nothing was started.`, _type: 'error' });
  }
  const c = Q.patchCampaign(made.campaign.id, { thread_id: thread.id, card_id: thread.id }); // a forum post's first message has the thread's own id
  try { await thread.messages.pin(thread.id, 'Questboard: the campaign card'); } catch { /* without the permission to pin, the card just isn't pinned */ }
  await thread.members?.add?.(i.user.id).catch(() => {});
  const tagLine = tag?.how === 'first' ? `\n-# The forum asks for a tag on every post, so the post got its first tag, **${cutText(tag.name, 40)}**${tag.wanted ? ` (the tag “${cutText(tag.wanted, 40)}” of the Questboard settings is not in that forum)` : ''}. An admin can pick another on the website: this server → Questboard → Tag for campaign posts.` : '';
  return i.editReply({ content: `✅ **${c.title}** is open: <#${thread.id}>. Players join with the button on its card. When the party is ready: \`/quest host\` → **Begin the adventure**.${tagLine}`, _type: 'success', allowedMentions: { parse: [] } });
}

// ---------------------------------------------------------------- the panel
const TOOLS = {
  begin: { label: 'Begin the adventure', hint: 'The first round opens.', when: (c) => c.state === 'lobby' },
  narrate: { label: 'Narrate', hint: 'Tell the party what happens; the next round opens.', when: () => true },
  // The AI game master
  // Only in a server where the bot owner allows the AI game master (and its box is set up); elsewhere hidden
  redo: { label: 'AI: redo its last reply', hint: 'Its changes are undone and it writes again; you may add a note.', when: (c, gm) => Boolean(gm && gm.gm === 'ai' && gm.last && !gm.last.closed && !gm.job && AI.ready(c.guild_id)) },
  retry: { label: 'AI: try again now', hint: 'Ask the AI’s machine again without waiting.', when: (c, gm) => Boolean(gm && gm.gm === 'ai' && gm.job && AI.ready(c.guild_id)) },
  ai: { label: 'Game master: the AI or you', hint: 'Who tells the story, and how long the AI’s replies are.', when: (c) => AI.ready(c.guild_id) },
  ask: { label: 'Ask for a check or a save', hint: 'A skill or a save against a DC, with a Roll button.', when: (c) => c.state === 'running' },
  map: { label: 'Show a map', hint: 'One of nine maps with the place’s name and notes.', when: () => true },
  endround: { label: 'End the round now', hint: 'Don’t wait for the timer.', when: (c) => c.state === 'running' && c.round_state === 'open' },
  enemy_add: { label: 'Fight: add enemies from the list', hint: '25 creatures with their numbers.', when: (c) => c.state === 'running' },
  enemy_own: { label: 'Fight: add an enemy of your own', hint: 'Name, Armor Class, Hit Points, attack.', when: (c) => c.state === 'running' },
  fight_begin: { label: 'Fight: begin', hint: 'Initiative is rolled and the fight’s first round opens.', when: (c) => c.state === 'running' && c.combat && !c.combat.started },
  fight_target: { label: 'Fight: pick an enemy’s target', hint: 'This round only; otherwise it picks at random.', when: (c) => c.state === 'running' && c.combat?.started },
  fight_end: { label: 'Fight: end it', hint: 'Enemies leave; who is down gets up with 1 Hit Point.', when: (c) => Boolean(c.combat) },
  hp: { label: 'Party: change Hit Points', hint: 'Damage or healing for a character or an enemy.', when: (c) => c.state !== 'lobby' },
  item: { label: 'Party: give or take an item', hint: 'A potion, gold, or anything for the pack.', when: () => true },
  condition: { label: 'Party: set or clear a condition', hint: 'Poisoned, restrained, blessed…', when: (c) => c.state !== 'lobby' },
  rest_short: { label: 'Party: short rest', hint: 'A little healing; some features return.', when: (c) => c.state !== 'lobby' && c.mode !== 'combat' },
  rest_long: { label: 'Party: long rest', hint: 'All Hit Points, spell slots and features back.', when: (c) => c.state !== 'lobby' && c.mode !== 'combat' },
  levelup: { label: 'Party: level up', hint: 'A milestone: everyone gains a level (up to 5).', when: (c) => c.level < R.MAX_LEVEL },
  death: { label: 'Party: a character dies or returns', hint: 'Only you decide this, as part of the story.', when: (c) => c.state !== 'lobby' },
  kick: { label: 'Party: remove a player', hint: 'Their character leaves the party.', when: () => true },
  // A player asked to start over with a new character (src/questchange.js); shown only while a request waits
  restart: { label: 'Party: a start-over request', hint: 'A player asks to make a new character. Say yes or no.', when: (c) => c.state !== 'ended' && require('./questchange').pending(Q.peek(c.guild_id).chars || []).length > 0 },
  pause: { label: 'Pause the campaign', hint: 'The round timer stops.', when: (c) => c.state === 'running' },
  resume: { label: 'Resume the campaign', hint: 'The round timer goes on.', when: (c) => c.state === 'paused' },
  timer: { label: 'Change the round timer', hint: '5 minutes to 24 hours.', when: () => true },
  pings: { label: 'Pings on or off', hint: 'Mention players when a round opens and you when it is ready.', when: () => true },
  summary: { label: 'Edit the story summary', hint: 'The running summary of the story.', when: () => true },
  facts: { label: 'Edit the key facts', hint: 'People, places, quests and items to remember.', when: () => true },
  handover: { label: 'Hand the campaign to another host', hint: 'They get these tools.', when: () => true },
  end: { label: 'End the campaign', hint: 'The summary is posted and the thread is locked.', when: () => true },
};

/** Who tells the story, in one line for the host's panel. */
function gmLine(c, gm) {
  if (gm.gm !== 'ai') return `Game master: **you** (a member)${AI.ready(c.guild_id) ? ' · the AI can take over: “Game master: the AI or you”' : ''}`;
  if (!AI.ready(c.guild_id)) return 'Game master: **the AI**, but the bot owner has not set up its machine: you narrate.';
  const job = gm.job;
  const state = !job ? 'ready' : job.held ? `needs you (${cutText(job.away?.reason || 'see the thread', 120)})` : job.away ? `away: its machine does not answer (tried ${job.tries} time${job.tries === 1 ? '' : 's'})` : 'writing…';
  return `Game master: **the AI** · replies ${Q.LENGTHS[gm.length].name.toLowerCase()} · ${state}`;
}
function panelPayload(c, note = null) {
  const gm = Q.gmState(c.id);
  const party = Q.characters(c.id);
  const waiting = c.round_state === 'open' ? Q.waitingFor(c) : [];
  const lines = [
    note,
    `**${c.title}** · ${P.STATE_TEXT[c.state]}${c.state !== 'lobby' ? ` · round ${c.round}` : ''} · party level ${c.level}${c.thread_id ? ` · <#${c.thread_id}>` : ''}`,
    c.round_state === 'open' ? `Round ${c.round} is open${c.round_ends_at ? `, ends <t:${Math.floor(c.round_ends_at / 1000)}:R>` : ''}; waiting for ${waiting.length ? waiting.map((ch) => `**${ch.name}**`).join(', ') : 'nobody'}.` : c.state === 'running' ? 'No round is open: **Narrate** tells the party what happens and opens the next one.' : null,
    party.length ? `Party: ${party.map((ch) => { const s = Q.sheet(ch); return `**${ch.name}** ${s.hp}/${s.maxHp}${ch.away ? ' (away)' : ''}`; }).join(' · ')}` : 'Nobody has joined yet.',
    c.combat ? `${c.combat.started ? '⚔️ Fight' : 'Enemies ready (the fight has not begun)'}: ${c.combat.enemies.map((e) => `${e.name} ${e.hp > 0 ? `${e.hp}/${e.max}` : 'down'}`).join(' · ')}` : null,
    `Round timer ${Q.timerText(c.timer_min)} · pings ${c.pings ? 'on' : 'off'} · content ${R.CONTENT[c.content].name}`,
    gmLine(c, gm),
    gm.gm === 'ai' && gm.refused?.length ? `From the AI’s last reply, not applied: ${cutText(gm.refused.join('; '), 500)}.` : null,
  ].filter(Boolean);
  const options = Object.entries(TOOLS).filter(([, t]) => t.when(c, gm)).slice(0, 25).map(([value, t]) => ({ label: t.label, value, description: t.hint }));
  const rows = [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('quest:tools').setPlaceholder('Game master tools').addOptions(options))];
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:tool:narrate').setLabel('Narrate').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('quest:tool:ask').setLabel('Ask for a check').setStyle(ButtonStyle.Secondary).setDisabled(c.state !== 'running'),
    new ButtonBuilder().setCustomId('quest:tool:map').setLabel('Show a map').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('quest:hostpanel').setLabel('Refresh').setStyle(ButtonStyle.Secondary),
  ));
  return { content: cutText(lines.join('\n'), 1900), components: rows, embeds: [] };
}
/** The campaign and whether this member may use its tools: { c } | { error }. */
function control(i, { fast = false } = {}) {
  const c = fast ? Q.peek(i.guildId).c : Q.activeCampaign(i.guildId); // fast: from memory, before the first answer
  if (!c) return { error: `There is no Questboard campaign in this server right now.${P.mayHost(i.member, i.guildId, i.memberPermissions) ? ' `/quest start` makes one.' : ''}` };
  if (!P.canControl(i, c)) return { error: 'The game master’s tools are for the campaign’s host.' };
  return { c };
}
async function panel(i) {
  const t = control(i);
  if (t.error) return i.reply(eph(t.error, 'warning'));
  if (i.isButton?.() && i.message?.flags?.has?.(MessageFlags.Ephemeral) && i.customId === 'quest:hostpanel') return i.update(panelPayload(t.c));
  return i.reply({ ...panelPayload(t.c), flags: MessageFlags.Ephemeral, _type: 'info' });
}
/** Answers a tool: the panel is redrawn when the press came from it, else a private line. */
async function done(i, c, note) {
  const fresh = Q.getCampaign(c.id);
  const fromPanel = (i.isMessageComponent?.() || i.isFromMessage?.()) && i.message?.flags?.has?.(MessageFlags.Ephemeral);
  if (fromPanel && fresh.state !== 'ended') return i.update(panelPayload(fresh, note));
  return i.reply(eph(note, /^⚠️/.test(note) ? 'warning' : 'success'));
}

// ---------------------------------------------------------------- pop-ups
const text = (id, label, { long = false, max = 100, value = '', required = true, hint = null, min = 0 } = {}) => {
  const input = new TextInputBuilder().setCustomId(id).setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(max).setRequired(required);
  if (min) input.setMinLength(min);
  if (value) input.setValue(String(value).slice(0, max));
  const l = new LabelBuilder().setLabel(cutText(label, 45)).setTextInputComponent(input);
  if (hint) l.setDescription(cutText(hint, 100));
  return l;
};
const pick = (id, label, options, { hint = null, required = true } = {}) => {
  const l = new LabelBuilder().setLabel(cutText(label, 45)).setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(id).setRequired(required).addOptions(options.slice(0, 25)));
  if (hint) l.setDescription(cutText(hint, 100));
  return l;
};
const modal = (id, title, ...labels) => new ModalBuilder().setCustomId(`quest:do:${id}`).setTitle(cutText(title, 45)).addLabelComponents(...labels);
const everyone = (c, { enemies = false, dead = false, chars = null } = {}) => {
  const list = (chars ? chars.filter((ch) => dead || ch.state === 'active') : Q.characters(c.id, { all: dead })).filter((ch) => ch.state !== 'left').map((ch) => ({ label: cutText(`${ch.name}${ch.state === 'dead' ? ' (dead)' : ''}`, 100), value: `c${ch.id}`, description: `${R.CLASSES[ch.class].name} · ${ch.hp}/${Q.sheet(ch).maxHp} Hit Points` }));
  if (enemies) for (const e of c.combat?.enemies || []) if (e.hp > 0) list.push({ label: cutText(e.name, 100), value: e.id, description: `Enemy · ${e.hp}/${e.max} Hit Points` });
  return list;
};
const CHECKS = [
  ...Object.entries(R.SKILLS).map(([k, s]) => ({ label: `${s.name} check`, value: `skill:${k}`, description: R.ABILITY_NAMES[s.ability] })),
  ...R.ABILITIES.map((a) => ({ label: `${R.ABILITY_NAMES[a]} save`, value: `save:${a}` })),
];

/** A tool was picked: most open a pop-up, a few act at once. */
async function tool(i, key) {
  // A pop-up is opened from what is in memory, before anything is read; a tool without a pop-up answers Discord first
  // (instant() defers) and then works. Who may, and whether it fits now, is checked again from the database when the
  // pop-up comes back (submit()).
  const m = Q.peek(i.guildId);
  const t = control(i, { fast: true });
  if (t.error) return i.reply(eph(t.error, 'warning'));
  const { c } = t;
  const gm = m.gm || Q.GM_DEFAULTS;
  const def = TOOLS[key];
  if (!def) return i.reply(eph('Pick a tool from the list.', 'warning'));
  if (!def.when(c, gm)) return i.reply(eph(key === 'redo' ? gmflow().redoProblem(c, gm) || `“${def.label}” can’t be used right now.` : `“${def.label}” can’t be used right now.`, 'warning'));
  const everyoneNow = (opts = {}) => everyone(c, { ...opts, chars: m.chars });
  const party = everyoneNow();
  const needParty = () => (party.length ? null : i.reply(eph('Nobody is in the party yet.', 'warning')));
  const aiRuns = gm.gm === 'ai' && AI.ready(c.guild_id);
  switch (key) {
    case 'begin':
      if (!aiRuns) return instant(i, c, key);
      return needParty() || i.showModal(modal('begin', 'Begin the adventure', text('premise', 'What is this adventure about? (optional)', { long: true, max: 600, required: false, value: gm.premise, hint: 'The place, the hook… Empty: the AI makes a start from the title.' })));
    case 'ai': return i.showModal(modal('ai', 'The game master',
      pick('gm', 'Who tells the story', [{ label: 'The AI game master', value: 'ai', default: gm.gm === 'ai', description: AI.ready(c.guild_id) ? 'It answers by itself when a round closes.' : 'Not set up by the bot owner yet.' }, { label: 'A member: the host', value: 'human', default: gm.gm !== 'ai', description: 'You narrate each round, as before.' }]),
      pick('length', 'How long the AI’s replies are', Object.entries(Q.LENGTHS).map(([value, l]) => ({ label: `${l.name}: about ${l.words} words`, value, default: value === gm.length })))));
    case 'redo': return i.showModal(modal('redo', 'Redo the AI’s last reply', text('note', 'A note for the AI (optional)', { long: true, max: 300, required: false, hint: 'Like “less dark” or “the door should be locked”. Its changes are undone first.' })));
    case 'narrate': return i.showModal(modal('narrate', 'Game master', text('text', 'What happens', { long: true, max: Q.LIMITS.narration, min: 2, hint: c.state === 'running' && c.round_state !== 'open' ? 'Posted as “Game master”; the next round opens after it.' : 'Posted as “Game master”.' })));
    case 'ask': return needParty() || i.showModal(modal('ask', 'Ask for a check or a save',
      pick('what', 'Which one', CHECKS),
      text('dc', 'DC (the number to reach)', { max: 2, value: '12', hint: '5 very easy · 10 easy · 15 medium · 20 hard' }),
      pick('who', 'Who rolls', [{ label: 'Everyone', value: 'all', default: true }, ...party])));
    case 'map': return i.showModal(modal('map', 'Show a map',
      pick('map', 'Map', Object.entries(R.MAPS).map(([value, m]) => ({ label: m.name, value }))),
      text('name', 'The place’s name (optional)', { max: Q.LIMITS.place, required: false }),
      text('notes', 'Notes (optional)', { long: true, max: Q.LIMITS.notes, required: false, hint: 'What the party knows, the exits… Written in the map’s blank third.' })));
    case 'enemy_add': return i.showModal(modal('enemy_add', 'Add enemies',
      pick('key', 'Creature', Object.entries(R.MONSTERS).map(([value, m]) => ({ label: m.name, value, description: `Challenge ${m.cr} · AC ${m.ac} · ${m.hp} HP · ${m.attack.name} ${R.signed(m.attack.bonus)}, ${m.attack.dice}${m.attacks > 1 ? ` ×${m.attacks}` : ''}` }))),
      text('count', 'How many (1 to 8)', { max: 1, value: '1' })));
    case 'enemy_own': return i.showModal(modal('enemy_own', 'An enemy of your own',
      text('name', 'Name', { max: 40, min: 2 }),
      text('ac', 'Armor Class (5 to 25)', { max: 2, value: '13' }),
      text('hp', 'Hit Points (1 to 400)', { max: 3, value: '15' }),
      text('attack', 'Attack: bonus and damage', { max: 30, value: '+4 1d6+2', hint: 'Like “+4 1d6+2”: +4 to hit, 1d6+2 damage.' }),
      text('count', 'How many (1 to 8)', { max: 1, value: '1' })));
    case 'fight_target': return i.showModal(modal('fight_target', 'An enemy’s target this round',
      pick('enemy', 'Enemy', (c.combat?.enemies || []).filter((e) => e.hp > 0).map((e) => ({ label: cutText(e.name, 100), value: e.id }))),
      pick('who', 'Goes for', [{ label: 'Whoever it picks (random)', value: 'none', default: true }, ...party])));
    case 'hp': return i.showModal(modal('hp', 'Change Hit Points',
      pick('who', 'Who', everyoneNow({ enemies: true })),
      text('amount', 'How much', { max: 6, hint: '-5 is damage, +8 is healing, =12 sets it to 12.' })));
    case 'item': return needParty() || i.showModal(modal('item', 'Give or take an item',
      pick('who', 'Who', party),
      pick('how', 'Give or take', [{ label: 'Give', value: 'give', default: true }, { label: 'Take away', value: 'take' }]),
      text('item', 'What', { max: 60, hint: '“Potion of Healing” and “25 gp” have rules; anything else goes in the pack.' }),
      text('count', 'How many', { max: 2, value: '1', required: false })));
    case 'condition': return i.showModal(modal('condition', 'Set or clear a condition',
      pick('who', 'Who', everyoneNow({ enemies: true })),
      pick('key', 'Condition', Object.entries(R.EFFECTS).filter(([, e]) => e.gm).map(([value, e]) => ({ label: e.name, value, description: cutText(e.text, 100) }))),
      pick('how', 'Set or clear', [{ label: 'Set', value: 'on', default: true }, { label: 'Clear', value: 'off' }])));
    case 'restart': {
      const asks = require('./questchange').pending(m.chars || []);
      if (!asks.length) return i.reply(eph('No start-over request is waiting.', 'info'));
      return i.showModal(modal('restart', 'A start-over request',
        pick('who', 'Who asks', asks.slice(0, 25).map((ch, n) => ({ label: cutText(`${ch.name} (${ch.species} ${R.CLASSES[ch.class].name})`, 100), value: String(ch.id), default: n === 0 }))),
        pick('how', 'Your answer', [{ label: 'Yes: they may make a new character', value: 'yes', description: 'At the party’s level, with a new class and scores. Not during a fight.', default: true }, { label: 'No: they keep their character', value: 'no' }])));
    }
    case 'death': return i.showModal(modal('death', 'A character dies or returns',
      pick('who', 'Who', everyoneNow({ dead: true })),
      pick('how', 'What happens', [{ label: 'Dies', value: 'dies', description: 'Out of the campaign, as part of the story.' }, { label: 'Returns', value: 'returns', description: 'Back in the party with at least 1 Hit Point.' }])));
    case 'kick': return needParty() || i.showModal(modal('kick', 'Remove a player', pick('who', 'Whose character leaves', party)));
    case 'timer': return i.showModal(modal('timer', 'The round timer', text('timer', 'How long a round lasts at most', { max: 10, value: Q.timerText(c.timer_min).replace(' hours', 'h').replace(' hour', 'h').replace(' min', 'm').replace(' days', 'd').replace(' day', 'd').replace(/ /g, ''), hint: '5 minutes to 24 hours: 30m, 2h, 1d. Counts from the next round.' })));
    case 'summary': return i.showModal(modal('summary', 'The story so far', text('text', 'Summary', { long: true, max: Q.LIMITS.summary, value: c.summary, required: false, hint: 'Shown on the campaign’s card and in /quest story.' })));
    case 'facts': return i.showModal(modal('facts', 'Key facts', text('text', 'One per line', { long: true, max: 3900, value: Q.factsText(c.facts), required: false, hint: 'Start a line with person:, place:, quest: or item:, like “person: Marla, the innkeeper”.' })));
    case 'handover': return i.showModal(modal('handover', 'Hand the campaign over',
      new LabelBuilder().setLabel('The new host').setDescription('Someone with Manage Server or the host role.').setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('user').setRequired(true).setMaxValues(1))));
    case 'end': return i.showModal(modal('end', 'End the campaign',
      text('confirm', 'Type END to end it for good', { max: 3, min: 3 }),
      text('words', 'Last words (optional)', { long: true, max: 1000, required: false, hint: 'Posted with the final summary. The thread is locked and kept.' })));
    default: return instant(i, c, key);
  }
}

// ---------------------------------------------------------------- tools without a pop-up
async function instant(i, c0, key) {
  await P.first(i, 'auto'); // Discord is answered before any work
  const t = control(i);
  if (t.error) return i.reply(eph(t.error, 'warning'));
  const { c } = t;
  if (c.id !== c0.id || !TOOLS[key]?.when(c, Q.gmState(c.id))) return done(i, c, `⚠️ “${TOOLS[key]?.label || key}” can’t be used right now.`);
  const client = i.client;
  const thread = await P.threadOf(client, c);
  if (key === 'retry') return done(i, c, gmflow().retryNow(client, c));
  if (key === 'begin') {
    if (!Q.characters(c.id).length) return done(i, c, '⚠️ Nobody has joined yet: the adventure needs at least one character.');
    const next = Q.openRound(Q.patchCampaign(c.id, { state: 'running' }));
    await done(i, c, '✅ The adventure has begun: round 1 is open.');
    await P.post(thread, { embeds: [embed(P.GOLD).setDescription('🏁 **The adventure begins.**')] });
    await P.postRound(client, next);
    return P.refreshCard(client, next);
  }
  if (key === 'endround') {
    await i.deferUpdate?.().catch(() => {});
    await P.finishRound(client, c); // ended by the host: nobody is counted as having missed it
    return i.editReply(panelPayload(Q.getCampaign(c.id), `✅ Round ${c.round} is closed.`)).catch(() => {});
  }
  if (key === 'fight_begin') {
    await done(i, c, '✅ The fight begins.');
    if (c.round_state === 'open') await P.finishRound(client, c, { quiet: true }); // what the party was doing is gathered first
    const out = Q.beginFight(Q.getCampaign(c.id));
    if (out.error) return i.followUp(eph(out.error, 'warning'));
    await P.post(thread, { embeds: [embed(COLORS.danger).setTitle('⚔️ A fight begins').setDescription(`**Initiative:** ${out.lines.join(' · ')}`)] });
    const next = Q.openRound(out.campaign);
    const status = await P.statusPost(next);
    if (status) await P.post(thread, status);
    await P.postRound(client, next);
    return P.refreshCard(client, next);
  }
  if (key === 'fight_end') {
    const wasOpen = c.round_state === 'open' && c.mode === 'combat';
    const out = Q.endFight(c);
    if (wasOpen) Q.patchCampaign(c.id, { round_state: 'gm', round_ends_at: null });
    await done(i, c, '✅ The fight is over.');
    await P.post(thread, { embeds: [embed(COLORS.success).setDescription(`🕊️ **The fight is over.**${out.up.length ? ` ${out.up.map((n) => `**${n}**`).join(', ')} ${out.up.length === 1 ? 'gets' : 'get'} back up with 1 Hit Point.` : ''}`)] });
    return P.refreshCard(client, c);
  }
  if (key === 'rest_short' || key === 'rest_long') {
    const lines = key === 'rest_short' ? Q.shortRest(c) : Q.longRest(c);
    await done(i, c, `✅ The party takes a ${key === 'rest_short' ? 'short' : 'long'} rest.`);
    await P.postLines(thread, key === 'rest_short' ? '⛺ A short rest' : '🌙 A long rest', lines.length ? lines : ['Nobody is in the party.']);
    return P.refreshCard(client, c);
  }
  if (key === 'levelup') {
    const out = Q.levelUp(c);
    if (out.error) return done(i, c, `⚠️ ${out.error}`);
    await done(i, c, `✅ The party is level ${out.campaign.level}.`);
    await P.postLines(thread, `⭐ The party reaches level ${out.campaign.level}`, out.lines, P.GOLD);
    return P.refreshCard(client, c);
  }
  if (key === 'pause') {
    Q.pause(c);
    await done(i, c, '✅ Paused. The round timer stands still.');
    await P.post(thread, { embeds: [embed(COLORS.neutral).setDescription('⏸️ The campaign is paused.')] });
    return P.refreshCard(client, c);
  }
  if (key === 'resume') {
    const next = Q.resume(c);
    await done(i, c, '✅ Resumed.');
    await P.post(thread, { embeds: [embed(COLORS.success).setDescription(`▶️ The campaign goes on.${next.round_state === 'open' ? ` Round ${next.round} ends <t:${Math.floor(next.round_ends_at / 1000)}:R>.` : ''}`)] });
    await P.updateRound(client, next);
    await P.refreshCard(client, c);
    return gmflow().resumed(client, next); // the AI's waiting work goes on
  }
  if (key === 'pings') {
    const next = Q.patchCampaign(c.id, { pings: c.pings ? 0 : 1 });
    return done(i, c, `✅ Pings are **${next.pings ? 'on' : 'off'}** for this campaign.`);
  }
  return done(i, c, '⚠️ That tool is not there.');
}

// ---------------------------------------------------------------- pop-up answers
const field = (i, id) => { try { return String(i.fields.getTextInputValue(id) || '').trim(); } catch { return ''; } };
const chosen = (i, id) => { try { return i.fields.getStringSelectValues(id)?.[0] || null; } catch { return null; } };

async function submit(i, key) {
  const t = control(i);
  if (t.error) return i.reply(eph(t.error, 'warning'));
  const { c } = t;
  const client = i.client;
  const thread = await P.threadOf(client, c);
  const bad = (what, ...texts) => P.textProblem(i, what, ...texts);

  if (key === 'narrate') {
    const words = field(i, 'text').slice(0, Q.LIMITS.narration);
    const refusal = bad('narration', words);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    if (words.length < 2) return i.reply(eph('Write what happens.', 'warning'));
    Q.logLine(c.id, c.round, 'gm', words);
    await gmflow().stop(client, c); // the host tells this part himself: the AI's waiting work for it stops
    const opens = c.state === 'running' && c.round_state !== 'open';
    await done(i, c, opens ? `✅ Posted. Round ${c.round + 1} opens.` : '✅ Posted.');
    await P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(words)] });
    if (opens) { const next = Q.openRound(Q.getCampaign(c.id)); await P.postRound(client, next); await P.refreshCard(client, next); }
    return undefined;
  }
  // The AI game master's three pop-ups
  if (key === 'begin') {
    if (c.state !== 'lobby') return i.reply(eph('The adventure has begun already.', 'warning'));
    if (!Q.characters(c.id).length) return i.reply(eph('Nobody has joined yet: the adventure needs at least one character.', 'warning'));
    const premise = field(i, 'premise').slice(0, 600);
    const refusal = bad('premise', premise);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    Q.saveGm(c.id, { premise });
    const running = Q.patchCampaign(c.id, { state: 'running' });
    if (!gmflow().runs(running)) { // the box was taken away in the meantime: as with a member as game master
      const next = Q.openRound(running);
      await done(i, c, '✅ The adventure has begun: round 1 is open.');
      await P.post(thread, { embeds: [embed(P.GOLD).setDescription('🏁 **The adventure begins.**')] });
      await P.postRound(client, next);
      return P.refreshCard(client, next);
    }
    await done(i, c, '✅ The adventure begins: the game master is writing the opening. Round 1 opens after it.');
    await P.post(thread, { embeds: [embed(P.GOLD).setDescription('🏁 **The adventure begins.**')] });
    await gmflow().afterRound(client, running, { kind: 'open' });
    return P.refreshCard(client, running);
  }
  if (key === 'ai') {
    const said = await gmflow().setGm(client, c, { gm: chosen(i, 'gm'), length: chosen(i, 'length') });
    await done(i, c, said);
    return P.refreshCard(client, c);
  }
  if (key === 'redo') {
    const note = field(i, 'note').slice(0, 300);
    const refusal = bad('note', note);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    const problem = gmflow().redoProblem(c, Q.gmState(c.id));
    if (problem) return i.reply(eph(problem, 'warning'));
    await done(i, c, '✅ The game master thinks again. Its changes are undone; the new reply replaces the old one.');
    const out = await gmflow().redo(client, c, note);
    if (out.error) return i.followUp(eph(out.error, 'warning'));
    if (out.kept?.length) return i.followUp(eph(`${out.kept.map((n) => `**${n}**`).join(', ')} changed since that reply (a potion, a spell, your own hand): left as they are now.`, 'info'));
    return undefined;
  }
  if (key === 'ask') {
    const [kind, what] = String(chosen(i, 'what') || '').split(':');
    const who = chosen(i, 'who') || 'all';
    const whoCh = who === 'all' ? null : Q.target(c, who)?.ch;
    const out = Q.setAsk(c, kind === 'skill' ? { skill: what } : { save: what }, field(i, 'dc'), whoCh ? whoCh.id : 'all');
    if (out.error || !what) return i.reply(eph(out.error || 'Pick a check.', 'warning'));
    const label = kind === 'skill' ? `${R.SKILLS[what].name} check` : `${R.ABILITY_NAMES[what]} save`;
    await done(i, c, `✅ Asked for a ${label}.`);
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('quest:askroll').setLabel(`Roll ${kind === 'skill' ? R.SKILLS[what].name : `${R.ABILITY_NAMES[what]} save`}`).setStyle(ButtonStyle.Primary));
    const ids = whoCh ? [whoCh.user_id] : [];
    return P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(`🎲 ${whoCh ? `**${whoCh.name}**` : '**Everyone**'}: a **${label}**, DC ${out.campaign.ask.dc}. Press the button to roll (once each).`)], components: [row], ...(c.pings && ids.length ? { content: `<@${ids[0]}>`, allowedMentions: { parse: [], users: ids } } : {}) });
  }
  if (key === 'map') {
    const map = chosen(i, 'map');
    const name = P.cleanName(field(i, 'name'), Q.LIMITS.place);
    const notes = field(i, 'notes').slice(0, Q.LIMITS.notes);
    if (!R.MAPS[map]) return i.reply(eph('Pick a map.', 'warning'));
    const refusal = bad('name or notes', name, notes);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    await done(i, c, `✅ The map “${R.MAPS[map].name}” is posted.`);
    const jpg = await cards.mapCard(map, { name, notes }).catch(() => null);
    if (jpg) return P.post(thread, { files: [new AttachmentBuilder(jpg, { name: 'map.jpg', description: `A map: ${name || R.MAPS[map].name}${notes ? `. Notes: ${cutText(notes, 400)}` : ''}` })] });
    return P.post(thread, { embeds: [embed(P.GOLD).setTitle(`🗺️ ${name || R.MAPS[map].name}`).setDescription(notes || null)] });
  }
  if (key === 'enemy_add' || key === 'enemy_own') {
    let spec;
    if (key === 'enemy_add') spec = { key: chosen(i, 'key') };
    else {
      const name = P.cleanName(field(i, 'name'), 40);
      const refusal = bad('name', name);
      if (refusal) return i.reply(eph(refusal, 'warning'));
      const m = /^\s*([+\-−]?\s*\d+)\s+(.+)$/.exec(field(i, 'attack').slice(0, 80));
      if (!m) return i.reply(eph('Attack: a bonus and the damage dice, like “+4 1d6+2”.', 'warning'));
      spec = { name, ac: field(i, 'ac'), hp: field(i, 'hp'), bonus: m[1].replace(/\s/g, '').replace('−', '-'), dice: m[2] };
    }
    const out = Q.addEnemies(c, spec, field(i, 'count') || 1);
    if (out.error) return i.reply(eph(out.error, 'warning'));
    const started = out.combat.started;
    await done(i, c, `✅ Added ${out.enemies.map((e) => e.name).join(', ')}.${started ? '' : ' When all are in: Game master tools → **Fight: begin**.'}`);
    if (started) await P.post(thread, { embeds: [embed(COLORS.danger).setDescription(`⚔️ ${out.enemies.map((e) => `**${e.name}**`).join(', ')} ${out.enemies.length === 1 ? 'joins' : 'join'} the fight.`)] });
    return undefined;
  }
  if (key === 'fight_target') {
    const who = chosen(i, 'who');
    const ch = who && who !== 'none' ? Q.target(c, who)?.ch : null;
    const out = Q.setEnemyTarget(c, chosen(i, 'enemy'), ch ? ch.id : null);
    if (out.error) return i.reply(eph(out.error, 'warning'));
    return done(i, c, `✅ ${out.enemy.name} goes for ${ch ? `**${ch.name}**` : 'whoever it picks'} this round.`);
  }
  if (key === 'hp') {
    const out = Q.changeHp(c, chosen(i, 'who'), field(i, 'amount'));
    if (out.error) return i.reply(eph(out.error, 'warning'));
    await done(i, c, `✅ ${out.line}`);
    await P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(`❤️ ${out.line}`)] });
    await P.refreshCard(client, c);
    return P.afterAct(client, c);
  }
  if (key === 'item') {
    const ch = Q.target(c, chosen(i, 'who'))?.ch;
    const item = P.cleanName(field(i, 'item'), 60);
    const refusal = bad('item', item);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    if (!ch) return i.reply(eph('Pick a character.', 'warning'));
    const out = Q.changeItem(ch, chosen(i, 'how') !== 'take', item, field(i, 'count') || 1);
    if (out.error) return i.reply(eph(out.error, 'warning'));
    await done(i, c, `✅ ${out.line}`);
    return P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(`🎒 ${out.line}`)] });
  }
  if (key === 'condition') {
    const out = Q.setCondition(c, chosen(i, 'who'), chosen(i, 'key'), chosen(i, 'how') !== 'off');
    if (out.error) return i.reply(eph(out.error, 'warning'));
    await done(i, c, `✅ ${out.line}`);
    return P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(`🌀 ${out.line}`)] });
  }
  if (key === 'restart') { // the answer to a player's start-over request
    const out = require('./questchange').answer(c, chosen(i, 'who'), chosen(i, 'how') === 'yes');
    if (out.error) return i.reply(eph(out.error, 'warning'));
    await done(i, c, chosen(i, 'how') === 'yes' ? `✅ ${out.ch.name} may start over.` : `✅ ${out.ch.name} keeps their character.`);
    return P.post(thread, { embeds: [embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(out.line)] });
  }
  if (key === 'death') {
    const ch = Q.target(c, chosen(i, 'who'))?.ch;
    if (!ch) return i.reply(eph('Pick a character.', 'warning'));
    const dies = chosen(i, 'how') === 'dies';
    if (dies === (ch.state === 'dead')) return i.reply(eph(`${ch.name} is ${dies ? 'already dead' : 'alive'}.`, 'warning'));
    if (!dies && Q.characters(c.id).length >= R.MAX_PLAYERS) return i.reply(eph(`The party is full (${R.MAX_PLAYERS}).`, 'warning'));
    Q.setDead(c, ch, dies);
    await done(i, c, `✅ ${ch.name} ${dies ? 'has died' : 'is back'}.`);
    await P.post(thread, { embeds: [embed(dies ? COLORS.neutral : COLORS.success).setAuthor({ name: 'Game master' }).setDescription(dies ? `🕯️ **${ch.name}** has died.` : `✨ **${ch.name}** returns to the party.`)] });
    await P.refreshCard(client, c);
    return P.afterAct(client, c);
  }
  if (key === 'kick') {
    const ch = Q.target(c, chosen(i, 'who'))?.ch;
    const gone = ch ? Q.leave(c, ch.user_id) : null;
    if (!gone) return i.reply(eph('Pick a character that is in the party.', 'warning'));
    await done(i, c, `✅ ${gone.name} is out of the party.`);
    await P.post(thread, { embeds: [embed(COLORS.neutral).setDescription(`👋 **${gone.name}** has left the party.`)] });
    await P.refreshCard(client, c);
    return P.afterAct(client, c);
  }
  if (key === 'timer') {
    const min = Q.parseTimer(field(i, 'timer'));
    if (!min) return i.reply(eph('A time from 5 minutes to 24 hours, like `30m`, `2h` or `1d`.', 'warning'));
    Q.patchCampaign(c.id, { timer_min: min });
    await done(i, c, `✅ Rounds last ${Q.timerText(min)} at most, from the next round on.`);
    return P.refreshCard(client, c);
  }
  if (key === 'summary') {
    const words = field(i, 'text').slice(0, Q.LIMITS.summary);
    const refusal = bad('summary', words);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    Q.patchCampaign(c.id, { summary: words });
    await done(i, c, '✅ The summary is saved.');
    return P.refreshCard(client, c);
  }
  if (key === 'facts') {
    const words = field(i, 'text');
    const refusal = bad('key fact', words);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    const facts = Q.parseFacts(words);
    Q.patchCampaign(c.id, { facts });
    return done(i, c, `✅ ${facts.length} key fact${facts.length === 1 ? '' : 's'} saved.`);
  }
  if (key === 'handover') {
    let user = null;
    try { user = i.fields.getSelectedUsers('user')?.first?.() || null; } catch { user = null; }
    const member = user ? await i.guild.members.fetch(user.id).catch(() => null) : null;
    if (!user || !member || user.bot) return i.reply(eph('Pick a member of this server (not a bot).', 'warning'));
    if (!P.mayHost(member, i.guildId)) return i.reply(eph(`${user.username} may not host here: that needs Manage Server${Q.settings(i.guildId).hostRole ? ' or the host role' : ''}.`, 'warning'));
    Q.patchCampaign(c.id, { host_id: user.id });
    await i.reply(eph(`✅ <@${user.id}> is the host of **${c.title}** now.`, 'success'));
    await thread?.members?.add?.(user.id).catch(() => {});
    await P.post(thread, { embeds: [embed(P.GOLD).setDescription(`🎭 <@${user.id}> is the game master now.`)] });
    return P.refreshCard(client, c);
  }
  if (key === 'end') {
    if (field(i, 'confirm').toUpperCase() !== 'END') return i.reply(eph('Nothing was ended: type END in the first box to confirm.', 'warning'));
    const words = field(i, 'words').slice(0, 1000);
    const refusal = bad('last words', words);
    if (refusal) return i.reply(eph(refusal, 'warning'));
    const party = Q.characters(c.id, { all: true });
    await gmflow().stop(client, c); // nothing of the AI waits for an ended campaign
    const ended = Q.endCampaign(c);
    await i.reply(eph(`✅ **${c.title}** has ended. Its thread is locked and kept.`, 'success'));
    const e = embed(P.GOLD).setTitle(`📖 The story of ${c.title}`).setDescription(cutText(c.summary || 'No summary was written.', 2000))
      .addFields({ name: `The party (level ${c.level}, ${c.round} round${c.round === 1 ? '' : 's'})`, value: cutText(party.map((ch) => `• **${ch.name}**, ${ch.species} ${R.CLASSES[ch.class].name}${ch.state === 'dead' ? ' (died)' : ch.state === 'left' ? ' (left)' : ''}`).join('\n') || 'Nobody.', 1024) });
    if (c.facts.length) e.addFields({ name: 'Key facts', value: cutText(c.facts.map((f) => `• ${f.kind}: ${f.text}`).join('\n'), 1024) });
    if (words) e.addFields({ name: 'The game master’s last words', value: words });
    await P.post(thread, { embeds: [e] });
    await P.refreshCard(client, ended);
    if (thread) {
      try { await thread.setLocked(true, 'Questboard: the campaign has ended'); } catch (err) { reportError('questboard › lock', err, i.guild); }
      await thread.setArchived?.(true, 'Questboard: the campaign has ended').catch(() => {});
    }
    return undefined;
  }
  return i.reply(eph('That tool is not there.', 'warning'));
}

module.exports = { needsTag, campaignTag, start, panel, tool, submit, instant, panelPayload, control, TOOLS, NEEDS };
