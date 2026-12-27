/**
 * The website's pages of the list editor. src/listedit.js has the lists and their rules, src/listio.js the files.
 *
 *   GET  /servers/:id/lists                       every list this member may look at, with its counts
 *   GET  /servers/:id/lists/:list                 one list: the built-in items with their switch, the server's own
 *                                                 items, the add box, import / export, a search (?q=) and the counts
 *   POST /servers/:id/lists/:list                 act = builtin (the ticked built-in items stay on) · add (own items)
 *                                                 · own (change and delete own items) · edit (one own item of a list
 *                                                 kept in a table) · drop (forget a waiting import)
 *   GET  /servers/:id/lists/:list/export          ?format=csv | csv-semi | json
 *   POST /servers/:id/lists/:list/import          a file or pasted text: read and shown first, NOTHING is saved
 *   POST /servers/:id/lists/:list/import/apply    saves what the page showed (worked out again at that moment)
 *
 * :list is a list of src/listedit.js LISTS. Each page stands behind the access column of its list's module (Fun,
 * Games): View to look (and to export), Edit to change, like the module's own settings page. The overview shows a
 * member the lists of the modules they may look at.
 *
 * A change is a normal save: setModuleSettings() (so the Changes history has the old and the new value, marked
 * "Changed in the list editor", and Revert works), a line of its own in the history (what was switched off, added,
 * changed or deleted) and the module's own save hook. A list whose own items are rows of a table (trivia) saves those
 * rows through src/trivia.js and writes the same history lines.
 */
const listedit = require('../listedit');
const listio = require('../listio');
const changes = require('../changes');
const history = require('./history');
const { can } = require('./access');
const { multipart } = require('./multipart');
const { MODULES } = require('../schema');
const { setModuleSettings, getSettings } = require('../db');
const { reportError } = require('../errors');
const config = require('../config');

const DRAFT_MS = 15 * 60e3; // a read file waits this long for its button
const DRAFTS_MAX = 8; // a read file is at most 1 MB of text: never more than a few MB of them in memory
const NOTES_SHOWN = 8;
const many = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v.map(String) : typeof v === 'object' ? Object.values(v).map(String) : [String(v)]);
const plural = (n, one, more) => `${n} ${n === 1 ? one : more}`;
const quote = (s, n = 50) => `“${String(s).length > n ? `${String(s).slice(0, n - 1)}…` : s}”`;
const some = (names, n = 5) => `${names.slice(0, n).map((x) => quote(x)).join(', ')}${names.length > n ? ` and ${names.length - n} more` : ''}`;

module.exports = function registerListPages(app, { client, requireAuth, gate, checkCsrf, guildBase }) {
  const known = (id) => listedit.known(id);
  /** The access column of a list's page: the module of the list (null for an address that names no list: the door then asks for everything, and the route answers "not found"). */
  const column = Object.assign((req) => (known(req.params.list) ? listedit.get(req.params.list).module : null), { label: ':list' });
  const flash = (req, type, text) => { req.session.flash = { type, text }; };
  const pathOf = (g, id, q = '') => `/servers/${g.id}/lists/${id}${q}`;
  const notFound = (res) => res.status(404).render('error', { message: 'Page not found.' });
  const upload = multipart({ files: ['file'], maxBytes: 2 * listio.MAX_BYTES + 64 * 1024 });
  const isOwner = (req) => Boolean(process.env.OWNER_ID) && req.session.user?.id === process.env.OWNER_ID;

  // ---------- a read file that waits for its button (memory only: nothing of a file is kept) ----------
  const drafts = new Map(); // "<server>:<member>:<list>" → { text, name, replace, switches, picked, at }
  const draftKey = (req, id) => `${req.guild.id}:${req.session.user.id}:${id}`;
  function draftOf(req, id) {
    const d = drafts.get(draftKey(req, id));
    if (d && Date.now() - d.at > DRAFT_MS) { drafts.delete(draftKey(req, id)); return null; }
    return d || null;
  }
  function keepDraft(req, id, d) {
    for (const [k, v] of drafts) if (Date.now() - v.at > DRAFT_MS) drafts.delete(k);
    while (drafts.size >= DRAFTS_MAX) drafts.delete(drafts.keys().next().value);
    drafts.set(draftKey(req, id), { ...d, at: Date.now() });
  }

  // ---------- saving ----------
  /** One save of a list: the value in the module's settings, the history's own line, the module's save hook. */
  function save(req, list, st, lines) {
    const g = req.guild;
    changes.mark({ note: 'Changed in the list editor' });
    // stored() adds a list's own numbers and, for a list whose changes count from the next day or week, what was off until now
    const value = listedit.stored(g.id, list.id, st);
    const after = setModuleSettings(g.id, list.module, { [list.key]: value });
    history.record(g.id, req.session.user, `${MODULES[list.module].label} › ${list.title}`, lines);
    const mod = client.modules?.get?.(list.module);
    if (mod?.onSave) Promise.resolve(mod.onSave(g, after)).catch((err) => reportError(`${list.module} › save`, err, g));
  }
  /** "Not added: Line 2: it needs two choices. Line 5: …" (at most eight, then a count). */
  function refusals(list, refused, word = 'Line') {
    if (!refused.length) return '';
    const shown = refused.slice(0, NOTES_SHOWN).map((r) => `${listedit.refusalText(r, word)}.`).join(' ');
    return ` Not added: ${shown}${refused.length > NOTES_SHOWN ? ` And ${refused.length - NOTES_SHOWN} more.` : ''}`;
  }
  /** " Check this: Line 3 has no {amount}: members won’t see how many coins it was." (kept items with a note). */
  function notices(noted, word = 'Line') {
    if (!noted?.length) return '';
    return ` Check this: ${noted.slice(0, NOTES_SHOWN).map((r) => listedit.noteText(r, word)).join(' ')}${noted.length > NOTES_SHOWN ? ` And ${noted.length - NOTES_SHOWN} more.` : ''}`;
  }
  const nouns = (list, n) => (n === 1 ? list.noun[0] : list.noun[1]);

  // ---------- the overview ----------
  app.get('/servers/:guildId/lists', requireAuth, gate('modules'), (req, res) => {
    const g = req.guild;
    const settings = getSettings(g.id);
    const groups = [];
    for (const list of Object.values(listedit.LISTS)) {
      if (!can(req.access, list.module, 'view')) continue;
      let grp = groups.find((x) => x.module === list.module);
      if (!grp) { grp = { module: list.module, label: MODULES[list.module].label, on: Boolean(settings[list.module]?.enabled), lists: [] }; groups.push(grp); }
      grp.lists.push({ id: list.id, title: list.title, emoji: list.emoji, command: list.command, nouns: list.noun, addable: Boolean(list.maxOwn), counts: listedit.counts(g.id, list.id), edit: can(req.access, list.module, 'edit') });
    }
    // The single messages a server words stay on their own pages; this page links to them
    const textRows = [];
    const responses = require('../messages').list();
    for (const row of require('../textcheck').overview()) {
      const mod = MODULES[row.module];
      if (!mod || row.module === 'commands') continue;
      // a module's page shows its custom responses when it has a box for them; a command's responses are on the Commands page too
      const n = row.fields + (mod.fields.some((f) => f.type === 'messages') ? row.responses : 0);
      if (n && can(req.access, row.module, 'view')) textRows.push({ label: mod.label, n, href: `/servers/${g.id}/m/${row.module}`, on: Boolean(settings[row.module]?.enabled) });
    }
    textRows.sort((x, y) => x.label.localeCompare(y.label, 'en'));
    if (can(req.access, 'commands', 'view')) textRows.push({ label: 'Commands: what the bot says after a command', n: responses.filter((m) => m.command || m.module === 'commands').length, href: `/servers/${g.id}/commands`, on: true });
    if (can(req.access, 'tickets', 'view')) textRows.push({ label: 'Ticket panels: each panel’s own texts', n: Object.keys(require('../ticketpanels').TEXTS).length, per: 'a panel', href: `/servers/${g.id}/ticket-panels`, on: Boolean(settings.tickets?.enabled) });
    res.render('lists', { ...guildBase(g), listGroups: groups, textRows, base: `/servers/${g.id}` }); // `groups` is the side menu's own word
  });

  // ---------- one list ----------
  app.get('/servers/:guildId/lists/:list', requireAuth, gate(column), (req, res) => {
    const g = req.guild;
    if (!known(req.params.list)) return notFound(res);
    const list = listedit.get(req.params.list);
    const v = listedit.view(g.id, list.id);
    const q = String(req.query.q || '').trim().slice(0, 80);
    const needle = listedit._internal.fold(q);
    const textOf = (it) => listedit._internal.fold(list.columns.map((c) => (Array.isArray(it[c.key]) ? it[c.key].join(' ') : it[c.key] ?? '')).join(' '));
    const hit = (it) => !needle || textOf(it).includes(needle);
    const builtin = v.builtin.filter(hit);
    const own = v.own.filter(hit);
    const groups = [];
    for (const it of builtin) {
      const name = it.group || '';
      let grp = groups.find((x) => x.name === name);
      if (!grp) { grp = { name, rows: [] }; groups.push(grp); }
      grp.rows.push(it);
    }
    const choices = list.choices ? list.choices(g.id) : {};
    // a file that was read and waits for its button: what it would do, worked out against the list as it is now
    let draft = null;
    const d = draftOf(req, list.id);
    if (d) {
      const parsed = listio.read(list.id, d.text, { picked: d.picked });
      draft = { name: d.name, replace: d.replace, switches: d.switches, format: parsed.format, problems: parsed.problems, more: parsed.more, rows: parsed.rows.length, plan: parsed.problems.length ? null : listio.plan(g.id, list.id, parsed, d) };
    }
    const editing = list.table && req.query.edit ? v.own.find((it) => it.oid === String(req.query.edit)) || null : null;
    // "Make my own version" of a built-in item (a list whose items have several fields): the add form filled with it
    let copy = !list.line && list.maxOwn && req.query.copy ? v.builtin.find((it) => it.id === String(req.query.copy)) || null : null;
    // A tune that is also a column (trivia's level) is copied as this server has it
    if (copy && list.tune) for (const t of list.tune) if (t.text && list.columns.some((c) => c.key === t.key) && copy.tune) copy = { ...copy, [t.key]: String(t.text[copy.tune[t.key]] || '').toLowerCase() || copy[t.key] };
    res.render('list-editor', {
      ...guildBase(g), base: `/servers/${g.id}`, action: pathOf(g, list.id),
      le: {
        list, counts: v.counts, groups, own, q, filtered: Boolean(needle), shown: builtin.map((x) => x.id), found: builtin.length + own.length,
        choices, draft, editing, copy, owner: isOwner(req), moduleOn: Boolean(getSettings(g.id)[list.module]?.enabled), moduleLabel: MODULES[list.module].label,
        notes: list.notes ? list.notes(g.id) : [], tune: list.tune || [],
        preview: list.preview ? (it) => list.preview(it, g.id) : null, vars: list.vars || null,
        ownLine: (it) => list.show(it), oidOf: (it) => it.oid,
      },
    });
  });

  app.post('/servers/:guildId/lists/:list', requireAuth, gate(column), checkCsrf, (req, res) => {
    const g = req.guild;
    if (!known(req.params.list)) return notFound(res);
    const list = listedit.get(req.params.list);
    const b = req.body || {};
    const back = pathOf(g, list.id, b.q ? `?q=${encodeURIComponent(String(b.q).slice(0, 80))}` : '');
    try {
      if (b.act === 'drop') { drafts.delete(draftKey(req, list.id)); return res.redirect(pathOf(g, list.id)); }

      if (b.act === 'builtin') {
        const among = typeof b.shown === 'string' && b.shown ? b.shown.split(',') : null;
        // The numbers beside the built-in items (a room's loot %): fields named tune_<key>__<id>
        let tunes = null;
        if (list.tune) {
          tunes = Object.create(null); // the names come from the form: one of them could be __proto__
          for (const t of list.tune) {
            const lead = `tune_${t.key}__`;
            for (const k of Object.keys(b)) if (k.startsWith(lead) && typeof b[k] === 'string') { const itemId = k.slice(lead.length); if (itemId !== '__proto__') (tunes[itemId] ||= {})[t.key] = b[k]; }
          }
        }
        const out = listedit.setBuiltin(g.id, list.id, many(b.on), among, tunes);
        if (!out.state) { flash(req, 'error', out.notes.join(' ')); return res.redirect(back); }
        if (!out.changed) { flash(req, 'error', `Nothing changed: the built-in items are as they were.${out.notes.length ? ` ${out.notes.join(' ')}` : ''}`); return res.redirect(back); }
        const name = (id) => list.show(list.builtin(g.id).find((x) => x.id === id));
        const lines = [];
        if (out.turnedOff.length) lines.push(`Switched off ${plural(out.turnedOff.length, `built-in ${list.noun[0]}`, `built-in ${list.noun[1]}`)}: ${some(out.turnedOff.map(name))}`);
        if (out.turnedOn.length) lines.push(`Switched on ${plural(out.turnedOn.length, `built-in ${list.noun[0]}`, `built-in ${list.noun[1]}`)}: ${some(out.turnedOn.map(name))}`);
        if (out.tuned?.length) lines.push(listedit.tunedLine(g.id, list.id, out.tuned));
        save(req, list, out.state, lines);
        const c = listedit.counts(g.id, list.id);
        const later = list.periods && (out.turnedOff.length || out.turnedOn.length) ? ' What a server shares in a day or a week keeps the set it began with: see the note at the top.' : '';
        flash(req, 'success', `Saved: ${[out.turnedOff.length ? `${out.turnedOff.length} switched off` : '', out.turnedOn.length ? `${out.turnedOn.length} switched on` : '', out.tuned?.length ? `${plural(out.tuned.length, 'number', 'numbers')} changed` : ''].filter(Boolean).join(', ')}. ${c.on} of ${c.builtin} built-in ${list.noun[1]} are on now.${later}${out.notes.length ? ` ${out.notes.join(' ')}` : ''}`);
        return res.redirect(back);
      }

      if (b.act === 'add') {
        if (!list.maxOwn) { flash(req, 'error', 'This list has the bot’s own items only: nothing can be added.'); return res.redirect(back); }
        const picked = Object.fromEntries(list.columns.filter((c) => c.type === 'select').map((c) => [c.key, String(b[`pick_${c.key}`] ?? '')]));
        let raws;
        if (list.line) raws = String(b.lines ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 1000).map((l) => list.line(l, picked));
        else raws = [Object.fromEntries(list.columns.map((c) => [c.key, b[`new_${c.key}`]]))];
        if (!raws.length) { flash(req, 'error', `Type at least one ${list.noun[0]} first.`); return res.redirect(back); }
        let added; let refused; let noted = [];
        if (list.table) {
          // "Make my own version": the built-in item it was made from is switched off by the same press
          const st = listedit.state(g.id, list.id);
          const from = b.copy_of ? list.builtin(g.id).find((x) => x.id === String(b.copy_of)) : null;
          const alsoOff = from && !st.off.includes(from.id) ? [from.id] : [];
          const out = listedit.vet(g.id, list.id, raws, { alsoOff });
          added = out.ok; refused = out.refused;
          for (const it of added) require('../trivia').addOwn(g.id, it);
          const lines = added.length ? [`Added ${plural(added.length, list.noun[0], list.noun[1])} of your own: ${some(added.map((it) => list.show(it)))}`] : [];
          if (added.length && alsoOff.length) {
            lines.push(`Switched off the built-in ${list.noun[0]} it was made from: ${quote(list.show(from))}`);
            save(req, list, { off: [...st.off, ...alsoOff] }, lines);
          } else if (lines.length) history.record(g.id, req.session.user, `${MODULES[list.module].label} › ${list.title}`, lines);
          if (!added.length && from) { flash(req, 'error', `Not added: ${refused[0].why}.`); return res.redirect(pathOf(g, list.id, `?copy=${encodeURIComponent(from.id)}#own`)); }
        } else {
          // "Make my own version" for a list kept in the settings too (a fish): the built-in item it was made from is
          // switched off by the same save, and the list's own rule on what stays in use is asked
          const st = listedit.state(g.id, list.id);
          const from = !list.line && b.copy_of ? list.builtin(g.id).find((x) => x.id === String(b.copy_of)) : null;
          const alsoOff = from && !st.off.includes(from.id) ? [from.id] : [];
          const out = listedit.vet(g.id, list.id, raws, { alsoOff });
          added = out.ok; refused = out.refused; noted = out.noted || [];
          if (added.length) {
            const next = { off: [...st.off, ...alsoOff], own: [...st.own, ...added], set: st.set };
            const problem = listedit.tooLittle(list, g.id, next.off, next.own);
            if (problem) { flash(req, 'error', `Nothing was added. ${problem}`); return res.redirect(from ? pathOf(g, list.id, `?copy=${encodeURIComponent(from.id)}#own`) : back); }
            const lines = [`Added ${plural(added.length, list.noun[0], list.noun[1])} of your own: ${some(added.map((it) => list.show(it)))}`];
            if (alsoOff.length) lines.push(`Switched off the built-in ${list.noun[0]} it was made from: ${quote(list.show(from))}`);
            save(req, list, next, lines);
          } else if (from) { flash(req, 'error', `Not added: ${refused[0].why}.`); return res.redirect(pathOf(g, list.id, `?copy=${encodeURIComponent(from.id)}#own`)); }
        }
        const why = list.line ? refusals(list, refused) : refused.length ? ` Not added: ${refused[0].why}.` : '';
        if (!added.length) flash(req, 'error', `Nothing was added.${why}`);
        else flash(req, 'success', `Added ${plural(added.length, list.noun[0], list.noun[1])} of your own.${why}${notices(noted)}`);
        return res.redirect(pathOf(g, list.id));
      }

      if (b.act === 'own' && !list.table) {
        const edits = {};
        for (const it of listedit.ownOf(g.id, list.id)) {
          const got = {};
          for (const c of list.columns) if (Object.hasOwn(b, `own_${it.oid}_${c.key}`)) got[c.key] = b[`own_${it.oid}_${c.key}`];
          if (Object.keys(got).length) edits[it.oid] = got;
        }
        const out = listedit.changeOwn(g.id, list.id, edits, many(b.del));
        if (!out.state) { flash(req, 'error', out.notes.length ? out.notes.join(' ') : 'Nothing changed: your own items are as they were.'); return res.redirect(back); }
        const lines = [];
        if (out.changed) lines.push(`Changed ${plural(out.changed, list.noun[0], list.noun[1])} of your own`);
        if (out.removed) lines.push(`Deleted ${plural(out.removed, list.noun[0], list.noun[1])} of your own`);
        save(req, list, out.state, lines);
        flash(req, 'success', `Saved: ${[out.changed ? `${out.changed} changed` : '', out.removed ? `${out.removed} deleted` : ''].filter(Boolean).join(', ')}.${out.notes.length ? ` ${out.notes.join(' ')}` : ''}`);
        return res.redirect(back);
      }

      if (b.act === 'own' && list.table) { // a list kept in a table: its own items are deleted here, and changed one at a time (act = edit)
        const T = require('../trivia');
        const mine = T.ownItems(g.id);
        const gone = new Set(many(b.del));
        const drop = mine.filter((it) => gone.has(it.oid));
        if (!drop.length) { flash(req, 'error', 'Nothing was ticked, so nothing was deleted.'); return res.redirect(back); }
        const problem = listedit.tooLittle(list, g.id, listedit.state(g.id, list.id).off, mine.filter((it) => !gone.has(it.oid)));
        if (problem) { flash(req, 'error', problem); return res.redirect(back); }
        let n = 0;
        for (const it of drop) if (T.removeOwn(g.id, it.oid)) n += 1;
        history.record(g.id, req.session.user, `${MODULES[list.module].label} › ${list.title}`, [`Deleted ${plural(n, list.noun[0], list.noun[1])} of your own: ${some(drop.map((it) => list.show(it)))}`]);
        flash(req, 'success', `Deleted ${plural(n, list.noun[0], list.noun[1])}.`);
        return res.redirect(back);
      }

      if (b.act === 'edit' && list.table) {
        const T = require('../trivia');
        const mine = T.ownItems(g.id);
        const it = mine.find((x) => x.oid === String(b.oid || ''));
        if (!it) { flash(req, 'error', 'I can’t find that question any more.'); return res.redirect(back); }
        const raw = Object.fromEntries(list.columns.map((c) => [c.key, b[`new_${c.key}`]]));
        const out = listedit.vet(g.id, list.id, [raw], { have: mine.filter((x) => x.oid !== it.oid), room: 1 });
        if (!out.ok.length) { flash(req, 'error', `Not saved: ${out.refused[0].why}.`); return res.redirect(pathOf(g, list.id, `?edit=${encodeURIComponent(it.oid)}`)); }
        const n = out.ok[0];
        const done = T.edit(g.id, it.oid, { question: n.question, answers: [n.answer, n.wrong1, n.wrong2, n.wrong3], correct: 0, explanation: n.explanation, category: n.category, level: n.level });
        if (done.error) { flash(req, 'error', done.error); return res.redirect(pathOf(g, list.id, `?edit=${encodeURIComponent(it.oid)}`)); }
        history.record(g.id, req.session.user, `${MODULES[list.module].label} › ${list.title}`, [`Changed the question ${quote(n.question, 60)}`]);
        flash(req, 'success', 'Question saved.');
        return res.redirect(pathOf(g, list.id));
      }
    } catch (err) {
      reportError(`lists › ${list.id}`, err, g);
      flash(req, 'error', 'That didn’t work, and nothing was changed. Try again in a moment.');
      return res.redirect(back);
    }
    flash(req, 'error', 'I don’t know that button.');
    return res.redirect(back);
  });

  // ---------- out ----------
  app.get('/servers/:guildId/lists/:list/export', requireAuth, gate(column), (req, res) => {
    const g = req.guild;
    if (!known(req.params.list)) return notFound(res);
    const list = listedit.get(req.params.list);
    const tz = getSettings(g.id).timezones?.defaultTimezone;
    const format = ['csv', 'csv-semi', 'json'].includes(req.query.format) ? req.query.format : 'csv';
    if (format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="${listio.fileName(g.name, list.id, 'json', tz)}"`);
      return res.type('application/json').send(listio.toJson(g.id, list.id, { version: config.version, guild: { id: g.id, name: g.name } }));
    }
    res.setHeader('Content-Disposition', `attachment; filename="${listio.fileName(g.name, list.id, 'csv', tz)}"`);
    return res.type('text/csv; charset=utf-8').send(listio.toCsv(g.id, list.id, format === 'csv-semi' ? ';' : ','));
  });

  // ---------- in: read first, saved only by the button ----------
  app.post('/servers/:guildId/lists/:list/import', requireAuth, gate(column), upload, checkCsrf, (req, res) => {
    const g = req.guild;
    if (!known(req.params.list)) return notFound(res);
    const list = listedit.get(req.params.list);
    const b = req.body || {};
    const file = req.files?.file || null;
    if (file && file.data.length > listio.MAX_BYTES) { flash(req, 'error', 'That file is larger than 1 MB. Split it and import the parts one after another.'); return res.redirect(pathOf(g, list.id)); }
    const text = file ? listio.csvText(file.data) : String(b.text || '');
    if (!text.trim()) { flash(req, 'error', 'Pick a file or paste its text first.'); return res.redirect(pathOf(g, list.id)); }
    if (Buffer.byteLength(text, 'utf8') > listio.MAX_BYTES) { flash(req, 'error', 'That is more than 1 MB. Split it and import the parts one after another.'); return res.redirect(pathOf(g, list.id)); }
    const picked = Object.fromEntries(list.columns.filter((c) => c.type === 'select').map((c) => [c.key, String(b[`pick_${c.key}`] ?? '')]));
    keepDraft(req, list.id, { text, name: file ? String(file.filename || 'the file').slice(0, 80) : 'the pasted text', replace: b.replace === 'on', switches: b.switches !== 'off', picked });
    return res.redirect(pathOf(g, list.id, '#import'));
  });

  app.post('/servers/:guildId/lists/:list/import/apply', requireAuth, gate(column), checkCsrf, (req, res) => {
    const g = req.guild;
    if (!known(req.params.list)) return notFound(res);
    const list = listedit.get(req.params.list);
    const d = draftOf(req, list.id);
    if (!d) { flash(req, 'error', 'That import is no longer waiting (it is kept for 15 minutes). Pick the file again.'); return res.redirect(pathOf(g, list.id)); }
    try {
      const parsed = listio.read(list.id, d.text, { picked: d.picked });
      if (parsed.problems.length) { flash(req, 'error', parsed.problems.join(' ')); return res.redirect(pathOf(g, list.id)); }
      const p = listio.plan(g.id, list.id, parsed, d);
      if (p.short) { flash(req, 'error', `Nothing was imported. ${p.short}`); return res.redirect(pathOf(g, list.id, '#import')); }
      if (p.nothing) { drafts.delete(draftKey(req, list.id)); flash(req, 'error', `Nothing to import: the file holds nothing new for this list.${refusals(list, p.refused, 'Row')}`); return res.redirect(pathOf(g, list.id)); }
      const lines = [];
      const parts = [];
      if (p.add.length) { lines.push(`Imported ${plural(p.add.length, list.noun[0], list.noun[1])} of your own from a file: ${some(p.add.map((it) => list.show(it)))}`); parts.push(`${p.add.length} added`); }
      if (p.removed.length) { lines.push(`The import replaced your own ${list.noun[1]}: ${plural(p.removed.length, list.noun[0], list.noun[1])} deleted`); parts.push(`${p.removed.length} of your own deleted`); }
      if (p.turnOff.length) { lines.push(`Switched off ${plural(p.turnOff.length, `built-in ${list.noun[0]}`, `built-in ${list.noun[1]}`)}: ${some(p.turnOff.map((it) => list.show(it)))}`); parts.push(`${p.turnOff.length} switched off`); }
      if (p.turnOn.length) { lines.push(`Switched on ${plural(p.turnOn.length, `built-in ${list.noun[0]}`, `built-in ${list.noun[1]}`)}: ${some(p.turnOn.map((it) => list.show(it)))}`); parts.push(`${p.turnOn.length} switched on`); }
      if (p.tuned?.length) { lines.push(listedit.tunedLine(g.id, list.id, p.tuned)); parts.push(`${plural(p.tuned.length, 'number', 'numbers')} changed`); }
      if (list.table) {
        const T = require('../trivia');
        for (const it of p.removed) T.removeOwn(g.id, it.oid);
        for (const it of p.add) T.addOwn(g.id, it);
        if (p.turnOff.length || p.turnOn.length || p.tuned?.length) save(req, list, p.state, lines); // levels too
        else history.record(g.id, req.session.user, `${MODULES[list.module].label} › ${list.title}`, lines);
      } else save(req, list, p.state, lines);
      drafts.delete(draftKey(req, list.id));
      flash(req, 'success', `Imported: ${parts.join(', ')}.${refusals(list, p.refused, 'Row')}${notices(p.noted, 'Row')}`);
    } catch (err) {
      reportError(`lists › ${list.id} › import`, err, g);
      flash(req, 'error', 'That didn’t work, and nothing was imported. Try again in a moment.');
    }
    return res.redirect(pathOf(g, list.id));
  });

  module.exports._drafts = drafts; // tests look at what is kept (memory only)
};
