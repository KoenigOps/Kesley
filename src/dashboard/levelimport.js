'use strict';
/**
 * Leveling → Import levels (/servers/:id/leveling-import). The rules are in src/levelimport.js; this file is the page:
 * step 1 (paste the board, or a CSV, a file or pasted; optionally an announcement channel, its bot and the wording), a
 * read of the channel in the background with a progress line, step 2 the preview (nothing saved), step 3 Apply (with
 * the counts), the result. Every route is gated on the Leveling column of the access grid: looking needs View, anything
 * else Edit. Works without scripts (plain forms, a "Check again" button while reading); with scripts the progress line
 * follows by itself.
 */
const { ChannelType } = require('discord.js');
const LI = require('../levelimport');
const fmt = require('../fmt'); // one number formatter
const history = require('./history');
const { multipart } = require('./multipart'); // the CSV file (a form that works without scripts, no new package)

const SHOWN = 200; // the CSV's table in the preview shows its first rows (the counts and Apply take all of them)

module.exports = function registerLevelImport(app, { requireAuth, gate, checkCsrf, listsFor, guildBase }) {
  const base = (g) => `/servers/${g.id}/leveling-import`;
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const uid = (req) => req.session.user.id;
  const TEXT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.PublicThread];

  /** The channels an announcement read can use (text-like, the bot may see), and the server's bots to pick the author. */
  function choices(g) {
    const channels = [...g.channels.cache.values()].filter((c) => TEXT_TYPES.includes(c.type))
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)).map((c) => ({ id: c.id, name: c.name, problem: LI.readProblem(g, c) }));
    const bots = [...g.members.cache.values()].filter((m) => m.user?.bot && m.id !== g.members.me?.id)
      .map((m) => ({ id: m.id, name: m.displayName || m.user.username })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 50);
    return { channels, bots };
  }

  app.get('/servers/:guildId/leveling-import', requireAuth, gate('leveling'), async (req, res) => {
    const g = req.guild;
    const draft = LI.draftOf(g.id, uid(req));
    const job = LI.jobOf(g.id, uid(req));
    let plan = null;
    if (draft && (!job || job.finished) && !draft.applied) {
      await LI.loadMembers(g);
      plan = LI.buildPlan(g, { board: draft.rows || [], csv: draft.csv || [], ann: draft.ann || null, use: { ann: draft.useAnn !== false, roles: draft.useRoles !== false } });
    }
    res.render('leveling-import', {
      ...guildBase(g), ...listsFor(g), draft, job, plan, ...choices(g), presets: LI.PRESETS, limits: { rows: LI.MAX_ROWS, kb: LI.MAX_TEXT / 1024, cap: LI.READ_CAP, above: LI.ROLE_CHECK_ABOVE, csvRows: LI.CSV_ROWS, csvMb: LI.CSV_BYTES / 1024 / 1024, shown: SHOWN },
      offered: LI.roleCheckOffered(g), num: (n) => fmt.num(n, 'en-GB'),
    });
  });

  /** The progress of a read or an apply, for the page's script: { finished, text }. */
  app.get('/servers/:guildId/leveling-import/status', requireAuth, gate('leveling'), (req, res) => {
    const job = LI.jobOf(req.guild.id, uid(req));
    res.set('Cache-Control', 'no-store');
    if (!job) return res.json({ finished: true, text: '' });
    const text = job.kind === 'read' ? `Read ${fmt.num(job.read, 'en-GB')} messages so far; ${job.found} people found.` : `Saved ${job.done} of ${job.total} members.`;
    return res.json({ finished: job.finished, text });
  });

  // step 1 → the preview: read the board now; the announcements in the background
  // The form is multipart (it carries the CSV file); the whole of it at most 1 MB of file, 1 MB of pasted CSV and the
  // board's 200 KB, with room for the other fields
  const upload = multipart({ files: ['csv_file'], maxBytes: 2 * LI.CSV_BYTES + LI.MAX_TEXT + 64 * 1024 });
  app.post('/servers/:guildId/leveling-import/preview', requireAuth, gate('leveling'), upload, checkCsrf, async (req, res) => {
    const g = req.guild;
    const b = req.body || {};
    const text = String(b.board || '');
    if (text.length > LI.MAX_TEXT * 1.1) { flash(req, 'error', `That is more than ${LI.MAX_TEXT / 1024} KB of text. Paste one board (100 rows) at a time.`); return res.redirect(base(g)); }
    const board = LI.parseBoard(text);
    // A CSV, as a file or pasted (the file wins when both are given)
    const file = req.files?.csv_file || null;
    if (file && file.data.length > LI.CSV_BYTES) { flash(req, 'error', `That file is larger than ${LI.CSV_BYTES / 1024 / 1024} MB. Split it and import the parts one after another (it keeps the higher level, so that is safe).`); return res.redirect(base(g)); }
    const csvSource = file ? LI.csvText(file.data) : String(b.csv || '');
    const csv = csvSource.trim() ? LI.parseCsv(csvSource) : null;
    if (csv && !csv.rows.length) { flash(req, 'error', `I found no rows in that CSV. ${csv.problems[0] || ''} It needs a column with the member’s ID or name and one with the level.`); return res.redirect(base(g)); }
    const channelId = /^\d{17,20}$/.test(String(b.channel || '')) ? String(b.channel) : null;
    const preset = LI.PRESETS.find((p) => p.key === b.preset);
    const pattern = String(b.pattern || '').trim() || preset?.pattern || LI.PRESETS[0].pattern;
    const author = String(b.author_pick || '').trim() || String(b.author || '').trim().slice(0, 40);
    if (!board.rows.length && !channelId && !csv) {
      flash(req, 'error', text.trim() ? `I found no rows in that text. ${board.problems[0] || ''} Copy the whole table from the Arcane page, with the @names and levels.` : 'Paste the board, add a CSV, or pick an announcement channel (or more than one).');
      return res.redirect(base(g));
    }
    if (channelId) {
      const re = LI.patternRegex(pattern);
      if (re.error) { flash(req, 'error', re.error); return res.redirect(base(g)); }
      const ch = g.channels.cache.get(channelId);
      const problem = LI.readProblem(g, ch) || LI.readerProblem(ch, req.member);
      if (problem) { flash(req, 'error', problem.replace(/\*\*/g, '').replace(/<#(\d+)>/g, (m, id) => `#${g.channels.cache.get(id)?.name || id}`)); return res.redirect(base(g)); }
    }
    const draft = LI.saveDraft(g.id, uid(req), {
      rows: board.rows, problems: board.problems, pasted: text.length, channelId, author, pattern, presetKey: preset?.key || 'own', ann: null,
      csv: csv ? csv.rows : [], csvInfo: csv ? { rows: csv.rows.length, problems: csv.problems, header: Boolean(csv.header), sep: csv.sep, file: file ? file.filename : null } : null,
    });
    if (channelId) {
      const ch = g.channels.cache.get(channelId);
      LI.startJob(g.id, uid(req), 'read', async (job) => {
        const r = await LI.readAnnouncements(g, ch, { author, pattern, job });
        const d = LI.draftOf(g.id, uid(req)); // the switches may have saved a newer copy meanwhile
        if (d) LI.saveDraft(g.id, uid(req), { ...d, ann: r });
        return r;
      });
    }
    return res.redirect(base(g));
  });

  // the source switches (leave the announcements or the role check out) without reading again
  app.post('/servers/:guildId/leveling-import/sources', requireAuth, gate('leveling'), checkCsrf, (req, res) => {
    const g = req.guild;
    const draft = LI.draftOf(g.id, uid(req));
    if (draft) LI.saveDraft(g.id, uid(req), { ...draft, useAnn: req.body.use_ann === 'on', useRoles: req.body.use_roles === 'on' });
    return res.redirect(`${base(g)}#preview`);
  });

  app.post('/servers/:guildId/leveling-import/apply', requireAuth, gate('leveling'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const draft = LI.draftOf(g.id, uid(req));
    const job = LI.jobOf(g.id, uid(req));
    if (!draft || draft.applied || (job && !job.finished)) { flash(req, 'error', 'There is nothing to apply. Start again with a new paste.'); return res.redirect(base(g)); }
    await LI.loadMembers(g);
    const plan = LI.buildPlan(g, { board: draft.rows || [], csv: draft.csv || [], ann: draft.ann || null, use: { ann: draft.useAnn !== false, roles: draft.useRoles !== false } });
    const expected = Number(req.body.expected);
    if (Number.isFinite(expected) && expected !== plan.counts.raise) {
      flash(req, 'error', `The numbers changed since the preview (${plan.counts.raise} members would be raised now, not ${expected}). Check the preview again.`);
      return res.redirect(`${base(g)}#preview`);
    }
    const user = req.session.user;
    LI.saveDraft(g.id, uid(req), { ...draft, applied: true });
    const c = plan.counts;
    LI.startJob(g.id, uid(req), 'apply', async (j) => {
      const out = await LI.applyPlan(g, plan, j);
      const parts = [`board ${c.board.raise}`, ...(draft.csv?.length ? [`CSV ${c.csv.raise}`] : []), ...(draft.ann && draft.useAnn !== false ? [`announcements ${c.ann.raise}`] : []), ...(plan.offered && draft.useRoles !== false ? [`role check ${c.roles.raise}`] : [])];
      history.record(g.id, user, 'Leveling', [`Imported levels: ${out.raised} member(s) raised (${parts.join(', ')}); ${c.board.keep + c.csv.keep + c.ann.keep + out.kept} kept their higher level. Level only, XP at the start of the level, role rewards given, no coins.`]);
      return out;
    });
    return res.redirect(base(g));
  });

  app.post('/servers/:guildId/leveling-import/stop', requireAuth, gate('leveling'), checkCsrf, (req, res) => {
    const job = LI.jobOf(req.guild.id, uid(req));
    if (job && job.kind === 'read' && !job.finished) job.stop = true;
    return res.redirect(base(req.guild));
  });

  app.post('/servers/:guildId/leveling-import/reset', requireAuth, gate('leveling'), checkCsrf, (req, res) => {
    const job = LI.jobOf(req.guild.id, uid(req));
    if (job && !job.finished && job.kind === 'apply') { flash(req, 'error', 'Wait until the import is done.'); return res.redirect(base(req.guild)); }
    if (job && !job.finished) job.stop = true;
    LI.dropDraft(req.guild.id, uid(req));
    return res.redirect(base(req.guild));
  });
};
