'use strict';
/**
 * The owner page "Questboard AI", /owner/questboard. Only OWNER_ID; anyone else gets "page not found", like the owner
 * panel. The AI box of Questboard's game master (src/questai.js): its address and model, the time limit of one request,
 * a Test with the measured speed, what is being asked now and what waits, the last errors, and which campaigns the AI
 * runs. Every change goes to the owner log.
 *
 * Questboard is a public module; the AI works only in the servers where the owner allows it (the switch per server,
 * "Questboard AI", is on the owner panel's Servers list); a campaign's host chooses between the AI and himself.
 */
const guard = require('../guard');
const AI = require('../questai');
const Q = require('../questboard');

module.exports = function registerQuestAi(app, { client, requireAuth, checkCsrf }) {
  const ownerOnly = (req, res, next) => {
    if (guard.isOwner(req.session.user?.id)) return next();
    return res.status(404).render('error', { message: 'Page not found.' });
  };
  const flash = (req, type, text) => { req.session.flash = { type, text }; };

  app.get('/owner/questboard', requireAuth, ownerOnly, (req, res) => {
    const st = AI.status();
    if (st.testing || st.busy) res.set('Refresh', '10; url=/owner/questboard'); // a test or a request under way: the page looks again by itself
    const campaigns = [];
    for (const g of Q.listAiAllowed()) {
      const c = Q.tables() ? Q.activeCampaign(g) : null;
      const guild = client.guilds.cache.get(g);
      const gm = c ? Q.gmState(c.id) : null;
      campaigns.push({
        guild: String(guild?.name || g), id: g, here: Boolean(guild), module: Q.isOn(g), title: c?.title || null, state: c?.state || null, round: c?.round || 0, gm: gm?.gm || null, length: gm ? Q.LENGTHS[gm.length].name : null,
        job: gm?.job ? (gm.job.held ? 'needs the host' : gm.job.away ? `away (tried ${gm.job.tries}×)` : 'writing') : null, why: gm?.job?.away?.reason || null, refused: gm?.refused || [],
      });
    }
    res.render('owner-questboard', { title: 'Questboard AI', st, campaigns, words: AI.words(st), now: Date.now() });
  });

  app.post('/owner/questboard/settings', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const b = req.body || {};
    const before = AI.settings();
    const out = AI.saveSettings({ url: b.url, model: b.model, limitMin: b.limitMin });
    if (out.error) flash(req, 'error', out.error);
    else {
      const s = out.settings;
      const changed = ['url', 'model', 'limitMin'].filter((k) => String(before[k]) !== String(s[k])).map((k) => `${k}: ${before[k] || '(empty)'} → ${s[k] || '(empty)'}`);
      if (changed.length) guard.log('questboard AI settings', null, changed.join('; ').slice(0, 300));
      flash(req, 'success', !s.url || !s.model ? 'Saved. The AI game master is off until both the address and the model are filled in; campaigns are run by their host.' : 'Saved. Press Test to see whether the box answers.');
    }
    res.redirect('/owner/questboard');
  });

  app.post('/owner/questboard/test', requireAuth, ownerOnly, checkCsrf, (req, res) => {
    const out = AI.test();
    if (out.started) guard.log('questboard AI test', null, 'started on the website');
    flash(req, out.started ? 'success' : 'error', out.started ? 'The test is running: it asks the box for its models and for two sentences. The result shows here in about half a minute.' : out.error);
    res.redirect('/owner/questboard#test');
  });
};
