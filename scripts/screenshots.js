'use strict';
/**
 * Makes the pictures of the website that the README and docs/ show: docs/images/*.webp.
 *
 *   npm install                      with the development packages
 *   node scripts/screenshots.js      needs Chrome, Chromium or Edge (CHROME_PATH for another place)
 *
 * It starts the real bot with the stand-in for Discord of the tests (test/lib), in a made-up server with made-up members:
 * no token, no internet, nothing of your own bot. Look at every picture before you keep it.
 */
process.env.TEST_CLOCK ||= '2027-01-09T18:00:00Z'; // the day on the pictures
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { useBot, it, S, ROLES, CHANNELS, PEOPLE, ROOT, discord, assert } = require('../test/lib');
const chrome = require('../test/lib/browser');

const KESLEY = fs.readFileSync(path.join(ROOT, 'assets', 'kesley', 'avatar.png'));
const OUT = path.join(ROOT, 'docs', 'images');
const SERVER = 'The Teapot';
// who is who: the tests' names → what stands on the page
const NAMES = { owner: 'Saffron', admin: 'Juniper', mod: 'Biscuit', manager: 'Pebble', anna: 'Marigold', ben: 'Thistle', cleo: 'Waffles', host: 'Sprocket' };
const MORE = ['Noodle', 'Clementine', 'Moth', 'Puddle', 'Radish', 'Cobweb', 'Dumpling', 'Fennel'];
const COLOURS = ['#e07a5f', '#3d8b7d', '#81648f', '#d99a2b', '#5b7db1', '#b5546b', '#6a994e', '#8a6552'];

/** Dresses the tests' server up: names, colours and faces. */
function dress(x) {
  const g = x.server; g.name = SERVER;
  const rename = { [CHANNELS.area]: 'Help desk', [CHANNELS.general]: 'tea-room', [CHANNELS.second]: 'ideas', [CHANNELS.log]: 'staff-log', [CHANNELS.staff]: 'staff', [CHANNELS.news]: 'news', [CHANNELS.voice]: 'Sofa corner', [CHANNELS.talk]: 'Kitchen', [CHANNELS.forum]: 'recipes' };
  for (const [id, name] of Object.entries(rename)) discord.state.channels.get(id).name = name;
  for (const [id, name, colour] of [[ROLES.member, 'Guest', 0x8a9ba8], [ROLES.red, 'Baker', 0xe07a5f], [ROLES.blue, 'Gardener', 0x3d8b7d], [ROLES.mods, 'Moderators', 0x5b7db1], [ROLES.managers, 'Hosts', 0xd99a2b], [ROLES.bot, 'Kesley', 0xe8833a], [ROLES.admins, 'Admins', 0xb5546b]]) Object.assign(g.roles.get(id), { name, color: colour, colors: { primary_color: colour, secondary_color: null, tertiary_color: null } });
  const face = (u, name) => Object.assign(u, { username: name.toLowerCase(), global_name: name, avatar: `face${name.toLowerCase()}` });
  for (const [who, name] of Object.entries(NAMES)) face(discord.state.users.get(PEOPLE[who]), name);
  // IDs that can't belong to anybody: some pages show them
  MORE.forEach((name, k) => { PEOPLE[name] = String(k + 101).padStart(18, '0'); face(discord.user(PEOPLE[name]), name); discord.newMember(g, PEOPLE[name], { roles: [ROLES.member] }); });
  Object.assign(discord.user(discord.BOT), { username: 'Kesley', global_name: null, bot: true });
}
const bot = useBot({
  server: dress,
  modules: {
    moderation: { logChannel: CHANNELS.log, modRoles: [ROLES.mods] }, automod: {}, logging: { channel: CHANNELS.log }, welcome: { channel: CHANNELS.general },
    leveling: { publicPage: true, publicLeaderboard: true }, economy: {}, events: { calendarPublic: true }, suggestions: { channel: CHANNELS.second }, birthdays: {}, starboard: { channel: CHANNELS.second }, fishing: {}, achievements: {}, applications: {}, tempvoice: {},
  },
});

/** A round picture with the first letter, for a made-up member. */
function face(id) {
  const u = discord.state.users.get(id); const n = u ? [...u.username].reduce((a, c) => a + c.charCodeAt(0), 0) : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="${COLOURS[n % COLOURS.length]}"/><text x="64" y="88" font-family="sans-serif" font-size="68" font-weight="700" text-anchor="middle" fill="#fff">${(u?.global_name || u?.username || '?')[0].toUpperCase()}</text></svg>`;
}

/** What happened in the server: levels, cases, events, three tickets. */
async function furnish() {
  const { db } = bot; const x = bot; const now = Date.now();
  const people = [...MORE, 'anna', 'ben', 'cleo', 'admin', 'mod', 'manager'];
  for (let k = 0; k < people.length; k += 1) await x.command('manager', 'xp add', { user: people[k], amount: Math.round(9000 / (k + 1.4)) + 120 });
  people.forEach((p, k) => db.prepare('INSERT OR REPLACE INTO member_activity (guild_id, user_id, messages, reactions, voice_ms, last_active) VALUES (?, ?, ?, ?, ?, ?)').run(S, x.id(p), Math.round(1900 / (k + 1.2)), Math.round(420 / (k + 1)), Math.round(30 / (k + 1)) * 3600e3, now - k * 3600e3));
  await x.command('mod', 'warn', { user: 'ben', reason: 'Posting the same advert in three channels' });
  await x.command('mod', 'warn', { user: 'cleo', reason: 'Spoilers without a warning' });
  await x.command('mod', 'mute', { user: 'ben', duration: '1h', reason: 'Went on after a warning' }).catch(() => {});
  await x.command('manager', 'event create', { title: 'Autumn bake-off', when: 'tomorrow 19:00', max: 20 });
  await x.command('manager', 'event create', { title: 'Film night: your pick', when: 'in 5 days', max: 40 }).catch(() => {});
  x.settings('tickets', { enabled: true, logChannel: CHANNELS.log, panels: [
    x.src('ticketpanels.js').cleanPanel({ id: 'help1', name: 'Help', emoji: '🫖', supportRoles: [ROLES.mods], category: CHANNELS.area, cooldown: 0, askQuestions: true, questions: [{ label: 'What can we help you with?', type: 'text', required: true }] }),
    x.src('ticketpanels.js').cleanPanel({ id: 'part1', name: 'Partnership', emoji: '🤝', supportRoles: [ROLES.managers], category: CHANNELS.area, cooldown: 0 }),
  ] });
  const talk = async (who, ask, lines, reason, by = 'mod') => {
    const a = await x.pressId(who, 'tickets:p:help1'); if (a.popup) await x.fill(who, a, { 'What can we help you with?': ask });
    const t = x.row('SELECT channel_id AS c FROM tickets WHERE closed = 0 ORDER BY created_at DESC, rowid DESC').c;
    for (const [w, text] of lines) { await x.say(w, text, { channel: t }); x.clock.move('90s'); }
    if (reason) { await x.command(by, 'ticket close', { reason }, { channel: t }); await x.settle(80); }
    return t;
  };
  await talk('Noodle', 'I can’t see the recipes forum', [['mod', 'Hi Noodle! You need the **Baker** role for that one.'], ['Noodle', 'Oh! Where do I pick it?'], ['mod', 'Under the first message in #news. Press 🧁 and it opens.'], ['Noodle', 'It works, thank you!']], 'Solved: picked the Baker role');
  await talk('Clementine', 'Could my name colour be green?', [['mod', 'Sure, that is the Gardener role.'], ['Clementine', 'Lovely.']], 'Solved');
  await talk('anna', 'Somebody keeps sending me adverts', [['mod', 'Thank you for telling us. Do you have a picture of the messages?'], ['anna', 'Yes, I will send it in a minute.']], null);
  await x.settle(80);
  // the setup guide's pop-up was closed before
  bot.db.prepare('INSERT OR REPLACE INTO setup_guide (guild_id, seen_at) VALUES (?, ?)').run(S, Date.now());
}

const SHOTS = [
  { name: 'home', who: null, path: '/', width: 1280, height: 860, theme: 'dark' },
  { name: 'server-overview', who: 'owner', path: `/servers/${S}`, width: 1280, height: 900, theme: 'dark' },
  { name: 'module-moderation', who: 'owner', path: `/servers/${S}/m/moderation`, width: 1280, height: 900, theme: 'light' },
  { name: 'ticket-transcript', who: 'owner', path: () => `/servers/${S}/tickets/${bot.row('SELECT id FROM ticket_transcripts ORDER BY id').id}`, width: 1280, height: 900, theme: 'dark' },
  { name: 'setup-guide', who: 'owner', path: `/servers/${S}/setup-guide`, width: 1280, height: 900, theme: 'light' },
  { name: 'phone-leaderboard', who: null, path: `/leaderboard/${S}`, width: 390, height: 800, theme: 'dark' },
];

it('makes the pictures', { timeout: 180e3 }, async () => {
  assert.ok(chrome.path, chrome.why);
  await furnish();
  const b = await chrome.open(bot);
  fs.mkdirSync(OUT, { recursive: true });
  const only = process.env.ONLY ? process.env.ONLY.split(',') : null; const lines = [];
  for (const s of SHOTS.filter((q) => !only || only.includes(q.name))) {
    const at = typeof s.path === 'function' ? s.path() : s.path;
    const page = await b.page(s.who, at, { width: s.width, height: s.height, theme: s.theme, pictures: (url) => { const m = /\/avatars\/(\d{17,20})\//.exec(url); return m ? { contentType: 'image/svg+xml', body: face(m[1]) } : { body: KESLEY }; } }); // no picture of their own: that is the bot
    assert.ok(page.answer.status() < 400, `${at}: ${page.answer.status()}`);
    await page.setViewport({ width: s.width, height: s.height, isMobile: s.width < 600, hasTouch: s.width < 600, deviceScaleFactor: s.width < 600 ? 2 : 1.5 });
    await b.settle(page);
    const png = await page.screenshot({ type: 'png' });
    const file = path.join(OUT, `${s.name}.webp`);
    const info = await sharp(png).resize({ width: s.width < 600 ? 585 : 1600 }).webp({ quality: 80 }).toFile(file);
    lines.push(`${path.relative(ROOT, file)}  ${info.width} × ${info.height}  ${Math.round(info.size / 1024)} KB`);
    await page.done();
  }
  await b.close();
  bot.loud(); console.log(lines.join('\n'));
});
