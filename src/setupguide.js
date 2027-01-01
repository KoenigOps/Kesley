/**
 * Setup guide.
 *
 * A website-only guide for server administrators:
 *  - a "must do" list of 7 steps that the bot checks itself where it can (done / missing), with a manual tick for the
 *    steps it cannot check;
 *  - a "nice to know" page: folded sections that show per feature whether its module is on or off;
 *  - a pop-up on the server's overview, the first time an administrator opens it (shown once per server).
 *
 * Who: Administrator in Discord (the server owner included). Manage Server is not enough, because it does not cover
 * Manage Roles, Manage Channels, Manage Events and the like. Everything here is read from the bot's own view of the
 * server at the time of the request: nothing is asked from Discord and nothing is cached.
 *
 * Table setup_guide: one row per server. seen_at / seen_by: the pop-up was closed (per server, not per person).
 * ticks: the manual ticks as JSON, { "<step key>": <time in ms> }.
 */
const fmt = require('./fmt'); // shared, kept formatters
const { PermissionFlagsBits } = require('discord.js');
const config = require('./config');
const { db, getSettings } = require('./db');
const { MODULES } = require('./schema');

db.exec(`CREATE TABLE IF NOT EXISTS setup_guide (
  guild_id TEXT PRIMARY KEY,
  seen_at  INTEGER,
  seen_by  TEXT,
  ticks    TEXT
)`);

/**
 * The last bot version that changed what /botintro posts (the homelist, src/introtext.js). Step 7 is done when the
 * posted introduction is from this version or a later one. UPDATE THIS when the homelist changes: a test fails when
 * src/introtext.js changes and this line does not (it holds a fingerprint of the homelist).
 */
const INTRO_CHANGED_IN = '1.1.0';

/** The permissions step 1 checks, with the names Discord shows in Server Settings → Roles. */
const NEEDED = [
  ['ManageRoles', 'Manage Roles'],
  ['ManageChannels', 'Manage Channels'],
  ['ManageEvents', 'Manage Events'],
  ['BanMembers', 'Ban Members'],
  ['KickMembers', 'Kick Members'],
  ['ModerateMembers', 'Timeout Members'],
  ['ManageMessages', 'Manage Messages'],
];
/** What the bot needs to post an embed in a channel (the mod log and the staff reports are embeds). */
const POST_NEEDS = [['ViewChannel', 'View Channel'], ['SendMessages', 'Send Messages'], ['EmbedLinks', 'Embed Links']];
const MANUAL = ['look', 'intro']; // the steps that can be ticked by hand (intro: only while no introduction is on record)
const STEP_KEYS = ['permissions', 'modRoles', 'logChannel', 'automod', 'look', 'reports', 'intro'];

// one formatter for the whole process (making a date formatter on every call grows the process)
const DAY = fmt.dateFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const day = (ms) => DAY.format(new Date(ms));

const list = (v) => (Array.isArray(v) ? v : []);
const onOff = (v) => (v ? 'on' : 'off');
const names = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`);

/** Administrator in this server (the server owner counts, whatever their roles say). */
function isAdmin(guild, member) {
  if (!guild || !member) return false;
  if (guild.ownerId && guild.ownerId === member.id) return true;
  return Boolean(member.permissions?.has?.(PermissionFlagsBits.Administrator));
}

// ---------- the row per server ----------
function record(guildId) {
  const r = db.prepare('SELECT * FROM setup_guide WHERE guild_id = ?').get(guildId);
  let ticks = {};
  try { ticks = JSON.parse(r?.ticks || '{}') || {}; } catch { ticks = {}; }
  if (typeof ticks !== 'object' || Array.isArray(ticks)) ticks = {};
  return { seenAt: r?.seen_at || null, seenBy: r?.seen_by || null, ticks };
}
/** The pop-up was closed: it is not shown again for this server. The first close is the one that is kept. */
function markSeen(guildId, userId) {
  db.prepare(`INSERT INTO setup_guide (guild_id, seen_at, seen_by, ticks) VALUES (?, ?, ?, '{}')
    ON CONFLICT(guild_id) DO UPDATE SET seen_at = COALESCE(setup_guide.seen_at, excluded.seen_at), seen_by = COALESCE(setup_guide.seen_by, excluded.seen_by)`)
    .run(guildId, Date.now(), userId ? String(userId) : null);
}
/** Ticks or un-ticks a manual step. Returns false for a step that has no manual tick. */
function setTick(guildId, key, on) {
  if (!MANUAL.includes(key)) return false;
  const { ticks } = record(guildId);
  if (on) ticks[key] = Date.now(); else delete ticks[key];
  db.prepare(`INSERT INTO setup_guide (guild_id, ticks) VALUES (?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET ticks = excluded.ticks`).run(guildId, JSON.stringify(ticks));
  return true;
}

// ---------- step 1: the roles the bot hands out ----------
/**
 * Every role the settings tell the bot to give to members, from the modules that are switched on:
 * [{ id, from: ['Welcome & Goodbye (autoroles)', …] }]. Role panels made with /buttonroles in Discord keep their roles
 * in the buttons themselves, so they cannot be listed; sticky roles without a list give back any role.
 */
function handedOutRoles(settings, { all = false } = {}) { // all = also modules and parts that are off (the website's DA3 check): a role put in while it is off counts once it is on
  const out = new Map();
  const add = (id, from) => {
    if (!id || !/^\d{17,20}$/.test(String(id))) return;
    if (!out.has(String(id))) out.set(String(id), new Set());
    out.get(String(id)).add(from);
  };
  const on = (name) => Boolean(settings[name]) && Boolean(all || MODULES[name]?.alwaysOn || settings[name]?.enabled);
  const label = (name) => MODULES[name]?.label || name;
  const s = settings;
  if (on('welcome')) for (const r of list(s.welcome.autoRoles)) add(r, `${label('welcome')} (autoroles)`);
  if (on('verify')) { add(s.verify.verifiedRole, `${label('verify')} (verified role)`); add(s.verify.unverifiedRole, `${label('verify')} (role on join)`); }
  if (on('moderation') && (all || s.moderation.muteMode === 'muted role')) add(s.moderation.muteRole, `${label('moderation')} (Muted role)`);
  if (on('leveling')) {
    for (const r of list(s.leveling.roleRewards)) add(r?.roleId, `${label('leveling')} (level reward)`);
    add(s.leveling.firstPlaceRole, `${label('leveling')} (first place role)`);
    if (all || s.leveling.streakOn !== false) for (const r of list(s.leveling.streakRoles)) add(r?.role, `${label('leveling')} (streak role)`);
  }
  if (on('giveaways')) add(s.giveaways.winnerRole, `${label('giveaways')} (winners role)`);
  if (on('events')) add(s.events.attRoleDefault, `${label('events')} (attendee role for new events)`);
  if (on('birthdays')) add(s.birthdays.role, `${label('birthdays')} (birthday role)`);
  if (on('roletools')) for (const r of list(s.roletools.roleCommands)) add(r?.role, `${label('roletools')} (role command)`);
  if (on('invites')) for (const r of list(s.invites.labels)) add(r?.role, `${label('invites')} (invite label)`);
  if (on('games')) { add(s.games.potatoRole, `${label('games')} (hot potato joke role)`); add(s.games.countTopRole, `${label('games')} (top counter role)`); }
  if (on('stickyroles')) for (const r of list(s.stickyroles.onlyRoles)) add(r, label('stickyroles'));
  if (on('buttonroles')) for (const m of list(s.buttonroles.messages)) for (const e of list(m?.entries)) add(e?.role, `${label('buttonroles')} (“${String(m.name || 'Role message').slice(0, 40)}”)`);
  if (on('customcommands')) for (const r of require('./triggers').givenRoles(s)) add(r.id, `${label('customcommands')} (rule “${r.from}”)`);
  if (on('economy')) for (const it of list(s.economy.shop)) add(it?.role, `${label('economy')} (store item “${String(it?.name || '').slice(0, 40)}”)`);
  if (on('tickets')) {
    let panels = [];
    try { panels = require('./ticketpanels').panelsOf(s.tickets); } catch { panels = []; }
    for (const p of panels) for (const r of list(p?.openRoles)) add(r, `${label('tickets')} (panel “${String(p.name || '').slice(0, 40)}”)`);
    // The role buttons under a panel
    for (const p of panels) for (const b of list(p?.roleButtons)) add(b?.role, `${label('tickets')} (role button on panel “${String(p.name || '').slice(0, 40)}”)`);
  }
  if (on('applications')) {
    let forms = [];
    try { forms = require('./forms').getForms(s); } catch { forms = []; }
    for (const f of forms) {
      const from = `${label('applications')} (form “${String(f?.name || '').slice(0, 40)}”)`;
      add(f?.acceptRole, from);
      for (const r of list(f?.submitAddRoles)) add(r, from);
      for (const sec of list(f?.sections)) for (const q of list(sec?.questions)) for (const o of list(q?.options)) add(o?.role, from);
    }
  }
  return [...out].map(([id, from]) => ({ id, from: [...from] }));
}

/** Can the bot post an embed in this channel? Returns { channel, problem } where problem is a sentence or null. */
/**
 * The roles of a list the bot can't give in this server: a role of an integration, or one that is not below the bot's
 * own highest role. One function for "Needs attention" and the "Why isn't this working?" checker. handed: [{ id, from
 * }] (handedOutRoles()). Returns the same rows with their role; none when the bot's role isn't known.
 */
function blockedRoles(guild, handed) {
  const top = guild.members?.me?.roles?.highest;
  if (!top) return [];
  return handed.map((r) => ({ ...r, role: guild.roles.cache.get(r.id) }))
    .filter((r) => r.role && r.role.id !== guild.id && (r.role.managed || r.role.position >= top.position));
}

function postCheck(guild, channelId) {
  if (!channelId) return { channel: null, problem: 'No channel is picked yet.' };
  const channel = guild.channels?.cache?.get?.(channelId) || null;
  if (!channel) return { channel: null, problem: 'The channel that was picked no longer exists. Pick another one.' };
  const me = guild.members?.me;
  const perms = me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
  if (!perms) return { channel, problem: `The bot can’t see #${channel.name}.` };
  const missing = POST_NEEDS.filter(([flag]) => !perms.has(PermissionFlagsBits[flag])).map(([, name]) => name);
  if (missing.length) return { channel, problem: `The bot can’t post in #${channel.name}: it is missing ${names(missing)} in that channel.` };
  return { channel, problem: null };
}

/** "1.0.10" against "1.1.0": negative, zero or positive, like a sort function. */
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => Number(n) || 0); const pb = String(b || '').split('.').map((n) => Number(n) || 0);
  for (let k = 0; k < Math.max(pa.length, pb.length); k++) { const d = (pa[k] || 0) - (pb[k] || 0); if (d) return d; }
  return 0;
}
/** The saved record of /botintro post (the table belongs to modules/intro.js), or null. */
function introRecord(guildId) {
  try { return db.prepare('SELECT channel_id, version, updated_at FROM intro_posts WHERE guild_id = ?').get(guildId) || null; } catch { return null; } // the table is made when the intro module loads
}

// ---------- the must-do list ----------
/**
 * The 7 steps for this server, each:
 * { key, n, title, why, state: 'done' | 'missing', auto, canTick, ticked, lines: [{ tone: 'ok' | 'warn' | 'info', text }],
 *   fix, links: [{ href, label }] }
 * `state` is what counts: done by the bot's own check, or ticked by hand for a step that cannot be checked.
 */
function steps(guild, client) {
  const s = getSettings(guild.id);
  const { ticks } = record(guild.id);
  const base = `/servers/${guild.id}`;
  const me = guild.members.me;
  const roleName = (id) => guild.roles.cache.get(id)?.name;
  const out = [];
  const push = (step) => out.push({ auto: true, canTick: false, ticked: false, lines: [], links: [], fix: '', ...step, n: out.length + 1 });

  // 1. bot permissions and role position
  {
    const missing = NEEDED.filter(([flag]) => !me.permissions.has(PermissionFlagsBits[flag])).map(([, name]) => name);
    const top = me.roles.highest;
    const blocked = handedOutRoles(s).map((r) => ({ ...r, role: guild.roles.cache.get(r.id) }))
      .filter((r) => r.role && r.role.id !== guild.id && (r.role.managed || r.role.position >= top.position));
    const lines = [];
    lines.push(missing.length
      ? { tone: 'warn', text: `Missing permission${missing.length === 1 ? '' : 's'}: ${names(missing)}.` }
      : { tone: 'ok', text: `The bot has all ${NEEDED.length} permissions: ${names(NEEDED.map(([, n]) => n))}.` });
    if (blocked.length) {
      lines.push({ tone: 'warn', text: `The bot’s highest role${top.name ? ` (@${top.name})` : ''} is not above ${blocked.length === 1 ? 'this role' : 'these roles'}, so it can’t give ${blocked.length === 1 ? 'it' : 'them'}:` });
      for (const r of blocked.slice(0, 15)) lines.push({ tone: 'warn', text: `@${r.role.name}${r.role.managed ? ' (a role that Discord or another bot manages: no bot can give it)' : ''}, used by ${names(r.from.slice(0, 3))}${r.from.length > 3 ? ' and more' : ''}`, sub: true });
      if (blocked.length > 15) lines.push({ tone: 'warn', text: `…and ${blocked.length - 15} more.`, sub: true });
    } else {
      lines.push({ tone: 'ok', text: 'The bot’s role is above every role the settings tell it to give.' });
    }
    push({
      key: 'permissions', title: 'Bot permissions and role position',
      why: 'Without these the bot can’t give roles, lock channels, make events or moderate, and commands fail with “Missing Permissions”.',
      state: missing.length || blocked.length ? 'missing' : 'done', lines,
      fix: missing.length || blocked.length
        ? 'How to fix it in Discord: open Server Settings → Roles. '
          + (missing.length ? 'Click the bot’s own role, open Permissions and switch on what is missing. ' : '')
          + (blocked.length ? 'Then drag the bot’s role above every role it has to give: a bot can only give roles that sit below its own highest role. ' : '')
          + 'Save, and reload this page.'
        : '',
    });
  }

  // 2. moderator roles
  {
    const set = list(s.moderation.modRoles).filter((id) => guild.roles.cache.has(id));
    push({
      key: 'modRoles', title: 'Moderator roles',
      why: 'These roles count as staff: they can use the moderator commands without the Discord permission, and they approve things like trivia questions.',
      state: set.length ? 'done' : 'missing',
      lines: [set.length
        ? { tone: 'ok', text: `Moderator role${set.length === 1 ? '' : 's'}: ${names(set.slice(0, 8).map((id) => `@${roleName(id)}`))}${set.length > 8 ? ' and more' : ''}.` }
        : { tone: 'warn', text: 'No moderator role is picked yet.' },
      // A line about access (the website's access grid is a separate thing from these roles)
      { tone: 'info', text: 'These roles are about commands in Discord. Who may open this website is set under Access control: give a role or a member View or Edit on single modules.' }],
      links: [{ href: `${base}/m/moderation?tab=Settings#set-modRoles`, label: 'Pick moderator roles' }, { href: `${base}/access`, label: 'Access control' }],
    });
  }

  // 3. log channel (the moderation log; the Action Log is shown as information)
  {
    const log = postCheck(guild, s.moderation.logChannel);
    const lines = [log.problem ? { tone: 'warn', text: `Moderation log: ${log.problem}` } : { tone: 'ok', text: `Moderation log: #${log.channel.name}, and the bot can post there.` }];
    const al = s.logging;
    const alCh = al.channel ? guild.channels.cache.get(al.channel) : null;
    lines.push({ tone: 'info', text: `Action Log (deleted and edited messages, joins, role changes…): ${al.enabled ? `on${alCh ? `, main channel #${alCh.name}` : ', but no main channel is picked'}` : 'off'}. It is a separate module and not needed for this step.` });
    push({
      key: 'logChannel', title: 'Log channel',
      why: 'Every ban, kick, mute and warning is written here, so staff can look back at what happened and who did it.',
      state: log.problem ? 'missing' : 'done', lines,
      links: [{ href: `${base}/m/moderation?tab=Settings#set-logChannel`, label: 'Pick the moderation log channel' }, { href: `${base}/m/logging`, label: 'Action Log settings', minor: true }],
    });
  }

  // 4. AutoMod and link guards
  {
    const a = s.automod;
    const done = Boolean(a.enabled && a.scamLinks);
    const filters = [['Discord invites', a.antiInvite], ['all links', a.antiLink], ['CAPS', a.antiCaps], ['repeated messages', a.antiDuplicate], ['spam', a.antiSpam], ['glitchy text', a.antiZalgo]];
    const onList = filters.filter(([, v]) => v).map(([n]) => n); const offList = filters.filter(([, v]) => !v).map(([n]) => n);
    push({
      key: 'automod', title: 'AutoMod and link guards',
      why: 'Removes scam and phishing links, spam and invites by itself, also when no staff member is online.',
      state: done ? 'done' : 'missing',
      lines: [
        { tone: a.enabled ? 'ok' : 'warn', text: `Auto Moderation module: ${onOff(a.enabled)}.${a.enabled ? '' : ' Nothing below works until it is on.'}` },
        { tone: a.scamLinks ? (a.enabled ? 'ok' : 'info') : 'warn', text: `Scam and phishing link guard: ${onOff(a.scamLinks)}.` },
        { tone: 'info', text: `Adult website guard: ${onOff(a.adultLinks)}.` },
        { tone: 'info', text: `Filters on: ${onList.length ? names(onList) : 'none'}. Filters off: ${offList.length ? names(offList) : 'none'}.` },
      ],
      links: [{ href: `${base}/m/automod#set-scamLinks`, label: 'Open Auto Moderation' }],
    });
  }

  // 5. look and feel: the defaults are valid, so this is a manual tick
  {
    const sys = s.system;
    const prefix = sys.prefix || require('./prefixrules').DEFAULT;
    const lines = [
      { tone: 'info', text: sys.prefixOn === false ? `Prefix commands: off (the prefix is ${prefix}).` : `Prefix: ${prefix} (typed commands like ${prefix}roll).` },
      { tone: 'info', text: `Server time zone: ${s.timezones.defaultTimezone || require('./homezone').ZONE}.` },
    ];
    let voice = 'off (they are part of Troll & locks, which is switched off)';
    if (s.troll.enabled) {
      voice = 'available: staff can start one for 5 minutes with /uwulock bot, and members pick their own with /preferences';
      try {
        const lock = require('./botvoice').serverLock(guild.id);
        const label = lock ? (require('./textfx').VOICES[lock.voice] || [lock.voice])[0] : null;
        if (label) voice += `. Running right now: ${label}`;
      } catch { /* the bot voice is optional here */ }
    }
    lines.push({ tone: 'info', text: `Bot voices: ${voice}.` });
    const nick = String(me.nickname || sys.personalizer?.nick || '').trim(); // the name Discord shows now, else the one saved by the personalizer
    lines.push({ tone: 'info', text: nick ? `The bot’s name in this server: ${nick}.` : `The bot’s name in this server: ${client?.user?.username || 'the normal name'} (not changed).` });
    const ticked = Boolean(ticks.look);
    push({
      key: 'look', title: 'Look and feel',
      why: 'Members see these every day: the prefix of typed commands, the time zone of dates and times, and how the bot presents itself.',
      auto: false, canTick: true, ticked, state: ticked ? 'done' : 'missing',
      lines: [...lines, ticked ? { tone: 'ok', text: `Marked as done on ${day(ticks.look)}.` } : { tone: 'warn', text: 'The bot can’t check this one: look at the values above, change what you like, then mark it as done.' }],
      links: [
        { href: `${base}/m/system#set-prefix`, label: 'Prefix' }, { href: `${base}/m/timezones#set-defaultTimezone`, label: 'Time zone' },
        { href: `${base}/m/troll`, label: 'Troll & locks (bot voices)' }, { href: `${base}/server-settings?tab=personalizer`, label: 'Bot personalizer' },
      ],
    });
  }

  // 6. staff channel for message reports (Moderation → Message reports, built)
  {
    const rep = postCheck(guild, s.moderation.reportChannel);
    const modOn = Boolean(s.moderation.enabled);
    const lines = [rep.problem ? { tone: 'warn', text: rep.problem } : { tone: 'ok', text: `Reports go to #${rep.channel.name}, and the bot can post there.` }];
    if (!modOn) lines.push({ tone: 'warn', text: 'The Moderation module is switched off, so the report command is off too.' });
    push({
      key: 'reports', title: 'Staff channel for message reports',
      why: 'Without it, right-click a message → Apps → “Report message to staff” does nothing: the member is told that reporting isn’t set up.',
      state: rep.problem || !modOn ? 'missing' : 'done', lines,
      links: [{ href: `${base}/m/moderation?tab=Settings#set-reportChannel`, label: 'Pick the staff channel' }],
    });
  }

  // 7. /botintro refresh: checked from the saved record of the introduction when there is one, a manual tick when not
  {
    const rec = introRecord(guild.id);
    const where = rec ? (guild.channels.cache.get(rec.channel_id)?.name ? `#${guild.channels.cache.get(rec.channel_id).name}` : 'a channel that is gone') : null;
    const step = { key: 'intro', title: 'Bot introduction: /botintro refresh', why: 'The introduction tells members what the bot can do in this server. It only stays right when it is refreshed after changes.', links: [{ href: `${base}/m/intro`, label: 'Bot introduction settings' }] };
    if (rec) {
      const fresh = compareVersions(rec.version, INTRO_CHANGED_IN) >= 0;
      push({
        ...step, state: fresh ? 'done' : 'missing',
        lines: [
          { tone: fresh ? 'ok' : 'warn', text: `The introduction is in ${where}, last posted or refreshed on ${day(rec.updated_at)} with bot version ${rec.version || 'unknown'}.` },
          fresh
            ? { tone: 'info', text: 'It is up to date. Run /botintro refresh again after you switch modules on or off.' }
            : { tone: 'warn', text: `The list of features changed in version ${INTRO_CHANGED_IN}. Run /botintro refresh in Discord to update the messages.` },
        ],
      });
    } else {
      const ticked = Boolean(ticks.intro);
      push({
        ...step, auto: false, canTick: true, ticked, state: ticked ? 'done' : 'missing',
        lines: [
          { tone: 'info', text: 'No introduction is on record for this server. Run /botintro post in the channel where it should live; after that the bot checks this step itself.' },
          ticked ? { tone: 'ok', text: `Marked as done on ${day(ticks.intro)}.` } : { tone: 'warn', text: 'Don’t want an introduction channel? Then mark this step as done.' },
        ],
      });
    }
  }
  return out;
}

/** What the sidebar, the banner and the pop-up need: the steps, how many are left and whether the pop-up was seen. */
function status(guild, client) {
  const all = steps(guild, client);
  const rec = record(guild.id);
  const left = all.filter((st) => st.state !== 'done').length;
  return { steps: all, left, total: all.length, seen: Boolean(rec.seenAt), seenAt: rec.seenAt };
}

// ---------- the "nice to know" page ----------
/**
 * Folded sections, each with features: { name, text, module, state: 'on' | 'off' | 'always', note, links: [{ href, label }] }.
 * `module` is the real name of the module the feature belongs to (from schema.js), `state` is that module's switch
 * (or the feature's own switch where it has one: ban appeals, prefix commands).
 */
function niceToKnow(guild) {
  const s = getSettings(guild.id);
  const base = `/servers/${guild.id}`;
  const stateOf = (name) => (MODULES[name].alwaysOn ? 'always' : s[name].enabled ? 'on' : 'off');
  const chan = (id) => (id && guild.channels.cache.get(id) ? `#${guild.channels.cache.get(id).name}` : null);
  // A feature whose module is off gets a "Simple setup" link (when Simple setup can switch that module on)
  const simpleScope = require('./simplesetup').scopeOf;
  const simpleOf = (moduleName, state) => (state === 'off' && !s[moduleName].enabled && simpleScope(moduleName) === 'simple'
    ? `${base}/simple-setup/${moduleName}?back=${encodeURIComponent(`${base}/setup-guide/more`)}` : null);
  const f = (name, moduleName, text, links, extra = {}) => {
    const out = { name, module: MODULES[moduleName].label, moduleKey: moduleName, state: stateOf(moduleName), text, links, note: '', ...extra };
    out.simple = simpleOf(moduleName, out.state);
    return out;
  };
  const m = (name, tab) => `${base}/m/${name}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`;
  return [
    {
      key: 'community', title: 'Community', intro: 'Things that keep members busy and make the server feel alive.',
      features: [
        f('Leveling', 'leveling', 'Members earn XP for chatting, with level-up messages, role rewards, rank cards and a chatting streak.', [{ href: m('leveling'), label: 'Leveling settings' }]),
        f('Economy', 'economy', 'Coins that members earn and spend: daily money, work, a store and casino games.', [{ href: m('economy'), label: 'Economy settings' }]),
        f('Giveaways', 'giveaways', 'Give prizes away with a button or a 🎉 reaction; the bot picks the winners.', [{ href: m('giveaways'), label: 'Giveaways settings' }, { href: `${base}/giveaways`, label: 'Giveaways page' }]),
        f('Birthdays', 'birthdays', 'Members save their birthday; the bot congratulates them and can give a role for the day.', [{ href: m('birthdays'), label: 'Birthdays settings' }]),
        f('Starboard', 'starboard', 'Messages that get enough star reactions are reposted in a “best of” channel.', [{ href: m('starboard'), label: 'Starboard settings' }]),
        f('Trivia questions', 'games', '/game trivia asks questions from the Trivia queue, and members can suggest new ones with /trivia suggest.', [{ href: m('games', 'Trivia'), label: 'Games → Trivia' }, { href: `${base}/trivia`, label: 'Trivia queue' }],
          { note: s.games.triviaOn === false ? 'The trivia game itself is switched off (Games → Quick games).' : '' }),
        f('Question of the day', 'fun', 'One question a day in a channel you pick, with a thread for the answers; members can suggest questions.', [{ href: m('fun', 'Question of the day'), label: 'Fun → Question of the day' }], { state: s.fun.enabled && s.fun.qotdOn && s.fun.qotdChannel ? 'on' : 'off' }),
        f('Welcome channel', 'welcome', 'Greets new members in a channel you pick, and can give them roles when they join.', [{ href: `${m('welcome', 'Welcome')}#set-channel`, label: 'Welcome & Goodbye settings' }],
          { note: chan(s.welcome.channel) ? `Welcome channel: ${chan(s.welcome.channel)}.` : 'No welcome channel is picked yet.' }),
        f('Trivia staff channel', 'games', 'New trivia suggestions are posted in a staff channel with Approve and Deny buttons. Suggestions don’t work until a channel is picked.', [{ href: `${m('games', 'Trivia')}#set-triviaReviewChannel`, label: 'Pick the staff channel' }],
          { note: chan(s.games.triviaReviewChannel) ? `Staff channel: ${chan(s.games.triviaReviewChannel)}.` : 'No staff channel is picked yet.' }),
      ],
    },
    {
      key: 'safety', title: 'Safety', intro: 'Extra protection on top of the must-do steps.',
      features: [
        f('Verification', 'verify', 'New members must verify (a button, a code or a check on this website) before they can see the server.', [{ href: m('verify'), label: 'Verification settings' }]),
        f('Anti-raid', 'autoban', 'Watches who joins: an account score, rules for brand-new accounts and an alarm when many people join at once.', [{ href: m('autoban'), label: 'Autoban & Anti-raid settings' }]),
        f('Honeypot', 'honeypot', 'Trap channels that only spam bots and hacked accounts post in. Whoever posts there is handled at once.', [{ href: m('honeypot'), label: 'Honeypot settings' }]),
        f('Auto slowmode', 'moderation', 'A channel that gets very busy slows down by itself for a while: 5, 10 or 15 seconds between messages.', [{ href: m('moderation', 'Auto slowmode'), label: 'Moderation → Auto slowmode' }], { state: s.moderation.enabled && s.moderation.slowOn && (s.moderation.slowChannels || []).length ? 'on' : 'off' }),
        f('Ban appeals', 'moderation', 'Banned members can ask to be unbanned on this website; staff decide with buttons in a staff channel.', [{ href: m('moderation', 'Appeals'), label: 'Moderation → Appeals' }],
          { state: s.moderation.enabled && s.moderation.appealsEnabled ? 'on' : 'off', note: s.moderation.enabled ? '' : 'The Moderation module itself is switched off.' }),
        f('More Auto Moderation options', 'automod', 'Blocked words, limits for mentions, CAPS and emoji, rules for files, and roles and channels that are left alone.', [{ href: m('automod'), label: 'Auto Moderation settings' }, { href: `${base}/automod-rules`, label: 'Discord’s own AutoMod rules' }]),
        f('More link guard options', 'automod', 'A timeout after a scam link, the guard for adult websites, and your own list of blocked websites.', [{ href: `${m('automod')}#set-scamTimeoutMinutes`, label: 'Auto Moderation → Link guards' }]),
      ],
    },
    {
      key: 'roles', title: 'Roles and tickets', intro: 'Let members help themselves, and give staff a place for questions.',
      features: [
        f('Button roles and reaction roles', 'buttonroles', 'Role messages where members pick their own roles with buttons, reactions or a drop-down menu.', [{ href: `${base}/reaction-roles`, label: 'Build a role message' }, { href: m('buttonroles'), label: 'Reaction Roles settings' }]),
        f('Ticket panels', 'tickets', 'Support tickets: each panel has its own button, staff, form and opening hours.', [{ href: `${base}/ticket-panels`, label: 'Ticket panels' }, { href: m('tickets'), label: 'Tickets settings' }]),
        f('Application forms', 'applications', 'Forms that members fill in step by step, for example to become a moderator. Staff accept or deny them in a forum channel.', [{ href: `${base}/applications`, label: 'Application forms' }, { href: m('applications'), label: 'Applications settings' }]),
      ],
    },
    {
      key: 'look', title: 'Look and feel', intro: 'Make the bot fit your server.',
      features: [
        f('Custom commands', 'customcommands', 'Your own commands with a fixed reply, and an autoresponder that answers or reacts to keywords.', [{ href: m('customcommands'), label: 'Custom Commands settings' }]),
        f('Prefix commands', 'system', 'Simple commands also work typed, like k!roll. You choose the prefix.', [{ href: `${m('system')}#set-prefixOn`, label: 'Bot status & privacy → Prefix' }, { href: '/commands?view=prefix', label: 'List of typed commands' }],
          { state: s.system.prefixOn === false ? 'off' : 'on', note: s.system.prefixOn === false ? '' : `The prefix is ${s.system.prefix || require('./prefixrules').DEFAULT}.` }),
        f('Translation', 'translate', '/translate, a right-click on a message and, if you switch them on, flag reactions (DeepL limits: 3,000 chars/day per person, 10,000/day per server, 50,000/month across the bot). It needs a DeepL key or a LibreTranslate server in the bot’s .env file, which the bot owner sets.', [{ href: m('translate'), label: 'Translation settings' }]),
        f('Bot personalizer', 'system', 'Give the bot its own name, avatar, banner and bio in this server only.', [{ href: `${base}/server-settings?tab=personalizer`, label: 'Bot personalizer' }]),
      ],
    },
    {
      key: 'housekeeping', title: 'Housekeeping', intro: 'Good to know where these are before you need them.',
      features: [
        f('Export / import', 'system', 'Download all settings of this server as one file, restore them, or copy them to another server.', [{ href: `${base}/backup`, label: 'Export / import' }]),
        f('Backups', 'system', 'The bot copies its whole database once a day and keeps the newest copies. The bot owner looks after this.', [{ href: `${base}/backup`, label: 'See the last backup' }]),
        f('Privacy page', 'system', 'Members see and delete their own data with /privacy. The public Privacy page says what the bot stores.', [{ href: '/privacy', label: 'Privacy page' }, { href: m('system'), label: 'Bot status & privacy' }]),
        f('Temporary voice channels', 'tempvoice', 'Voice channels on demand: members join a lobby voice channel to get their own room with an in-channel button panel, removed automatically when empty.', [{ href: m('tempvoice'), label: 'Temporary voice channels' }]),
        f('Command permissions', 'permissions', 'Role and channel rules per command: who may use it, and where. You set them on the Commands page, next to cooldowns, private replies and the on/off switches.', [{ href: `${base}/commands`, label: 'Commands page' }, { href: m('permissions'), label: 'Command permissions settings' }]),
      ],
    },
  ];
}

module.exports = {
  isAdmin, steps, status, niceToKnow, record, markSeen, setTick, handedOutRoles, postCheck, compareVersions,
  INTRO_CHANGED_IN, NEEDED, POST_NEEDS, STEP_KEYS, MANUAL, version: config.version, blockedRoles,
};
