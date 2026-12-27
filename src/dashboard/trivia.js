/**
 * Trivia queue page: /servers/:id/trivia
 *  - waiting suggestions: Approve (with a category), Deny (with an optional reason, sent to the member), Edit
 *  - approved questions with a category filter; editing an approved question is allowed and is written to the change history
 * The decisions are the same code the Discord buttons use (src/trivia.js decide()).
 */
const trivia = require('../trivia');
const history = require('./history');
const { getSettings } = require('../db');

module.exports = function registerTrivia(app, {
  client, requireAuth, gate, checkCsrf, listsFor, guildBase,
}) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const back = (g, extra = '') => `/servers/${g.id}/trivia${extra}`;
  const who = (req) => ({ id: req.session.user.id, name: req.session.user.global_name || req.session.user.username || 'a moderator' });
  const short = (t) => String(t).slice(0, 60);
  // Only the bot's owner changes a question of the starting list (it is shared by every server)
  const isOwner = (req) => Boolean(process.env.OWNER_ID) && req.session.user?.id === process.env.OWNER_ID;

  app.get('/servers/:guildId/trivia', requireAuth, gate('games'), (req, res) => {
    const g = req.guild;
    const categories = trivia.categoriesOf(g.id);
    const filter = categories.find((c) => c.toLowerCase() === String(req.query.category || '').toLowerCase()) || '';
    const pending = trivia.listFor(g.id, 'pending');
    const approved = trivia.listFor(g.id, 'approved', filter || null);
    const owner = isOwner(req);
    let editing = req.query.edit ? trivia.get(req.query.edit, g.id) : null;
    if (editing && !editing.guild_id && !owner) editing = null; // a starting question: the list editor switches it off; only the owner edits it
    const allApproved = trivia.listFor(g.id, 'approved');
    const perCategory = Object.fromEntries(categories.map((c) => [c, allApproved.filter((r) => r.category.toLowerCase() === c.toLowerCase()).length]));
    res.render('trivia', {
      ...guildBase(g), ...listsFor(g), categories, filter, pending, approved, editing, perCategory,
      active: trivia.activeCategory(g.id), reviewChannel: getSettings(g.id).games?.triviaReviewChannel || null,
      denied: trivia.listFor(g.id, 'denied').slice(-10).reverse(), answersOf: trivia.answersOf, FIELD: trivia.FIELD,
      owner, off: new Set(require('../listedit').state(g.id, 'trivia').off), // the starting questions this server switched off
    });
  });

  app.post('/servers/:guildId/trivia/approve', requireAuth, gate('games'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const out = await trivia.decide(g, req.body.id, 'approve', { by: who(req), category: req.body.category });
    if (out.error) flash(req, 'error', out.error);
    else {
      history.record(g.id, req.session.user, 'Trivia', [`Approved “${short(out.row.question)}” (${out.row.category})`]);
      flash(req, 'success', `Approved in the category ${out.row.category}.`);
    }
    res.redirect(back(g));
  });

  app.post('/servers/:guildId/trivia/deny', requireAuth, gate('games'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const out = await trivia.decide(g, req.body.id, 'deny', { by: who(req), reason: req.body.reason });
    if (out.error) flash(req, 'error', out.error);
    else {
      history.record(g.id, req.session.user, 'Trivia', [`Denied “${short(out.row.question)}”${out.row.reason ? ` (${out.row.reason})` : ''}`]);
      flash(req, 'success', 'Denied. The member got a message with the reason.');
    }
    res.redirect(back(g));
  });

  app.post('/servers/:guildId/trivia/edit', requireAuth, gate('games'), checkCsrf, (req, res) => {
    const g = req.guild;
    const b = req.body;
    const out = trivia.edit(g.id, b.id, {
      question: b.question, answers: [b.a1, b.a2, b.a3, b.a4], correct: b.correct, explanation: b.explanation, category: b.category,
    }, { owner: isOwner(req) });
    if (out.error) {
      flash(req, 'error', out.error);
      return res.redirect(back(g, `?edit=${encodeURIComponent(String(b.id || ''))}`));
    }
    const was = out.before;
    const now = out.row;
    const changes = [];
    if (was.question !== now.question) changes.push('question');
    if (trivia.answersOf(was).join('|') !== trivia.answersOf(now).join('|') || was.correct !== now.correct) changes.push('answers');
    if (was.explanation !== now.explanation) changes.push('explanation');
    if (was.category !== now.category) changes.push(`category ${was.category} → ${now.category}`);
    history.record(g.id, req.session.user, 'Trivia', [`Edited ${was.status} question “${short(now.question)}”${changes.length ? ` (${changes.join(', ')})` : ''}`]);
    flash(req, 'success', 'Question saved.');
    return res.redirect(back(g));
  });
};
