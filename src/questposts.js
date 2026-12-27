'use strict';
/**
 * Questboard: what the bot posts in a campaign's thread, and the helpers the players' and the host's sides share. The
 * game itself is src/questboard.js; this file only turns its results into Discord messages.
 *
 * Safety: every post goes out with allowedMentions none; the one exception is the bot's own line that mentions the
 * players who still have to act or the host (with a switch per campaign), and that line never holds typed text. Every
 * text a member types is checked by textProblem() (the server's blocked words, the link guards, the words the bot never
 * repeats) before it is kept or posted.
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { embed, COLORS, cutText } = require('./util');
const { reportError } = require('./errors');
const Q = require('./questboard');
const R = require('./questrules');
const cards = require('./questcards');

const NOPING = { parse: [] };
const GOLD = 0xc9a227;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
const colorOf = (cls) => parseInt(R.CLASSES[cls].color.slice(1), 16);

/** A name the bot writes in bold in its own lines: no markdown, no mention signs, one line. */
const cleanName = (text, max) => String(text ?? '').replace(/[*_~`|>#[\]()<>@\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The private refusal for typed text with a blocked word, a blocked link or a word the bot never repeats; null when fine. */
function textProblem(i, what, ...texts) {
  const automod = require('./modules/automod');
  // each text on its own: some of the words the bot never repeats only count as the whole text (a name that is just that word)
  for (const text of texts) {
    const problem = text ? automod.textProblem(i.guildId, i.channel, text) : null;
    if (problem) return automod.textRefusal(what, problem);
  }
  return null;
}

/** May this member start a campaign here? Manage Server, the host role of the server's settings, or the bot owner. */
function mayHost(member, guildId, perms = null) {
  if (!member) return false;
  if (require('./guard').isOwner(member.id || member.user?.id)) return true;
  // perms: the permissions Discord sent with the interaction (interaction.memberPermissions), when there is one
  if ((perms || member.permissions)?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  const role = Q.peek(guildId).settings.hostRole; // from memory (a first answer never reads the database)
  return Boolean(role && member.roles?.cache?.has(role));
}
/** The host's controls: the campaign's host and the bot owner; a campaign whose host is gone, anyone who may host. */
function canControl(i, campaign) {
  if (require('./guard').isOwner(i.user.id) || campaign.host_id === i.user.id) return true;
  return campaign.host_id === '0' && mayHost(i.member, i.guildId, i.memberPermissions);
}

// ---------------------------------------------------------------- answer first, then work
/**
 * Answer in time. Every /quest command and button that does real work answers Discord FIRST with a deferral (“working
 * on it…”), before anything is read from the database or fetched, and then works; the handler's later reply() and
 * update() calls edit that first answer. Pop-ups can't follow a deferral, so they are opened from what is in memory
 * (Q.peek()) before anything else happens. mode: 'reply' (a private answer), 'public' (an answer everyone sees; a
 * private refusal replaces it), 'update' (the private message the button sits on is redrawn), 'auto' ('update' when the
 * press or the pop-up came from a private message, else 'reply').
 */
async function first(i, mode) {
  if (i.deferred || i.replied || i.questFirst) return;
  const fromPrivate = Boolean(i.message?.flags?.has?.(MessageFlags.Ephemeral)) && Boolean(i.isMessageComponent?.() || i.isFromMessage?.());
  const how = mode === 'auto' ? (fromPrivate ? 'update' : 'reply') : mode === 'update' && !fromPrivate ? 'reply' : mode;
  i.questFirst = how;
  if (how === 'update') await i.deferUpdate(); else await i.deferReply(how === 'public' ? {} : { flags: MessageFlags.Ephemeral });
  const edit = i.editReply.bind(i);
  const follow = i.followUp.bind(i);
  const isPrivate = (p) => Boolean(p && typeof p === 'object' && (Number(p.flags) & MessageFlags.Ephemeral));
  // An edit can't change who sees a message, so that flag goes; “this is the new layout” (Components V2) must stay:
  // without it Discord refuses the whole answer (/quest dive for a member on Message style New)
  const bare = (p) => { if (!p || typeof p !== 'object') return p; const { flags, ...rest } = p; const keep = Number(flags) & MessageFlags.IsComponentsV2; return keep ? { ...rest, flags: keep } : rest; };
  let used = false;
  i.deferReply = async () => undefined;
  i.deferUpdate = async () => undefined;
  i.update = (p) => { used = true; return edit(bare(p)); };
  if (how === 'update') i.reply = (p) => follow(isPrivate(p) ? p : { ...p, flags: MessageFlags.Ephemeral });
  else {
    i.reply = (p) => {
      if (used) return follow(p);
      used = true;
      // a private refusal of a command whose answer is public: the public “thinking…” goes, the refusal is private
      // The line goes FIRST. A follow-up sent straight after a deferral works as an edit of the deferred message and
      // keeps its visibility (Discord's documentation, Create Followup Message): sent the other way round, the private
      // refusal became the public line's text and was then deleted with it.
      if (how === 'public' && isPrivate(p)) return i.deleteReply().catch(() => {}).then(() => follow(p));
      return edit(bare(p));
    };
  }
}

async function threadOf(client, campaign) {
  if (!campaign?.thread_id) return null;
  return client.channels.cache.get(campaign.thread_id) || (await client.channels.fetch(campaign.thread_id).catch(() => null));
}
/** Posts in the campaign's thread; a failed post is reported once and never stops the game. */
async function post(thread, payload) {
  if (!thread) return null;
  try { return await thread.send({ allowedMentions: NOPING, ...payload }); } catch (err) { reportError('questboard › post', err, thread.guild); return null; }
}

const STATE_TEXT = { lobby: '🟡 Gathering the party', running: '🟢 Running', paused: '⏸️ Paused', ended: '🏁 Ended' };

/** The pinned campaign card: the thread's first message. */
function cardPayload(campaign) {
  const party = Q.characters(campaign.id);
  const lines = party.map((ch) => `• **${ch.name}**, ${ch.species} ${R.CLASSES[ch.class].name} ${ch.level}${ch.hp <= 0 ? ' (down)' : ''}${ch.away ? ' (away)' : ''} · <@${ch.user_id}>`);
  const e = embed(GOLD)
    .setTitle(`📜 ${campaign.title}`)
    .setDescription(campaign.state === 'ended' ? 'This campaign has ended. The thread is locked and kept.' : campaign.state === 'lobby'
      ? 'A Questboard adventure. Press **Join the party** to make a character; the host begins when the party is ready.'
      : 'A Questboard adventure, played in rounds: everyone says what their character does, then the game master tells what happens.')
    .addFields(
      { name: 'Game master', value: `${Q.gmState(campaign.id).gm === 'ai' && require('./questai').ready(campaign.guild_id) ? 'the AI · host ' : ''}${campaign.host_id === '0' ? 'a former member' : `<@${campaign.host_id}>`}`, inline: true },
      { name: 'State', value: `${STATE_TEXT[campaign.state]}${campaign.state === 'running' ? ` · round ${campaign.round}${campaign.mode === 'combat' ? ' · ⚔️ a fight' : ''}` : ''}`, inline: true },
      { name: 'Round timer', value: Q.timerText(campaign.timer_min), inline: true },
      { name: 'Content', value: `${R.CONTENT[campaign.content].name}: ${R.CONTENT[campaign.content].line}`, inline: false },
      { name: `The party (${party.length}/${R.MAX_PLAYERS}) · level ${campaign.level}`, value: cutText(lines.join('\n') || 'Nobody yet.', 1024), inline: false },
    );
  if (campaign.summary) e.addFields({ name: 'The story so far', value: cutText(campaign.summary, 1024), inline: false });
  const ended = campaign.state === 'ended';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:join').setLabel('Join the party').setStyle(ButtonStyle.Success).setDisabled(ended || party.length >= R.MAX_PLAYERS),
    new ButtonBuilder().setCustomId('quest:sheet').setLabel('My sheet').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('quest:story').setLabel('The story').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('quest:rules').setLabel('How to play').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('quest:leave').setLabel('Leave').setStyle(ButtonStyle.Secondary).setDisabled(ended),
  );
  return { embeds: [e], components: [row], allowedMentions: NOPING };
}
async function refreshCard(client, campaign) {
  const c = Q.getCampaign(campaign.id);
  if (!c?.card_id) return;
  const thread = await threadOf(client, c);
  if (!thread) return;
  try { await thread.messages.edit(c.card_id, cardPayload(c)); } catch { /* the card was deleted: the game goes on without it */ }
}

/**
 * Lines of text as embeds: at most 3,900 characters each, at most three (the rest is cut with a note). Discord allows
 * 6,000 characters of embeds in one message, so postLines() sends each embed as a message of its own.
 */
function linesEmbeds(title, lines, color = COLORS.primary) {
  const chunks = [];
  let cur = '';
  for (const line of lines) {
    const l = cutText(String(line), 1500);
    if (cur.length + l.length + 1 > 3900) { chunks.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + l;
  }
  if (cur) chunks.push(cur);
  const shown = chunks.slice(0, 3);
  if (chunks.length > 3) shown[2] = `${cutText(shown[2], 3800)}\n… (the rest was too long to show)`;
  return shown.map((text, k) => { const e = embed(color).setDescription(text); if (k === 0 && title) e.setTitle(cutText(title, 250)); return e; });
}

/** Posts lines of text in the thread: one message per 3,900 characters (usually one). Returns the first message. */
async function postLines(thread, title, lines, color) {
  let first = null;
  for (const e of linesEmbeds(title, lines, color)) { const msg = await post(thread, { embeds: [e] }); first = first || msg; }
  return first;
}

// ---------------------------------------------------------------- the round's post
function roundPayload(campaign) {
  const acts = Q.actionsOf(campaign.id, campaign.round);
  const party = Q.characters(campaign.id);
  const fight = campaign.mode === 'combat';
  const marks = party.map((ch) => {
    if (fight && ch.hp <= 0) return `💥 ${ch.name} (down)`;
    if (Q.acted(acts.get(ch.user_id))) return `✅ ${ch.name}`;
    return ch.away ? `💤 ${ch.name} (away)` : `⏳ ${ch.name}`;
  });
  const waiting = Q.waitingFor(campaign);
  const e = embed(fight ? COLORS.danger : COLORS.primary)
    .setTitle(`${fight ? '⚔️' : '🧭'} Round ${campaign.round}${fight ? ' · the fight' : ''}`)
    .setDescription(`${fight ? 'Pick your action: Attack, Spell or feature, Potion, or Other. Everything is rolled in Initiative order when the round ends.' : 'Say what your character does.'}\nThe round ends <t:${Math.floor(campaign.round_ends_at / 1000)}:R>, or as soon as everyone has acted.\n\n${marks.join(' · ') || 'Nobody is in the party.'}\n\n${waiting.length ? `Waiting for **${waiting.length}** player${waiting.length === 1 ? '' : 's'}.` : 'Everyone has acted.'}`);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:act').setLabel('Act').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('quest:sheet').setLabel('My sheet').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [e], components: [row] };
}
/** Posts the open round's message; with pings on, the bot's own line mentions the players who still have to act. */
async function postRound(client, campaign) {
  const c = Q.getCampaign(campaign.id);
  const thread = await threadOf(client, c);
  if (!thread) return null;
  const ids = c.pings ? Q.waitingFor(c).map((ch) => ch.user_id) : [];
  const msg = await post(thread, { ...roundPayload(c), ...(ids.length ? { content: `⏳ ${ids.map((id) => `<@${id}>`).join(' ')} round ${c.round}: your turn.`, allowedMentions: { parse: [], users: ids } } : {}) });
  if (msg) Q.patchCampaign(c.id, { round_msg: msg.id });
  return msg;
}
async function updateRound(client, campaign) {
  const c = Q.getCampaign(campaign.id);
  if (!c?.round_msg || c.round_state !== 'open') return;
  const thread = await threadOf(client, c);
  if (!thread) return;
  try { await thread.messages.edit(c.round_msg, { ...roundPayload(c), allowedMentions: NOPING }); } catch { /* deleted: nothing to update */ }
}
async function retireRound(thread, campaign) {
  if (!campaign.round_msg) return;
  try {
    await thread.messages.edit(campaign.round_msg, { content: null, embeds: [embed(COLORS.neutral).setDescription(`Round ${campaign.round} is closed.`)], components: [], allowedMentions: NOPING });
  } catch { /* deleted */ }
}

/** The fight's status card as a file, or (without the canvas library) the same as lines of text. */
async function statusPost(campaign) {
  const c = Q.getCampaign(campaign.id);
  if (!c?.combat) return null;
  const rows = [];
  for (const o of c.combat.order) {
    if (o.kind === 'pc') {
      const ch = Q.characterById(o.id);
      if (!ch || ch.state !== 'active') continue;
      const s = Q.sheet(ch);
      rows.push({ kind: 'pc', name: ch.name, color: s.color, hp: s.hp, max: s.maxHp, init: o.init, down: s.down, away: Boolean(ch.away), notes: ch.data.effects.map((e) => R.EFFECTS[e.key]?.name).filter(Boolean) });
    } else {
      for (const e of c.combat.enemies.filter((x) => x.base === o.base)) rows.push({ kind: 'enemy', name: e.name, hp: e.hp, max: e.max, init: o.init, down: e.hp <= 0, notes: [...new Set(e.effects.map((x) => R.EFFECTS[x.key]?.name))].filter(Boolean) });
    }
  }
  const title = `Round ${c.round} · ${c.title}`;
  const png = await cards.statusCard({ title, rows }).catch(() => null);
  if (png) return { files: [new AttachmentBuilder(png, { name: 'fight.png', description: `The fight, round ${c.round}: Initiative order, Hit Points and conditions` })] };
  return { embeds: [embed(COLORS.danger).setTitle(cutText(title, 250)).setDescription(cutText(rows.map((r) => `${r.kind === 'pc' ? '🔵' : '◆'} **${r.name}** ${r.down ? 'down' : `${r.hp}/${r.max}`}${r.notes.length ? ` (${r.notes.join(', ')})` : ''}`).join('\n'), 3900))] };
}

/** The bot's own line for the host when a round is ready (pings on: a real mention). */
function hostLine(campaign, text) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('quest:narrate').setLabel('Narrate').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('quest:hostpanel').setLabel('Game master tools').setStyle(ButtonStyle.Secondary),
  );
  const known = campaign.host_id !== '0';
  return { content: `🎭 ${known ? `<@${campaign.host_id}>` : 'Game master'}: ${text}`, components: [row], allowedMentions: campaign.pings && known ? { parse: [], users: [campaign.host_id] } : NOPING };
}

const gmflow = () => require('./questgmflow'); // the AI game master (required late: it requires this file)
const closing = new Set(); // campaigns whose round is being closed right now (the timer and the last action can meet)
/**
 * Closes the open round and posts what happened. Exploring: the party's actions in one post for the game master.
 * A fight: the rolls, the status card, and the next round (or the end of the fight). opts.quiet: no line for the host
 * (the host is doing something right now, like starting a fight). opts.timeUp: the round's time ran out, so who did
 * not act has missed it (a round the host ends early, or one cut short by a fight, is nobody's miss).
 */
async function finishRound(client, campaign, { r, quiet = false, timeUp = false } = {}) {
  if (closing.has(campaign.id)) return null;
  closing.add(campaign.id);
  try {
    const before = Q.getCampaign(campaign.id);
    if (!before || before.round_state !== 'open') return null;
    const out = Q.closeRound(before, { ...(r ? { r } : {}), timeUp });
    if (!out) return null;
    const thread = await threadOf(client, out.campaign);
    if (!thread) return out;
    await retireRound(thread, before);
    const awayLines = out.awayNow.map((ch) => `💤 **${ch.name}** has missed ${Q.MISSED_AWAY} rounds and is marked away until their player acts again.`);
    if (out.mode === 'explore') {
      await postLines(thread, `📜 Round ${before.round}: what the party does`, [...out.lines, ...awayLines]);
      // With the AI as game master the round is answered by it (in the background); else the host is asked
      if (!quiet && gmflow().runs(out.campaign)) await gmflow().afterRound(client, out.campaign, { kind: 'round' });
      else if (!quiet) await post(thread, hostLine(out.campaign, `round ${before.round} is ready for you. Tell the party what happens.`));
    } else {
      await postLines(thread, `⚔️ Round ${before.round}: the fight`, [...out.lines, ...awayLines], COLORS.danger);
      if (out.won) {
        await post(thread, { embeds: [embed(COLORS.success).setDescription(`🏆 **The fight is over.**${out.up.length ? ` ${out.up.map((n) => `**${n}**`).join(', ')} ${out.up.length === 1 ? 'gets' : 'get'} back up with 1 Hit Point.` : ''}`)] });
        if (!quiet && gmflow().runs(out.campaign)) await gmflow().afterRound(client, out.campaign, { kind: 'won', lines: out.lines });
        else if (!quiet) await post(thread, hostLine(out.campaign, 'the fight is won. Tell the party what they find.'));
      } else if (out.partyDown) {
        const status = await statusPost(out.campaign);
        if (status) await post(thread, status);
        if (!quiet && gmflow().runs(out.campaign)) await gmflow().afterRound(client, out.campaign, { kind: 'partydown' });
        else if (!quiet) await post(thread, hostLine(out.campaign, 'the whole party is down. Tell them what happens next (Game master tools → End the fight lets everyone get up with 1 Hit Point).'));
      } else {
        const status = await statusPost(out.campaign);
        if (status) await post(thread, status);
        // What players tried with “Other” is read before the next round opens (their rows go then), for the AI's colour
        const others = gmflow().runs(out.campaign) ? [...Q.actionsOf(before.id, before.round)].filter(([, a]) => a?.main?.k === 'other').map(([user, a]) => ({ name: Q.characterFor(before.id, user)?.name || 'Someone', text: String(a.main.text) })) : [];
        const next = Q.openRound(out.campaign);
        await postRound(client, next);
        gmflow().colour(client, next, before.round, out.lines, others); // two or three sentences, not waited for
      }
    }
    await refreshCard(client, out.campaign);
    return out;
  } finally {
    closing.delete(campaign.id);
  }
}

/** After a player's action: the round's post shows who has acted; when nobody is waited for, the round ends at once. */
async function afterAct(client, campaign) {
  const c = Q.getCampaign(campaign.id);
  if (!c || c.round_state !== 'open') return;
  if (Q.waitingFor(c).length === 0) await finishRound(client, c);
  else await updateRound(client, c);
}

// ---------------------------------------------------------------- the character sheet
const slotLine = (s) => s.slots.map((x) => `level ${x.level}: ${x.left}/${x.max}`).join(' · ');
/** The sheet as a message: the card (a picture) and the rest in words. opts.owner: the player's own view (buttons). */
async function sheetPayload(ch, { owner = false, shared = false } = {}) {
  const s = Q.sheet(ch);
  const view = { name: ch.name, species: ch.species, cls: ch.class, level: ch.level, hp: s.hp, maxHp: s.maxHp, ac: s.ac, pb: s.pb, scores: s.scores, mods: s.mods, down: s.down, away: Boolean(ch.away), effects: ch.data.effects.map((e) => R.EFFECTS[e.key]?.name).filter(Boolean) };
  const jpg = await cards.characterCard(view).catch(() => null);
  const e = embed(colorOf(ch.class)).setTitle(`${ch.name} · ${ch.species} ${s.className} ${ch.level}`);
  const head = [`Played by <@${ch.user_id}>${ch.state === 'left' ? ' (left the party)' : ch.state === 'dead' ? ' (dead)' : ''}`];
  if (!jpg) head.push(`**Hit Points** ${s.hp}/${s.maxHp} · **Armor Class** ${s.ac} · **Proficiency** ${R.signed(s.pb)}`, R.ABILITIES.map((a) => `${R.ABILITY_SHORT[a]} ${s.scores[a]} (${R.signed(s.mods[a])})`).join(' · '));
  e.setDescription(head.join('\n'));
  e.addFields({ name: 'Saving throws', value: R.ABILITIES.map((a) => `${R.ABILITY_SHORT[a]} ${R.signed(s.saves[a])}${R.CLASSES[ch.class].saves.includes(a) ? ' ●' : ''}`).join(' · ') });
  const skills = Object.keys(R.SKILLS).filter((k) => s.skillSets.prof.has(k) || s.skillSets.expert.has(k)).map((k) => `${R.SKILLS[k].name} ${R.signed(s.skills[k])}${s.skillSets.expert.has(k) ? ' ●●' : ''}`);
  e.addFields({ name: 'Skills (trained)', value: skills.join(' · ') || 'none' });
  e.addFields({ name: `Attacks${s.attacksPerAction > 1 ? ` (${s.attacksPerAction} per Attack action)` : ''}`, value: s.attacks.map((w) => `**${w.name}** ${R.signed(w.bonus)} to hit, ${w.dice}${w.mod ? ` ${R.signed(w.mod)}` : ''} damage`).join('\n') });
  if (s.casting) {
    const byLevel = (lvl) => s.spells.filter((k) => R.SPELLS[k].level === lvl).map((k) => R.SPELLS[k].name).join(', ');
    const parts = [`Save DC ${s.casting.dc} · spell attack ${R.signed(s.casting.attack)} · slots: ${slotLine(s) || 'none'}`];
    if (byLevel(0)) parts.push(`**Cantrips:** ${byLevel(0)}`);
    for (const lvl of [1, 2, 3]) if (byLevel(lvl)) parts.push(`**Level ${lvl}:** ${byLevel(lvl)}`);
    e.addFields({ name: 'Spells', value: cutText(parts.join('\n'), 1024) });
  }
  const uses = (key) => (s.uses[key] ? ` (${s.uses[key].left}/${s.uses[key].max} left)` : '');
  const USES_OF = { second_wind: 'second_wind', action_surge: 'action_surge', divine_spark: 'channel_divinity', bardic_inspiration: 'bardic_inspiration', favored_enemy: 'favored_enemy', arcane_recovery: 'arcane_recovery' };
  e.addFields({ name: 'Features', value: cutText(s.features.map((f) => `**${f.name}**${USES_OF[f.key] ? uses(USES_OF[f.key]) : ''}`).join(' · '), 1024) });
  e.addFields({ name: 'Pack', value: cutText([`Potions of Healing: ${s.potions}`, `${s.gold} gp`, ...s.pack].join(' · '), 1024) });
  if (ch.backstory) e.addFields({ name: 'Backstory', value: cutText(ch.backstory, 1024) });
  e.setFooter({ text: R.CREDIT_SHORT });
  if (jpg) e.setImage('attachment://character.jpg');
  const payload = { embeds: [e], allowedMentions: NOPING, files: jpg ? [new AttachmentBuilder(jpg, { name: 'character.jpg', description: `${ch.name}, ${ch.species} ${s.className}, level ${ch.level}: ${s.hp} of ${s.maxHp} Hit Points, Armor Class ${s.ac}` })] : [] };
  if (owner && !shared) {
    payload.components = [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('quest:share').setLabel('Share').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('quest:use').setLabel('Use a spell, feature or potion').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('quest:backstory').setLabel('Edit backstory').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('quest:change').setLabel('Change character').setStyle(ButtonStyle.Secondary), // name, species, backstory, or start over (src/questchange.js)
      ...(require('./questai').ready(ch.guild_id) ? [new ButtonBuilder().setCustomId('quest:draft').setLabel('Draft a backstory').setStyle(ButtonStyle.Secondary)] : []), // the AI drafts one (the player decides)
    )];
  }
  return payload;
}

module.exports = {
  NOPING, GOLD, eph, colorOf, cleanName, textProblem, mayHost, canControl, first, threadOf, post, postLines, cardPayload, refreshCard, linesEmbeds,
  roundPayload, postRound, updateRound, statusPost, hostLine, finishRound, afterAct, sheetPayload, STATE_TEXT,
};
