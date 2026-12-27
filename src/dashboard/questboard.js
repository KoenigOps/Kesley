'use strict';
/**
 * Questboard's page for one server (/servers/:id/questboard).
 *
 * Questboard is a normal module (`questboard` in src/schema.js, off by default). Its settings (forum channel, who may
 * host, content level, round timer) are on the module's own settings page (/servers/:id/m/questboard) like every
 * module's, so Simple setup, /config, Copy settings, export / import, the settings search and the Change history know
 * them. This page is now "the campaigns": the running campaign, the ended ones, what is kept, the SRD credit; linked
 * from the module page and the side menu. The door is the module's own column of the access grid (View is enough: the
 * page changes nothing). With the module off it says so, like every module's page.
 */
const Q = require('../questboard');
const R = require('../questrules');

module.exports = function registerQuestboard(app, { client, requireAuth, gate, listsFor, guildBase }) {
  // the side menu asks this for its link to the campaigns page (src/dashboard/views/partials/sidebar.ejs)
  app.locals.questboardOn = (guildId) => Q.isOn(guildId);
  app.get('/servers/:guildId/questboard', requireAuth, gate('questboard', 'view'), (req, res) => {
    const g = req.guild;
    const s = Q.settings(g.id);
    const lists = listsFor(g);
    const c = Q.tables() ? Q.activeCampaign(g.id) : null;
    const campaign = c ? {
      title: c.title, state: c.state, round: c.round, mode: c.mode, level: c.level, timer: Q.timerText(c.timer_min), content: R.CONTENT[c.content].name,
      host: c.host_id === '0' ? 'a former member' : (client.users.cache.get(c.host_id)?.username || g.members.cache.get(c.host_id)?.displayName || c.host_id),
      players: Q.characters(c.id).map((ch) => ({ name: ch.name, what: `${ch.species} ${R.CLASSES[ch.class].name} ${ch.level}`, away: Boolean(ch.away) })),
      link: c.thread_id ? `https://discord.com/channels/${g.id}/${c.thread_id}` : null,
      ai: Q.gmState(c.id).gm === 'ai' && require('../questai').ready(g.id), // the AI tells this campaign's story (its host can switch)
    } : null;
    const forum = s.forum ? g.channels.cache.get(s.forum) : null;
    res.render('questboard', {
      ...guildBase(g), ...lists, here: req.path, qb: s, campaign, moduleOn: Q.isOn(g.id), forumGone: Boolean(s.forum && (!forum || forum.type !== 15)), // gone, or not a forum (the module form takes any channel id, as every module's)
      // The forum asks for a tag on every post: which one a campaign's post gets (the setting's, or the forum's first)
      forumTag: Boolean(forum?.flags?.has?.(1 << 4)), tagPick: forum ? require('../questhost').campaignTag(forum, s.forumTag) : null,
      tagNames: (forum?.availableTags || []).map((t) => t.name).slice(0, 20),
      contents: Object.entries(R.CONTENT).map(([key, v]) => ({ key, name: v.name, line: v.line })),
      past: (Q.tables() ? Q.lastCampaigns(g.id, 6) : []).filter((x) => x.state === 'ended').map((x) => ({ title: x.title, rounds: x.round, ended: x.ended_at, link: x.thread_id ? `https://discord.com/channels/${g.id}/${x.thread_id}` : null })),
      credit: R.CREDIT, classes: R.CLASS_KEYS.map((k) => R.CLASSES[k].name), limits: { min: Q.TIMER_MIN, max: Q.TIMER_MAX },
    });
  });

};
