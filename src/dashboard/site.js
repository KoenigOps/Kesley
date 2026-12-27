/**
 * Public pages about the bot: the homepage (everything on one page) and the two quickstart guides. The homepage is
 * built from schema.js (modules, groups) and introtext.js (the friendly lines), so it stays up to date by itself when a
 * module is added. The guides come from src/quickstart.js.
 */
const fmt = require('../fmt'); // shared, kept formatters
const { MODULES, GROUPS } = require('../schema');
const { ENTRIES } = require('../introtext');
const QS = require('../quickstart');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Plain text with `code` → safe HTML. */
const rich = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

/** Every module members would recognise, grouped like the website sidebar. */
function featureGroups() {
  return Object.entries(GROUPS).map(([key, label]) => ({
    key,
    label,
    items: Object.entries(MODULES)
      .filter(([k, m]) => m.group === key && ENTRIES[k])
      .map(([k, m]) => ({ key: k, title: ENTRIES[k].title || m.label, emoji: ENTRIES[k].emoji, line: ENTRIES[k].line, cmds: ENTRIES[k].cmds || [] })),
  })).filter((g) => g.items.length);
}

/** Numbers for the homepage. Anything that can't be counted is left out. */
function stats(client) {
  const out = [];
  const servers = client.guilds?.cache?.size || 0;
  const members = client.guilds?.cache ? [...client.guilds.cache.values()].reduce((n, g) => n + (g.memberCount || 0), 0) : 0;
  const commands = client.commands?.size || 0;
  if (commands) out.push([commands, 'commands']); // includes the right-click commands (the same count as /commands)
  out.push([featureGroups().reduce((n, g) => n + g.items.length, 0), 'features to switch on']);
  try { out.push([Object.keys(require('../textfx').VOICES).length, 'voices for /text and locks, and a secret one']); } catch { /* optional */ }
  try {
    const img = require('../modules/image').commands[0].data.toJSON();
    out.push([img.options.length, 'picture tools']);
  } catch { /* optional */ }
  // The right-click menu (Apps) and the commands that also work typed after the prefix
  let apps = 0;
  try { apps = [...(client.commands?.values?.() || [])].filter((e) => (e?.command?.data?.toJSON?.().type ?? 1) > 1).length; } catch { /* optional */ }
  if (apps) out.push([apps, 'right-click shortcuts']);
  try { out.push([Object.keys(require('../merged').PREFIX).length, 'commands that also work typed']); } catch { /* optional */ }
  if (servers) out.push([servers, servers === 1 ? 'server' : 'servers']);
  if (members) out.push([fmt.num(members, 'en-GB'), 'members served']);
  return out;
}

/** The first question depends on who may add this bot (the owner page: only approved servers, or anyone). */
const addQuestion = (enforcing) => ['Can I add it to my own server?', enforcing
  ? 'This bot only joins servers its owner approves. Ask the owner first; once your server is approved, the invite link works.'
  : 'Yes: press **Add to a server** at the top of this page and pick your server. You need Manage Server there.'];
const FAQ = [
  ['A command doesn’t work or isn’t there', 'Each server decides which features and commands it uses, and who may use them. `/help` shows what works in your server. If something you expect is missing, ask a server admin.'],
  ['Where is the right-click menu?', 'Right-click a member or a message (on a phone: press and hold), then pick **Apps**. On a member: Avatar, User info, Rank card and Pat-pat. On a message: Translate message, Use this image, Make it a quote, Remind me about this and Report message to staff. Which ones show depends on what the server switched on.'],
  ['Can I type commands instead of using the menu?', 'The simple ones, yes: type `k!` and the command, like `k!roll 2d20`, `k!rank`, `k!balance`, `k!remind 2h tea` or `k!convert 5 km mi`. A server can pick another prefix. The commands page lists every one under **prefix commands**; the others say which slash command to use.'],
  ['How do I stop people from pranking me?', 'Use `/preferences` and opt out of troll commands. You also opt out of romantic commands there, of your messages being made into quote pictures, and of this server’s own `/how` meters being used on you. Locks, joke nicknames and pranks always end by themselves.'],
  ['What does the bot keep about me?', '`/privacy info` shows it and `/privacy delete` removes it. The privacy page explains everything, and nothing is sold.'],
  ['Does it need Administrator?', 'No, and it warns its owner if it ever gets it. The admin quickstart lists every permission and why.'],
  ['Where do I see what changed?', 'Click the version number at the bottom of any page for What’s new. After an update, admins can run `/botintro refresh` so the introduction channel stays current.'],
];

module.exports = function registerSite(app, { client, guard, inviteUrl }) {
  const canInvite = (req) => !(guard.enforcing() && !guard.isOwner(req.session.user?.id));

  // The explainer's demos and the top section's example, made from the bot's own builders (dashboard/homedemo.js); the
  // home page's own link preview (dashboard/og.js, kind "home")
  const HD = require('./homedemo');
  app.get('/', async (req, res) => {
    let demo = null;
    let hero = null;
    try { demo = HD.demo(client); } catch (err) { console.error('[home] the explainer could not be made:', err?.message); }
    try { hero = HD.heroHtml(client).html; } catch (err) { console.error('[home] the example could not be made:', err?.message); }
    res.locals.og = await require('./og').tags('home', null, req).catch(() => null);
    res.render('index', {
      inviteUrl: canInvite(req) ? inviteUrl() : null,
      groups: featureGroups(),
      stats: stats(client),
      faq: [addQuestion(guard.enforcing()), ...FAQ].map(([q, a]) => [q, rich(a)]),
      about: require('../identity').about(),
      demo, hero, stateHtml: HD.stateHtml,
    });
  });
  // the pictures of the demos (what the bot sends as a file: the rank card, the quote card, a caption), drawn by the bot's
  // own picture code on the first ask and kept; nothing about any visitor, server or member
  app.get('/demo/:name.png', async (req, res) => {
    const name = String(req.params.name);
    if (!Object.prototype.hasOwnProperty.call(HD.PICS, name)) return res.status(404).type('text/plain').send('Not found');
    try {
      const p = await HD.picture(name);
      res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.send(p.buf);
    } catch {
      return res.status(503).set('Retry-After', '10').type('text/plain').send('The picture can’t be drawn right now.');
    }
  });

  app.get('/quickstart', (req, res) => res.render('quickstart', { guide: null }));
  for (const [path, guide, kind] of [['members', QS.MEMBERS, 'members'], ['admins', QS.ADMINS, 'admins']]) {
    app.get(`/quickstart/${path}`, (req, res) => {
      const startsOff = (k) => MODULES[k] && !MODULES[k].alwaysOn && MODULES[k].defaults?.enabled === false;
      res.render('quickstart', {
        kind,
        guide: {
          title: guide.title,
          lede: guide.lede,
          steps: guide.steps.map((s) => ({
            title: s.title,
            html: rich(s.text),
            off: s.module && startsOff(s.module) ? (MODULES[s.module].label) : null,
            showPermissions: Boolean(s.showPermissions),
            showDefaults: Boolean(s.showDefaults),
          })),
        },
        permissions: QS.PERMISSIONS,
        defaults: Object.entries(GROUPS).map(([gk, label]) => ({
          label,
          on: Object.entries(MODULES).filter(([k, m]) => m.group === gk && !m.alwaysOn && m.defaults?.enabled !== false && ENTRIES[k]).map(([, m]) => m.label),
          off: Object.entries(MODULES).filter(([k, m]) => m.group === gk && !m.alwaysOn && m.defaults?.enabled === false && ENTRIES[k]).map(([, m]) => m.label),
        })).filter((g) => g.on.length || g.off.length),
        inviteUrl: canInvite(req) ? inviteUrl() : null,
      });
    });
  }
};

module.exports._internal = { featureGroups, stats, rich, FAQ, addQuestion };
