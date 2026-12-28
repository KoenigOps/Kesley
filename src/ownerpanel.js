/**
 * /owner: the owner panel of the website, as a Components V2 panel in Discord. Only OWNER_ID can open it (checked again
 * on every button), and every answer is private. Everything goes through src/guard.js, the same code the website uses,
 * and is written to the same owner log.
 */
const { ButtonStyle, UserSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder } = require('discord.js');
const guard = require('./guard');
const alerts = require('./alerts');
const presence = require('./presence');
const errors = require('./errors');
const { getSettings } = require('./db');
const { MODULES } = require('./schema');
const {
  panel, text, actions, button, stringSelect, clip,
} = require('./discordconfig');

const P = 'config:o';
const SECTIONS = {
  overview: 'Overview', servers: 'Servers', switches: 'Switches', users: 'Blocked people', alerts: 'Alerts', errors: 'Bot errors', status: 'Bot status', vm: 'Machine', questai: 'Questboard AI', log: 'Log',
};
const deny = () => Object.assign(new Error('This is only for the bot owner.'), { expose: true });
const fmtUp = (ms) => {
  if (!ms) return '—';
  const m = Math.floor(ms / 60000); const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m % 60}m`;
};
const SNOWFLAKE = /^\d{17,20}$/;

function nav(section) {
  return actions(stringSelect('o:nav', 'Go to…', Object.entries(SECTIONS).map(([k, v]) => ({ label: v, value: k, default: k === section }))));
}
const go = (section, label = 'Back') => button(`o:go:${section}`, label);

// ---------- servers ----------
const STATE = { active: 'active', paused: 'paused', waiting: 'waiting for approval', blocked: 'blocked', gone: 'not in it' };
function serverRows(client) {
  const rows = new Map(guard.listServers().map((r) => [r.guild_id, r]));
  for (const g of client.guilds.cache.values()) if (!rows.has(g.id)) rows.set(g.id, guard.upsertServer(g, { status: guard.enforcing() ? 'waiting' : 'approved' }));
  return [...rows.values()].map((r) => {
    const g = client.guilds.cache.get(r.guild_id);
    const state = r.status === 'blocked' ? 'blocked' : !g ? (r.status === 'waiting' ? 'waiting' : 'gone') : r.paused ? 'paused' : 'active';
    return { ...r, name: g?.name || r.name || 'Unknown server', members: g?.memberCount ?? r.members, botIn: Boolean(g), state };
  }).sort((a, b) => Number(b.botIn) - Number(a.botIn) || (b.members || 0) - (a.members || 0));
}

/**
 * The Overview through the helper (src/fold.js), in the owner's Message style: servers, waiting, maintenance and the
 * version outside the fold, with the most-used buttons; folded the switches (who can add the bot, commands switched
 * off, blocked people) and Questboard AI. Simple is the same text unfolded, still a Components V2 message (every other
 * part of the panel is one: a message keeps its kind).
 */
function overviewParts(client) {
  const rows = serverRows(client);
  const inn = rows.filter((r) => r.botIn);
  const s = guard.settings();
  const ai = (() => { try { const AI = require('./questai'); return `**The AI box**: ${clip(AI.words(AI.status()), 300)}`; } catch { return '**The AI box**: not available right now'; } })();
  return {
    title: 'Owner panel',
    accent: require('./util').COLORS.primary,
    flat: 'v2',
    lines: [
      `**Servers**: ${inn.length} (${inn.reduce((n, r) => n + (r.members || 0), 0)} members)`,
      `**Waiting for approval**: ${rows.filter((r) => r.state === 'waiting').length} · **Paused**: ${rows.filter((r) => r.state === 'paused').length} · **Blocked**: ${rows.filter((r) => r.state === 'blocked').length}`,
      ...(() => { const w = require('./slurs').status(); return w.ready && !w.lost ? [] : [w.lost ? `⚠️ **Word file**: ${w.problem}. The last list (${w.count} words) is kept until a restart.` : `⚠️ **No word file** (${require('./slurs').FILE}: ${w.problem}): everything that repeats what members type is off. How to add it: ${require('./config').dashboard.url}/owner?tab=settings`]; })(),
      `**Maintenance**: ${s.maintenance.on ? `on${s.maintenance.message ? ` — ${clip(s.maintenance.message, 80)}` : ''}` : 'off'}`,
      `**Uptime**: ${fmtUp(client.startedAt ? Date.now() - client.startedAt : 0)} · **Ping**: ${client.ws?.ping ?? '—'} ms · **Version**: ${require('./config').versionLabel || require('./config').version}`, // with its short name
      ...(() => { const b = require('./logreliability').allBroken(); return b.length ? [`⚠️ **Log channels that don’t work**: ${b.slice(0, 3).map((x) => `${clip(x.guildName, 40)} (<#${x.channelId}>)`).join(', ')}${b.length > 3 ? ` and ${b.length - 3} more` : ''}`] : []; })(),
    ],
    sections: [
      { label: 'Switches and blocked people', description: 'Who can add the bot, commands switched off, blocked people', lines: [
        `**Who can add the bot**: ${guard.enforcing() ? 'only approved servers' : s.mode === 'open' ? 'anyone' : 'anyone (OWNER_ID is not set)'}`,
        `**Commands switched off everywhere**: ${s.disabledCommands.length || 'none'}`,
        `**Blocked people**: ${guard.listBlockedUsers().length}`,
      ], buttons: [{ label: 'Switches', id: `${P}:go:switches` }, { label: 'Blocked people', id: `${P}:go:users` }] },
      { label: 'Questboard AI', lines: [ai], buttons: [{ label: 'Questboard AI', id: `${P}:go:questai` }] },
    ],
    buttons: [{ label: 'Refresh', id: `${P}:go:overview` }, { label: 'Servers', id: `${P}:go:servers` }, { label: 'Bot errors', id: `${P}:go:errors` }],
    rows: [nav('overview').toJSON()],
  };
}
require('./fold').define('owner', {
  build(ctx) {
    if (!guard.isOwner(ctx.user?.id)) throw deny();
    return overviewParts(ctx.client);
  },
});
function overviewView(client, note = '') {
  const fold = require('./fold');
  const parts = overviewParts(client);
  if (note) parts.lines = [note, ...parts.lines];
  const owner = guard.ownerId();
  const out = fold.payload(parts, fold.replyStyle(owner), fold.plainId('owner', []));
  return fold.options(out.bodies[0]);
}

function serversView(client, page = 0, note = '') {
  const rows = serverRows(client);
  const pages = Math.max(1, Math.ceil(rows.length / 25));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = rows.slice(page * 25, page * 25 + 25);
  const parts = [
    text(`## Servers\n${rows.length} known. Pick one to approve, pause, leave or block it.`),
    'sep',
    text(slice.map((r) => `**${clip(r.name, 40)}** — ${r.members ?? '?'} members, ${STATE[r.state]}`).join('\n') || '_No servers yet._'),
    'sep',
  ];
  if (slice.length) parts.push(actions(stringSelect('o:sopen', 'Open a server…', slice.map((r) => ({ label: r.name, value: r.guild_id, description: `${r.members ?? '?'} members · ${STATE[r.state]}` })))));
  parts.push(nav('servers'));
  if (pages > 1) parts.push(actions(button(`o:servers:${page - 1}`, 'Previous', ButtonStyle.Secondary, page === 0), button(`o:servers:${page + 1}`, 'Next', ButtonStyle.Secondary, page >= pages - 1)));
  return panel(parts, { note });
}

function serverView(client, id, note = '') {
  const r = serverRows(client).find((x) => x.guild_id === id);
  if (!r) return serversView(client, 0, 'That server isn’t known.');
  const g = client.guilds.cache.get(id);
  const s = g ? getSettings(g.id) : null;
  const on = s ? Object.keys(MODULES).filter((m) => !MODULES[m].alwaysOn && s[m]?.enabled).length : 0;
  const btns = [];
  if (r.status !== 'approved' && r.status !== 'blocked') btns.push(button(`o:sact:approve:${id}`, 'Approve', ButtonStyle.Success));
  if (g && r.state !== 'blocked') btns.push(r.paused ? button(`o:sact:resume:${id}`, 'Resume') : button(`o:pause:${id}`, 'Pause…'));
  // Questboard is a public module; the owner's switch per server now only allows the AI game master there
  const questAi = require('./questboard').aiAllowed(id);
  const questOn = require('./questboard').isOn(id);
  if (g) btns.push(questAi ? button(`o:sact:questoff:${id}`, 'Questboard AI: take away') : button(`o:sact:queston:${id}`, 'Questboard AI: allow'));
  const risky = [];
  if (g) risky.push(button(`o:sask:leave:${id}`, 'Leave', ButtonStyle.Danger));
  risky.push(r.state === 'blocked' ? button(`o:sact:unblock:${id}`, 'Unblock') : button(`o:sask:block:${id}`, 'Block', ButtonStyle.Danger));
  return panel([
    text(`## ${clip(r.name, 60)}\n\`${id}\``),
    'sep',
    text([
      `**State**: ${STATE[r.state]}${r.paused && r.pause_reason ? ` (${clip(r.pause_reason, 80)})` : ''}`,
      `**Members**: ${r.members ?? '?'}${g ? ` · **Modules on**: ${on}` : ''}`,
      g ? `**Questboard AI**: ${questAi ? 'allowed' : 'not allowed'} · the Questboard module is ${questOn ? 'on' : 'off'} here` : null,
      r.added_by ? `**Added by**: ${clip(r.added_by, 80)}` : null,
      r.tries > 1 ? `**Tried to add the bot**: ${r.tries} times` : null,
    ].filter(Boolean).join('\n')),
    'sep',
    ...(btns.length ? [actions(...btns)] : []),
    actions(...risky),
    actions(go('servers', 'All servers')),
  ], { note });
}

function confirmView(client, action, id) {
  const r = serverRows(client).find((x) => x.guild_id === id);
  const name = r?.name || id;
  const what = action === 'leave'
    ? `The bot leaves **${clip(name, 60)}**. If it is added there again, it needs your approval first.`
    : `**${clip(name, 60)}** is blocked, and the bot leaves right away every time it is added there.`;
  return panel([text(`## Are you sure?\n${what}`), actions(button(`o:sdo:${action}:${id}`, action === 'leave' ? 'Yes, leave' : 'Yes, block', ButtonStyle.Danger), button(`o:sopenb:${id}`, 'Cancel'))]);
}

async function serverAction(client, action, id, reason, who) {
  if (!SNOWFLAKE.test(id)) throw Object.assign(new Error('Unknown server.'), { expose: true });
  const g = client.guilds.cache.get(id);
  const name = g?.name || guard.getServer(id)?.name || id;
  const tag = ' (via Discord)';
  switch (action) {
    case 'approve': guard.setStatus(id, 'approved'); guard.log('approved server', id, name + tag); return `${name} is approved.${g ? '' : ' Add the bot there again.'}`;
    case 'pause': guard.setPaused(id, true, reason); guard.log('paused server', id, `${name}${reason ? `: ${reason}` : ''}${tag}`); return `Paused in ${name}.`;
    case 'resume': guard.setPaused(id, false); guard.log('resumed server', id, name + tag); return `Resumed in ${name}.`;
    case 'leave': guard.setStatus(id, 'left'); if (g) await g.leave().catch(() => {}); guard.log('left server', id, name + tag); return `The bot left ${name}.`;
    case 'block': guard.setStatus(id, 'blocked'); if (g) await g.leave().catch(() => {}); guard.log('blocked server', id, name + tag); return `${name} is blocked.`;
    case 'unblock': guard.setStatus(id, 'left'); guard.log('unblocked server', id, name + tag); return `${name} isn’t blocked anymore. It still needs approval.`;
    case 'queston': case 'questoff': return require('./questdiscord').aiSwitch(client, id, action === 'queston', tag); // the AI game master allowed or not
    default: throw Object.assign(new Error('Unknown action.'), { expose: true });
  }
}

// ---------- switches ----------
function switchesView(client, note = '') {
  const s = guard.settings();
  return panel([
    text('## Switches'),
    'sep',
    text([
      `**Who can add the bot**: ${guard.enforcing() ? 'only approved servers' : s.mode === 'open' ? 'anyone' : 'anyone (OWNER_ID is not set)'}`,
      `**Maintenance**: ${s.maintenance.on ? 'on' : 'off'}${s.maintenance.message ? `\n-# “${clip(s.maintenance.message, 120)}”` : ''}`,
      `**Commands switched off everywhere**: ${s.disabledCommands.length ? clip(s.disabledCommands.map((c) => `/${c}`).join(' '), 400) : 'none'}`,
      `**Protect the bot owner**: ${s.protectBotOwner ? 'on' : 'off'}\n-# When on, nobody else can use uwulock, fake ban, joke names, pranks or perks on you, in any server. Off by default.`,
      `**Commands on your profile**: ${s.profileCommands ? 'on' : 'off'}\n-# When on, everybody can add ${require('./profileapp').names().length} picture and fun commands to their own Discord account and use them without the bot in the server. Off by default.`,
    ].join('\n')),
    'sep',
    nav('switches'),
    actions(
      button('o:mode', s.mode === 'approved' ? 'Let anyone add the bot' : 'Only approved servers', ButtonStyle.Secondary),
      button('o:maint', s.maintenance.on ? 'Maintenance off' : 'Maintenance on', s.maintenance.on ? ButtonStyle.Success : ButtonStyle.Danger),
      button('o:maintmsg', 'Maintenance message…'),
    ),
    actions(
      button('o:cmdsoff:0', 'Switch commands off…'),
      button('o:pbo', s.protectBotOwner ? 'Bot owner protection off' : 'Bot owner protection on', s.protectBotOwner ? ButtonStyle.Success : ButtonStyle.Secondary),
      button('o:prof', s.profileCommands ? 'Profile commands off' : 'Profile commands on', s.profileCommands ? ButtonStyle.Success : ButtonStyle.Secondary),
    ),
  ], { note });
}

function cmdsOffView(client, page = 0) {
  const names = require('./merged').ruleKeys(client).filter((n) => n !== 'owner');
  const pages = Math.max(1, Math.ceil(names.length / 25));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = names.slice(page * 25, page * 25 + 25);
  const off = new Set(guard.settings().disabledCommands);
  const parts = [
    text(`## Switch commands off everywhere\nPage ${page + 1} of ${pages}. Ticked commands don’t work in any server. You can always use them yourself.`),
    'sep',
    actions(stringSelect(`o:cmdsel:${page}`, 'Commands that are off…', slice.map((n) => ({ label: `/${n}`, value: n, default: off.has(n) })), { min: 0, max: 25 })),
    actions(go('switches'), ...(pages > 1 ? [button(`o:cmdsoff:${page - 1}`, 'Previous', ButtonStyle.Secondary, page === 0), button(`o:cmdsoff:${page + 1}`, 'Next', ButtonStyle.Secondary, page >= pages - 1)] : [])),
  ];
  return panel(parts);
}

// ---------- people ----------
function usersView(client, note = '') {
  const list = guard.listBlockedUsers();
  const parts = [
    text(`## Blocked people\nThey can’t use commands, buttons or the website.\n${list.length ? list.slice(0, 20).map((u) => `<@${u.user_id}> ${u.tag ? `(${clip(u.tag, 32)})` : ''}${u.reason ? ` — ${clip(u.reason, 60)}` : ''}`).join('\n') : '_Nobody is blocked._'}`),
    'sep',
    nav('users'),
    actions(new UserSelectMenuBuilder().setCustomId(`${P}:ublock`).setPlaceholder('Block someone…').setMinValues(1).setMaxValues(1)),
  ];
  if (list.length) parts.push(actions(stringSelect('o:uunb', 'Unblock someone…', list.slice(0, 25).map((u) => ({ label: u.tag || u.user_id, value: u.user_id, description: u.reason || u.user_id })))));
  return panel(parts, { note });
}

// ---------- alerts ----------
function alertsView(note = '') {
  const on = alerts.alertSettings();
  return panel([
    text(`## Security alerts\nSent to your Discord DMs${process.env.ALERT_WEBHOOK_URL ? ' and to your alert webhook' : ''}.`),
    'sep',
    nav('alerts'),
    ...[0, 5, 10].map((n) => Object.entries(alerts.TYPES).slice(n, n + 5)).filter((r) => r.length) // five in a row is the most
      .map((r) => actions(...r.map(([k, label]) => button(`o:alert:${k}`, `${on[k] ? '✓ ' : ''}${label}`, on[k] ? ButtonStyle.Success : ButtonStyle.Secondary)))),
    actions(button('o:atest', 'Send a test alert')),
  ], { note });
}

// ---------- the bot's own status ----------
function statusView(note = '', client = null) {
  const p = presence.read();
  // How the two places in Discord show it; the member list may show only the text
  const shown = presence.shownAs(p, client?.guilds?.cache?.size || 0);
  const where = !shown ? '**Shows as**: no activity (the text is empty)'
    : `**Member list**: “${clip(shown.list, 100)}”\n**Profile**: ${shown.head ? `${shown.head} · ` : ''}“${clip(shown.body, 100)}”${shown.custom ? ' (a custom status)' : ''}`;
  const hint = p.type === 'Custom' ? '' : p.full ? '\n-# Full text in the member list is on: sent as a custom status, so the profile shows no “' + p.type + '” card.'
    : '\n-# Discord’s member list may show only the text (it showed “you.” for Listening to on 13 Dec 2026); the profile shows the type above it. For the whole sentence everywhere, switch **Full text in the member list** on (or use Custom).';
  return panel([
    text(`## Bot status\n${where}\n**Set to**: ${p.type} “${clip(p.text, 100)}” (${p.status})${hint}\n-# Use {servers} in the text for the number of servers.`),
    'sep',
    nav('status'),
    actions(stringSelect('o:ptype', 'Type…', Object.keys(presence.TYPES).map((k) => ({ label: k, value: k, default: k === p.type })))),
    actions(stringSelect('o:pstatus', 'Online status…', presence.STATUSES.map((k) => ({ label: k, value: k, default: k === p.status })))),
    actions(button('o:ptext', 'Change the text…', ButtonStyle.Primary),
      ...(p.type === 'Custom' ? [] : [button('o:pfull', `${p.full ? '✓ ' : ''}Full text in the member list`, p.full ? ButtonStyle.Success : ButtonStyle.Secondary)])),
  ], { note });
}

// ---------- bot errors ----------
function errorsView(client, note = '') {
  const rows = errors.listErrors(null, 10);
  const line = (e) => {
    const where = e.guild_id ? (client.guilds.cache.get(e.guild_id)?.name || e.guild_id) : 'no server';
    return `<t:${Math.floor(e.last_at / 1000)}:R> **${clip(e.where, 60)}** · ${clip(where, 40)}${e.count > 1 ? ` · ${e.count}×` : ''}\n\`${clip(e.message.replace(/`/g, "'"), 160)}\``;
  };
  return panel([
    text(`## Bot errors\n${rows.length ? rows.map(line).join('\n') : '_No errors. 🎉_'}\n-# Newest 10. The full list with details is on the website's owner panel.`),
    'sep',
    nav('errors'),
    ...(rows.length ? [actions(button('o:eclear', 'Clear all', ButtonStyle.Danger))] : []),
  ], { note });
}

// ---------- the machine the bot runs on ----------
/** The detailed block about the machine. Like every part of this panel it is only reached through handle(), which lets OWNER_ID in and nobody else. */
function vmView(client, note = '') {
  const rows = require('./vmstats').ownerRows(client);
  // The repeating timers in one line (the full list is on the website's owner panel → Timers)
  const tm = require('./timers');
  const list = tm.list();
  const stuckNow = list.filter((t) => t.running && t.startedAt && Date.now() - t.startedAt >= tm.stuckAfter(t.ms)).length;
  const troubled = list.filter((t) => t.errors || t.stuck).length;
  // The newest slow moments (the full list of 50 and today's slowest statements are on the website's owner page)
  const slowList = require('./slowmoments').moments().slice(0, 5).map((e) => `-# ${new Date(e.at).toISOString().replace('T', ' ').slice(5, 16)} UTC · ${clip(e.words, 230)}`);
  const timerLine = `**Timers**: ${list.length} · ${stuckNow ? `⚠️ ${stuckNow} stuck now` : 'none stuck'} · ${troubled ? `${troubled} with errors or stuck runs` : 'no errors'}`;
  return panel([
    text(`## Machine\n${rows.map(([label, value]) => `**${label}**: ${value}`).join('\n')}\n${timerLine}${slowList.length ? `\n**Newest slow moments**\n${slowList.join('\n')}` : ''}\n-# Only you can see this. /status shows everyone a short version without these details.`),
    'sep',
    nav('vm'),
    actions(go('vm', 'Refresh')),
  ], { note });
}

/** Questboard's AI box in /owner: its state, the last test, and a Test button. The settings are on the website. */
function questAiView(note = '') {
  const AI = require('./questai');
  const st = AI.status();
  const T = st.lastTest;
  const site = `${require('./config').dashboard.url}/owner/questboard`;
  const lines = [`**The AI box**: ${clip(AI.words(st), 300)}`];
  if (st.ready) lines.push(`**Address**: ${clip(st.settings.url, 80)} · **Model**: ${clip(st.settings.model, 40)} · **Time limit**: ${st.settings.limitMin} min`);
  if (st.testing) lines.push('**Test**: running… press Refresh in half a minute.');
  else if (T) lines.push(`**Last test** (<t:${Math.floor(T.at / 1000)}:R>): ${T.ok ? `it answers${T.stats?.writeRate ? ` · writes ${T.stats.writeRate} tokens a second` : ''}${T.stats?.readRate ? ` · reads ${T.stats.readRate} tokens a second` : ''}` : `failed: ${clip(T.error || 'no answer', 200)}`}`);
  if (st.queued.length) lines.push(`**Waiting**: ${st.queued.length} request${st.queued.length === 1 ? '' : 's'}`);
  return panel([
    text(`## Questboard AI\n${lines.join('\n')}\n-# The address, the model and the time limit are on the website: ${site}`),
    'sep',
    nav('questai'),
    actions(button('o:qai:test', 'Test the box', ButtonStyle.Primary, !st.ready || Boolean(st.testing)), go('questai', 'Refresh')),
  ], { note });
}

function logPanel(note = '') {
  const rows = guard.recentLog(15);
  return panel([
    text(`## Owner log\n${rows.length ? rows.map((r) => `<t:${Math.floor(r.at / 1000)}:R> **${r.action}**${r.detail ? ` — ${clip(r.detail, 90)}` : ''}`).join('\n') : '_Nothing yet._'}`),
    'sep',
    nav('log'),
  ], { note });
}

function view(client, section = 'overview', arg = 0, note = '') {
  switch (section) {
    case 'servers': return serversView(client, arg, note);
    case 'switches': return switchesView(client, note);
    case 'users': return usersView(client, note);
    case 'alerts': return alertsView(note);
    case 'errors': return errorsView(client, note);
    case 'status': return statusView(note, client);
    case 'vm': return vmView(client, note);
    case 'questai': return questAiView(note);
    case 'log': return logPanel(note);
    default: return overviewView(client, note);
  }
}

const simpleModal = (id, title, label, value, long = false) => new ModalBuilder().setCustomId(`${P}:${id}`).setTitle(clip(title, 45)).addLabelComponents(
  new LabelBuilder().setLabel(clip(label, 45)).setTextInputComponent(new TextInputBuilder().setCustomId('v').setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(false).setMaxLength(long ? 300 : 120).setValue(clip(value || '', long ? 300 : 120))),
);

/** Every button, menu and form of the owner panel. args = what comes after "config:o:". */
async function handle(i, args) {
  if (!guard.isOwner(i.user.id)) throw deny();
  const client = i.client;
  const [what, a, b] = args;
  const done = (v) => (i.isFromMessage?.() || i.isMessageComponent?.() ? i.update(v) : i.reply(v));
  switch (what) {
    case 'nav': return done(view(client, i.values[0]));
    case 'go': return done(view(client, a));
    case 'eclear': {
      const n = errors.clearErrors();
      guard.log('errors cleared', null, `${n} errors (via Discord)`);
      return done(errorsView(client, `Cleared ${n} error${n === 1 ? '' : 's'}.`));
    }
    case 'qai': { // the AI box's test runs in the background; the panel shows its result on Refresh
      const out = require('./questai').test();
      if (out.started) guard.log('questboard AI test', null, 'started in Discord');
      return done(questAiView(out.started ? 'The test is running. Press Refresh in about half a minute.' : out.error));
    }
    case 'servers': return done(serversView(client, Number(a) || 0));
    case 'sopen': return done(serverView(client, i.values[0]));
    case 'sopenb': return done(serverView(client, a));
    case 'sact': {
      const msg = await serverAction(client, a, b, '', i.user);
      return done(serverView(client, b, msg));
    }
    case 'sask': return done(confirmView(client, a, b));
    case 'sdo': {
      const msg = await serverAction(client, a, b, '', i.user);
      return done(serversView(client, 0, msg));
    }
    case 'pause': return i.showModal(simpleModal(`pausem:${a}`, 'Pause this server', 'Message members will see (optional)', ''));
    case 'pausem': {
      const msg = await serverAction(client, 'pause', a, i.fields.getTextInputValue('v').trim(), i.user);
      return done(serverView(client, a, msg));
    }
    case 'mode': {
      const next = guard.settings().mode === 'approved' ? 'open' : 'approved';
      guard.setMode(next);
      guard.log('mode', null, `${next === 'approved' ? 'Only approved servers' : 'Anyone can add the bot'} (via Discord)`);
      return done(switchesView(client, next === 'approved' ? 'Only approved servers can use the bot now.' : 'Anyone can add the bot now. You still get an alert for each new server.'));
    }
    case 'maint': {
      const s = guard.settings().maintenance;
      guard.setMaintenance(!s.on, s.message);
      guard.log(!s.on ? 'maintenance on' : 'maintenance off', null, `${s.message || ''} (via Discord)`);
      return done(switchesView(client, !s.on ? 'Maintenance is on. Every server gets the maintenance message; you can still use everything.' : 'Maintenance is off.'));
    }
    case 'maintmsg': return i.showModal(simpleModal('maintm', 'Maintenance message', 'Shown to everyone during maintenance', guard.settings().maintenance.message, true));
    case 'maintm': {
      const s = guard.settings().maintenance;
      guard.setMaintenance(s.on, i.fields.getTextInputValue('v'));
      guard.log('maintenance message', null, 'changed (via Discord)');
      return done(switchesView(client, 'Maintenance message saved.'));
    }
    case 'pbo': { // the bot owner's own protection from Troll & locks (only OWNER_ID gets here, see the check above)
      const on = guard.setProtectBotOwner(!guard.settings().protectBotOwner);
      guard.log(on ? 'bot owner protection on' : 'bot owner protection off', null, '(via Discord)');
      return done(switchesView(client, on ? 'You are protected now: nobody else can use uwulock, fake ban, joke names, pranks or perks on you.' : 'Bot owner protection is off: moderators and perks can target you like any member.'));
    }
    case 'prof': { // commands on people's own profile (src/profileapp.js)
      const on = guard.setProfileCommands(!guard.settings().profileCommands);
      guard.log(on ? 'commands on profiles on' : 'commands on profiles off', null, '(via Discord)');
      return done(switchesView(client, (await require('./profileapp').tell(client, on))[1]));
    }
    case 'cmdsoff': return done(cmdsOffView(client, Number(a) || 0));
    case 'cmdsel': {
      const page = Number(a) || 0;
      const names = require('./merged').ruleKeys(client).filter((n) => n !== 'owner');
      const onPage = new Set(names.slice(page * 25, page * 25 + 25));
      const next = [...guard.settings().disabledCommands.filter((n) => !onPage.has(n)), ...i.values];
      const list = guard.setDisabledCommands(next, new Set(names));
      guard.log('commands switched off', null, `${list.length ? list.map((c) => `/${c}`).join(', ') : 'none'} (via Discord)`);
      return done(cmdsOffView(client, page));
    }
    case 'ublock': {
      const user = i.users?.first?.() || { id: i.values[0], username: null };
      try {
        guard.blockUser(user.id, '', user.username || null);
        guard.log('blocked user', user.id, `${user.username || user.id} (via Discord)`);
        return done(usersView(client, `${user.username || user.id} can’t use the bot or the website anymore.`));
      } catch (err) { return done(usersView(client, err.message)); }
    }
    case 'uunb': {
      guard.unblockUser(i.values[0]);
      guard.log('unblocked user', i.values[0], '(via Discord)');
      return done(usersView(client, 'Unblocked.'));
    }
    case 'alert': {
      if (!alerts.TYPES[a]) throw deny();
      const on = alerts.alertSettings();
      alerts.saveAlertSettings({ ...on, [a]: !on[a] });
      guard.log('alerts changed', null, '(via Discord)');
      return done(alertsView());
    }
    case 'atest': {
      const sent = await alerts.alert(Object.keys(alerts.TYPES).find((t) => alerts.alertSettings()[t]) || 'newServer', 'Test alert', 'If you can read this, security alerts reach you. 🐈');
      return done(alertsView(sent ? 'Test alert sent. Check your DMs.' : 'Switch on at least one alert first.'));
    }
    case 'ptype': case 'pstatus': {
      const p = presence.read();
      presence.save(client, { ...p, [what === 'ptype' ? 'type' : 'status']: i.values[0] });
      guard.log('bot status', null, '(via Discord)');
      return done(statusView('Saved.', client));
    }
    case 'pfull': {
      const p = presence.read();
      presence.save(client, { ...p, full: !p.full });
      guard.log('bot status', null, '(via Discord)');
      return done(statusView('Saved.', client));
    }
    case 'ptext': return i.showModal(simpleModal('ptextm', 'Bot status text', 'What it says', presence.read().text));
    case 'ptextm': {
      presence.save(client, { ...presence.read(), text: i.fields.getTextInputValue('v') });
      guard.log('bot status', null, '(via Discord)');
      return done(statusView('Saved.', client));
    }
    default: return undefined;
  }
}

module.exports = { view, handle, SECTIONS, vmView, overviewView, serversView, serverView, confirmView, switchesView, cmdsOffView, usersView, alertsView, errorsView, statusView, logPanel, serverAction };
