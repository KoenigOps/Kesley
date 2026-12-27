'use strict';
/** Just enough HTML reading for the website tests: the text of a page, its links, and its forms with what is filled in. */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const decode = (s) => String(s).replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e) => (e[0] === '#' ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : NAMED[e.toLowerCase()] ?? all));
const attrs = (tag) => { const out = {}; for (const m of tag.replace(/^<\/?[\w-]+/, '').matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) out[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? ''); return out; };
const TAG = /<(?:[^<>"']|"[^"]*"|'[^']*')+>/g;

/** What a visitor reads: no tags, no scripts, no icons. */
const text = (html) => decode(String(html).replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(TAG, ' ')).replace(/\s+/g, ' ').trim();
const links = (html) => [...String(html).matchAll(/<a\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi)].map((m) => attrs(m[0]).href).filter(Boolean);

/**
 * The forms of a page, as a browser would send them: [{ action, method, id, disabled, fields: [[name, value]…], names, buttons }].
 * A field that is switched off, or in a switched-off <fieldset>, is not sent.
 */
function forms(html) {
  const list = []; const loose = []; let form = null; let off = 0; let select = null; let area = null;
  const src = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, '');
  let last = 0;
  const add = (a, name, value) => { const f = { name, value, form: a.form || null }; if (a.form) loose.push(f); else if (form) form.fields.push([name, value]); };
  for (const m of src.matchAll(TAG)) {
    const tag = m[0]; const name = /^<\/?([\w-]+)/.exec(tag)?.[1]?.toLowerCase(); const end = tag[1] === '/'; const a = end ? {} : attrs(tag);
    const before = src.slice(last, m.index); last = m.index + tag.length;
    if (area && !(end && name === 'textarea')) continue;
    if (name === 'form') { if (end) form = null; else { form = { action: a.action || '', method: (a.method || 'get').toLowerCase(), id: a.id || null, enctype: a.enctype || '', fields: [], names: new Set(), buttons: [] }; list.push(form); } } else if (name === 'fieldset') { if (end) { if (off) off -= 1; } else if (off || 'disabled' in a) off += 1; } else if (name === 'textarea') {
      if (!end) area = a; else { if (area.name && !('disabled' in area) && !off) add(area, area.name, decode(before).replace(/^\r?\n/, '')); if (area.name) form?.names.add(area.name); area = null; }
    } else if (name === 'select') {
      if (!end) select = { a, options: [] }; else if (select) {
        const chosen = select.options.filter((o) => o.selected); const multiple = 'multiple' in select.a;
        if (select.a.name) { form?.names.add(select.a.name); if (!('disabled' in select.a) && !off) for (const o of chosen.length ? chosen : multiple ? [] : select.options.slice(0, 1)) add(select.a, select.a.name, o.value); }
        if (form && select.a.name) (form.choices ||= {})[select.a.name] = select.options.map((o) => o.value);
        select = null;
      }
    } else if (name === 'option' && select) { if (!end) select.options.push({ value: a.value, selected: 'selected' in a, needs: a.value === undefined }); else { const o = select.options.at(-1); if (o?.needs) { o.value = text(before); o.needs = false; } } } else if (name === 'input' && a.name) {
      form?.names.add(a.name); const type = (a.type || 'text').toLowerCase();
      if ('disabled' in a || off || ['submit', 'button', 'image', 'reset', 'file'].includes(type)) { if (type === 'submit' && form) form.buttons.push(a); continue; }
      if (['checkbox', 'radio'].includes(type)) { if ('checked' in a) add(a, a.name, a.value ?? 'on'); } else add(a, a.name, a.value ?? '');
    } else if (name === 'button' && !end && form) form.buttons.push({ ...a, disabled: 'disabled' in a || off > 0 });
  }
  for (const f of loose) list.find((x) => x.id === f.form)?.fields.push([f.name, f.value]);
  return list;
}
module.exports = { decode, text, links, forms, attrs };
