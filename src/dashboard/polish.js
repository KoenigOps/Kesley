/**
 * "ease of use" routes:
 *  - Quick jump index (Ctrl+K)     GET  /servers/:id/search-index.json
 *  - The account's part GET /find/site.json (account pages, the look, commands, your servers)
 *  - Needs attention POST /servers/:id/attention (hide an item for now, for good, or show it again)
 *  - Commands: bulk on / off        POST /servers/:id/commands/bulk
 *  - What's new (changelog)         GET  /changelog
 */
const { perServer } = require('../servermem'); // so the bot can forget one server
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { getSettings } = require('../db');
const findindex = require('./findindex'); // the find index (quick jump, settings search)
const attention = require('../attention'); // the "needs attention" list
const { cleanCommandSettings } = require('../permissions');

const asArray = (v) => (v === undefined || v === '' ? [] : Array.isArray(v) ? v : [v]);
// "Delete after (seconds, 0 = keep)" → "Delete after"; emoji at the start of link texts dropped
const tidy = (s) => String(s || '').replace(/^\p{Extended_Pictographic}️?\s*/u, '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[…:]+$/, '').trim();

/**
 * Pages, modules, tabs, single settings and actions for the quick jump box. Built by findindex.js from the existing
 * definitions, and kept to what this access may open (access.js canOpen). Kept here under its old name.
 */
function searchIndex(guildId, access, opts = {}) {
  const guild = opts.guild || { id: guildId, name: '', channels: { cache: new Map() }, roles: { cache: new Map() } };
  return findindex.forGuild(guild, getSettings(guildId), { access, admin: Boolean(opts.admin) }, opts);
}

/**
 * Tiny Markdown subset for our own CHANGELOG.md: headings, bullets (2 levels), **bold**, `code`.
 * Every version (a ## heading and what follows it) is a folding block, <details class="cl-ver">: the newest one open,
 * the older ones closed. Native elements, so it works without scripts. The heading stays an h2 with its id, inside the
 * summary. versions (when an array is passed) gets { id, title } per version, for the jump list.
 */
function renderChangelog(md, versions = null) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const out = [];
  let depth = 0;
  let inVersion = false;
  let count = 0;
  const closeTo = (d) => { while (depth > d) { out.push('</li></ul>'); depth--; } };
  const closeVersion = () => { if (inVersion) { out.push('</div></details>'); inVersion = false; } };
  for (const line of md.split(/\r?\n/)) {
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const li = /^(\s*)-\s+(.*)$/.exec(line);
    if (h) {
      closeTo(0);
      const level = h[1].length;
      const id = h[2].toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
      if (level === 2) {
        closeVersion();
        count += 1;
        if (versions) versions.push({ id, title: h[2] });
        out.push(`<details class="cl-ver"${count === 1 ? ' open' : ''}><summary class="cl-sum"><h2 id="${id}">${inline(h[2])}</h2></summary><div class="cl-ver-body">`);
        inVersion = true;
        continue;
      }
      if (level === 1) closeVersion();
      out.push(`<h${level} id="${id}">${inline(h[2])}</h${level}>`); // # is the page's h1, ## a version (h2), ### a part of it (h3)
    } else if (li) {
      const d = li[1].length >= 2 ? 2 : 1;
      if (d > depth) { out.push('<ul><li>'.repeat(d - depth).replace(/<\/li>$/, '')); depth = d; } else { closeTo(d); out.push('</li><li>'); }
      out.push(inline(li[2]));
    } else if (line.trim()) {
      closeTo(0);
      out.push(`<p>${inline(line.trim())}</p>`);
    }
  }
  closeTo(0);
  closeVersion();
  return out.join('').replace(/<ul><li><\/li><li>/g, '<ul><li>');
}

/**
 * A JSON answer the browser may keep: an ETag of the text (an unchanged index is answered with 304 and no body), and
 * gzip when the browser takes it (the website has no compression of its own; zlib is part of Node). Answers are kept
 * for a minute per member and server, gzipped (about 30 KB each, at most 60), so opening the quick jump on page after
 * page builds nothing again; a settings change of that server drops its answers at once.
 */
const ANSWER_MS = 60e3;
const ANSWER_MAX = 60;
const answers = perServer(new Map()); // key → { gz, etag, at }
require('../db').onSettingsWrite((guildId) => { for (const k of answers.keys()) if (k.startsWith(`${guildId}|`)) answers.delete(k); });
const dropAnswers = (prefix) => { for (const k of answers.keys()) if (k.startsWith(prefix)) answers.delete(k); };
function sendJson(req, res, key, build) {
  const now = Date.now();
  let a = key ? answers.get(key) : null;
  if (!a || now - a.at > ANSWER_MS) {
    const body = JSON.stringify(build());
    a = { gz: zlib.gzipSync(body, { level: 6 }), etag: `W/"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`, at: now, bytes: body.length };
    if (key) {
      answers.delete(key); answers.set(key, a);
      while (answers.size > ANSWER_MAX) answers.delete(answers.keys().next().value);
    }
  }
  res.set('Cache-Control', 'private, no-cache');
  res.set('Vary', 'Accept-Encoding, Cookie');
  res.set('ETag', a.etag);
  if (req.fresh) return res.status(304).end();
  res.type('application/json');
  if (/\bgzip\b/.test(String(req.get('accept-encoding') || ''))) {
    res.set('Content-Encoding', 'gzip');
    return res.send(a.gz);
  }
  return res.send(zlib.gunzipSync(a.gz));
}

module.exports = function registerPolish(app, {
  client, requireAuth, gate, anyInside, loadAccessFor, checkCsrf, saveModule, serverList, commandList,
}) {
  const isOwner = (req) => Boolean(process.env.OWNER_ID) && req.session?.user?.id === process.env.OWNER_ID;
  const flash = (req, type, text) => { req.session.flash = { type, text }; };

  // What the channel, role and emoji pickers draw around the names (pickers.js): the same guards, ETag, gzip and
  // one-minute cache as the quick jump's index
  require('./pickers').register(app, { requireAuth, loadAccessFor, sendJson, anyInside });

  // The browser keeps the answer and asks again with its ETag (304 when nothing changed), so the index is sent once per
  // change, not on every page. Only for a logged-in member, only for a server they may open, only what they may open
  // there (findindex.forGuild → access.js canOpen); values only on settings, which need full access.
  app.get('/servers/:guildId/search-index.json', requireAuth, anyInside, async (req, res) => {
    const g = await loadAccessFor(req, res);
    if (!g) return;
    if (!req.access) return res.status(403).json([]);
    const key = `${g.id}|${req.session.user.id}|${JSON.stringify(req.access)}|${req.setupAdmin ? 1 : 0}`;
    sendJson(req, res, key, () => findindex.forGuild(g, getSettings(g.id), { access: req.access, admin: req.setupAdmin }, { attention: typeof res.locals.attentionOf === 'function' ? res.locals.attentionOf() : null, relative: true }));
  });

  // What every logged-in member can jump to (account pages, the look, every command) and their own servers
  app.get('/find/site.json', requireAuth, async (req, res) => {
    const key = `site|${req.session.user.id}`;
    const kept = answers.get(key);
    if (kept && Date.now() - kept.at <= ANSWER_MS) return sendJson(req, res, key, () => []);
    const servers = (await serverList(req)).filter((x) => x.botIn).map((x) => ({
      id: `srv:${x.id}`, kind: 'server', label: x.name, hint: x.limited ? 'Server (limited access)' : 'Server', words: 'server switch', href: x.href || `/servers/${x.id}`,
    }));
    const extra = isOwner(req) ? [{ id: 'acct:/owner', kind: 'account', label: 'Owner panel', hint: 'Bot owner', words: 'owner admin servers block', href: '/owner' }] : [];
    sendJson(req, res, key, () => findindex.siteEntries(commandList).concat(extra, servers));
  });

  // Hide an item of the "needs attention" list for this member: for now (7 days), until that exact problem changes, or
  // show it again. Only items that are on the list now (the key is checked against it).
  app.post('/servers/:guildId/attention', requireAuth, gate('modules', 'view'), checkCsrf, (req, res) => {
    const g = req.guild;
    const item = String(req.body.item || '');
    const how = ['week', 'never', 'show'].includes(req.body.how) ? req.body.how : 'week';
    const att = res.locals.attentionOf();
    if (!att.keys.has(item)) { flash(req, 'error', 'That item is not on the list any more.'); return res.redirect(`/servers/${g.id}#attention`); }
    attention.hide(g.id, req.session.user.id, item, how);
    dropAnswers(`${g.id}|${req.session.user.id}|`); // the quick jump's "Needs attention (n)" follows at once
    flash(req, 'success', how === 'show' ? 'It shows on the list again.' : how === 'never' ? 'Hidden until that problem changes.' : 'Hidden for 7 days.');
    res.redirect(`/servers/${g.id}#attention`);
  });

  app.post('/servers/:guildId/commands/bulk', requireAuth, gate('commands'), checkCsrf, (req, res) => {
    const g = req.guild;
    const known = new Set(client.commands?.keys() || []);
    const names = asArray(req.body.names).map(String).filter((n) => known.has(n));
    const action = req.body.action === 'on' ? 'on' : 'off';
    if (names.length) {
      const c = getSettings(g.id).commands;
      const disabled = new Set(c.disabled || []);
      names.forEach((n) => (action === 'on' ? disabled.delete(n) : disabled.add(n)));
      const cleaned = cleanCommandSettings({ disabled: [...disabled], private: c.private, cooldowns: c.cooldowns }, known);
      saveModule(req, 'commands', { ...cleaned, messages: c.messages || {} }, 'Commands');
      flash(req, 'success', `${names.length} command${names.length === 1 ? '' : 's'} switched ${action}.`);
    }
    const back = String(req.body.back || '');
    res.redirect(`/servers/${g.id}/commands${/^\?[\w=&%.+-]*$/.test(back) ? back : ''}`);
  });

  let cache = null;
  app.get('/changelog', (req, res) => {
    const file = path.join(__dirname, '..', '..', 'CHANGELOG.md');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return res.status(404).render('error', { message: 'No changelog found.' });
    if (!cache || cache.mtime !== stat.mtimeMs) {
      const versions = [];
      const html = renderChangelog(fs.readFileSync(file, 'utf8'), versions);
      // The page title stays above the search box and the jump list; the versions follow under them
      const cut = html.indexOf('<details class="cl-ver"');
      cache = { mtime: stat.mtimeMs, head: cut === -1 ? html : html.slice(0, cut), html: cut === -1 ? '' : html.slice(cut), versions };
    }
    res.render('changelog', { head: cache.head, html: cache.html, versions: cache.versions });
  });
};

module.exports._internal = { searchIndex, renderChangelog, tidy, sendJson, answers };
