/** Dashboard page: Reaction role messages (Dyno style). /servers/:id/reaction-roles */
const { getSettings, setModuleSettings } = require('../db');
const rr = require('../reactionroles');
const history = require('./history');
const { reportError, said } = require('../errors');
const { zonedToUtc, partsIn } = require('../timeparse');

module.exports = function registerRoleMessages(app, {
  client, requireAuth, gate, checkCsrf, listsFor, guildBase,
}) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const list = (g) => getSettings(g.id).buttonroles.messages || [];
  const save = (g, messages) => setModuleSettings(g.id, 'buttonroles', { messages });

  // ms → "2026-12-01T20:00" for the date picker, in the server's time zone
  function closesValue(ms, tz) {
    if (!ms) return '';
    const p = partsIn(ms, tz);
    const two = (n) => String(n).padStart(2, '0');
    return `${p.year}-${two(p.month + 1)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}`;
  }

  app.get('/servers/:guildId/reaction-roles', requireAuth, gate('buttonroles'), (req, res) => {
    const g = req.guild;
    const messages = list(g);
    const current = req.query.msg === 'new' ? rr.cleanRoleMessage({ name: '' }) : messages.find((m) => m.id === req.query.msg) || null;
    res.render('reaction-roles', {
      ...guildBase(g), messages, current, isNew: req.query.msg === 'new', MODES: rr.MODES,
      closesValue: closesValue(current?.closesAt, tzOf(g.id)), tz: tzOf(g.id),
      enabled: getSettings(g.id).buttonroles.enabled, ...listsFor(g),
    });
  });

  // "2026-12-01T20:00" from the date picker, in the server's time zone → ms (empty = never closes)
  const tzOf = (guildId) => getSettings(guildId).timezones?.defaultTimezone || require('../homezone').ZONE;
  function closesAt(v, tz) {
    const p = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    return p ? zonedToUtc(+p[1], +p[2] - 1, +p[3], +p[4], +p[5], tz) : null;
  }

  app.post('/servers/:guildId/reaction-roles/save', requireAuth, gate('buttonroles'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body;
    const arr = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
    const emojis = arr(b.e_emoji);
    const entries = arr(b.e_role).map((role, n) => ({ role, emoji: emojis[n], label: arr(b.e_label)[n], description: arr(b.e_desc)[n], after: arr(b.e_after)[n] }));
    // a "Remove after" that can't be read is refused, with nothing saved
    const timed = require('../timedroles');
    const badAfter = entries.map((e, n) => (e.role && String(e.after || '').trim() ? [n + 1, timed.parse(e.after).error] : null)).find((x) => x && x[1]);
    if (badAfter) {
      flash(req, 'error', `Not saved: “Remove after” of role line ${badAfter[0]}: ${badAfter[1]}`);
      return res.redirect(`/servers/${g.id}/reaction-roles${b.id ? `?msg=${encodeURIComponent(b.id)}` : ''}`);
    }
    const messages = list(g);
    const old = messages.find((m) => m.id === b.id);
    const m = rr.cleanRoleMessage({
      ...(old || {}), id: old?.id, name: b.name, channel: b.channel, msgType: b.msgType, existingId: b.existingId, content: b.content,
      embedTitle: b.embedTitle, embedColor: b.embedColor, selection: b.selection, entries, mode: b.mode,
      allowedRoles: b.allowedRoles, ignoredRoles: b.ignoredRoles, shuffle: b.shuffle === 'on', keepCounter: b.keepCounter === 'on',
      maxPerRole: b.maxPerRole, roleHours: b.roleHours, closesAt: closesAt(b.closesAt, tzOf(g.id)),
    });
    if (m.msgType === 'existing' && m.selection !== 'reactions') m.selection = 'reactions';
    let note = '';
    if (b.post) {
      try {
        const msg = await client.modules.get('buttonroles').publish(g, m);
        m.postedId = msg.id;
        m.postedChannel = msg.channelId || msg.channel?.id || m.channel;
        note = ' and posted in Discord';
      } catch (err) {
        if (!err.expose) reportError('reaction roles › post', err, g);
        flash(req, 'error', `Saved, but not posted: ${said(err)}`);
      }
    }
    const next = old ? messages.map((x) => (x.id === m.id ? m : x)) : [...messages, m].slice(0, 25);
    save(g, next);
    history.record(g.id, req.session.user, 'Reaction Roles', [`${old ? 'Changed' : 'Added'} role message “${m.name}”${note}`]);
    if (!req.session.flash) flash(req, 'success', `“${m.name}” saved${note}.${!getSettings(g.id).buttonroles.enabled ? ' Remember to switch the module on.' : ''}`);
    res.redirect(`/servers/${g.id}/reaction-roles?msg=${m.id}`);
  });

  app.post('/servers/:guildId/reaction-roles/delete', requireAuth, gate('buttonroles'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const m = list(g).find((x) => x.id === req.body.id);
    if (m) {
      if (req.body.deleteMessage === 'on' && m.postedId && m.msgType !== 'existing') {
        await g.channels.cache.get(m.postedChannel)?.messages?.delete(m.postedId).catch(() => {});
      }
      save(g, list(g).filter((x) => x.id !== m.id));
      history.record(g.id, req.session.user, 'Reaction Roles', [`Deleted role message “${m.name}”`]);
      flash(req, 'success', `“${m.name}” deleted.`);
    }
    res.redirect(`/servers/${g.id}/reaction-roles`);
  });
};
