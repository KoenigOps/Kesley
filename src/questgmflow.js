'use strict';
/**
 * Questboard: the AI game master in the thread. What is posted and when; the thinking is src/questgm.js, the connection
 * src/questai.js.
 *
 * A round with the AI:
 *   the round closes → the bot posts “the game master is thinking…” → the AI names the checks it wants (a tiny
 *   answer) → the bot rolls them and posts the rolls → the AI writes what happens → its text is checked (the
 *   campaign's content level, the server's blocked words and link guards, the words the bot never repeats) → the
 *   thinking post becomes the story, the valid changes are applied and posted, and the next round opens.
 *
 * Nothing here holds an interaction open: the work runs in the background and edits the thinking post. The job is kept
 * in the database (bot_state), so a restart of the bot picks it up within half a minute.
 *
 * When the box is away (off, the tunnel down, too slow): the round waits, the post says so, the bot tries again after
 * 1, 3 and then every 5 minutes, and the host can narrate himself (with the tools of a human game master) or press Try
 * again. A reply that is refused is asked again once; refused twice, the host is asked.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
const { embed, COLORS, cutText } = require('./util');
const { reportError } = require('./errors');
const Q = require('./questboard');
const R = require('./questrules');
const P = require('./questposts');
const G = require('./questgm');
const AI = require('./questai');
const cards = require('./questcards');

const RETRY_MS = [60e3, 180e3, 300e3]; // after the first, the second and every later failure
const MAX_DRAFTS = 3;
const internal = { dice: null, speedUp: 1, background: new Set() };
const working = new Set(); // campaigns whose job is being worked on right now
const drafts = perServer(new Map()); // `${guild}:${member}` → { text, charId, at }: a finished backstory draft, for Use it and Edit first

const keyOf = (id) => `c${id}`;
const rOpt = () => (internal.dice ? { r: internal.dice } : {});
const gmEmbed = (text, footer = null) => { const e = embed(P.GOLD).setAuthor({ name: 'Game master' }).setDescription(text); if (footer) e.setFooter({ text: footer }); return e; };
const row = (...buttons) => new ActionRowBuilder().addComponents(...buttons);
const btn = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const HOST_ROW = () => row(btn('quest:narrate', 'Narrate', ButtonStyle.Primary), btn('quest:airetry', 'Try again'), btn('quest:hostpanel', 'Game master tools'));
const REDO_ROW = () => row(btn('quest:tool:redo', 'Redo'));

/** Is the AI this campaign's game master right now? (The host's choice, and the owner's box set up.) */
const runs = (campaign) => Boolean(campaign) && AI.ready(campaign.guild_id) && Q.gmState(campaign.id).gm === 'ai'; // only where the owner allows the AI
/** Something that runs beside the game (a fight's colour, a draft, a shorter summary): errors are reported, never thrown. */
function background(name, guild, fn) {
  const p = (async () => { try { await fn(); } catch (err) { reportError(`questboard › ${name}`, err, guild); } })();
  internal.background.add(p);
  p.finally(() => internal.background.delete(p));
  return p;
}
async function edit(thread, id, payload) {
  if (!thread || !id) return false;
  try { await thread.messages.edit(id, { allowedMentions: P.NOPING, content: null, ...payload }); return true; } catch { return false; }
}
async function remove(thread, id) {
  if (!thread || !id) return;
  try { await thread.messages.delete(id); } catch { /* gone already */ }
}
/** The server's own checks on a text of the AI's: its blocked words, its link guards and the words the bot never repeats. */
function serverProblem(campaign, thread, texts) {
  const automod = require('./modules/automod');
  for (const t of texts) if (t && automod.textProblem(campaign.guild_id, thread, t)) return 'it has a word or a link this server blocks, or a word the bot never repeats';
  return null;
}

// ---------------------------------------------------------------- a job
/**
 * A round closed (or the adventure begins, a fight was won, the whole party is down): the AI is asked.
 * Posts the thinking line, keeps the job and returns at once; the answer comes in the background.
 */
async function afterRound(client, campaign, { kind = 'round', lines = [] } = {}) {
  const c = Q.getCampaign(campaign.id);
  if (!c) return null;
  const thread = await P.threadOf(client, c);
  const chars = Q.characters(c.id, { all: true });
  const msg = await P.post(thread, { embeds: [gmEmbed('🎭 *The game master is thinking…* The story follows in a minute or two.')] });
  const job = {
    kind, round: c.round, step: kind === 'round' ? 'plan' : 'reply', msg: msg?.id || null, since: Date.now(), next: 0, tries: 0, refusedTimes: 0, badTimes: 0, held: false,
    actions: kind === 'round' ? G.actionsOf(c, chars, c.round) : [], lines: kind === 'won' ? lines.slice(0, 40) : [], checks: null, plan: null,
  };
  const before = Q.gmState(c.id).last;
  if (before?.msg) await edit(thread, before.msg, { components: [] }); // only the newest reply keeps its Redo button
  Q.saveGm(c.id, { job, last: before ? { ...before, closed: true } : null });
  kick(client, c.id);
  return job;
}
function kick(client, id) {
  if (working.has(id)) return;
  working.add(id);
  const guild = client.guilds.cache.get(Q.getCampaign(id)?.guild_id);
  background('game master', guild, () => work(client, id)).finally(() => working.delete(id));
}
/** Is this job still about where the game is? (The host may have narrated, paused or ended in the meantime.) */
function fresh(c, job) {
  if (!c || c.state === 'ended') return false;
  if (job.kind === 'open') return c.round === 0 && c.round_state !== 'open';
  return c.round === job.round && c.round_state === 'gm';
}
async function work(client, id) {
  for (let guard = 0; guard < 8; guard += 1) {
    const c = Q.getCampaign(id);
    const gm = c ? Q.gmState(id) : null;
    const job = gm?.job;
    if (!c || !job) return;
    const thread = await P.threadOf(client, c);
    if (!fresh(c, job)) { await remove(thread, job.msg); await remove(thread, job.ping); Q.saveGm(id, { job: null }); return; }
    if (c.state !== 'running') return; // paused: it goes on when the campaign does
    if (gm.gm !== 'ai' || !AI.ready(c.guild_id)) { await handToHost(client, c, job, 'the AI game master is switched off or not set up'); return; }
    if (job.held || job.next > Date.now()) return;
    const chars = Q.characters(c.id, { all: true });
    const label = `${c.title}, round ${job.round}`;
    if (job.step === 'plan') {
      const res = await AI.ask({ kind: 'round', label: `${label}: which checks`, guildId: c.guild_id, key: keyOf(id), ...G.planRequest(c, chars, gm, job) });
      if (!res.ok) { if (await failed(client, id, res)) continue; return; }
      const now = Q.gmState(id).job;
      if (!now || now.msg !== job.msg || !fresh(Q.getCampaign(id), now)) continue; // the game moved on while the box was thinking
      const plan = G.readPlan(res.json, Q.characters(id), job);
      const checks = G.rollChecks(plan, rOpt());
      if (checks.length) {
        const text = checks.map((k) => `**${k.name}**, ${k.label}: ${k.text}`);
        Q.logLine(id, job.round, 'checks', text.join('\n'));
        for (const e of P.linesEmbeds('🎲 The game master asks for checks', text, P.GOLD)) await P.post(thread, { embeds: [e] });
      }
      Q.saveGm(id, { job: { ...now, step: 'reply', checks, plan: JSON.stringify({ checks: plan.map((p) => ({ who: p.name, check: p.key, dc: p.dc })) }), badTimes: 0 } });
      continue;
    }
    const res = await AI.ask({ kind: job.redo ? 'redo' : job.kind === 'open' ? 'open' : 'round', label: `${label}: the story`, guildId: c.guild_id, key: keyOf(id), ...G.replyRequest(job.kind, c, chars, gm, job) });
    if (!res.ok) { if (await failed(client, id, res)) continue; return; }
    const c2 = Q.getCampaign(id);
    const now = Q.gmState(id).job;
    if (!now || now.msg !== job.msg || !fresh(c2, now)) continue;
    if (c2.state !== 'running') return; // paused while the box wrote: asked again when the campaign goes on
    const reply = G.readReply(res.json, job.kind, c2, Q.characters(id, { all: true }));
    const problem = reply.error || G.contentProblem(c2.content, ...reply.texts) || serverProblem(c2, thread, reply.texts);
    if (problem) {
      const times = (now.refusedTimes || 0) + 1;
      require('./guard').log('questboard: an AI reply was refused', c2.guild_id, `“${c2.title}”, round ${job.round}: ${problem}`);
      if (times >= 2) { await handToHost(client, c2, { ...now, refusedTimes: times }, `its reply was refused twice (${problem})`); return; }
      Q.saveGm(id, { job: { ...now, refusedTimes: times, again: problem } });
      continue;
    }
    await deliver(client, c2, now, reply);
    return;
  }
}
/**
 * A request to the box did not give an answer. Returns true when the job should be tried again at once (an answer the
 * bot could not read, the first time), false when it now waits (the box is away) or is over (cancelled).
 */
async function failed(client, id, res) {
  const c = Q.getCampaign(id);
  const job = Q.gmState(id).job;
  if (!c || !job || res.kind === 'cancelled') return false;
  if (res.kind === 'off') { await handToHost(client, c, job, 'the AI box is not set up'); return false; }
  if (res.kind === 'bad' && (job.badTimes || 0) < 1) { Q.saveGm(id, { job: { ...job, badTimes: (job.badTimes || 0) + 1 } }); return true; }
  const tries = (job.tries || 0) + 1;
  const wait = RETRY_MS[Math.min(tries, RETRY_MS.length) - 1] / (internal.speedUp || 1);
  const next = Date.now() + wait;
  const why = res.kind === 'slow' ? `it took longer than the time limit (${res.error})` : res.kind === 'bad' ? `its answer could not be read (${res.error})` : res.error;
  Q.saveGm(id, { job: { ...job, tries, next, badTimes: 0, away: { since: job.away?.since || Date.now(), reason: String(why).slice(0, 200) } } });
  const thread = await P.threadOf(client, c);
  const known = c.host_id !== '0';
  const text = `⏳ **The game master is away.** The AI’s machine did not answer (${cutText(String(why), 160)}).\nThis round waits; I try again <t:${Math.ceil(next / 1000)}:R>${tries > 1 ? ` (tried ${tries} times)` : ''}. Dice and sheets work as always.\nThe host can tell this part of the story himself with **Narrate**, or press **Try again**.`;
  await edit(thread, job.msg, { embeds: [gmEmbed(text)], components: [HOST_ROW()] });
  if (tries === 1) {
    // the host is told once, in a line of the bot's own (an edited post pings nobody); it goes when the story comes
    if (c.pings && known) { const ping = await P.post(thread, { content: `🎭 <@${c.host_id}>: the AI game master is away. See the post above.`, allowedMentions: { parse: [], users: [c.host_id] } }); if (ping) Q.saveGm(id, { job: { ...Q.gmState(id).job, ping: ping.id } }); }
    require('./guard').log('questboard: the AI box is away', c.guild_id, `“${c.title}”, round ${job.round}: ${String(why).slice(0, 200)}`);
  }
  return false;
}
/** The AI can't tell this part (not set up, or its reply was refused twice): the host is asked, nothing is tried by itself. */
async function handToHost(client, c, job, why) {
  Q.saveGm(c.id, { job: { ...job, held: true, away: { since: job.away?.since || Date.now(), reason: why } } });
  const thread = await P.threadOf(client, c);
  const known = c.host_id !== '0';
  await edit(thread, job.msg, { embeds: [gmEmbed(`🎭 **The game master needs the host:** ${why}.\n**Narrate** tells this part of the story yourself; **Try again** asks the AI once more.`)], components: [HOST_ROW()] });
  if (c.pings && known && !job.ping) { const ping = await P.post(thread, { content: `🎭 <@${c.host_id}>: the AI game master needs you. See the post above.`, allowedMentions: { parse: [], users: [c.host_id] } }); if (ping) Q.saveGm(c.id, { job: { ...Q.gmState(c.id).job, ping: ping.id } }); }
}

/** The reply is good: the thinking post becomes the story, the valid changes are applied and posted, the next round opens. */
async function deliver(client, c0, job, reply) {
  const id = c0.id;
  const thread = await P.threadOf(client, c0);
  const out = G.apply(c0, reply, job.kind, rOpt());
  const logId = Q.logLine(id, job.round, 'gm', reply.narration);
  const story = { embeds: [gmEmbed(reply.narration, job.kind === 'open' ? 'AI game master · the opening' : `AI game master · round ${job.round}`)], components: [REDO_ROW()] };
  let msg = job.msg;
  await remove(thread, job.ping);
  if (!(await edit(thread, msg, story))) { const m = await P.post(thread, story); msg = m?.id || null; }
  const extra = [];
  const keep = (m) => { if (m?.id) extra.push(m.id); return m; };
  if (out.lines.length) for (const e of P.linesEmbeds(null, out.lines, P.GOLD)) keep(await P.post(thread, { embeds: [e.setAuthor({ name: 'Game master' })] }));
  if (out.rest) for (const e of P.linesEmbeds(out.rest.kind === 'short' ? '⛺ A short rest' : '🌙 A long rest', out.rest.lines.length ? out.rest.lines : ['Nobody is in the party.'])) keep(await P.post(thread, { embeds: [e] }));
  if (out.map) {
    const jpg = await cards.mapCard(out.map.key, { name: out.map.name, notes: out.map.notes }).catch(() => null);
    keep(jpg
      ? await P.post(thread, { files: [new AttachmentBuilder(jpg, { name: 'map.jpg', description: `A map: ${out.map.name || R.MAPS[out.map.key].name}${out.map.notes ? `. Notes: ${cutText(out.map.notes, 400)}` : ''}` })] })
      : await P.post(thread, { embeds: [embed(P.GOLD).setTitle(`🗺️ ${out.map.name || R.MAPS[out.map.key].name}`).setDescription(out.map.notes || null)] }));
  }
  if (out.levelUp) keep(await P.post(thread, P.hostLine(Q.getCampaign(id), 'the game master thinks a chapter has ended. If you agree: Game master tools → **Party: level up**.')));
  let c = Q.getCampaign(id);
  if (c.state === 'running') {
    if (out.fight) keep(await P.post(thread, { embeds: [embed(COLORS.danger).setTitle('⚔️ A fight begins').setDescription(`**Initiative:** ${out.fight.lines.join(' · ')}`)] }));
    c = Q.openRound(c);
    if (out.fight) { const status = await P.statusPost(c); if (status) keep(await P.post(thread, status)); }
    await P.postRound(client, c);
  }
  Q.saveGm(id, {
    job: null, refused: out.refused.slice(0, 10),
    last: { kind: job.kind, round: job.round, msg, extra, logId, undo: out.undo, actions: job.actions, checks: job.checks, plan: job.plan, lines: job.lines, at: Date.now() },
  });
  await P.refreshCard(client, c);
  if (G.needsCompress(Q.getCampaign(id))) compress(client, id);
}

// ---------------------------------------------------------------- beside the rounds
/** A fight's round was rolled: the AI adds two or three sentences, without anyone waiting for them. */
function colour(client, campaign, round, lines, others = []) {
  if (!runs(campaign)) return null;
  const id = campaign.id;
  AI.cancel((j) => j.kind === 'colour' && j.key === keyOf(id)); // an older round's colour that is still waiting is dropped
  const guild = client.guilds.cache.get(campaign.guild_id);
  return background('fight colour', guild, async () => {
    const c = Q.getCampaign(id);
    if (!c?.combat?.started || c.state !== 'running') return;
    const res = await AI.ask({ kind: 'colour', label: `${c.title}, the fight’s round ${round}`, guildId: c.guild_id, key: keyOf(id), ...G.colourRequest(c, Q.characters(id, { all: true }), Q.gmState(id), { round, lines, others }) });
    if (!res.ok) return;
    const now = Q.getCampaign(id);
    if (!now?.combat?.started || now.state !== 'running' || now.round - round > 1) return; // too late: the fight has moved on
    const text = G.tidy(res.json?.narration, G.LIMITS.colour);
    const thread = await P.threadOf(client, now);
    if (text.length < 10 || G.contentProblem(now.content, text) || serverProblem(now, thread, [text])) return;
    await P.post(thread, { embeds: [gmEmbed(text, `AI game master · the fight, round ${round}`)] });
  });
}
/** The story so far has grown long: the AI writes it shorter and tidies the key facts (kept only when nobody edited them meanwhile). */
function compress(client, id) {
  const c0 = Q.getCampaign(id);
  if (!c0 || !runs(c0)) return null;
  AI.cancel((j) => j.kind === 'compress' && j.key === keyOf(id));
  return background('summary', client.guilds.cache.get(c0.guild_id), async () => {
    const res = await AI.ask({ kind: 'compress', label: `${c0.title}: a shorter summary`, guildId: c0.guild_id, key: keyOf(id), ...G.compressRequest(c0) });
    if (!res.ok) return;
    const c = Q.getCampaign(id);
    if (!c || c.state === 'ended' || c.summary !== c0.summary || JSON.stringify(c.facts) !== JSON.stringify(c0.facts)) return;
    const out = G.readCompress(res.json, c);
    if (!out) return;
    const thread = await P.threadOf(client, c);
    const texts = [out.summary, ...out.facts.map((f) => f.text)];
    if (G.contentProblem(c.content, ...texts) || serverProblem(c, thread, texts)) return;
    const gm = Q.gmState(id);
    if (gm.last?.undo) Q.saveGm(id, { last: { ...gm.last, undo: { ...gm.last.undo, summaryAdd: '', factsAdd: [] } } }); // a later redo no longer finds its own line in the summary
    Q.patchCampaign(id, { summary: out.summary, facts: out.facts });
    await P.refreshCard(client, c);
  });
}

// ---------------------------------------------------------------- the host's and the owner's controls
/** The round timer's tick (every 30 s): a job whose wait is over, or one a restart left behind, is picked up. From memory only. */
function tick(client) {
  if (!AI.ready()) return;
  for (const g of Q.listOnCached()) {
    if (!AI.ready(g)) continue; // the owner does not allow the AI game master in this server
    const m = Q.peek(g);
    const job = m.gm?.job;
    if (!m.c || !job || job.held || working.has(m.c.id) || m.c.state !== 'running' || m.gm.gm !== 'ai') continue;
    if (job.next <= Date.now()) kick(client, m.c.id);
  }
}
/** The campaign goes on after a pause: the AI's waiting job is asked again; a reply that came just before the pause gets its round. */
async function resumed(client, campaign) {
  const c = Q.getCampaign(campaign.id);
  const gm = Q.gmState(c.id);
  if (gm.job) { if (gm.gm === 'ai' && AI.ready(c.guild_id)) kick(client, c.id); return; }
  if (gm.gm === 'ai' && gm.last && !gm.last.closed && c.state === 'running' && c.round === gm.last.round && c.round_state !== 'open') {
    const next = Q.openRound(c);
    await P.postRound(client, next);
    await P.refreshCard(client, next);
  }
}
/** Try again (the host, the owner): the waiting job is asked now. Returns a line for the presser. */
function retryNow(client, campaign) {
  const gm = Q.gmState(campaign.id);
  if (!gm.job) return '⚠️ The game master is not waiting for anything right now.';
  if (gm.gm !== 'ai' || !AI.ready(campaign.guild_id)) return '⚠️ The AI game master is switched off or not set up. **Narrate** tells this part yourself.';
  if (working.has(campaign.id) && !gm.job.held && gm.job.next <= Date.now()) return '⏳ The AI is being asked right now.';
  Q.saveGm(campaign.id, { job: { ...gm.job, held: false, next: 0, refusedTimes: 0, badTimes: 0, again: null } });
  kick(client, campaign.id);
  return '✅ Asking the AI again.';
}
/** The host tells this part himself, or the campaign ends: the AI's waiting work for it stops and its thinking post goes. */
async function stop(client, campaign, { keepLast = false } = {}) {
  const gm = Q.gmState(campaign.id);
  AI.cancel((j) => j.key === keyOf(campaign.id));
  if (gm.job) { const thread = await P.threadOf(client, campaign); await remove(thread, gm.job.msg); await remove(thread, gm.job.ping); }
  if (gm.job || (gm.last && !keepLast)) Q.saveGm(campaign.id, { job: null, last: keepLast ? gm.last : null });
}
/** May the newest AI reply be redone now? → null (yes) or why not, in words. */
function redoProblem(c, gm) {
  if (gm.gm !== 'ai' || !AI.ready(c.guild_id)) return 'The AI is not this campaign’s game master right now.';
  if (gm.job) return 'The game master is still writing.';
  const last = gm.last;
  if (!last || last.closed) return 'There is no reply of the AI game master to redo (only its newest one, until that round has closed).';
  if (c.state !== 'running') return 'The campaign is not running.';
  const sameRound = c.round === last.round && c.round_state !== 'open';
  const nextOpen = c.round === last.round + 1 && c.round_state === 'open';
  if (!sameRound && !nextOpen) return 'Only the newest reply can be redone, until its round has closed.';
  if (c.combat && !last.undo?.fight) return 'A fight is going on that the reply did not start: end it first.';
  return null;
}
/**
 * Redo (the post is replaced, its changes are undone first, the host may add a line for the AI; actions already typed
 * for the new round stay). Returns { error } or { kept: [characters left as they are] }.
 */
async function redo(client, campaign, note) {
  const c = Q.getCampaign(campaign.id);
  const gm = Q.gmState(c.id);
  const problem = redoProblem(c, gm);
  if (problem) return { error: problem };
  const last = gm.last;
  const thread = await P.threadOf(client, c);
  AI.cancel((j) => j.key === keyOf(c.id));
  const back = G.takeBack(c, last.undo);
  // the round that the reply opened goes back; what players typed for it stays, unless the kind of round changes
  if (c.round_state === 'open') {
    if (c.round_msg) await edit(thread, c.round_msg, { embeds: [embed(COLORS.neutral).setDescription(`Round ${c.round} starts again after the game master’s new reply.`)], components: [] });
    if (back.fightUndone || last.undo?.fight) Q.dropActionsAfter(c.id, last.round);
    Q.patchCampaign(c.id, { round: last.round, round_state: 'gm', round_ends_at: null, round_left: null, round_msg: null });
  }
  for (const id of last.extra || []) await remove(thread, id);
  Q.dropLog(c.id, last.logId);
  await edit(thread, last.msg, { embeds: [gmEmbed('🎭 *The game master thinks again…*')], components: [] });
  const job = {
    kind: last.kind, round: last.round, step: 'reply', msg: last.msg, since: Date.now(), next: 0, tries: 0, refusedTimes: 0, badTimes: 0, held: false, redo: true,
    actions: last.actions || [], lines: last.lines || [], checks: last.checks || null, plan: last.plan || null, note: G.oneLine(note, G.LIMITS.note) || null,
  };
  Q.saveGm(c.id, { job, last: null });
  await P.refreshCard(client, c);
  kick(client, c.id);
  return { kept: back.kept };
}
/** The host's switch: who tells the story, and how long the AI's replies are. Returns a line for the host. */
async function setGm(client, campaign, { gm: who, length }) {
  const c = Q.getCampaign(campaign.id);
  const cur = Q.gmState(c.id);
  const next = { gm: who === 'ai' ? 'ai' : 'human', length: Object.hasOwn(Q.LENGTHS, length) ? length : cur.length };
  if (next.gm === 'ai' && !AI.ready()) return '⚠️ The bot owner has not set up the AI box, so a member is the game master.';
  if (next.gm === 'ai' && !AI.ready(c.guild_id)) return '⚠️ The AI game master is not available in this server, so a member is the game master.';
  Q.saveGm(c.id, next);
  const said = `✅ Game master: **${next.gm === 'ai' ? 'the AI' : 'a member (you)'}** · reply length **${Q.LENGTHS[next.length].name}**.`;
  if (next.gm === cur.gm) return said;
  const thread = await P.threadOf(client, c);
  if (next.gm === 'human') {
    const had = cur.job;
    await stop(client, c, { keepLast: true });
    if (had && c.state === 'running') await P.post(thread, P.hostLine(c, had.kind === 'open' ? 'you are the game master now. Tell the party how the adventure begins.' : `you are the game master now. Round ${c.round} is ready for you: tell the party what happens.`));
    return said;
  }
  // the AI takes over: a round that is waiting for the game master is answered by it
  if (c.state === 'running' && c.round_state !== 'open' && !cur.job) await afterRound(client, c, { kind: c.round === 0 ? 'open' : c.combat?.started ? 'partydown' : 'round' }); // a fight that waits for the game master: the whole party is down
  return said;
}

// ---------------------------------------------------------------- backstory drafts
const draftKey = (guildId, userId) => `${guildId}:${userId}`;
const draftRows = (left) => [row(btn('quest:draftuse', 'Use it', ButtonStyle.Success), btn('quest:draftedit', 'Edit first', ButtonStyle.Primary), btn('quest:draft', left > 0 ? `Try again (${left} left)` : 'Try again').setDisabled(left <= 0))];
/**
 * “Draft a backstory” (a button on the player's own sheet). The first answer was given already (deferred, private);
 * this says the draft is on its way, asks the box in the background and puts the draft in the same private message.
 */
async function draft(i) {
  const c = Q.activeCampaign(i.guildId);
  const ch = c ? Q.characterFor(c.id, i.user.id) : null;
  if (!c || !ch || ch.state !== 'active') return i.reply(P.eph('You have no character in a running campaign here.', 'warning'));
  if (!AI.ready(i.guildId)) return i.reply(P.eph('The AI that writes drafts is not set up here. **Edit backstory** on your sheet lets you write it yourself.', 'warning'));
  const gm = Q.gmState(c.id);
  const used = Number(gm.drafts?.[ch.id] || 0);
  if (used >= MAX_DRAFTS) return i.reply(P.eph(`**${ch.name}** has had ${MAX_DRAFTS} drafts already. **Edit backstory** on your sheet lets you write or change it yourself.`, 'warning'));
  Q.saveGm(c.id, { drafts: { ...(gm.drafts || {}), [ch.id]: used + 1 } });
  await i.reply({ ...P.eph(`✍️ Drafting a backstory for **${ch.name}**… It takes about half a minute, longer while the game master is writing. It appears here.`, 'info'), components: [] });
  const notes = ch.backstory;
  background('draft', i.guild, async () => {
    const res = await AI.ask({ kind: 'draft', label: `a backstory for ${ch.name}`, guildId: c.guild_id, key: keyOf(c.id), ...G.draftRequest(c, gm, ch, notes) });
    const text = res.ok ? G.tidy(res.json?.backstory, G.LIMITS.draft).replace(/\n+/g, ' ') : '';
    const bad = !res.ok ? `the AI’s machine did not answer (${cutText(String(res.error), 120)})` : text.length < 20 ? 'the AI wrote nothing usable' : (G.contentProblem(c.content, text) || serverProblem(c, i.channel, [text]));
    const left = MAX_DRAFTS - used - 1;
    if (bad) {
      await i.editReply({ content: `⚠️ No draft this time: ${bad}. ${left > 0 ? 'You can try again, or write it yourself with **Edit backstory** on your sheet.' : 'Write it yourself with **Edit backstory** on your sheet.'}`, components: left > 0 ? [row(btn('quest:draft', `Try again (${left} left)`))] : [], _type: 'warning' }).catch(() => {});
      return;
    }
    drafts.set(draftKey(i.guildId, i.user.id), { text, charId: ch.id, at: Date.now() });
    if (drafts.size > 200) drafts.delete(drafts.keys().next().value);
    await i.editReply({ content: `📝 **A backstory for ${ch.name}** (a draft: nothing is saved yet)\n\n${text}`, components: draftRows(left), _type: 'info' }).catch(() => {});
  });
  return undefined;
}
/** Use it: the draft becomes the character's backstory (checked like any typed text). */
async function draftUse(i) {
  const d = drafts.get(draftKey(i.guildId, i.user.id));
  const c = Q.activeCampaign(i.guildId);
  const ch = c ? Q.characterFor(c.id, i.user.id) : null;
  if (!d || !ch || ch.id !== d.charId || ch.state !== 'active') return i.update({ content: '⚠️ That draft is gone (the bot restarted, or it was for another character). Press **Draft a backstory** on your sheet again.', components: [], embeds: [] });
  const bad = P.textProblem(i, 'backstory', d.text);
  if (bad) return i.update({ content: bad, components: [], embeds: [] });
  ch.backstory = d.text.slice(0, Q.LIMITS.backstory);
  Q.saveCharacter(ch);
  drafts.delete(draftKey(i.guildId, i.user.id));
  return i.update({ content: `✅ Saved as **${ch.name}**’s backstory:\n\n${ch.backstory}`, components: [], embeds: [] });
}
/** The finished draft of this member, from memory (for the Edit first pop-up, which opens before anything is read). */
const draftOf = (guildId, userId) => drafts.get(draftKey(guildId, userId))?.text || '';

/** Resolves when the game master has nothing under way (tests). */
async function idle() {
  for (;;) {
    await AI.idle();
    if (!internal.background.size && !working.size) return;
    await Promise.allSettled([...internal.background]);
  }
}

module.exports = { MAX_DRAFTS, RETRY_MS, runs, afterRound, colour, compress, tick, resumed, retryNow, stop, redo, redoProblem, setGm, draft, draftUse, draftOf, idle, _internal: internal };
