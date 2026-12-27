/**
 * The home page's explainer. Seven tabs, each with a small Discord channel that the visitor can click through: every
 * message in it is made by the bot's OWN code (the same functions that post in Discord) with invented sample members
 * and a sample server, so the page can never show something the bot doesn't do. Nothing is sent anywhere: all states
 * are made here once per start (on the first visit) and the page's script only switches between them
 * (public/homedemo.js). A test builds every state again from the builders and compares.
 *
 * Welcome · Events and sign-ups · Tickets and applications · Moderation and safety · Levels and economy · Giveaways ·
 * Quote cards and picture tools; the website named in each tab's "set up" line; the bot's real name and avatar, members
 * invented with initials; pictures the bot sends (rank card, quote card, caption) as PNGs from its own picture code
 * (GET /demo/<name>.png), messages as HTML through public/dcmock.js.
 *
 * Sample data only: no real server, member, channel or avatar. Times are made relative to the start and moved on in
 * whole days (`shift`) so a long-running bot still shows "tomorrow".
 */
const fmt = require('../fmt'); // shared, kept formatters
const { MODULES } = require('../schema');
const { fill } = require('../util');
const DC = require('./public/dcmock');

const DAY = 86400e3;
const SG = '100000000000000000'; // the sample server (no real server has this id)
const id = (n) => `4000000000000000${String(n).padStart(2, '0')}`; // sample members, as text (never a number)
const PEOPLE = {
  ana: { id: id(1), name: 'Ana', ini: 'A', hue: 152 }, max: { id: id(2), name: 'Max', ini: 'M', hue: 210 },
  sam: { id: id(3), name: 'Sam', ini: 'S', hue: 28 }, rin: { id: id(4), name: 'Rin', ini: 'R', hue: 280 },
  lee: { id: id(5), name: 'Lee', ini: 'L', hue: 340 }, mika: { id: id(6), name: 'Mika', ini: 'M', hue: 52 },
  tiger: { id: id(7), name: 'Tiger_ace', ini: 'T', hue: 12 }, spam: { id: id(8), name: 'fr33_n1tro_bot', ini: 'F', hue: 0 },
};
const ROLES = { veteran: ['300000000000000001', 'Veteran'], support: ['300000000000000002', 'Support'], members: ['300000000000000003', 'Members'] };
const CHANNELS = {
  welcome: ['200000000000000001', 'welcome'], events: ['200000000000000002', 'events'], support: ['200000000000000003', 'support'],
  general: ['200000000000000004', 'general'], squad: ['200000000000000005', 'squad-up'], trap: ['200000000000000006', 'dont-post-here'],
  memes: ['200000000000000007', 'memes'], rules: ['200000000000000008', 'rules'], comms: ['200000000000000009', 'Squad comms'],
  apply: ['200000000000000010', 'apply'], ticket: ['200000000000000011', 'support-0042'], appThread: ['200000000000000012', 'Staff application – Ana'],
};
const SERVER = 'Squad HQ';
const MEMBERS = 128;

/** The pictures the demos show (what the bot sends as a file), drawn on the first ask; width and height as the page shows them. */
const PICS = {
  rank: { w: 640, h: 193, alt: 'Rank card: Ana, level 5, rank #3, 240 of 600 XP to the next level' },
  quote: { w: 640, h: 336, alt: 'Quote card: “I didn’t miss, the map moved.” Tiger_ace' },
  caption: { w: 480, h: 429, alt: 'A sample picture of hills and a sun with the caption “me after one ammo rack hit”' },
};

// ---------- stand-ins for the sample server and its members (only what the builders read) ----------
function guildStub(client) {
  const roles = new Map(Object.values(ROLES).map(([rid, name]) => [rid, { id: rid, name, position: 1 }]));
  const g = { id: SG, name: SERVER, memberCount: MEMBERS, client, roles: { cache: roles }, channels: { cache: new Map() } };
  g.members = { cache: new Map(), me: { displayName: require('../identity').name(client) } };
  return g;
}
const avatarFile = (key) => `attachment://demo-avatar-${key}.png`; // a marker: drawn as the member's initials on the page
function memberStub(key, guild) {
  const p = PEOPLE[key];
  const user = { id: p.id, username: p.name.toLowerCase(), globalName: p.name, bot: false, displayAvatarURL: () => avatarFile(key), toString: () => `<@${p.id}>` };
  return { id: p.id, user, displayName: p.name, guild, roles: { cache: new Map() }, toString: () => `<@${p.id}>`, displayAvatarURL: () => avatarFile(key) };
}

/** A member's initials on a coloured circle, as a small SVG (the welcome embed's picture of the member). */
function initialsSvg(key) {
  const p = PEOPLE[key] || { ini: '?', hue: 0 };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" rx="40" fill="hsl(${p.hue} 45% 42%)"/><text x="40" y="53" font-family="sans-serif" font-size="38" font-weight="700" text-anchor="middle" fill="#fff">${p.ini}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// ---------- the bot's payloads → what dcmock.js draws ----------
const json = (x) => (x && typeof x.toJSON === 'function' ? x.toJSON() : x);
const fixUrl = (u) => {
  const m = /^attachment:\/\/demo-avatar-(\w+)\.png$/.exec(String(u || ''));
  return m ? initialsSvg(m[1]) : u;
};
function embedOf(e) {
  const d = json(e) || {};
  const out = {};
  if (d.color !== undefined) out.color = d.color;
  if (d.author?.name) out.author = { name: d.author.name };
  for (const k of ['title', 'description']) if (d[k]) out[k] = d[k];
  if (d.fields?.length) out.fields = d.fields.map((f) => ({ name: f.name, value: f.value, ...(f.inline ? { inline: true } : {}) }));
  if (d.thumbnail?.url) out.thumbnail = { url: fixUrl(d.thumbnail.url) };
  if (d.image?.url) out.image = { url: fixUrl(d.image.url) };
  if (d.footer?.text) out.footer = { text: d.footer.text, ...(d.timestamp ? { ts: Date.parse(d.timestamp) } : {}) };
  return out;
}
/** acts: { customId or label → the demo's action id } for buttons that do something in this demo. */
function msgOf(payload, acts = {}) {
  const p = typeof payload === 'string' ? { content: payload } : payload || {};
  const out = {};
  if (p.content) out.content = p.content;
  const embeds = (p.embeds || []).map(embedOf);
  if (embeds.length) out.embeds = embeds;
  const rows = (p.components || []).map((r) => (json(r).components || []).map((c) => {
    if (c.type === 3) return { type: 'select', placeholder: c.placeholder };
    const b = { style: c.style };
    if (c.label) b.label = c.label;
    if (c.emoji) b.emoji = c.emoji.id ? { id: c.emoji.id, name: c.emoji.name, animated: c.emoji.animated } : { name: c.emoji.name };
    if (c.disabled) b.disabled = true;
    const act = acts[c.custom_id] || acts[c.label] || (c.emoji && acts[c.emoji.name]);
    if (act) b.act = act;
    return b;
  })).filter((r) => r.length).map((components) => ({ components }));
  if (rows.length) out.components = rows;
  return out;
}

/** A scene: a little state machine of channel views. add(id, messages, acts, extra); act: [to, say, label (= a bar button)]. */
function scene(sid, title, chan, start) {
  const S = {};
  return {
    add(stateId, msgs, acts = {}, extra = {}) { S[stateId] = { msgs, acts, ...extra }; return this; },
    done: () => ({ id: sid, title, chan, start, S }),
  };
}

// ---------- the tabs ----------
function build(client, { now = Date.now() } = {}) {
  const guild = guildStub(client);
  const at = (minutesAgo) => now - minutesAgo * 60e3;
  const bot = { name: require('../identity').name(client), avatar: require('../identity').icon(client) };
  const m = (who, msg, more = {}) => ({ a: who, msg, at: more.at ?? at(1), ...more });
  const tabs = [];

  // 1. Welcome: modules/welcome.js build() with the default settings (embed, the member's picture)
  {
    const W = require('../modules/welcome')._internal;
    const s = { ...MODULES.welcome.defaults };
    const ana = memberStub('ana', guild);
    const vars = { user: `<@${PEOPLE.ana.id}>`, username: 'ana', server: SERVER, memberCount: MEMBERS };
    const hello = W.build(s, fill(W.pickText(s, null, false), vars), ana);
    const bye = W.build(s, fill(W.pickText(s, null, true), vars), ana, { goodbye: true });
    const sc = scene('welcome', 'Welcome', CHANNELS.welcome[1], 'w0')
      .add('w0', [m('max', { content: 'gg everyone, see you tonight' }, { at: at(30) })], { join: ['w1', 'Ana joined. The bot welcomes her in #welcome.', 'Ana joins the server'] })
      .add('w1', [m('max', { content: 'gg everyone, see you tonight' }, { at: at(30) }), m('bot', msgOf(hello))], { leave: ['w2', 'Ana left. The bot says goodbye.', 'Ana leaves again'] })
      .add('w2', [m('max', { content: 'gg everyone, see you tonight' }, { at: at(30) }), m('bot', msgOf(hello)), m('bot', msgOf(bye))], {});
    tabs.push({
      key: 'welcome', label: 'Welcome', emoji: '👋',
      text: 'Greets every new member in the channel you pick, as a card or plain text, and says goodbye when someone leaves.',
      setup: { what: 'the channel, the text (with {user}, {server} and more), card or plain text, a banner, roles to give', where: [MODULES.welcome.label] },
      scenes: [sc.done()],
    });
  }

  // 2. Events and sign-ups: modules/events.js render() with sign-ups; the Time Finder's poll (timefinder.js + utility.js pollView())
  {
    const E = require('../modules/events')._internal;
    const O = require('../eventoptions');
    const TF = require('../timefinder');
    const U = require('../modules/utility')._internal;
    const start = Math.floor(now / DAY) * DAY + DAY + 19 * 3600e3; // tomorrow 19:00 UTC (20:00 in Amsterdam in winter)
    const ev = eventSample(start);
    const opts = O.builtin(SG);
    const rowsFor = (st) => eventRows(st, opts);
    const post = (st) => msgOf(E.render(ev, { options: opts, rows: rowsFor(st) }), { 'events:rsvp:42:0': 'going', 'events:rsvp:42:1': 'maybe', 'events:rsvp:42:2': 'no' });
    const sc = scene('event', 'Event post', CHANNELS.events[1], 'none|in');
    // Ana's sign-up × whether Rin still comes, every state the clicks can reach; the rules are the bot's own
    // (eventoptions.click() and fill(); a test clicks the real ones on a database and compares every step)
    for (const key of eventStates()) {
      const acts = {};
      for (const pick of ['going', 'maybe', 'no']) { const next = eventClick(key, pick); acts[pick] = [next, eventSay(key, next)]; }
      if (key.endsWith('|in')) { const next = eventRinOut(key); acts.rinout = [next, eventSay(key, next, true), 'Rin can’t make it']; }
      sc.add(key, [m('max', { content: 'Game night tomorrow, sign up below 👇' }, { at: at(12) }), m('bot', post(key), { at: at(11) })], acts);
    }
    // the Time Finder: sample members in four time zones, the bot's own bestTimes() picks the times
    const zones = ['Europe/Amsterdam', 'Europe/Amsterdam', 'Europe/London', 'America/New_York', 'Asia/Singapore'];
    const r = TF.bestTimes(zones.map((tz) => ({ tz })), { from: start, to: start + 3 * DAY, length: 2 * 3600e3, dayTz: 'Europe/Amsterdam' });
    const f = { id: 7, guild_id: SG, channel_id: CHANNELS.events[0], host_id: PEOPLE.max.id, title: 'Squad night', hidden: 0, poll_ms: DAY, tz: 'Europe/Amsterdam', role_id: null };
    const poll = TF.newPoll(f, r, TF.topLine(r.picks[0], r.total), now);
    const base = [2, 3, 1].slice(0, r.picks.length);
    const tally = (mine) => ({ votes: base.map((n, k) => ({ choice: k, n: n + (mine.includes(k) ? 1 : 0) })), voters: 4 + (mine.length ? 1 : 0) });
    const ping = TF.pollLine(f, [PEOPLE.max, PEOPLE.rin, PEOPLE.sam, PEOPLE.lee, PEOPLE.ana].map((p) => `<@${p.id}>`).join(' '));
    const pollMsg = (mine) => msgOf({ content: ping, ...U.pollView(poll, tally(mine)) }, Object.fromEntries(base.map((_, k) => [`utility:vote:${k}`, `v${k}`])));
    const tf = scene('timefinder', 'Time Finder poll', CHANNELS.events[1], 'v');
    const subsets = [[]];
    for (let k = 0; k < base.length; k++) for (const s of [...subsets]) subsets.push([...s, k]);
    for (const mine of subsets) {
      const acts = {};
      for (let k = 0; k < base.length; k++) {
        const next = mine.includes(k) ? mine.filter((x) => x !== k) : [...mine, k].sort();
        const votes = tally(next).votes[k].n;
        acts[`v${k}`] = [`v${next.join('')}`, `${mine.includes(k) ? 'Vote removed' : 'Ana voted'} for time ${k + 1}: ${votes} vote${votes === 1 ? '' : 's'}.`, null, `Vote for time ${k + 1}`]; // [3]: the button's name (it shows only a number)
      }
      tf.add(`v${mine.join('')}`, [m('bot', pollMsg(mine), { at: at(40) })], acts);
    }
    tabs.push({
      key: 'events', label: 'Events and sign-ups', emoji: '📅',
      text: 'Post an event with sign-up buttons. A full event gets a waiting list, and when a spot frees up the next member moves up by themselves. The Time Finder picks times that suit everyone’s time zone and lets the squad vote.',
      setup: { what: 'the events channel, the sign-up buttons and their names, a waiting list, reminders, a calendar page', where: [MODULES.events.label, 'Create event'] },
      scenes: [sc.done(), tf.done()],
    });
  }

  // 3. Tickets and applications: modules/tickets.js panelMessage() / welcomeMessage() / claimedNote(); applications.js applyPanel() / questionEmbed()
  {
    const TK = require('../modules/tickets')._internal;
    const TP = require('../ticketpanels');
    const panel = TP.cleanPanel({ ...TP.TEMPLATES.support.panel, id: 'demo-support', supportRoles: [ROLES.support[0]] });
    const panelPost = msgOf(TK.panelMessage(guild, panel), { 'tickets:p:demo-support': 'open' });
    const ana = memberStub('ana', guild).user;
    const vars = TK.varsFor(guild, ana, 42, panel);
    const first = (claimed) => {
      const w = TK.welcomeMessage(panel, vars, { creatorId: PEOPLE.ana.id, pingRoles: [ROLES.support[0]], filled: [{ q: panel.questions?.[0]?.label || 'What do you need help with?', a: 'I can’t see #squad-up since this morning.' }] });
      if (claimed) w.components = TK.ticketButtons(panel, { claimed_by: PEOPLE.max.id });
      return msgOf(w, { 'tickets:claim': 'claim' });
    };
    const claimed = msgOf(TK.claimedNote(panel, `<@${PEOPLE.max.id}>`));
    const tk = scene('ticket', 'Ticket panel', CHANNELS.support[1], 't0')
      .add('t0', [m('bot', panelPost, { at: at(600) })], { open: ['t1', 'Ana opened ticket 0042. A private thread opens with the bot’s first message.'] })
      .add('t1', [m('bot', panelPost, { at: at(600) }), { thread: CHANNELS.ticket[1] }, m('bot', first(false))], { claim: ['t2', 'Max claimed the ticket.'] })
      .add('t2', [m('bot', panelPost, { at: at(600) }), { thread: CHANNELS.ticket[1] }, m('bot', first(true)), m('bot', claimed)], {});
    // applications: a small form whose first question is a choice (buttons), as the form builder makes it
    const AP = require('../modules/applications')._internal;
    const F = require('../forms');
    const form = F.normalizeForm({
      id: 'demo-staff', name: 'Staff application', description: 'Help us run the server: moderators and event staff.',
      sections: [{ title: 'About you', questions: [
        { id: 'q_team', type: 'choice', text: 'Which team would you like to join?', options: ['Moderators', 'Event staff'], required: true },
        { id: 'q_why', type: 'long', text: 'Why do you want to help?', required: true },
      ] }],
    });
    const applyPost = msgOf(AP.applyPanel([form]), { 'applications:start:demo-staff': 'apply' });
    const q = F.visibleQuestions(form, {})[0];
    const session = { history: [], answers: {} };
    const question = msgOf({ embeds: [AP.questionEmbed(form, session, q)], components: [...AP.answerComponents(q, undefined), AP.navRow(session, q)] });
    const ap = scene('apply', 'Applications', CHANNELS.apply[1], 'a0')
      .add('a0', [m('bot', applyPost, { at: at(900) })], { apply: ['a1', 'Ana started the staff application. The first question opens in a private thread.'] })
      .add('a1', [m('bot', applyPost, { at: at(900) }), { thread: CHANNELS.appThread[1] }, m('bot', question)], {});
    tabs.push({
      key: 'tickets', label: 'Tickets and applications', emoji: '🎫',
      text: 'Members open a ticket with one click and get a private thread with your staff. Staff applications ask their questions step by step, and staff accept or deny with a button.',
      setup: { what: 'panels with their buttons, questions and staff roles; application forms and who reviews them', where: [MODULES.tickets.label, MODULES.applications.label] },
      scenes: [tk.done(), ap.done()],
    });
  }

  // 4. Moderation and safety: automod.js scamNotice(), lockdown.js noticePayload(), honeypot.js warningPayload()
  {
    const AM = require('../modules/automod')._internal;
    const LD = require('../lockdown');
    const HP = require('../modules/honeypot')._internal;
    const chat = m('max', { content: 'anyone up for a few rounds tonight?' }, { at: at(6) });
    const scam = m('sam', { content: 'free nitro for everyone 🎁 https://discord-gift.example/claim' }, { at: at(1) });
    const link = scene('links', 'Link guard', CHANNELS.general[1], 'l0')
      .add('l0', [chat], { scam: ['l1', 'Sam’s account posted a scam link.', 'A hacked account posts a scam link'] })
      .add('l1', [chat, scam], { guard: ['l2', 'The scam link is gone. The bot says why.', 'Let the link guard act'] })
      .add('l2', [chat, { gone: 'Sam’s message was removed.' }, m('bot', msgOf(AM.scamNotice(`<@${PEOPLE.sam.id}>`)))], {});
    const notice = 'The server is locked for a moment while staff clean up a raid. Hang tight!';
    const list = (locked) => ['general', 'squad', 'memes', 'events'].map((k) => ({ name: CHANNELS[k][1], locked }));
    const lock = scene('lockdown', 'Lockdown', CHANNELS.general[1], 'k0')
      .add('k0', [chat], { lock: ['k1', 'Lockdown started: 4 channels are locked and the bot posts the message in each.', 'Start a lockdown'] }, { list: list(false) })
      .add('k1', [chat, m('bot', msgOf(LD.noticePayload(notice)))], {}, { list: list(true) });
    // the warning reads the server's own settings: the sample server has the defaults (softban, the counter on)
    const honey = (n) => msgOf(HP.warningPayload(guild, CHANNELS.trap[0], n));
    const trap = scene('honeypot', 'Honeypot', CHANNELS.trap[1], 'h0')
      .add('h0', [m('bot', honey(12), { at: at(3000) })], { bait: ['h1', 'A spam bot posted in the trap channel.', 'A spam bot posts here'] })
      .add('h1', [m('bot', honey(12), { at: at(3000) }), m('spam', { content: 'Hey! Check out my free giveaway 🎁 https://free-nitro.example' })], { catch: ['h2', 'The spam bot was caught: its message is gone and the counter went up to 13.', 'Let the honeypot act'] })
      .add('h2', [m('bot', honey(13), { at: at(3000) }), { gone: `The spam bot’s message was removed, and the account was ${HP.ACTION_TEXT ? HP.ACTION_TEXT.softban.past : 'kicked'}.` }], {});
    tabs.push({
      key: 'moderation', label: 'Moderation and safety', emoji: '🛡️',
      text: 'The link guard removes scam links (hacked accounts post them too) and warns everyone. A lockdown locks your channels in one go and opens them again exactly as they were. A honeypot channel catches spam bots that post everywhere.',
      setup: { what: 'which links and words are blocked, the channels a lockdown locks and its message, the trap channel and what happens there', where: [MODULES.automod.label, MODULES.moderation.label, MODULES.honeypot.label] },
      scenes: [link.done(), lock.done(), trap.done()],
      note: 'In this demo a locked channel gets a 🔒. In Discord the channel looks the same, but members can’t send messages in it.',
    });
  }

  // 5. Levels and economy: leveling.js levelUpText(), the rank card (rankcard.js, /stats rank), economy.js dailyReply() (/earn daily)
  {
    const L = require('../modules/leveling')._internal;
    const EC = require('../modules/economy')._internal;
    const ana = memberStub('ana', guild);
    const lvl = L.levelUpText(MODULES.leveling.defaults.message, { member: ana, level: 5, xp: 1490, earned: { roleId: ROLES.veteran[0] } });
    const es = { ...MODULES.economy.defaults };
    const daily = msgOf(EC.dailyReply(SG, es, { added: es.dailyAmount + es.streakBonus * 2, reward: es.dailyAmount + es.streakBonus * 2, streak: 3, bonus: es.streakBonus * 2 }));
    const chat = m('ana', { content: 'that last match was so close, gg' });
    const lv = scene('levels', 'Levels and coins', CHANNELS.general[1], 'x0')
      .add('x0', [m('max', { content: 'gg all' }, { at: at(3) })], { msg: ['x1', 'Ana chatted and reached level 5. She also earned the Veteran role.', 'Ana chats and levels up'] });
    const base = [m('max', { content: 'gg all' }, { at: at(3) }), chat, m('bot', msgOf(lvl))];
    const rankMsg = m('bot', { content: '' }, { used: { by: 'ana', cmd: '/stats rank' }, pics: [pic('rank')] });
    const dailyMsg = m('bot', daily, { used: { by: 'ana', cmd: '/earn daily' } });
    lv.add('x1', base, { rank: ['x2', 'Ana used /stats rank: her rank card.', 'Ana uses /stats rank'], daily: ['x3', 'Ana used /earn daily and got her coins.', 'Ana uses /earn daily'] })
      .add('x2', [...base, rankMsg], { daily: ['x4', 'Ana used /earn daily and got her coins.', 'Ana uses /earn daily'] })
      .add('x3', [...base, dailyMsg], { rank: ['x4', 'Ana used /stats rank: her rank card.', 'Ana uses /stats rank'] })
      .add('x4', [...base, rankMsg, dailyMsg], {});
    tabs.push({
      key: 'levels', label: 'Levels and economy', emoji: '⭐',
      text: 'Members earn XP for chatting and in voice, reach levels and earn reward roles. Coins come from /earn daily, work, games and level-ups, and buy things in your server’s store.',
      setup: { what: 'how much XP, the level-up text and where it goes, reward roles; the coin amounts, the currency and the store', where: [MODULES.leveling.label, MODULES.economy.label] },
      scenes: [lv.done()],
    });
  }

  // 6. Giveaways: giveaways.js giveawayEmbed() and joinRow(), the "entered" answer and the winner message (their texts)
  {
    const GW = require('../modules/giveaways')._internal;
    const entrants = [PEOPLE.max, PEOPLE.rin, PEOPLE.sam, PEOPLE.lee, PEOPLE.mika].map((p) => p.id);
    const g = { id: 9, guild_id: SG, prize: 'Premium vehicle of your choice', description: null, host_id: PEOPLE.max.id, winners: 1, ends_at: now + 2 * DAY, use_buttons: 1, entrants: JSON.stringify(Array.from({ length: 11 }, (_, k) => k < 5 ? entrants[k] : id(20 + k))), required_role: null, allowed_roles: '[]', daily_entries: 0, image: null };
    const withAna = { ...g, entrants: JSON.stringify([...JSON.parse(g.entrants), PEOPLE.ana.id]) };
    const post = (x, winners) => msgOf({ embeds: [GW.giveawayEmbed(x, winners)], components: GW.joinRow(x, Boolean(winners)) }, { [`giveaways:join:${g.id}`]: 'enter' });
    const entered = msgOf(GW.T(SG, 'entered', { prize: g.prize, entries: 1, bonusText: '' }));
    const ended = { ...withAna, ends_at: now };
    const won = msgOf({ content: GW.T(SG, 'win', { winners: `<@${PEOPLE.ana.id}>`, prize: g.prize, host: `<@${PEOPLE.max.id}>` }) });
    const sc = scene('giveaway', 'Giveaway', CHANNELS.general[1], 'g0')
      .add('g0', [m('bot', post(g), { at: at(60) })], { enter: ['g1', 'Ana entered the giveaway: 12 entries.'] })
      .add('g1', [m('bot', post(withAna), { at: at(60) }), m('bot', entered, { eph: true })], { end: ['g2', 'The giveaway ended. Ana won.', 'Skip to the end'] })
      .add('g2', [m('bot', post(ended, `<@${PEOPLE.ana.id}>`), { at: at(60) }), m('bot', won)], {});
    tabs.push({
      key: 'giveaways', label: 'Giveaways', emoji: '🎉',
      text: 'Start a giveaway with a prize, a number of winners and an end time. Members enter with one click; the bot draws the winners at the end and can draw again.',
      setup: { what: 'the prize, winners, end time, who may enter, bonus entries for roles', where: [`${MODULES.giveaways.label} → New giveaway`] },
      scenes: [sc.done()],
    });
  }

  // 7. Quote cards and picture tools: quotecard.js (Make it a quote) and imagetools.js caption() (/image caption)
  {
    const said = m('tiger', { content: 'I didn’t miss, the map moved.' }, { at: at(5) });
    const Q = require('../quote');
    const quote = m('bot', msgOf({ components: Q.lookRow(PEOPLE.ana.id, '1', quoteStyle()) }), { used: { by: 'ana', cmd: 'Make it a quote' }, pics: [pic('quote')] });
    const cap = m('bot', {}, { used: { by: 'max', cmd: '/image caption' }, pics: [pic('caption')] });
    const sc = scene('pictures', 'Quote cards and pictures', CHANNELS.memes[1], 'p0')
      .add('p0', [said], { quote: ['p1', 'Ana made Tiger_ace’s message a quote card.', 'Right-click → Apps → Make it a quote'], caption: ['p2', 'Max captioned a picture.', 'Max uses /image caption'] })
      .add('p1', [said, quote], { caption: ['p3', 'Max captioned a picture.', 'Max uses /image caption'] })
      .add('p2', [said, cap], { quote: ['p3', 'Ana made Tiger_ace’s message a quote card.', 'Right-click → Apps → Make it a quote'] })
      .add('p3', [said, quote, cap], {});
    tabs.push({
      key: 'pictures', label: 'Quote cards and picture tools', emoji: '🖼️',
      text: 'Turn any message into a quote card, or caption, meme and filter a picture or avatar, also as a GIF. Members pick the look themselves.',
      setup: { what: 'which picture tools are on, and where', where: [MODULES.image.label] },
      scenes: [sc.done()],
    });
  }

  return { tabs, bot, now };
}

/** The sample event of the Events tab (the fields render() reads, as previewPost() fills them). */
function eventSample(start) {
  return {
    id: 42, guild_id: SG, channel_id: CHANNELS.events[0], host_id: PEOPLE.max.id, title: 'Game night',
    description: 'Two hours of games together. Bring a headset and a snack.', starts_at: start, duration: 2 * 3600e3, max_going: 4,
    location: `<#${CHANNELS.comms[0]}>`, repeat: null, timezone: 'Europe/Amsterdam', multi: 0, need_role: null, closes_at: null, status: 'open',
    signups_closed: 0, cover: null, message_id: null, discord_event_id: null, repeat_every: null, repeat_left: null, repeat_until: null,
    repeat_anchor: start, keep_signups: 0, att_role: null, att_role_at: 'signup', theme: null,
  };
}
/**
 * The Events tab's states: "<what Ana holds>[+w]|<in or out>": Ana holds nothing, Going, Maybe or Can't, "+w" when she
 * also waits for a spot in Going, and whether Rin still comes. Max (the host), Rin, Sam and Lee fill the 4 spots; Mika is a
 * maybe. The built-in three, one choice, the waiting list on (the defaults).
 */
const parseEv = (key) => { const [a, rin] = key.split('|'); const [hold, w] = a.split('+'); return { hold, wait: w === 'w', rin }; };
const keyEv = ({ hold, wait, rin }) => `${hold}${wait ? '+w' : ''}|${rin}`;
/** One click of Ana (eventoptions.click() for one choice, then fill() when a spot was freed). */
function eventClick(key, pick) {
  const s = parseEv(key);
  if (pick === 'going' && s.wait) return keyEv({ ...s, wait: false }); // click again = leave the waiting list
  if (pick === s.hold) return keyEv({ ...s, hold: 'none' }); // click again = undo (a freed spot: nobody else waits)
  if (pick === 'no') return keyEv({ ...s, hold: 'no', wait: false }); // Can't clears everything else
  const room = pick === 'maybe' || s.rin === 'out'; // Going holds 4: Max, Sam, Lee and Rin while Rin comes
  if (room) return keyEv({ ...s, hold: pick, wait: false });
  return keyEv({ ...s, hold: s.hold === 'no' ? 'none' : s.hold, wait: true }); // full: wait, keep a Maybe
}
/** Rin can't make it: her spot goes to the first on the waiting list (fill(); one choice: the new option replaces the old). */
function eventRinOut(key) {
  const s = parseEv(key);
  return keyEv(s.wait ? { hold: 'going', wait: false, rin: 'out' } : { ...s, rin: 'out' });
}
/** Every state the clicks reach from the start. */
function eventStates() {
  const seen = ['none|in'];
  for (let k = 0; k < seen.length; k += 1) {
    const next = ['going', 'maybe', 'no'].map((p) => eventClick(seen[k], p));
    if (seen[k].endsWith('|in')) next.push(eventRinOut(seen[k]));
    for (const n of next) if (!seen.includes(n)) seen.push(n);
  }
  return seen;
}
function eventSay(from, to, rinLeft = false) {
  const a = parseEv(from); const b = parseEv(to);
  const going = 3 + (b.rin === 'in' ? 1 : 0) + (b.hold === 'going' ? 1 : 0);
  if (rinLeft) return a.wait ? 'Rin can’t make it. Ana moves up from the waiting list: 4 going.' : `Rin can’t make it. ${going} going, a spot is free.`;
  if (b.wait && !a.wait) return `The event is full: Ana is on the waiting list${b.hold === 'maybe' ? ' and stays a maybe until a spot frees up' : ''}.`;
  if (a.wait && !b.wait && a.hold === b.hold) return 'Ana left the waiting list.';
  if (b.hold === 'going') return `Ana is now going. ${going} going.`;
  if (b.hold === 'maybe') return 'Ana is now a maybe. 2 maybe.';
  if (b.hold === 'no') return `Ana can’t come. ${going} going.`;
  return `Ana took back her answer. ${going} going.`;
}
/** The sign-up rows for a state, in the order they were made (the host first). */
function eventRows(key, opts) {
  const { hold, wait, rin } = parseEv(key);
  const O = require('../eventoptions');
  const row = (who, opt, waiting = false, n = 0) => ({ event_id: 42, user_id: PEOPLE[who].id, status: O.statusWord(opts[opt], waiting), at: 1000 + n, option: opt });
  const rows = [row('max', 0, false, 1), row('rin', rin === 'in' ? 0 : 2, false, rin === 'in' ? 2 : 9), row('sam', 0, false, 3), row('lee', 0, false, 4), row('mika', 1, false, 5)];
  const pos = { going: 0, maybe: 1, no: 2 };
  if (hold !== 'none') rows.push(row('ana', pos[hold], false, 6));
  if (wait) rows.push(row('ana', 0, true, 7));
  return rows.sort((a, b) => a.at - b.at);
}

/** The look a quote card has for a member who never picked one (quote.js styleOf(): the standard look). */
const quoteStyle = () => require('../quote').styleOf(SG, PEOPLE.ana.id);
const pic = (name) => ({ src: `/demo/${name}.png?v=${encodeURIComponent(require('../config').version || '')}`, w: PICS[name].w, h: PICS[name].h, alt: PICS[name].alt });

// ---------- the pictures (drawn by the bot's picture code on the first ask, kept for the life of the process) ----------
const CAPTION_TEXT = 'me after one ammo rack hit';
const SAMPLE_W = 480;
const SAMPLE_H = 300;
const pngs = new Map();

/** A generic sample picture: a sky, two hills and a sun (drawn here: no outside picture). */
function samplePicture(lib) {
  const c = lib.createCanvas(SAMPLE_W, SAMPLE_H);
  const x = c.getContext('2d');
  const sky = x.createLinearGradient(0, 0, 0, SAMPLE_H);
  sky.addColorStop(0, '#7cc4f0'); sky.addColorStop(1, '#d9f0ff');
  x.fillStyle = sky; x.fillRect(0, 0, SAMPLE_W, SAMPLE_H);
  x.fillStyle = '#ffd25a'; x.beginPath(); x.arc(370, 80, 38, 0, Math.PI * 2); x.fill();
  x.fillStyle = '#5aa55f'; x.beginPath(); x.ellipse(120, 300, 260, 120, 0, 0, Math.PI * 2); x.fill();
  x.fillStyle = '#3f8a48'; x.beginPath(); x.ellipse(400, 320, 240, 110, 0, 0, Math.PI * 2); x.fill();
  return c;
}
function initialsPng(lib, key) {
  const p = PEOPLE[key];
  const c = lib.createCanvas(512, 512);
  const x = c.getContext('2d');
  x.fillStyle = `hsl(${p.hue}, 45%, 42%)`; x.fillRect(0, 0, 512, 512);
  x.fillStyle = '#ffffff'; x.font = 'bold 240px "DejaVu Sans", sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(p.ini, 256, 272);
  return c.toBuffer('image/png');
}

/** Draws one picture with the bot's own code. Returns { buf, w, h } (scaled for the page, compressed). */
async function drawPicture(name) {
  const sharp = require('sharp');
  const lib = require('@napi-rs/canvas');
  let raw;
  if (name === 'rank') {
    raw = await require('../rankcard').rankCard(SG, { name: 'Ana', avatarUrl: null, level: 5, rank: 3, current: 240, needed: 600, totalXp: 1490, maxed: false }, {});
  } else if (name === 'quote') {
    const card = require('../quotecard');
    raw = await card.render({ text: 'I didn’t miss, the map moved.', name: 'Tiger_ace', handle: 'tiger_ace', avatar: initialsPng(lib, 'tiger') }, quoteStyle());
  } else if (name === 'caption') {
    const T = require('../imagetools');
    const buf = samplePicture(lib).toBuffer('image/png');
    const img = await T.decode(buf);
    const out = await T.caption(img, CAPTION_TEXT, {});
    raw = (await T.encode(out, { format: 'png' })).buf; // as /image caption sends it (imagetools.encode())
  } else {
    return null;
  }
  const w = PICS[name].w;
  const { data, info } = await sharp(raw).resize({ width: w, withoutEnlargement: false }).png({ palette: true, quality: 90, compressionLevel: 9, effort: 8 }).toBuffer({ resolveWithObject: true });
  return { buf: data, w: info.width, h: info.height };
}
function picture(name) {
  if (!PICS[name]) return Promise.resolve(null);
  if (!pngs.has(name)) {
    const T = require('../imagetools');
    const job = T.runJob(() => drawPicture(name), { timeoutMs: 15000 }).catch((err) => { pngs.delete(name); throw err; });
    pngs.set(name, job);
  }
  return pngs.get(name);
}

// ---------- what the page gets ----------
let cached = null;
/**
 * Everything the page needs, made once per start (live, once per start). Returns { data (for the page's script), tabs
 * (for the page itself), json (the data as text, safe inside <script type="application/json">) }.
 */
function demo(client) {
  if (cached && cached.botName === require('../identity').name(client)) return cached;
  const built = build(client);
  // messages are pooled: a message that shows in several states is sent once
  const pool = [];
  const index = new Map();
  const ref = (msg) => {
    const k = JSON.stringify(msg);
    if (!index.has(k)) { index.set(k, pool.length); pool.push(msg); }
    return index.get(k);
  };
  const tabs = built.tabs.map((t) => ({
    ...t,
    scenes: t.scenes.map((s) => ({
      ...s,
      S: Object.fromEntries(Object.entries(s.S).map(([k, st]) => [k, { m: st.msgs.map(ref), a: st.acts, ...(st.list ? { l: st.list } : {}) }])),
    })),
  }));
  const { X, packed } = pack(pool);
  const people = Object.fromEntries(Object.entries(PEOPLE).map(([k, p]) => [k, { name: p.name, ini: p.ini, hue: p.hue }]));
  const names = {
    u: Object.fromEntries(Object.values(PEOPLE).map((p) => [p.id, p.name])),
    r: Object.fromEntries(Object.values(ROLES)),
    c: Object.fromEntries(Object.values(CHANNELS)),
  };
  const data = { at: built.now, bot: built.bot, people, names, X, pool: packed, tabs: tabs.map((t) => ({ key: t.key, scenes: t.scenes.map((s) => ({ id: s.id, chan: s.chan, start: s.start, S: s.S })) })) };
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  cached = { botName: require('../identity').name(client), data: { ...data, pool }, tabs, json, raw: built };
  return cached;
}

/**
 * Makes the page's copy smaller: the states share most of their parts (fields, rows of buttons, lines of text), so a
 * part used twice or more is written once in X and referred to as { "@": n }; a long text with several lines is a list
 * of lines { "~": [...] }, so its lines can be shared too. unpack() in public/homedemo.js puts it back; a test checks
 * that the page's copy unpacks to exactly the builders' messages.
 */
function pack(pool) {
  const split = (v) => {
    if (typeof v === 'string') return v.length >= 80 && v.includes('\n') ? { '~': v.split('\n') } : v;
    if (Array.isArray(v)) return v.map(split);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, split(x)]));
    return v;
  };
  const tree = pool.map(split);
  const count = new Map();
  const walk = (v) => {
    const k = JSON.stringify(v);
    if (k.length >= 24) count.set(k, (count.get(k) || 0) + 1);
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  tree.forEach((m) => Object.values(m).forEach(walk));
  const X = [];
  const at = new Map();
  const shared = (k) => (count.get(k) || 0) >= 2;
  const out = (v) => {
    const k = JSON.stringify(v);
    if (k.length >= 24 && shared(k)) {
      if (!at.has(k)) { at.set(k, -1); const inner = inside(v); X.push(inner); at.set(k, X.length - 1); }
      return { '@': at.get(k) };
    }
    return inside(v);
  };
  const inside = (v) => {
    if (Array.isArray(v)) return v.map(out);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, out(x)]));
    return v;
  };
  const packed = tree.map((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, out(v)])));
  return { X, packed };
}
/** The other way round (as public/homedemo.js does it): for tests and for the server's own drawing. */
function unpack(X, v) {
  if (Array.isArray(v)) return v.map((x) => unpack(X, x));
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '@') return unpack(X, X[v['@']]);
    if (keys.length === 1 && keys[0] === '~') { const lines = unpack(X, v['~']); if (Array.isArray(lines)) return lines.join('\n'); }
    return Object.fromEntries(keys.map((k) => [k, unpack(X, v[k])]));
  }
  return v;
}

/** Helpers for drawing on the server (no scripts, and the first view): names from the sample, times in UTC. */
function helpers(shift = 0) {
  const d = (ms) => new Date(ms + shift);
  const two = (n) => String(n).padStart(2, '0');
  const time = (ms) => `${two(d(ms).getUTCHours())}:${two(d(ms).getUTCMinutes())}`;
  return {
    user: (uid) => Object.values(PEOPLE).find((p) => p.id === uid)?.name || 'member',
    role: (rid) => Object.values(ROLES).find(([x]) => x === rid)?.[1] || 'role',
    channel: (cid) => Object.values(CHANNELS).find(([x]) => x === cid)?.[1] || 'channel',
    everyone: true,
    small: true,
    ts: (ms, style) => {
      const x = d(ms);
      if (style === 'day') {
        const day = (t) => new Date(t).toISOString().slice(0, 10);
        const ago = Math.round((Date.parse(day(Date.now())) - Date.parse(day(ms + shift))) / DAY);
        return ago === 0 ? `Today at ${time(ms)}` : ago === 1 ? `Yesterday at ${time(ms)}` : `${fmt.localeDateString(x, 'en-GB', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' })} ${time(ms)}`;
      }
      if (style === 't' || style === 'T') return time(ms);
      if (style === 'R') {
        const diff = ms + shift - Date.now();
        const abs = Math.abs(diff);
        const [n, unit] = abs < 3600e3 ? [Math.max(1, Math.round(abs / 60e3)), 'minute'] : abs < DAY ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / DAY), 'day'];
        return diff >= 0 ? `in ${n} ${unit}${n === 1 ? '' : 's'}` : `${n} ${unit}${n === 1 ? '' : 's'} ago`;
      }
      const date = fmt.localeDateString(x, 'en-GB', { timeZone: 'UTC', ...(style === 'F' ? { weekday: 'long' } : {}), day: 'numeric', month: 'long', year: 'numeric' });
      return `${date} at ${time(ms)}`; // as Intl writes it in en-GB (public/homedemo.js)
    },
  };
}
/** How far to move the sample times: whole days since they were made (so "tomorrow" stays tomorrow). */
const shiftFor = (madeAt, now = Date.now()) => Math.floor(Math.max(0, now - madeAt) / DAY) * DAY;

/** One scene state as HTML (the no-script view and the first view before the script takes over). */
function stateHtml(d, scn, stateId, { live = false } = {}) {
  const st = scn.S[stateId];
  const shift = shiftFor(d.at);
  const o = { h: helpers(shift), people: d.people, botName: d.bot.name, botAvatar: d.bot.avatar, live: live ? Object.keys(st.a) : [] };
  const out = [];
  for (const k of st.m) {
    const msg = d.pool[k];
    if (msg.thread) { out.push(`<li class="dc-thread"><span aria-hidden="true">🧵</span> Private thread: <b>${DC.esc(msg.thread)}</b></li>`); continue; }
    out.push(DC.msgHtml(msg, o));
  }
  return out.join('');
}

/** The top section's example (the bot's real /lfg post, a lock voice and the level-up text, with sample data). */
function heroHtml(client) {
  const guild = guildStub(client);
  const now = Date.now();
  const LF = require('../modules/lfg')._internal;
  const post = LF.render({ mode: 'Ranked', note: 'Need two more for a few rounds. Mic preferred.', slots: 4, br: 'Gold 2', players: [PEOPLE.max.id, PEOPLE.ana.id], expires_at: now + 3600e3, message_id: 'demo' });
  const textfx = require('../textfx');
  let seed = 7;
  const rng = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const voiced = textfx.apply('pirate', 'Hello friends, is there still room for me in the squad tonight?', 5, rng);
  const L = require('../modules/leveling')._internal;
  const sam = memberStub('sam', guild);
  const up = L.levelUpText(MODULES.leveling.defaults.message, { member: sam, level: 12, xp: 21400, earned: { roleId: ROLES.veteran[0] } });
  const bot = { name: require('../identity').name(client), avatar: require('../identity').icon(client) };
  const people = Object.fromEntries(Object.entries(PEOPLE).map(([k, p]) => [k, { name: p.name, ini: p.ini, hue: p.hue }]));
  const o = { h: helpers(0), people, botName: bot.name, botAvatar: bot.avatar, live: [] };
  const msgs = [
    { a: 'bot', used: { by: 'max', cmd: '/lfg' }, at: now - 4 * 60e3, msg: msgOf(post) },
    { a: 'sam', app: true, at: now - 2 * 60e3, msg: { content: voiced } },
    { a: 'bot', at: now - 60e3, msg: msgOf(up) },
  ];
  return { html: msgs.map((x) => DC.msgHtml(x, o)).join(''), parts: { post, voiced, up } };
}

module.exports = { demo, stateHtml, pack, unpack, heroHtml, picture, helpers, shiftFor, PICS, PEOPLE, ROLES, CHANNELS, SG, SERVER, MEMBERS, CAPTION_TEXT, _internal: { build, msgOf, embedOf, eventSample, eventRows, eventClick, eventRinOut, eventStates, guildStub, memberStub, initialsSvg, samplePicture, initialsPng, drawPicture } };
