'use strict';
/**
 * What Discord refuses in a message, a pop-up or a command. The stand-in Discord asks these functions about everything the
 * bot sends; each returns null, or the first rule that is broken. A request that breaks one gets Discord's answer
 * "Invalid Form Body", and the test file fails at its end, also when the bot caught the error.
 *
 * The numbers are Discord's own (https://discord.com/developers/docs): change them here when Discord changes them.
 */
const V2 = 1 << 15; // the flag of a message made of components
const len = (v) => [...String(v ?? '')].length;
class Broken extends Error {}
const must = (ok, why) => { if (!ok) throw new Broken(why); };
const between = (v, low, high, what) => must(len(v) >= low && len(v) <= high, `${what} is ${len(v)} characters (${low} to ${high})`);

function menu(m, where) {
  between(m.custom_id, 1, 100, `${where}: the id of a menu`);
  between(m.placeholder, 0, 150, `${where}: the hint of a menu`);
  if (m.type !== 3) return; // members, roles, channels: Discord fills the list
  const list = m.options || [];
  must(list.length >= 1 && list.length <= 25, `${where}: a menu of ${list.length} choices (1 to 25)`);
  for (const o of list) { between(o.label, 1, 100, `${where}: a choice's name`); between(o.value, 1, 100, `${where}: a choice's value`); between(o.description, 0, 100, `${where}: the line under “${o.label}”`); }
  must(new Set(list.map((o) => o.value)).size === list.length, `${where}: two choices with the same value`);
  must((m.max_values ?? 1) <= list.length && (m.min_values ?? 1) <= (m.max_values ?? 1), `${where}: ${m.min_values ?? 1} to ${m.max_values ?? 1} of ${list.length} choices`);
  must(list.filter((o) => o.default).length <= (m.max_values ?? 1), `${where}: more chosen beforehand than may be picked`);
}
function button(b, where) {
  must(len(b.label) || b.emoji || b.style === 6, `${where}: a button without a name`);
  between(b.label, 0, 80, `${where}: the name of a button`);
  if (b.style === 5) must(/^(https?|discord):\/\//.test(b.url || '') && !b.custom_id && len(b.url) <= 512, `${where}: the link button “${b.label}” has no proper address`);
  else if (b.style !== 6) { between(b.custom_id, 1, 100, `${where}: the id of “${b.label}”`); must(!b.url, `${where}: “${b.label}” has an address and is no link button`); }
}
function row(r, where, ids) {
  const parts = r.components || [];
  must(parts.length >= 1 && parts.length <= 5, `${where}: a row of ${parts.length} parts (1 to 5)`);
  must(parts.length === 1 || parts.every((c) => c.type === 2 || c.type === 25), `${where}: a menu shares its row`);
  for (const c of parts) {
    if (c.custom_id) { must(!ids.has(c.custom_id), `${where}: the id ${c.custom_id} twice`); ids.add(c.custom_id); }
    if (c.type === 2) button(c, where); else if ([3, 5, 6, 7, 8].includes(c.type)) menu(c, where); else if (c.type !== 25) must(false, `${where}: a part of type ${c.type} in a row`);
  }
}

function embeds(list, where) {
  must(list.length <= 10, `${where}: ${list.length} embeds (at most 10)`);
  let sum = 0;
  for (const e of list) {
    between(e.title, 0, 256, `${where}: an embed's title`); between(e.description, 0, 4096, `${where}: an embed's text`);
    between(e.footer?.text, 0, 2048, `${where}: an embed's footer`); between(e.author?.name, 0, 256, `${where}: an embed's author`);
    must((e.fields || []).length <= 25, `${where}: ${(e.fields || []).length} fields (at most 25)`);
    for (const f of e.fields || []) { between(f.name, 1, 256, `${where}: a field's name`); between(f.value, 1, 1024, `${where}: the field “${f.name}”`); }
    for (const u of [e.url, e.image?.url, e.thumbnail?.url, e.author?.url, e.author?.icon_url, e.footer?.icon_url]) must(!u || /^(https?|attachment):\/\/\S+$/.test(u), `${where}: “${u}” is no address`);
    must(e.color === undefined || e.color === null || (Number.isInteger(e.color) && e.color >= 0 && e.color <= 0xffffff), `${where}: the colour ${e.color}`);
    must(!e.timestamp || Number.isFinite(Date.parse(e.timestamp)), `${where}: the time ${e.timestamp}`);
    must(e.title || e.description || e.fields?.length || e.image || e.thumbnail || e.author || e.footer, `${where}: an empty embed`);
    sum += len(e.title) + len(e.description) + len(e.footer?.text) + len(e.author?.name) + (e.fields || []).reduce((n, f) => n + len(f.name) + len(f.value), 0);
  }
  must(sum <= 6000, `${where}: ${sum} characters in the embeds together (at most 6,000)`);
}

/** A message of the new kind: only components, counted together. */
function parts(list, where) {
  let count = 0; let chars = 0; const ids = new Set();
  const walk = (c, folded) => {
    must(c && typeof c === 'object', `${where}: an empty part`);
    count += 1;
    if (c.type === 1) { row(c, where, ids); count += c.components.length; for (const m of c.components) if (m.type === 25) overflow(m); return; }
    if (c.type === 10) { between(c.content, 1, 4000, `${where}: a text part`); chars += len(c.content); return; }
    if (c.type === 9) { must((c.components || []).length >= 1 && c.components.length <= 3 && c.accessory, `${where}: a section of ${(c.components || []).length} texts${c.accessory ? '' : ' with nothing beside it'}`); c.components.forEach((x) => walk(x, folded)); if (c.accessory.type === 2) { button(c.accessory, where); if (c.accessory.custom_id) { must(!ids.has(c.accessory.custom_id), `${where}: the id ${c.accessory.custom_id} twice`); ids.add(c.accessory.custom_id); } } count += 1; return; }
    if (c.type === 12) { must((c.items || []).length >= 1 && c.items.length <= 10, `${where}: a gallery of ${(c.items || []).length} pictures`); return; }
    if (c.type === 24) {
      must(!folded, `${where}: a folded part inside a folded part`);
      must((c.items || []).length >= 1 && c.items.length <= 10, `${where}: a folded part of ${(c.items || []).length} items`);
      for (const it of c.items) { between(it.label, 1, 100, `${where}: the name of a folded item`); between(it.description, 0, 100, `${where}: the line under “${it.label}”`); must(it.components?.length, `${where}: “${it.label}” is empty`); it.components.forEach((x) => walk(x, true)); }
      return;
    }
    if (c.type === 17) must(c.components?.length, `${where}: an empty frame`);
    (c.components || []).forEach((x) => walk(x, folded));
  };
  const overflow = (m) => {
    const items = (m.groups || []).flatMap((g) => g.components || []);
    must(items.length >= 1 && items.length <= 8, `${where}: a “…” menu of ${items.length} items (1 to 8)`);
    count += items.length;
    for (const it of items) { between(it.label, 1, 80, `${where}: an item of the “…” menu`); between(it.description, 0, 100, `${where}: the line under “${it.label}”`); if (it.style !== 3 && it.custom_id) { must(!ids.has(it.custom_id), `${where}: the id ${it.custom_id} twice`); ids.add(it.custom_id); } }
  };
  must(list.length, `${where}: a message without parts`);
  list.forEach((c) => walk(c, false));
  must(count <= 40, `${where}: ${count} parts (at most 40)`);
  must(chars <= 4000, `${where}: ${chars} characters of text (at most 4,000)`);
}

function message(b, { edit = false, files = 0, where = 'message' } = {}) {
  const flags = Number(b.flags || 0);
  const list = b.components || [];
  const newKind = (flags & V2) === V2;
  if (!newKind) must(list.every((c) => c.type === 1), `${where}: parts of the new kind without the flag that says so`);
  if (newKind) { must(!b.content && !b.embeds?.length, `${where}: a message made of parts can't have a text or an embed beside them`); parts(list, where); return; }
  between(b.content, 0, 2000, `${where}: the text`);
  embeds(b.embeds || [], where);
  must(list.length <= 5, `${where}: ${list.length} rows (at most 5)`);
  const ids = new Set();
  list.forEach((r) => row(r, where, ids));
  must((b.attachments || []).length <= 10 && files <= 10, `${where}: more than 10 files`);
  if (!edit) must(String(b.content || '').trim() || b.embeds?.length || list.length || files || b.sticker_ids?.length || b.poll, `${where}: an empty message`);
}

function modal(b) {
  const where = `the pop-up ${b.custom_id}`;
  between(b.title, 1, 45, `${where}: the title`); between(b.custom_id, 1, 100, `${where}: the id`);
  const rows = b.components || [];
  must(rows.length >= 1 && rows.length <= 5, `${where}: ${rows.length} fields (1 to 5)`);
  const ids = new Set();
  for (const r of rows) {
    must([1, 10, 18].includes(r.type), `${where}: a part of type ${r.type}`);
    if (r.type === 18) { between(r.label, 1, 45, `${where}: a label`); between(r.description, 0, 100, `${where}: the hint under “${r.label}”`); must(r.component, `${where}: “${r.label}” has no field`); }
    for (const c of r.type === 18 ? [r.component] : r.components || []) {
      between(c.custom_id, 1, 100, `${where}: a field's id`); must(!ids.has(c.custom_id), `${where}: the id ${c.custom_id} twice`); ids.add(c.custom_id);
      if (c.type === 28) must(r.type === 18 && (c.default === undefined || (Number.isInteger(c.default) && c.default >= 0 && c.default <= 0xffffff)), `${where}: a colour picker outside a label or with a wrong start colour`);
      if (c.type === 3) menu(c, where);
      if (c.type !== 4) continue;
      const low = c.min_length ?? 0; const high = c.max_length ?? 4000;
      if (r.type === 18) must(c.label === undefined, `${where}: ${c.custom_id} has a name of its own inside a label`); else between(c.label, 1, 45, `${where}: a label`);
      between(c.placeholder, 0, 100, `${where}: the hint in ${c.custom_id}`);
      must(low <= high && high >= 1 && high <= 4000, `${where}: ${c.custom_id} takes ${low} to ${high} characters`);
      if (c.value !== undefined && c.value !== null) must((!len(c.value) || len(c.value) >= low) && len(c.value) <= high, `${where}: ${c.custom_id} is filled in with ${len(c.value)} characters (${low} to ${high})`);
    }
  }
}

/** The whole list of commands, as the bot registers it. */
function commands(list) {
  must(list.filter((c) => (c.type || 1) === 1).length <= 100, 'more than 100 slash commands');
  for (const t of [2, 3]) must(list.filter((c) => c.type === t).length <= 15, `more than 15 right-click commands on a ${t === 2 ? 'member' : 'message'}`);
  must(new Set(list.map((c) => `${c.type || 1}:${c.name}`)).size === list.length, 'two commands with one name');
  for (const c of list) {
    const where = `/${c.name}`;
    if ((c.type || 1) !== 1) { between(c.name, 1, 32, where); must(!c.description, `${where}: a right-click command has no description`); continue; }
    let sum = 0;
    const one = (o, path) => {
      must(/^[-_'\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u.test(o.name) && o.name === o.name.toLowerCase(), `${path}: the name`);
      between(o.description, 1, 100, `${path}: the description`);
      sum += len(o.name) + len(o.description);
      must((o.options || []).length <= 25, `${path}: more than 25 options`);
      must(new Set((o.options || []).map((x) => x.name)).size === (o.options || []).length, `${path}: an option twice`);
      let optional = false;
      for (const x of o.options || []) {
        if (x.type > 2) { must(!(x.required && optional), `${path}: the required option ${x.name} comes after one that isn't`); if (!x.required) optional = true; }
        must((x.choices || []).length <= 25, `${path} ${x.name}: more than 25 choices`);
        for (const h of x.choices || []) { between(h.name, 1, 100, `${path} ${x.name}: a choice`); sum += len(h.name) + (typeof h.value === 'string' ? len(h.value) : 0); }
        must(!(x.autocomplete && x.choices?.length), `${path} ${x.name}: choices and suggestions`);
        one(x, `${path} ${x.name}`);
      }
    };
    one(c, where);
    must(sum <= 8000, `${where}: ${sum} characters in all (at most 8,000)`);
  }
}

const check = (fn) => (...a) => { try { fn(...a); return null; } catch (err) { if (err instanceof Broken) return err.message; throw err; } };
module.exports = { V2, message: check(message), modal: check(modal), commands: check(commands) };
