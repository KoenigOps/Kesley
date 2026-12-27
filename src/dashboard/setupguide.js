/**
 * Setup guide pages. The checks and texts live in ../setupguide.js.
 *
 *   GET  /servers/:id/setup-guide         the must-do list
 *   GET  /servers/:id/setup-guide/more    the "nice to know" page
 *   POST /servers/:id/setup-guide/seen    the pop-up was closed (shown once per server)
 *   POST /servers/:id/setup-guide/tick    a manual tick: key=<step>, on=1 or 0
 *
 * Only administrators (server.js loadAccess: req.setupAdmin). Anyone else with dashboard access who opens the address
 * gets a short friendly page: a normal page, no error and no guide data.
 */
const guide = require('../setupguide');
const history = require('./history');

module.exports = function registerSetupGuide(app, { client, requireAuth, gateArea, checkCsrf, guildBase }) {
  const closed = (req, res) => res.render('setup-guide', { ...guildBase(req.guild), view: 'closed', sections: [] });
  // an administrator whose checks failed (the error is on the Bot errors page) gets a plain message, not the "administrators only" page
  const broken = (req, res) => res.status(500).render('error', { message: 'The setup guide couldn’t check this server just now. Please try again in a moment.' });
  const adminOnly = (req, res, next) => (!req.setupAdmin ? closed(req, res) : res.locals.setupGuide ? next() : broken(req, res));
  const adminPost = (req, res, next) => (req.setupAdmin ? next() : res.status(403).render('error', { message: 'Only administrators can use the setup guide.' }));
  const back = (req) => `/servers/${req.guild.id}/setup-guide`;

  app.get('/servers/:guildId/setup-guide', requireAuth, gateArea('any', 'view'), adminOnly, (req, res) => {
    res.render('setup-guide', { ...guildBase(req.guild), view: 'must', sections: [] });
  });

  app.get('/servers/:guildId/setup-guide/more', requireAuth, gateArea('any', 'view'), adminOnly, (req, res) => {
    res.render('setup-guide', { ...guildBase(req.guild), view: 'more', sections: guide.niceToKnow(req.guild) });
  });

  app.post('/servers/:guildId/setup-guide/seen', requireAuth, gateArea('any', 'view'), checkCsrf, adminPost, (req, res) => {
    guide.markSeen(req.guild.id, req.session.user.id);
    res.status(204).end();
  });

  app.post('/servers/:guildId/setup-guide/tick', requireAuth, gateArea('any', 'view'), checkCsrf, adminPost, (req, res) => {
    const key = String(req.body.key || '');
    const on = req.body.on === '1';
    // only a step that shows a tick right now can be ticked (the introduction step has none once an introduction is on record)
    const step = guide.steps(req.guild, client).find((st) => st.key === key);
    if (!step || !step.canTick || !guide.setTick(req.guild.id, key, on)) {
      req.session.flash = { type: 'error', text: 'That step can’t be ticked by hand: the bot checks it itself.' };
      return res.redirect(back(req));
    }
    history.record(req.guild.id, req.session.user, 'Setup guide', [`${on ? 'Marked as done' : 'Un-ticked'}: ${step.title}`]);
    req.session.flash = { type: 'success', text: on ? `“${step.title}” marked as done.` : `“${step.title}” un-ticked.` };
    return res.redirect(`${back(req)}#step-${key}`);
  });
};
