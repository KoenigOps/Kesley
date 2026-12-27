/**
 * The starter pages, one per list an admin fills in themselves (src/starters.js has the suggestions and the rules):
 *
 *   GET  /servers/:id/starters/:kind    every suggestion with a tick box; nothing is added by opening the page
 *   POST /servers/:id/starters/:kind    adds the ticked ones (for role menus: makes their roles first)
 *
 * :kind is store, rewards, commands, autoresponder, rolemenus or panels. Each page stands behind the access column of
 * its own module (Economy, Leveling, Custom Commands, Reaction Roles, Tickets): View to look, Edit to add, like the
 * list's own page. A press is a normal save: setModuleSettings() (so the Changes history has the old and the new value,
 * marked "Added from the suggestions", and it can be put back there), a line of its own in the history (what was added,
 * which roles were made) and the module's own save hook, the three things saveModule() does for a settings page. What
 * was added is remembered in bot_state (starters.remember()), so a second visit shows it as added.
 */
const starters = require('../starters');
const changes = require('../changes');
const history = require('./history');
const { setModuleSettings } = require('../db');
const { reportError } = require('../errors');

module.exports = function registerStarterPages(app, { client, requireAuth, gate, checkCsrf, guildBase, listsFor }) {
  const known = (kind) => Object.hasOwn(starters.KINDS, kind);
  /** The access column of the page: the module of its list (null for an address that names no list: the door then asks for everything, and the route answers "not found"). */
  const column = Object.assign((req) => (known(req.params.kind) ? starters.KINDS[req.params.kind].module : null), { label: ':kind' });
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const pathOf = (g, kind) => `/servers/${g.id}/starters/${kind}`;

  app.get('/servers/:guildId/starters/:kind', requireAuth, gate(column), (req, res) => {
    const g = req.guild;
    if (!known(req.params.kind)) return res.status(404).render('error', { message: 'Page not found.' });
    const lists = listsFor(g);
    const v = starters.view(req.params.kind, g, lists);
    res.render('starters', { ...guildBase(g), ...lists, sg: v, base: `/servers/${g.id}`, action: pathOf(g, req.params.kind) });
  });

  app.post('/servers/:guildId/starters/:kind', requireAuth, gate(column), checkCsrf, async (req, res) => {
    const g = req.guild;
    const kind = req.params.kind;
    if (!known(kind)) return res.status(404).render('error', { message: 'Page not found.' });
    const k = starters.KINDS[kind];
    let out;
    try {
      out = await starters.apply(kind, g, req.body, listsFor(g), req.session.user?.username || 'an admin');
    } catch (err) {
      reportError(`starters › ${kind}`, err, g);
      flash(req, 'error', 'That didn’t work, and nothing was added. Try again in a moment.');
      return res.redirect(pathOf(g, kind));
    }
    const n = out.names.length;
    if (n && out.values) {
      changes.mark({ note: 'Added from the suggestions' });
      const lead = [`Added ${n} suggested ${n === 1 ? k.noun[0] : k.noun[1]}: ${out.names.join(', ')}`];
      if (out.made?.length) lead.push(`Made ${out.made.length === 1 ? 'the role' : 'the roles'} ${out.made.map((x) => `@${x}`).join(', ')}`);
      try {
        const after = setModuleSettings(g.id, k.module, out.values);
        history.record(g.id, req.session.user, k.area, lead);
        starters.remember(g.id, out.keys);
        const mod = client.modules?.get?.(k.module);
        if (mod?.onSave) Promise.resolve(mod.onSave(g, after)).catch((err) => reportError(`${k.module} › save`, err, g));
      } catch (err) {
        reportError(`starters › ${kind} › save`, err, g);
        flash(req, 'error', `That could not be saved${out.made?.length ? ` (the roles ${out.made.map((x) => `@${x}`).join(', ')} were made and are still in your server)` : ''}. Try again in a moment.`);
        return res.redirect(pathOf(g, kind));
      }
    } else if (out.made?.length) {
      // roles were made but no menu could be saved with them: say so, never leave them unexplained
      out.notes.push(`The roles ${out.made.map((x) => `@${x}`).join(', ')} were made and are still in your server.`);
    }
    const notes = out.notes.join(' ');
    if (!n) {
      const ticked = [].concat(req.body?.pick ?? []).length;
      flash(req, 'error', notes || (ticked ? 'Nothing new was added: what you ticked is in your list already.' : 'Nothing was ticked, so nothing was added.'));
      return res.redirect(pathOf(g, kind));
    }
    const what = `Added ${n} ${n === 1 ? k.noun[0] : k.noun[1]}: ${out.names.join(', ')}.`;
    const after = kind === 'rolemenus' ? ' Pick a channel for each menu and press Save & post.'
      : kind === 'panels' ? ' Open each panel, pick its support roles and category, and post it.'
        : ' You can change or delete them like any other.';
    const roles = out.made?.length ? ` Made ${out.made.length === 1 ? 'the role' : 'the roles'} ${out.made.map((x) => `@${x}`).join(', ')}.` : '';
    flash(req, 'success', `${what}${roles}${notes ? ` Not added: ${notes}` : after}`); // something was added: the green bar, with what was left out said in it
    res.redirect(notes ? pathOf(g, kind) : `/servers/${g.id}${k.back}`);
  });
};
