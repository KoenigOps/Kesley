'use strict';
/**
 * "Words the bot never repeats" on the website. The rules and the storage are src/slurlist.js; this file is the box at
 * the bottom of the Auto Moderation page and its three routes:
 *   POST /servers/:id/never-repeat            add words, remove a word, put a word of the bot's list back, test a text
 *   GET  /servers/:id/never-repeat/confirm    "Reset to default" or "Empty the list": what would change (do=reset|empty)
 *   POST /servers/:id/never-repeat/confirm    does it
 * Who: members with Manage Server only, at the door (gate 'manager': no row of the access grid gives it) and again in
 * each handler. Everyone else who may open Auto Moderation sees one line in the box ("This server uses the bot's list
 * (59 words)") and never a word. The box is a closed <details> with a content note. Every change is logged
 * (slurlist.logChange(): the Moderation log channel with the counts, the Change history with the words).
 * Results, refused words and the test's answer are shown inside the box (never in the page's flash at the top, which sits
 * outside the fold), so the box opens after a post to show them. Works without scripts: plain forms.
 */
const SL = require('../slurlist');
const { can } = require('./access');
const accessLog = require('../accesslog');

const MAX_TEXT = 300;

/** What the Auto Moderation page needs for the box (the module page's route calls this). */
function viewFor(req) {
  const g = req.guild;
  const manager = can(req.access, 'manager');
  const out = { manager, name: SL.NAME, line: SL.shortLine(g.id), open: false, note: null, test: null, file: { ready: require('../slurs').ready(), parts: require('../slurs').parts() } };
  if (!manager) return out;
  out.list = SL.listOf(g.id);
  const kept = req.session?.neverRepeat;
  if (kept && kept.guild === g.id && Date.now() - (kept.at || 0) < 10 * 60e3) {
    out.note = kept.note || null;
    out.test = kept.test || null;
    out.open = true;
  }
  if (req.session) delete req.session.neverRepeat;
  if (String(req.query?.nr || '') === 'open') out.open = true;
  return out;
}

const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/** The box's note after a change: { type, lines } (the words may be named here: only Manage Server reads the box). */
function noteOf(r) {
  const lines = [];
  if (r.added.length) lines.push(r.added.length > 30 ? `Added ${r.added.length} words.` : `Added ${r.added.map((w) => `“${w}”`).join(', ')}.`);
  if (r.putBack.length) lines.push(`Put back ${r.putBack.map((w) => `“${w}”`).join(', ')}.`);
  if (r.removed.length) lines.push(`Removed ${r.removed.map((w) => `“${w}”`).join(', ')}.`);
  if (r.reset) lines.push('Back to the bot’s list.');
  if (r.emptied) lines.push('The list is empty now. The bot refuses no word for this server’s list until you add or put back words.');
  for (const x of r.refused.slice(0, 15)) lines.push(x.word ? `Not added: “${x.word}”: ${x.why}.` : `Nothing changed: ${x.why}.`);
  if (r.refused.length > 15) lines.push(`And ${r.refused.length - 15} more were not added.`);
  if (r.changed) lines.push(`The list has ${n(r.count, 'word')} now. Logged in the Change history${r.logged?.posted ? ' and the Moderation log channel' : ''}.`);
  return { type: r.changed ? (r.refused.length ? 'warning' : 'success') : 'error', lines };
}

module.exports = function registerNeverRepeat(app, { requireAuth, gate, checkCsrf, guildBase, listsFor }) {
  const back = (g) => `/servers/${g.id}/m/automod?nr=open#never-repeat`;
  const keep = (req, data) => { req.session.neverRepeat = { guild: req.guild.id, at: Date.now(), ...data }; };
  const who = (req) => ({ id: req.session.user.id, username: req.session.user.username || req.session.user.global_name || 'unknown' });
  /** The second lock behind the door: Manage Server, or 403 (and the refusal in the access log). */
  const managerOnly = (req, res) => {
    if (can(req.access, 'manager')) return true;
    accessLog.denied(req.guild, req.session.user, 'manager', { level: 'edit' });
    res.status(403).render('error', { message: 'Only members with the Manage Server permission can see and change this list.' });
    return false;
  };

  app.post('/servers/:guildId/never-repeat', requireAuth, gate('manager', 'edit', { home: false }), checkCsrf, async (req, res) => {
    if (!managerOnly(req, res)) return;
    const g = req.guild;
    const b = req.body || {};
    const op = String(b.op || '');
    if (op === 'test') {
      const text = String(b.text || '').slice(0, MAX_TEXT);
      if (!text.trim()) keep(req, { test: { empty: true } });
      else keep(req, { test: { text, ...SL.test(g.id, text) } });
      return res.redirect(back(g));
    }
    let r;
    if (op === 'add') r = SL.change(g.id, 'add', { words: String(b.words || '').slice(0, 20000) });
    else {
      const m = /^(remove|putback)\|(.{1,40})$/u.exec(op);
      if (!m) { keep(req, { note: { type: 'error', lines: ['That button didn’t say what to do. Reload the page and try again.'] } }); return res.redirect(back(g)); }
      r = SL.change(g.id, m[1], { word: m[2] });
    }
    if (r.changed) r.logged = await SL.logChange(g, who(req), r);
    keep(req, { note: noteOf(r) });
    return res.redirect(back(g));
  });

  app.get('/servers/:guildId/never-repeat/confirm', requireAuth, gate('manager', 'view', { home: false }), (req, res) => {
    if (!managerOnly(req, res)) return;
    const what = req.query.do === 'empty' ? 'empty' : 'reset';
    res.render('never-repeat-confirm', { ...guildBase(req.guild), ...listsFor(req.guild), what, plan: SL.preview(req.guild.id, what), name: SL.NAME });
  });

  app.post('/servers/:guildId/never-repeat/confirm', requireAuth, gate('manager', 'edit', { home: false }), checkCsrf, async (req, res) => {
    if (!managerOnly(req, res)) return;
    const g = req.guild;
    const what = req.body?.do === 'empty' ? 'empty' : req.body?.do === 'reset' ? 'reset' : null;
    if (!what) { keep(req, { note: { type: 'error', lines: ['That button didn’t say what to do. Nothing changed.'] } }); return res.redirect(back(g)); }
    const r = SL.change(g.id, what);
    if (r.changed) r.logged = await SL.logChange(g, who(req), r);
    else r.refused.push({ word: '', why: what === 'reset' ? 'the list is already the bot’s list' : 'the list is already empty' });
    keep(req, { note: noteOf(r) });
    return res.redirect(back(g));
  });
};
module.exports.viewFor = viewFor;
module.exports.noteOf = noteOf;
