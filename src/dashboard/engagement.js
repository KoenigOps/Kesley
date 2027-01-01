/**
 * Fun & engagement pages:
 *  - Rank card preview           /servers/:id/leveling/card-preview.png
 *  - Economy store editor        /servers/:id/economy-store
 *  - Create a giveaway           POST /servers/:id/giveaways/create   (also for "Giveaway Management" access)
 *  - Public giveaway page        /giveaway/:id
 */
const { db, getSettings, setModuleSettings } = require('../db');
const card = require('../rankcard');
const history = require('./history');
const { reportError, said } = require('../errors');

const ID = /^\d{17,20}$/;
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === '' ? [] : [v]);
const on = (v) => (Array.isArray(v) ? v[v.length - 1] : v) === 'on';

module.exports = function registerEngagement(app, {
  client, requireAuth, gate, gateArea, checkCsrf, listsFor, guildBase,
}) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const economy = () => require('../modules/economy')._internal;

  // ---------- Rank card preview ----------
  app.get('/servers/:guildId/leveling/card-preview.png', requireAuth, gate('leveling'), async (req, res) => {
    const g = req.guild;
    const s = getSettings(g.id).leveling;
    const lv = require('../modules/leveling');
    const member = await g.members.fetch(req.session.user.id).catch(() => null);
    const row = db.prepare('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?').get(g.id, req.session.user.id) || { xp: 1234 };
    const info = lv.levelInfo(row.xp, s);
    const png = await card.rankCard(g.id, {
      name: member?.displayName || req.session.user.username, avatarUrl: member?.displayAvatarURL({ extension: 'png', size: 256 }) || null,
      level: info.level, rank: 1, current: info.current, needed: info.needed, totalXp: row.xp, maxed: info.maxed,
    }, { accent: s.cardAccent, background: s.cardBackground, text: s.cardText, overlay: s.cardOverlay }).catch((err) => {
      reportError('rank card preview', err, g);
      return null;
    });
    if (!png) return res.status(404).type('text').send('Pictures are not available.');
    res.setHeader('Cache-Control', 'no-store');
    res.type('png').send(png);
  });

  // ---------- Economy store ----------
  const itemsOf = (g) => economy().itemsOf(g.id);
  const saveItems = (g, items) => setModuleSettings(g.id, 'economy', { shop: items });

  app.get('/servers/:guildId/economy-store', requireAuth, gate('economy'), (req, res) => {
    const g = req.guild;
    const items = itemsOf(g);
    const isNew = req.query.item === 'new';
    const item = isNew ? economy().cleanItem({ name: '' }) : items.find((x) => x.id === req.query.item) || null;
    const owners = Object.fromEntries(db.prepare('SELECT item, SUM(qty) AS n FROM economy_items WHERE guild_id = ? AND qty > 0 GROUP BY item').all(g.id).map((r) => [r.item, r.n]));
    res.render('economy-store', {
      ...guildBase(g), ...listsFor(g), items, item, isNew, owners,
      categories: [...new Set(items.map((x) => x.category).filter(Boolean))].sort(),
      money: (n) => economy().money(g.id, n), currency: getSettings(g.id).economy.currency,
    });
  });

  app.post('/servers/:guildId/economy-store/save', requireAuth, gate('economy'), checkCsrf, (req, res) => {
    const g = req.guild;
    const items = itemsOf(g);
    const old = items.find((x) => x.id === req.body.id);
    if (!old && items.length >= 50) {
      flash(req, 'error', 'The store can have at most 50 items.');
      return res.redirect(`/servers/${g.id}/economy-store`);
    }
    const b = req.body;
    const lastsBad = String(b.roleLasts || '').trim() && require('../timedroles').parse(b.roleLasts).error;
    if (lastsBad) {
      flash(req, 'error', `Not saved: “Role lasts”: ${lastsBad}`);
      return res.redirect(`/servers/${g.id}/economy-store?item=${old ? old.id : 'new'}`);
    }
    const item = economy().cleanItem({
      name: b.name, emoji: b.emoji, price: b.price, description: b.description, category: b.category, stock: b.stock === '' ? -1 : b.stock,
      requiredRole: b.requiredRole, role: b.role, removeRole: b.removeRole, roleLasts: b.roleLasts, requiredBalance: b.requiredBalance, reply: b.reply,
      inventory: b.inventory, usable: b.usable, useReply: b.useReply, maxPerUser: b.maxPerUser,
      effect: b.effect, effectPercent: b.effectPercent, effectHours: b.effectHours,
      droppable: b.droppable,
      fixedPrice: b.fixedPrice,
    }, old || {});
    if (items.some((x) => x.id !== item.id && x.name.toLowerCase() === item.name.toLowerCase())) {
      flash(req, 'error', `There is already an item called “${item.name}”.`);
      return res.redirect(`/servers/${g.id}/economy-store?item=${old ? old.id : 'new'}`);
    }
    if (old && old.name !== item.name) {
      db.prepare('UPDATE economy_items SET item = ? WHERE guild_id = ? AND item = ?').run(item.name, g.id, old.name);
      db.prepare('UPDATE shop_bought SET item = ? WHERE guild_id = ? AND item = ?').run(item.name, g.id, old.name); // purchase counts follow a rename
    }
    saveItems(g, old ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item]);
    history.record(g.id, req.session.user, 'Economy store', [`${old ? 'Changed' : 'Added'} “${item.name}” (${item.price})`]);
    flash(req, 'success', `“${item.name}” saved.`);
    res.redirect(`/servers/${g.id}/economy-store`);
  });

  app.post('/servers/:guildId/economy-store/delete', requireAuth, gate('economy'), checkCsrf, (req, res) => {
    const g = req.guild;
    const items = itemsOf(g);
    const it = items.find((x) => x.id === req.body.id);
    if (it) {
      saveItems(g, items.filter((x) => x.id !== it.id));
      if (req.body.removeOwned === 'on') db.prepare('DELETE FROM economy_items WHERE guild_id = ? AND item = ?').run(g.id, it.name);
      history.record(g.id, req.session.user, 'Economy store', [`Deleted “${it.name}”`]);
      flash(req, 'success', `“${it.name}” deleted.`);
    }
    res.redirect(`/servers/${g.id}/economy-store`);
  });

  app.post('/servers/:guildId/economy-store/bulk-delete', requireAuth, gate('economy'), checkCsrf, (req, res) => {
    const g = req.guild;
    const ids = new Set(arr(req.body.ids).map(String));
    const items = itemsOf(g);
    const gone = items.filter((x) => ids.has(x.id));
    if (gone.length) {
      saveItems(g, items.filter((x) => !ids.has(x.id)));
      history.record(g.id, req.session.user, 'Economy store', gone.map((x) => `Deleted “${x.name}”`));
      flash(req, 'success', `${gone.length} item${gone.length === 1 ? '' : 's'} deleted.`);
    }
    res.redirect(`/servers/${g.id}/economy-store`);
  });

  // ---------- Create a giveaway ----------
  app.post('/servers/:guildId/giveaways/create', requireAuth, gateArea('mg_giveaways'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body;
    const time = (ms, text) => {
      const n = Number(ms);
      if (Number.isFinite(n) && n > 0) return n;
      const t = Date.parse(text ? `${text}Z` : ''); // without the browser's help, read it as UTC
      return Number.isFinite(t) ? t : null;
    };
    const roleIds = (v) => arr(v).map(String).filter((x) => ID.test(x)).slice(0, 25);
    // A winners role with Administrator, Manage Server or Manage Roles is for Manage Server only
    const winnerRole = ID.test(String(b.winnerRole || '')) ? g.roles.cache.get(String(b.winnerRole)) : null;
    if (winnerRole && !req.access?.manager && require('../util').isPowerfulRole(winnerRole)) {
      flash(req, 'error', `Not made: only members with the Manage Server permission can hand out “${winnerRole.name}” (it has Administrator, Manage Server or Manage Roles).`);
      return res.redirect(`/servers/${g.id}/giveaways?new=1`);
    }
    const why = winnerRole && !req.access?.manager ? require('../util').handOutProblem(req.member, winnerRole) : null;
    if (why) {
      flash(req, 'error', `Not made: ${why}`);
      return res.redirect(`/servers/${g.id}/giveaways?new=1`);
    }
    const image = String(b.image || '').trim();
    const invite = String(b.inviteLink || '').trim();
    try {
      const made = await client.modules.get('giveaways')._web.createGiveaway(client, g, req.session.user.id, {
        prize: String(b.prize || '').trim(), description: String(b.description || '').trim(), channelId: b.channel,
        winners: Math.round(Number(b.winners) || 1), startsAt: time(b.startsAtMs, b.startsAt), endsAt: time(b.endsAtMs, b.endsAt),
        useButtons: on(b.useButtons), dmWinners: on(b.dmWinners), dailyEntries: on(b.dailyEntries), hidden: on(b.hidden),
        pingRole: b.pingRole === 'everyone' ? g.id : ID.test(String(b.pingRole || '')) ? b.pingRole : null,
        winnerRole: ID.test(String(b.winnerRole || '')) ? b.winnerRole : null,
        image: /^https:\/\/\S+$/i.test(image) ? image.slice(0, 500) : null,
        inviteLink: /^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]+$/i.test(invite) ? invite : null,
        allowedRoles: roleIds(b.allowedRoles), ignoredRoles: roleIds(b.ignoredRoles),
        requiredRole: getSettings(g.id).giveaways.requiredRole || null,
      });
      history.record(g.id, req.session.user, 'Giveaways', [`Made the giveaway “${made.prize}”${made.starts_at ? ' (starts later)' : ''}`]);
      flash(req, 'success', made.starts_at ? `“${made.prize}” is planned and will start by itself.` : `“${made.prize}” started!`);
      return res.redirect(`/servers/${g.id}/giveaways`);
    } catch (err) {
      if (!err.expose) reportError('giveaways › create (website)', err, g);
      flash(req, 'error', `Not made: ${said(err)}`);
      return res.redirect(`/servers/${g.id}/giveaways?new=1`);
    }
  });

  // ---------- Public giveaway page ----------
  app.get('/giveaway/:id(\\d+)', async (req, res) => {
    const row = db.prepare('SELECT * FROM giveaways WHERE id = ?').get(Number(req.params.id));
    const guild = row && client.guilds.cache.get(row.guild_id);
    if (!row || !guild || (!row.message_id && !row.ended)) {
      if (!req.session.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`); // the same answer as for one that is for members
      return res.status(404).render('error', { message: 'There is no giveaway here for you: it doesn’t exist, or only members who can see its channel in Discord may open it.' });
    }
    const json = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
    let member = null;
    if (req.session.user) member = await guild.members.fetch(req.session.user.id).catch(() => null);
    if (!(row.hidden && !member) && !require('../audience').giveawayOpen(guild, row, member)) { // a hidden one: its channel counts too
      if (!req.session.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
      return res.status(404).render('error', { message: 'There is no giveaway here for you: it doesn’t exist, or only members who can see its channel in Discord may open it.' });
    }
    if (row.hidden) {
      if (!req.session.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
      if (!member) return res.status(404).render('error', { message: 'There is no giveaway here for you: it doesn’t exist, or only members who can see its channel in Discord may open it.' });
      const allowed = json(row.allowed_roles, []);
      const blocked = json(row.ignored_roles, []).some((r) => member.roles.cache.has(r));
      if (blocked || (allowed.length && !allowed.some((r) => member.roles.cache.has(r)))) {
        return res.status(403).render('error', { message: 'This giveaway is only visible to members who may enter it.' });
      }
    }
    const winners = json(row.winners_list, []);
    if (winners.length) await guild.members.fetch({ user: winners.slice(0, 50) }).catch(() => null);
    require('./look').pageThemeFor(res, guild.id); // the server's default theme for its public pages
    // Its link preview; a members-only giveaway keeps the generic one (also for a member who is logged in)
    if (!row.hidden) res.locals.og = await require('./og').tags('giveaway', String(row.id), req);
    res.render('giveaway-public', {
      gw: {
        ...row, entries: json(row.entrants, []).length, entered: Boolean(req.session.user && json(row.entrants, []).includes(req.session.user.id)),
        winners: winners.map((id) => guild.members.cache.get(id)?.displayName || 'A member'),
        host: guild.members.cache.get(row.host_id)?.displayName || 'staff', link: row.message_id ? `https://discord.com/channels/${guild.id}/${row.channel_id}/${row.message_id}` : null,
      },
      server: { name: guild.name, icon: guild.iconURL({ size: 128 }) }, isMember: Boolean(member),
      band: require('./look').bandFor(guild.id), // the server's theme as the page's header
    });
  });
};
