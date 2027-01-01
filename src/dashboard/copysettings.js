/**
 * Copy settings from another server, and Reset to recommended values.
 *
 *   GET  /servers/:id/copy-settings                pick a server and modules; with ?from=&m=…: what would change
 *   POST /servers/:id/copy-settings                applies it (the plan is worked out again; the preview is not trusted)
 *   GET  /servers/:id/m/:module/reset              what a reset would change
 *   POST /servers/:id/m/:module/reset              applies it
 *
 * Both are normal saves: the values go through the import's own checks (settingsclean.js) and saveModule(), so the
 * module's rules, its hook and the Manage Server check apply, and every changed setting lands in the Changes history
 * ("Copied from <server>", "Reset to recommended"), where it can be put back.
 *
 * Copy: the source must be a server where the member has full dashboard access and the bot is present. What may be
 * copied is what the settings import brings to another server: every module's settings and lists, with the import's own
 * cleaning (ticket panels, forms and store items come with their roles and channels emptied). Never: Server settings
 * (website access, the HTTP events address, the bot's name), a module's on/off switch, role messages, secret
 * starboards, auto-delete rules and command permission rules (built per server), and never an ID of the other server: a
 * channel or role setting is matched by name and kind to exactly one channel or role of this server (said in the
 * preview), else the setting is left as it is and listed under "Not copied". A list replaces this server's list.
 *
 * Reset: only the settings the Simple setup pop-up lists for that module (also its "More options"), set to Simple
 * setup's recommended values. Channel and role picks, everything the pop-up never shows and the on/off switch stay as
 * they are.
 */
const { ChannelType } = require('discord.js');
const { getSettings } = require('../db');
const { MODULES, isVirtual } = require('../schema');
const changes = require('../changes');
const words = require('./changewords');
const simple = require('../simplesetup');
const { cleanIncoming, cleanKeys } = require('./settingsclean');
const { accessFor, can, managerOnlyChange } = require('./access');

const SNOWFLAKE = /^\d{17,20}$/;
const ID_ONE = ['channel', 'category', 'forum', 'role'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const big = (v) => v !== undefined && Buffer.byteLength(JSON.stringify(v)) > changes.VALUE_MAX;

/** Modules that are never copied, and why. */
const NEVER = { system: 'Server settings are never copied: website access, the HTTP events address and the bot’s name belong to one server.' };
/** Settings that are built per server and stay as they are (the import clears or keeps them; a copy leaves them alone). */
const PER_SERVER = {
  buttonroles: { messages: 'role messages point at messages posted in one server' },
  starboard: { boards: 'secret starboards are built from the channels of one server' },
  autodelete: { rules: 'auto-delete rules are built from the channels of one server' },
  permissions: { commands: 'command permission rules name the roles and channels of one server' },
};
/** Lists the import brings over with their roles and channels emptied. */
const EMPTIED = { tickets: { panels: 1 }, economy: { shop: 1 }, tempvoice: { lobbies: 1 } };

const copyable = (name) => Object.hasOwn(MODULES, name) && !Object.hasOwn(NEVER, name)
  && (MODULES[name].fields.some((f) => !isVirtual(f)) || ['commands', 'tickets', 'applications', 'economy'].includes(name));
const copyList = () => Object.keys(MODULES).filter(copyable);

// ---------- matching by name ----------
const BUCKET = new Map([
  [ChannelType.GuildText, 'text'], [ChannelType.GuildAnnouncement, 'text'], [ChannelType.GuildVoice, 'voice'], [ChannelType.GuildStageVoice, 'voice'],
  [ChannelType.GuildForum, 'forum'], [ChannelType.GuildMedia, 'forum'], [ChannelType.GuildCategory, 'category'],
]);
const bucketOf = (c) => BUCKET.get(c?.type) || 'other';

/** Looks a channel, role or emoji of the source server up in the target server, by name and kind. Exactly one match counts. */
function matcher(source, target) {
  const channel = (id) => {
    const from = source.channels?.cache?.get?.(String(id));
    if (!from) return { id: null, name: null, why: 'gone' };
    const hits = [...target.channels.cache.values()].filter((c) => c.name === from.name && bucketOf(c) === bucketOf(from));
    return hits.length === 1 ? { id: hits[0].id, name: `#${from.name}` } : { id: null, name: `#${from.name}`, why: hits.length ? 'several' : 'none' };
  };
  const role = (id) => {
    if (String(id) === source.id) return { id: target.id, name: '@everyone' };
    const from = source.roles?.cache?.get?.(String(id));
    if (!from) return { id: null, name: null, why: 'gone' };
    const hits = [...target.roles.cache.values()].filter((r) => r.id !== target.id && !r.managed && r.name === from.name);
    return hits.length === 1 ? { id: hits[0].id, name: `@${from.name}` } : { id: null, name: `@${from.name}`, why: hits.length ? 'several' : 'none' };
  };
  const emoji = (name) => {
    const hits = [...(target.emojis?.cache?.values?.() || [])].filter((e) => e.name === name);
    return hits.length === 1 ? hits[0] : null;
  };
  const isSourceId = (id) => Boolean(source.channels?.cache?.has?.(String(id)) || source.roles?.cache?.has?.(String(id)));
  return { channel, role, emoji, isSourceId, any: (id) => (source.channels?.cache?.has?.(String(id)) ? channel(id) : role(id)) };
}
const whyText = (kind, m) => (m.why === 'several' ? `several ${kind}s here are called ${m.name}` : m.why === 'gone' ? `the ${kind} no longer exists in the other server` : `no ${kind} here is called ${m.name}`);

/** Mentions and custom emoji inside a text: the same channel, role or emoji of this server by name, else plain words. */
function rewriteText(text, M) {
  return String(text)
    .replace(/<#(\d{17,20})>/g, (all, id) => { const m = M.channel(id); return m.id ? `<#${m.id}>` : m.name || '#deleted-channel'; })
    .replace(/<@&(\d{17,20})>/g, (all, id) => { const m = M.role(id); return m.id ? (m.id === M.targetId ? '@everyone' : `<@&${m.id}>`) : m.name || '@deleted-role'; })
    .replace(/<(a?):(\w{2,32}):(\d{17,20})>/g, (all, a, name) => { const e = M.emoji(name); return e ? `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>` : `:${name}:`; });
}
/**
 * The last net: after everything else, no ID of a channel or role of the other server may be left anywhere in a value.
 * A bare ID becomes this server's match by name, else it goes (out of a list, or to nothing); texts are rewritten.
 */
function scrub(value, M) {
  if (typeof value === 'string') {
    if (SNOWFLAKE.test(value)) { if (!M.isSourceId(value)) return value; const m = M.any(value); return m.id; }
    return rewriteText(value, M);
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, M)).filter((v, n) => !(v === null && typeof value[n] === 'string' && SNOWFLAKE.test(value[n])));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, M)]));
  return value;
}
const SECRET_TEXT = /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+/;

/**
 * What copying these modules from `source` into `target` would change.
 * → { modules: [{ name, label, changes: [{ key, title, cur, to, note, big }], notCopied: [{ title, why }], values }], total, refused: [{ name, label, why }] }
 */
function planCopy(client, source, target, names) {
  const from = getSettings(source.id);
  const cur = getSettings(target.id);
  const M = matcher(source, target);
  M.targetId = target.id;
  const out = { modules: [], total: 0, refused: [] };
  for (const name of [...new Set(names)]) {
    if (!Object.hasOwn(MODULES, name)) continue;
    if (!copyable(name)) { out.refused.push({ name, label: MODULES[name].label, why: NEVER[name] || 'This module has no settings to copy.' }); continue; }
    const mod = MODULES[name];
    const src = structuredClone(from[name] || {});
    const mine = cur[name] || {};
    const notCopied = [];
    const notes = {};
    const keep = new Set(); // settings that keep this server's value
    const skip = (key, why) => { keep.add(key); notCopied.push({ title: words.titleOf(name, key), why }); };

    // 1. what the import would bring from another server: IDs emptied, lists cleaned, per-server things dropped
    let stripped;
    try { stripped = cleanIncoming(client, target, name, { [name]: src }, { strip: true, current: cur, next: cur }); } catch { out.refused.push({ name, label: mod.label, why: 'These settings could not be read.' }); continue; }

    // 2. the settings of the module's own page, with channels and roles looked up by name in this server
    const translated = structuredClone(src);
    for (const f of mod.fields) {
      if (isVirtual(f)) continue;
      const v = src[f.key];
      const kind = f.type === 'role' || f.type === 'roles' || f.type === 'levelroles' ? 'role' : 'channel';
      const look = kind === 'role' ? M.role : M.channel;
      if (ID_ONE.includes(f.type)) {
        if (!v) { translated[f.key] = null; continue; }
        const m = look(v);
        if (m.id) { translated[f.key] = m.id; notes[f.key] = `matched by name: ${m.name}`; } else skip(f.key, `needs a ${kind} of this server (${whyText(kind, m)})`);
      } else if (f.type === 'channels' || f.type === 'roles') {
        const list = Array.isArray(v) ? v : [];
        const found = list.map(look);
        const ok = found.filter((m) => m.id);
        const missing = found.filter((m) => !m.id);
        if (list.length && !ok.length) { skip(f.key, `needs ${kind}s of this server (none of the ${list.length} has a match by name here)`); continue; }
        translated[f.key] = [...new Set(ok.map((m) => m.id))];
        if (ok.length) notes[f.key] = `matched by name: ${ok.length} of ${list.length}`;
        if (missing.length) notCopied.push({ title: words.titleOf(name, f.key), why: `${missing.length} of ${list.length} left out: ${missing.map((m) => m.name || `a deleted ${kind}`).slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''} ${missing.length === 1 ? 'has' : 'have'} no match by name here` });
      } else if (f.type === 'levelroles') {
        const rows = Array.isArray(v) ? v : [];
        const kept = rows.map((r) => ({ ...r, roleId: M.role(r?.roleId).id })).filter((r) => r.roleId);
        translated[f.key] = kept;
        if (rows.length && kept.length) notes[f.key] = `roles matched by name: ${kept.length} of ${rows.length}`;
        if (kept.length < rows.length) {
          if (!kept.length) { skip(f.key, `needs roles of this server (none of the ${rows.length} has a match by name here)`); continue; }
          notCopied.push({ title: words.titleOf(name, f.key), why: `${rows.length - kept.length} of ${rows.length} rows left out: their role has no match by name here` });
        }
      } else if (f.type === 'logevents') {
        const ev = v && typeof v === 'object' ? { ...v } : {};
        let lost = 0;
        for (const [k, where] of Object.entries(ev)) {
          if (!where || where === 'main' || !SNOWFLAKE.test(String(where))) continue;
          const m = M.channel(where);
          if (m.id) ev[k] = m.id; else { ev[k] = mine[f.key]?.[k] ?? ''; lost++; }
        }
        translated[f.key] = ev;
        if (lost) notCopied.push({ title: words.titleOf(name, f.key), why: `${lost} ${lost === 1 ? 'event keeps' : 'events keep'} this server’s own channel: the other server’s channel has no match by name here` });
      } else if (f.type === 'rows') {
        const rows = Array.isArray(v) ? v : [];
        if (f.columns.some((c) => c.type === 'member')) { if (rows.length) skip(f.key, 'it is about members of the other server'); continue; }
        const idCols = f.columns.filter((c) => ID_ONE.includes(c.type));
        if (!idCols.length) continue;
        let dropped = 0;
        let emptied = 0;
        const kept = [];
        for (const row of rows) {
          const next = { ...row };
          let lostRequired = false;
          for (const c of idCols) {
            if (!row?.[c.key]) continue;
            const m = (c.type === 'role' ? M.role : M.channel)(row[c.key]);
            if (m.id) next[c.key] = m.id; else if (c.required) lostRequired = true; else { next[c.key] = null; emptied++; }
          }
          if (lostRequired) dropped++; else kept.push(next);
        }
        if (rows.length && !kept.length) { skip(f.key, `needs channels or roles of this server (none of the ${rows.length} rows has a match by name here)`); continue; }
        translated[f.key] = kept;
        if (dropped || emptied) notCopied.push({ title: words.titleOf(name, f.key), why: [dropped ? `${dropped} of ${rows.length} rows left out` : '', emptied ? `${emptied} channel or role ${emptied === 1 ? 'pick' : 'picks'} emptied` : ''].filter(Boolean).join(', ') + ': no match by name here' });
        else if (rows.length) notes[f.key] = 'channels and roles matched by name';
      }
    }
    let matched;
    try { matched = cleanIncoming(client, target, name, { [name]: translated }, { strip: false, current: cur, next: cur }); } catch { out.refused.push({ name, label: mod.label, why: 'These settings could not be read.' }); continue; }

    // 3. together: the module's own fields from the matched copy, everything else as the import brings it
    const fieldKeys = new Set(mod.fields.filter((f) => !isVirtual(f)).map((f) => f.key));
    const values = {};
    for (const key of new Set([...Object.keys(stripped), ...Object.keys(matched)])) {
      if (key === 'enabled') continue; // the on/off switch is this server's own
      if (PER_SERVER[name]?.[key]) { if (!same(src[key] ?? null, null) && (Array.isArray(src[key]) ? src[key].length : Object.keys(src[key] || {}).length)) notCopied.push({ title: words.titleOf(name, key), why: `built per server: ${PER_SERVER[name][key]}` }); continue; }
      if (keep.has(key)) continue;
      let v = fieldKeys.has(key) ? matched[key] : stripped[key];
      if (v === undefined) continue;
      v = scrub(v, M);
      if (SECRET_TEXT.test(JSON.stringify(v) || '')) { notCopied.push({ title: words.titleOf(name, key), why: 'it holds what looks like a secret address' }); continue; }
      if (EMPTIED[name]?.[key] && Array.isArray(v) && v.length) notes[key] = 'copied with roles and channels emptied: pick them again';
      values[key] = v;
    }
    const list = [];
    for (const [key, v] of Object.entries(values)) {
      if (same(mine[key], v)) continue;
      list.push({ key, title: words.titleOf(name, key), cur: words.valueOf(target, name, key, mine[key]), to: words.valueOf(target, name, key, v), note: notes[key] || null, big: big(mine[key]) });
    }
    const changed = Object.fromEntries(list.map((c) => [c.key, values[c.key]]));
    // A list that has no value of its own yet (it is read from the old boxes) shows what it is now, in counts
    for (const c of list) { const l = String(c.key).startsWith('list_') ? require('../listedit').keyToList(c.key) : null; if (l && (mine[c.key] === undefined || mine[c.key] === null)) c.cur = { text: require('../listedit').wordsNow(target.id, l.id), full: null }; }
    // A list whose own items are rows of a table (trivia) is no setting: the other server's approved questions are
    // ADDED to this server's (doubles skipped, through this server's text check, without the suggester's name)
    const rows = {};
    const listedit = require('../listedit');
    for (const [id, t] of Object.entries(listedit.tablePlan(target.id, listedit.tableExport(source.id, name), name))) {
      const l = listedit.get(id);
      const have = listedit.counts(target.id, id).own;
      if (t.add.length) {
        rows[id] = t.add;
        list.push({ key: `rows:${id}`, title: `${mod.label} › ${l.title}: this server’s own`, cur: { text: `${have} of your own`, full: null }, to: { text: `${have + t.add.length} of your own (${t.add.length} added)`, full: t.add.map((it) => l.show(it)).join('\n') }, note: 'added to yours, never replaced; who suggested a question is not copied', big: false });
      }
      if (t.refused.length) notCopied.push({ title: `${mod.label} › ${l.title}`, why: `${t.refused.length} of the other server’s own ${t.refused.length === 1 ? l.noun[0] : l.noun[1]} left out (${t.refused[0].why}${t.refused.length > 1 ? ', …' : ''})` });
    }
    out.modules.push({ name, label: mod.label, changes: list, notCopied, values: changed, rows, on: Boolean(mod.alwaysOn || mine.enabled) });
    out.total += list.length;
  }
  return out;
}

// ---------- reset to recommended ----------
const ID_TYPES = ['channel', 'category', 'forum', 'role', 'channels', 'roles'];
/** Can this module be reset? (Simple setup has values for it and shows at least one setting that is no channel or role pick) */
function resettable(name) {
  if (simple.scopeOf(name) !== 'simple') return false;
  return resetKeys(name).length > 0;
}
/** The settings a reset sets: what the Simple setup pop-up lists, without channel and role picks. */
function resetKeys(name) {
  if (simple.scopeOf(name) !== 'simple') return [];
  return simple.keysOf(name).filter((key) => { const f = simple.fieldOf(name, key); return f && !isVirtual(f) && !ID_TYPES.includes(f.type); });
}
/** The channel and role picks the pop-up lists: a reset leaves them alone. */
const resetStays = (name) => (simple.scopeOf(name) === 'simple' ? simple.keysOf(name).filter((key) => ID_TYPES.includes(simple.fieldOf(name, key)?.type)) : []);

/** What a reset of this module would change: { changes: [{ key, title, cur, to }], values, stays: [title], untouched } */
function planReset(client, guild, name) {
  const s = getSettings(guild.id);
  const mine = s[name] || {};
  const rec = simple.recommended(guild, name, s);
  const want = Object.fromEntries(resetKeys(name).filter((k) => rec[k] !== undefined).map((k) => [k, structuredClone(rec[k])]));
  const clean = cleanKeys(client, guild, name, want, s);
  const list = [];
  for (const [key, v] of Object.entries(clean.values)) {
    if (same(mine[key], v)) continue;
    list.push({ key, title: words.titleOf(name, key), cur: words.valueOf(guild, name, key, mine[key]), to: words.valueOf(guild, name, key, v), note: null, big: big(mine[key]) });
  }
  const all = MODULES[name].fields.filter((f) => !isVirtual(f)).length;
  return {
    changes: list, values: Object.fromEntries(list.map((c) => [c.key, clean.values[c.key]])),
    stays: resetStays(name).map((k) => words.nameOf(name, k).name), untouched: Math.max(0, all - simple.keysOf(name).length), keys: Object.keys(clean.values).length,
  };
}

module.exports = function registerCopySettings(app, { client, requireAuth, gate, checkCsrf, saveModule, serverList }) {
  const flash = (req, type, text) => { req.session.flash = { type, text }; };

  /**
   * The servers this member may copy from: the bot is there and the member may view at least one module there, checked
   * now. Copying a module needs Edit on it in THIS server and at least View on it in the OTHER one, so nothing of a
   * module is ever read from a server where the member may not open that module (in older versions: full dashboard
   * access in both; someone with everything in both sees no difference).
   */
  async function sourcesFor(req) {
    const out = [];
    for (const g of await serverList(req)) {
      if (!g.botIn || g.id === req.guild.id) continue;
      const src = await sourceGuild(req, g.id);
      if (src) out.push({ id: src.guild.id, name: src.guild.name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  async function sourceGuild(req, id) {
    const guild = client.guilds.cache.get(String(id));
    if (!guild || guild.id === req.guild.id) return null;
    const member = await guild.members.fetch(req.session.user.id).catch(() => null);
    const access = accessFor(guild, member);
    return can(access, 'modules') ? { guild, access } : null;
  }
  const NO_SOURCE = 'You can only copy from a server where the bot is and where you have full dashboard access, or access to the module you copy.';
  const pickedModules = (src) => [...new Set([].concat(src.m || []).map(String))].filter((n) => Object.hasOwn(MODULES, n)).slice(0, 60);
  /** The modules this member may copy INTO this server (Edit here). */
  const groupsOf = (req) => copyList().filter((name) => can(req.access, name, 'edit')).map((name) => ({ name, label: MODULES[name].label, group: MODULES[name].group || 'bot' }));
  /** Of the picked modules: the ones that may be copied (Edit here, View there), and the labels of the ones that may not. */
  function allowed(req, src, picked) {
    const ok = picked.filter((n) => can(req.access, n, 'edit') && can(src.access, n));
    return { ok, no: picked.filter((n) => !ok.includes(n)).map((n) => MODULES[n].label) };
  }
  const noText = (no) => `Not copied: ${no.join(', ')}. To copy a module you need Edit on it in this server and at least View on it in the other one.`;

  app.get('/servers/:guildId/copy-settings', requireAuth, gate('modules', 'edit'), async (req, res) => {
    const g = req.guild;
    const sources = await sourcesFor(req);
    const picked = pickedModules(req.query);
    const fromId = String(req.query.from || '');
    let plan = null;
    let source = null;
    let error = null;
    let refusedModules = null;
    if (fromId) {
      const src = await sourceGuild(req, fromId);
      source = src ? src.guild : null;
      if (!source) error = NO_SOURCE;
      else if (!picked.length) error = 'Tick at least one module to copy.';
      else {
        const may = allowed(req, src, picked);
        if (may.no.length) refusedModules = noText(may.no);
        if (!may.ok.length) error = refusedModules;
        else plan = planCopy(client, source, g, may.ok);
      }
    }
    res.status(error && !source ? 403 : 200).render('copy-settings', {
      refusedModules: plan ? refusedModules : null,
      guild: { id: g.id, name: g.name }, sources, copyModules: groupsOf(req), never: Object.entries(NEVER).map(([name, why]) => ({ label: MODULES[name].label, why })),
      picked, fromId: source ? source.id : '', source: source ? { id: source.id, name: source.name } : null, plan, error,
    });
  });

  app.post('/servers/:guildId/copy-settings', requireAuth, gate('modules', 'edit'), checkCsrf, async (req, res) => {
    const g = req.guild;
    const back = `/servers/${g.id}/copy-settings`;
    const src = await sourceGuild(req, req.body.from);
    if (!src) return res.status(403).render('error', { message: NO_SOURCE });
    const source = src.guild;
    // Every module again at the door (Edit here, View there); one that is not allowed stops the whole copy
    const may = allowed(req, src, pickedModules(req.body));
    if (may.no.length) return res.status(403).render('error', { message: `${noText(may.no)} Nothing was copied.` });
    const picked = may.ok;
    // worked out again from the two servers' settings of now: the preview is never trusted
    const plan = planCopy(client, source, g, picked);
    const todo = plan.modules.filter((m) => m.changes.length);
    if (!todo.length) { flash(req, 'success', 'Nothing to copy: these settings are already the same.'); return res.redirect(back); }
    if (!req.access?.manager) {
      const all = getSettings(g.id);
      for (const m of todo) {
        const why = managerOnlyChange(g, m.name, all[m.name], { ...all[m.name], ...m.values }, all);
        if (why) { flash(req, 'error', why); return res.redirect(`${back}?${new URLSearchParams([['from', source.id], ...picked.map((n) => ['m', n])])}`); }
      }
    }
    const note = `Copied from ${String(source.name).slice(0, 100)}`;
    changes.mark({ source: 'copy', note });
    let count = 0;
    try {
      for (const m of todo) {
        if (Object.keys(m.values).length) saveModule(req, m.name, m.values, 'Copy settings', [note]);
        // The other server's own trivia questions (rows of a table, not settings) are added
        for (const [id, items] of Object.entries(m.rows || {})) {
          const n = require('../listedit').tableAdd(g.id, id, items);
          require('./history').record(g.id, req.session.user, 'Copy settings', [note, `${require('../listedit').get(id).title}: ${n} added`]);
        }
        count += m.changes.length;
      }
    } catch (err) {
      if (err?.refused) { flash(req, 'error', count ? `${err.message} ${count} settings were copied before that; see the Change history.` : err.message); return res.redirect(back); }
      throw err;
    }
    flash(req, 'success', `Copied ${count} ${count === 1 ? 'setting' : 'settings'} in ${todo.length} ${todo.length === 1 ? 'module' : 'modules'} from ${source.name}. The Change history can put any of them back.`);
    res.redirect(`/servers/${g.id}/history`);
  });

  app.get('/servers/:guildId/m/:module/reset', requireAuth, gate(gate.module, 'edit'), (req, res) => {
    const name = req.params.module;
    if (!Object.hasOwn(MODULES, name)) return res.status(404).render('error', { message: 'Unknown module.' });
    if (!resettable(name)) return res.status(404).render('error', { message: 'This module has no recommended values to go back to.' });
    res.render('module-reset', { guild: { id: req.guild.id, name: req.guild.name }, name, mod: MODULES[name], plan: planReset(client, req.guild, name) });
  });

  app.post('/servers/:guildId/m/:module/reset', requireAuth, gate(gate.module, 'edit'), checkCsrf, (req, res) => {
    const g = req.guild;
    const name = req.params.module;
    if (!Object.hasOwn(MODULES, name) || !resettable(name)) return res.status(404).render('error', { message: 'This module has no recommended values to go back to.' });
    const back = `/servers/${g.id}/m/${name}`;
    const plan = planReset(client, g, name); // from the settings of now, not from the page
    if (!plan.changes.length) { flash(req, 'success', `${MODULES[name].label} already has the recommended values.`); return res.redirect(back); }
    changes.mark({ source: 'reset', note: 'Reset to recommended values' });
    try {
      saveModule(req, name, plan.values, 'Reset to recommended', ['Reset to recommended values']);
    } catch (err) {
      if (err?.refused) { flash(req, 'error', err.message); return res.redirect(`${back}/reset`); }
      throw err;
    }
    flash(req, 'success', `${MODULES[name].label}: ${plan.changes.length} ${plan.changes.length === 1 ? 'setting is' : 'settings are'} back to the recommended ${plan.changes.length === 1 ? 'value' : 'values'}. The Change history can put ${plan.changes.length === 1 ? 'it' : 'them'} back.`);
    res.redirect(back);
  });
};
Object.assign(module.exports, { planCopy, planReset, resettable, resetKeys, resetStays, copyable, copyList, NEVER, PER_SERVER, matcher, scrub, rewriteText });
