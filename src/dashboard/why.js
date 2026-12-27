/**
 * The "Why isn't this working?" page.
 *
 *   GET /servers/:id/why                        pick a feature and, if you like, a channel
 *   GET /servers/:id/why?feature=…&channel=…    the answer (src/whycheck.js)
 *
 * View on at least one module (before: full dashboard access), and only the features of those modules. A GET form:
 * nothing is saved and nothing runs while typing. The one thing that can be changed from here is a module's switch,
 * through the existing on/off route with its form token.
 */
const why = require('../whycheck');
const { can } = require('./access');

module.exports = function registerWhy(app, { client, requireAuth, gate, guildBase, listsFor }) {
  app.get('/servers/:guildId/why', requireAuth, gate('modules'), (req, res) => {
    const g = req.guild;
    const lists = listsFor(g);
    const feature = String(req.query.feature || '');
    const channel = String(req.query.channel || '');
    let result = null;
    let failed = false;
    // The features of the modules this member may view. A feature of another module is not on their list and can't be
    // asked for by its address (it answers like a feature that doesn't exist).
    const mine = (moduleName) => can(req.access, moduleName);
    const allowedFeature = feature && mine(why.featureOf(feature)?.module);
    if (feature && allowedFeature) {
      try {
        result = why.run(g, feature, { channel, admin: req.setupAdmin, inviteUrl: guildBase(g).inviteUrl, owner: Boolean(res.locals.isOwner), client });
      } catch (err) {
        require('../errors').reportError('why isn’t this working › checks', err, g);
        failed = true;
      }
    }
    res.status(feature && !result && !failed ? 404 : 200).render('why', {
      guild: { id: g.id, name: g.name }, menu: why.menu().map((grp) => ({ ...grp, items: grp.items.filter((it) => mine(it.module)) })).filter((grp) => grp.items.length), picked: result ? result.feature.id : '', channel: result?.channel?.id || '',
      pickChannels: [...lists.channels, ...lists.forums], result, failed, unknown: Boolean(feature && !result && !failed),
      self: `/servers/${g.id}/why${result ? `?feature=${encodeURIComponent(result.feature.id)}${result.channel ? `&channel=${result.channel.id}` : ''}` : ''}`,
    });
  });
};
