/**
 * The public FAQ page.
 *
 *  - GET /faq/:key   by the server's ID or the Leveling short address (as /leaderboard/ and /server/). No login and no
 *                    session made for visitors. The FAQ panels with "Show on the public FAQ page" switched on (Ticket
 *                    panels → a FAQ panel), as sections; each question has its own address (#faq-<faq id>-<n>). A search
 *                    box filters as you type; without scripts ?q= does the same on the server (every word must match).
 *                    Off (no FAQ on it, or Tickets off) and an unknown server answer the same 404, so nothing can be asked.
 *
 * The answers are Discord-formatted text written by the server's staff, escaped before any tag is added (faqpage.answerHtml).
 */
const F = require('../faqpage');

const NOTHING = 'Nothing here. This page doesn’t exist, or its server hasn’t made a FAQ public.';

module.exports = function registerFaqPage(app, { client }) {
  const og = require('./og');
  const look = require('./look');
  app.get('/faq/:key', async (req, res) => {
    const key = String(req.params.key);
    const g = /^[A-Za-z0-9_-]{1,40}$/.test(key) ? og.guildByKey(key) : null;
    const faqs = g ? F.publicFaqs(g.id) : [];
    if (!faqs.length) return res.status(404).render('error', { message: NOTHING });
    look.pageThemeFor(res, g.id);
    res.locals.og = await og.tags('faq', g.id, req); // its own card: the name, "FAQ", the sections, the count
    const q = String(req.query.q || '').slice(0, 100);
    let total = 0;
    let shown = 0;
    const sections = faqs.map((f) => {
      const entries = f.entries.map((e, n) => ({ ...e, n, anchor: F.anchorOf(f.id, n), html: F.answerHtml(e.a, g), search: F.fold(`${e.q} ${F.plainOf(e.a)}`) }));
      const hits = new Set(F.pageSearch(entries, q).map((x) => x.n));
      for (const e of entries) e.hit = hits.has(e.n);
      total += entries.length;
      shown += hits.size;
      return { id: f.id, name: f.name, emoji: f.buttonEmoji, entries, any: hits.size > 0 };
    });
    res.render('faq-public', {
      title: `${g.name} · FAQ`, server: { id: g.id, name: g.name, icon: g.iconURL?.({ size: 128 }) || null },
      sections, q, total, shown, path: F.pathOf(g.id), band: look.bandFor(g.id),
    });
  });
  void client;
};
Object.assign(module.exports, { NOTHING });
