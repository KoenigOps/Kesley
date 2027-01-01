/**
 * "Needs attention".
 *
 * The server home lists the things to fix or finish, each with a plain sentence and one button, most important first:
 *   1. the bot's role lacks permissions features need (the website's existing list + the setup guide's step 1 list)
 *   2. the bot's role is not above a role the settings tell it to give (setupguide.handedOutRoles)
 *   2b. channels still locked after a lockdown should have ended (lockdown.stuckInfo) 2d. the bot has no word file
 *   (src/slurs.js) and a switched-on module loses something by it
 *   3. a channel picked in a switched-on module was deleted, or the bot can't post there (setupguide.postCheck)
 *   4. a role picked in a switched-on module was deleted
 *   5. a module is on, but a setting Simple setup marks as needed is empty (simplesetup.neededKeys)
 *   6. tickets waiting for a first staff reply for more than 24 hours
 *   7. applications waiting for a decision for more than 24 hours
 *   8. the bot introduction out of date (administrators only). The setup steps left: the banner above the list
 *
 * Rules: every check reads the bot's own cache (no Discord request, no fetch of every channel or role) and two indexed
 * queries; a check that can't be sure says nothing (a ticket whose channel isn't in the cache is not counted; a channel
 * the bot can't see is "can't post", never "deleted"); every item carries the area of the page its button opens, and a
 * member only gets items they may open (dashboard/access.js canOpen, the one door).
 *
 * Dismissing (per member, a new small table): "Hide for now" hides an item for 7 days, "Don't show again" until that
 * exact problem changes. An item's key names the exact problem (the channel, the role, the waiting tickets), so a new
 * problem of the same kind is a new key and shows again. /privacy info lists the rows, /privacy delete removes them.
 */
const crypto = require('node:crypto');
const { PermissionFlagsBits } = require('discord.js');
const fmt = require('./fmt');
const { db, getSettings } = require('./db');
const { MODULES } = require('./schema');

db.exec(`CREATE TABLE IF NOT EXISTS attention_hidden (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  item     TEXT NOT NULL,     -- the item's key; it names the exact problem
  until    INTEGER,           -- NULL = don't show again (until the problem changes); else hidden until this time (ms)
  at       INTEGER NOT NULL,  -- when it was hidden
  PRIMARY KEY (guild_id, user_id, item)
)`);
// the "applications waiting" check reads only this server's pending submissions
db.exec('CREATE INDEX IF NOT EXISTS idx_applications_guild_status ON applications (guild_id, status, created_at)');

const WAIT_MS = 24 * 3600e3; // 24 hours, fixed
const HIDE_MS = 7 * 24 * 3600e3; // "Hide for now"
const MAX_HIDDEN = 100; // rows per member per server; the oldest go first
const MAX_ITEMS = 30; // the list never grows past this (a server with a hundred deleted channels sees the first 30)
const KEY_MAX = 120;

const DAY = fmt.dateFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); // one formatter for every call (making one each time grows the process)
const TIME = fmt.dateFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
const list = (v) => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]);
const empty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const names = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`);
const short = (parts) => crypto.createHash('sha1').update(parts.join(',')).digest('hex').slice(0, 12);
const plain = (s) => String(s || '').replace(/^\p{Extended_Pictographic}️?\s*/u, '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[…:]+$/, '').trim();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const ID = /^\d{17,20}$/;

/** The address of one setting on its module page (the tab, then #set-key: the page opens its folded section). */
function settingHref(base, mod, key) {
  const m = MODULES[mod];
  const f = m?.fields?.find((x) => x.key === key);
  const tabs = m?.tabs || ['Settings'];
  let tab = null;
  if (f && tabs.length > 1) {
    const sec = (m.sections || []).find((s) => s.fields.includes(key));
    tab = sec?.tab || tabs[0];
  }
  return `${base}/m/${mod}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}#set-${key}`;
}
const on = (s, name) => Boolean(MODULES[name] && (MODULES[name].alwaysOn || s[name]?.enabled));
const fieldLabel = (mod, f) => plain(f.label) || plain((MODULES[mod].sections || []).find((sec) => sec.fields.includes(f.key))?.title) || f.key;

/**
 * Every item for this server, before hiding. ctx: { access, admin, guideStatus, missing, inviteUrl, now }.
 * Returns [{ key, rank, tone: 'problem' | 'todo' | 'waiting', text, button: { label, href }, area }], sorted.
 */
function compute(guild, ctx = {}) {
  const { can } = require('./dashboard/access');
  const setup = require('./setupguide');
  // A member without every module gets the checks of the modules they may view only, so no item names a setting,
  // channel or role of a module that is not theirs. Without an access (the bot's own code): all.
  const mayMod = (name) => !ctx.access || ctx.access.full || can(ctx.access, name);
  const s = getSettings(guild.id);
  const base = `/servers/${guild.id}`;
  const me = guild.members?.me;
  const now = ctx.now || Date.now();
  const out = [];
  const add = (item) => { if (out.length < MAX_ITEMS * 2) out.push({ area: 'full', ...item, key: String(item.key).slice(0, KEY_MAX) }); };
  if (!me) return []; // the bot's own member isn't known: nothing can be checked for sure

  // 1. permissions: the list every server page warns about, and the setup guide's step 1 list (one item)
  {
    const want = new Map();
    for (const p of ctx.missing || []) want.set(p, p.replace(/([a-z])([A-Z])/g, '$1 $2'));
    for (const [flag, name] of setup.NEEDED) if (!me.permissions.has(PermissionFlagsBits[flag])) want.set(flag, name);
    if (want.size) {
      const flags = [...want.keys()].sort();
      add({
        key: `perms:${flags.join(',')}`, rank: 10, tone: 'problem',
        text: `The bot’s role is missing ${want.size === 1 ? 'a permission' : `${want.size} permissions`} that features need: ${names([...want.values()])}. Add ${want.size === 1 ? 'it' : 'them'} in Discord → Server Settings → Roles → the bot’s role.`,
        button: ctx.admin ? { label: 'How to fix it', href: `${base}/setup-guide#step-permissions` } : { label: 'Invite the bot again', href: ctx.inviteUrl || '/servers', note: 'keeps all settings' },
        area: ctx.admin ? 'admin' : 'full',
      });
    }
  }

  // 2. the bot's role below a role it must give (the setup guide's check, from the switched-on modules)
  {
    const blocked = setup.blockedRoles(guild, setup.handedOutRoles(s)); // one function with the checker (src/whycheck.js)
    if (blocked.length) {
      const ids = blocked.map((r) => r.id).sort();
      add({
        key: `rolepos:${short(ids)}`, rank: 20, tone: 'problem',
        text: `The bot can’t give ${blocked.length === 1 ? 'a role' : plural(blocked.length, 'role', 'roles')} the settings ask for: ${names(blocked.slice(0, 4).map((r) => `@${r.role.name}`))}${blocked.length > 4 ? ` and ${blocked.length - 4} more` : ''}. Drag the bot’s role above ${blocked.length === 1 ? 'it' : 'them'} in Discord → Server Settings → Roles.`,
        button: ctx.admin
          ? { label: 'See which features use them', href: `${base}/setup-guide#step-permissions` }
          : { label: 'Open the settings', href: moduleOfFrom(blocked[0].from[0]) ? `${base}/m/${moduleOfFrom(blocked[0].from[0])}` : base },
        area: ctx.admin ? 'admin' : 'full',
      });
    }
  }

  // 2a. the Action Log event "Discord's signals" is on, but Discord doesn't answer the bot (src/signals.js)
  if (mayMod('logging')) {
    const why = require('./signals').problem(guild.id);
    if (why) add({
      col: 'logging', key: `signals:${why}`, rank: 40, tone: 'problem',
      text: why === 'right' ? 'Action Log › Discord’s signals: the bot needs the Manage Server permission to see them.' : 'Action Log › Discord’s signals: Discord doesn’t show them to the bot at the moment, so nothing is posted. The bot tries again every hour. If this stays, switch the event off.',
      button: { label: 'Open the Action Log', href: `${base}/m/logging` },
    });
  }

  // 2b. channels still locked after a lockdown should have
  // ended (its end time passed, or an end left channels it couldn't open). Read from the saved lockdown state only.
  if (mayMod('moderation')) {
    const stuck = require('./lockdown').stuckInfo(guild.id, now);
    if (stuck) {
      const when = `${DAY.format(new Date(stuck.since))} at ${TIME.format(new Date(stuck.since))} UTC`;
      const going = stuck.job?.kind === 'end' ? ` They are being opened right now (${stuck.job.done} of ${stuck.job.total}).` : '';
      add({
        col: 'moderation', key: `lockdown:${stuck.since}:${stuck.count}`, rank: 15, tone: 'problem',
        text: `${plural(stuck.count, 'channel is', 'channels are')} still locked from a lockdown that ${stuck.ending ? 'ended' : 'should have ended'} on ${when}.${going || (stuck.ending
          ? ' The bot tries again every minute: check its role’s Manage Roles permission in them, or use /channel lockdown-end.'
          : ' The bot opens them by itself within a minute or two; if this stays, use /channel lockdown-end in Discord.')}`,
        button: { label: 'Open the lockdown settings', href: settingHref(base, 'moderation', 'lockdownChannels') },
      });
    }
  }

  // 2c. Privacy requests (/privacy delete with ticket data) that nobody could be told about (no channel), and those that
  // waited 7 days (they are carried out by themselves after 30)
  {
    let pr = null;
    try { pr = require('./ticketprivacy').attentionOf(guild.id, now); } catch { pr = null; }
    if (pr && (pr.unposted.length || pr.old.length)) {
      const all = [...new Map([...pr.unposted, ...pr.old].map((r) => [r.id, r])).values()];
      const first = Math.min(...all.map((r) => r.due_at));
      add({
        col: 'mg_tickets', key: `privacyreq:${all.map((r) => r.id).sort((a, b) => a - b).join(',')}`, rank: 14, tone: 'problem',
        text: `${plural(all.length, 'privacy request waits', 'privacy requests wait')} for an answer${pr.unposted.length ? ' (no channel to post it in: set Tickets → Privacy requests channel)' : ''}. Unanswered, ${all.length === 1 ? 'it is' : 'the first is'} carried out by itself on ${new Date(first).toUTCString().slice(5, 16)}.`,
        button: { label: 'Open the privacy requests', href: `${base}/privacy-requests` },
      });
    }
  }

  // 2d. no word file: what is off in this server because of it (only parts of modules that are switched on)
  {
    const slurs = require('./slurs');
    const st = slurs.status();
    if (!st.ready) {
      const off = slurs.PARTS.filter((p) => p.key !== 'system' && on(s, p.key) && mayMod(p.key));
      if (off.length) {
        const owner = Boolean(ctx.owner);
        add({
          col: off[0].key, key: `wordfile:${short(off.map((p) => p.what))}`, rank: 45, tone: 'problem',
          text: `${owner ? `The word file is missing (${slurs.FILE} in the data folder)` : 'The bot has no word file yet; its owner adds it'}. Until then the bot repeats nothing it can’t check, so ${off.length === 1 ? 'this is' : 'these are'} off here: ${off.map((p) => p.what).join('; ')}.`,
          button: owner ? { label: 'Open the word file', href: '/owner?tab=settings#word-file' } : { label: `Open ${MODULES[off[0].key].label}`, href: `${base}/m/${off[0].key}` },
        });
      }
    }
  }

  // 3 and 4. channels and roles picked in switched-on modules (top-level settings; lists of channels to ignore are left
  // out: a deleted channel there does no harm)
  const goneRoles = new Map(); // role id → ['Welcome & Goodbye › Autoroles', …]
  const firstHref = new Map();
  for (const [name, mod] of Object.entries(MODULES)) {
    if (!s[name] || !mayMod(name)) continue;
    const off = !on(s, name);
    for (const f of mod.fields || []) {
      if (off && !WORKS_WHILE_OFF.has(`${name}.${f.key}`)) continue;
      const v = s[name][f.key];
      if (empty(v)) continue;
      if (f.type === 'channel' || f.type === 'category' || f.type === 'forum') {
        const id = String(v);
        if (!ID.test(id)) continue;
        const where = `${mod.label} › ${fieldLabel(name, f)}`;
        const href = settingHref(base, name, f.key);
        const ch = guild.channels.cache.get(id);
        if (!ch) {
          add({ col: name, key: `chan:${name}.${f.key}:${id}:gone`, rank: 30, tone: 'problem', text: `${where}: the channel that was picked was deleted. Pick another one.`, button: { label: 'Pick a channel', href } });
        } else if (f.type === 'channel' && !NOT_POSTED.has(`${name}.${f.key}`)) {
          const check = setup.postCheck(guild, id);
          if (check.problem) add({ col: name, key: `chan:${name}.${f.key}:${id}:post`, rank: 40, tone: 'problem', text: `${where}: ${check.problem} Fix the channel’s permissions in Discord, or pick another channel.`, button: { label: 'Open the setting', href } });
        }
      } else if (f.type === 'role' || f.type === 'roles') {
        for (const id of list(v).map(String)) {
          if (!ID.test(id) || guild.roles.cache.has(id)) continue;
          if (!goneRoles.has(id)) goneRoles.set(id, []);
          goneRoles.get(id).push(`${mod.label} › ${fieldLabel(name, f)}`);
          if (!firstHref.has(id)) firstHref.set(id, settingHref(base, name, f.key));
        }
      }
    }
  }
  // roles the bot hands out from rows (level rewards, role messages, store items, ticket panels, forms…)
  for (const r0 of setup.handedOutRoles(s)) {
    if (guild.roles.cache.has(r0.id)) continue;
    const r = { ...r0, from: r0.from.filter((from) => { const m = moduleOfFrom(from); return m ? mayMod(m) : Boolean(!ctx.access || ctx.access.full); }) };
    if (!r.from.length) continue;
    if (!goneRoles.has(r.id)) goneRoles.set(r.id, []);
    for (const from of r.from) if (!goneRoles.get(r.id).some((w) => w.startsWith(from.split(' (')[0]))) goneRoles.get(r.id).push(from);
    if (!firstHref.has(r.id)) { const m = moduleOfFrom(r.from[0]); firstHref.set(r.id, m ? `${base}/m/${m}` : base); }
  }
  // The rules of Triggers & Actions: a condition's or ping's role that is gone, a channel they can't post in
  if (on(s, 'customcommands') && mayMod('customcommands')) {
    for (const p of require('./triggers').problems(guild)) {
      const href = `${base}/triggers?rule=${encodeURIComponent(p.key)}`;
      if (p.kind === 'channel') {
        add({ col: 'customcommands', key: `chan:rule:${short([p.key])}:${p.id}`, rank: guild.channels.cache.has(p.id) ? 40 : 30, tone: 'problem', text: `Custom Commands › rule “${p.label}”: ${p.text} Pick another channel${guild.channels.cache.has(p.id) ? ', or fix its permissions in Discord' : ''}.`, button: { label: 'Open the rule', href } });
        continue;
      }
      if (!goneRoles.has(p.id)) goneRoles.set(p.id, []);
      goneRoles.get(p.id).push(`Custom Commands › rule “${p.label}” (${p.text})`);
      if (!firstHref.has(p.id)) firstHref.set(p.id, href);
    }
  }
  for (const [id, where] of goneRoles) {
    add({ col: 'modules', key: `role:${id}`, rank: 50, tone: 'problem', text: `A role picked in ${names(where.slice(0, 3))}${where.length > 3 ? ' and more' : ''} was deleted. Pick another role or remove it there.`, button: { label: 'Open the setting', href: firstHref.get(id) } });
  }

  // 5. switched on, but a needed setting is empty (Simple setup's own list of needed settings)
  {
    const simple = require('./simplesetup');
    for (const name of Object.keys(simple.RECIPES)) {
      if (!MODULES[name] || !on(s, name) || !s[name] || !mayMod(name)) continue;
      const missing = simple.missingNeeded(guild, name, s); // one function with the checker (src/whycheck.js)
      if (!missing.length) continue;
      const f = MODULES[name].fields.find((x) => x.key === missing[0]);
      const what = f ? fieldLabel(name, f) : missing[0];
      add({ col: name, key: `notset:${name}.${missing.join('+')}`, rank: 60, tone: 'todo', text: `${MODULES[name].label} is on, but “${what}” is empty, so it can’t do its job yet.`, button: { label: 'Set it up', href: settingHref(base, name, missing[0]) } });
    }
  }

  // 5b. Question of the day (Fun) and Auto slowmode (Moderation): switched on, but something keeps it from working
  for (const [name, file] of [['fun', './qotd'], ['moderation', './autoslow']]) {
    if (!on(s, name) || !mayMod(name)) continue;
    for (const p of require(file).problems(guild)) {
      if (out.some((x) => x.key === `chan:${name}.${p.field}:${s[name][p.field]}:gone`)) continue;
      add({ col: name, key: `${name}:${p.field}:${short([p.key])}`, rank: 60, tone: 'todo', text: p.text, button: { label: 'Open the setting', href: settingHref(base, name, p.field) } });
    }
  }

  // 6. tickets waiting for a first staff reply (open, in a channel the bot still sees, older than 24 hours)
  if (on(s, 'tickets')) {
    const rows = db.prepare('SELECT channel_id, panel_id, created_at FROM tickets WHERE guild_id = ? AND created_at < ? AND closed = 0 AND first_response_at IS NULL ORDER BY created_at LIMIT 200')
      .all(guild.id, now - WAIT_MS).filter((t) => guild.channels.cache.has(t.channel_id));
    const visible = rows.filter((t) => ctx.access?.full || require('./dashboard/access').canSeePanel(ctx.access, t.panel_id));
    if (visible.length) {
      add({
        key: `tickets:${short(visible.map((t) => t.channel_id).sort())}`, rank: 70, tone: 'waiting', area: 'tickets',
        text: `${plural(visible.length, 'ticket has', 'tickets have')} waited more than 24 hours for a first staff reply (the oldest since ${DAY.format(new Date(visible[0].created_at))}).`,
        button: { label: 'Open tickets', href: `${base}/tickets?status=open` },
      });
    }
  }

  // 7. applications waiting for a decision
  if (on(s, 'applications')) {
    const rows = db.prepare("SELECT id, created_at FROM applications WHERE guild_id = ? AND status = 'pending' AND created_at < ? ORDER BY created_at LIMIT 200").all(guild.id, now - WAIT_MS);
    if (rows.length) {
      add({
        key: `apps:${short(rows.map((r) => String(r.id)).sort())}`, rank: 80, tone: 'waiting', area: 'applications',
        text: `${plural(rows.length, 'application has', 'applications have')} waited more than 24 hours for a decision (the oldest since ${DAY.format(new Date(rows[0].created_at))}).`,
        button: { label: 'Open submissions', href: `${base}/application-submissions?status=pending` },
      });
    }
  }

  // 8. the bot introduction out of date (administrators only: the guide is theirs). The setup steps that
  // are left stand in the banner above this list and in the side menu, no longer here as well.
  if (ctx.admin && ctx.guideStatus) {
    const intro = ctx.guideStatus.steps.find((st) => st.key === 'intro');
    if (intro && intro.state !== 'done') {
      const rec = (() => { try { return db.prepare('SELECT version FROM intro_posts WHERE guild_id = ?').get(guild.id) || null; } catch { return null; } })();
      if (rec) add({
        key: `intro:${rec.version || 'none'}`, rank: 95, tone: 'todo', area: 'admin',
        text: `The bot introduction is from version ${rec.version || 'unknown'}; the list of features changed in ${setup.INTRO_CHANGED_IN}. Run /botintro refresh in Discord to update it.`,
        button: { label: 'Bot introduction settings', href: `${base}/m/intro` },
      });
    }
  }

  // Temporary voice channels: deleted lobby or category
  if (on(s, 'tempvoice') && mayMod('tempvoice')) {
    for (const p of require('./modules/tempvoice')._internal.attentionProblems(guild)) {
      add({ col: 'tempvoice', key: p.key, rank: 30, tone: 'problem', text: p.text, button: { label: 'Open Temporary voice channels', href: p.href } });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, MAX_ITEMS);
}
// a channel setting where the bot does not post (the address a rejoin link opens): only "deleted" is checked there
const WORKS_WHILE_OFF = new Set(['automod.dramaChannel', 'automod.dramaRole']); // Discord's AutoMod fills the drama channel also with our module off
const NOT_POSTED = new Set(['honeypot.reinviteChannel', 'tickets.ticketyLogChannel']); // Tickety's log channel is only read
/** "Leveling (level reward)" → "leveling" (the module a handed-out role belongs to, by its label). */
function moduleOfFrom(from) {
  const label = String(from || '').split(' (')[0];
  return Object.keys(MODULES).find((n) => MODULES[n].label === label) || null;
}

// ---------- hiding ----------
const q = {
  rows: () => db.prepare('SELECT item, until FROM attention_hidden WHERE guild_id = ? AND user_id = ?'),
  put: () => db.prepare(`INSERT INTO attention_hidden (guild_id, user_id, item, until, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(guild_id, user_id, item) DO UPDATE SET until = excluded.until, at = excluded.at`),
  del: () => db.prepare('DELETE FROM attention_hidden WHERE guild_id = ? AND user_id = ? AND item = ?'),
  expired: () => db.prepare('DELETE FROM attention_hidden WHERE guild_id = ? AND user_id = ? AND until IS NOT NULL AND until <= ?'),
  trim: () => db.prepare(`DELETE FROM attention_hidden WHERE guild_id = ? AND user_id = ? AND item NOT IN
    (SELECT item FROM attention_hidden WHERE guild_id = ? AND user_id = ? ORDER BY at DESC LIMIT ${MAX_HIDDEN})`),
};
const stmts = {};
const st = (name) => (stmts[name] ||= q[name]());

function hiddenFor(guildId, userId, now = Date.now()) {
  if (!userId) return new Map();
  return new Map(st('rows').all(guildId, String(userId)).filter((r) => r.until === null || r.until > now).map((r) => [r.item, r.until]));
}
/** how: 'week' (Hide for now), 'never' (Don't show again), 'show' (show it again). */
function hide(guildId, userId, item, how, now = Date.now()) {
  const key = String(item).slice(0, KEY_MAX);
  if (how === 'show') return st('del').run(guildId, String(userId), key).changes;
  st('expired').run(guildId, String(userId), now);
  const n = st('put').run(guildId, String(userId), key, how === 'never' ? null : now + HIDE_MS, now).changes;
  st('trim').run(guildId, String(userId), guildId, String(userId));
  return n;
}

/**
 * What one member sees: { items (shown), hidden (hidden by them), count }. may(item) decides by the item's area.
 */
function forMember(guild, ctx = {}) {
  // An item of one module (`col`) is for members who may view that module; the old areas keep their answers
  const { can, canOpen } = require('./dashboard/access');
  const may = (item) => (item.area === 'admin' ? Boolean(ctx.admin) : item.col ? can(ctx.access, item.col) : canOpen(ctx.access, item.area));
  const all = compute(guild, ctx).filter(may);
  const hidden = hiddenFor(guild.id, ctx.userId, ctx.now);
  const shown = all.filter((i) => !hidden.has(i.key));
  return { items: shown, hidden: all.filter((i) => hidden.has(i.key)).map((i) => ({ ...i, until: hidden.get(i.key) })), count: shown.length, keys: new Set(all.map((i) => i.key)) };
}

module.exports = { compute, forMember, hiddenFor, hide, settingHref, WAIT_MS, HIDE_MS, MAX_HIDDEN, MAX_ITEMS, NOT_POSTED };
