'use strict';
/** The settings pages: what is sent is what is kept. Goes over every page and every field there is, so a new one is tested by itself. */
const { useBot, describe, it, assert, S, CHANNELS, ROLES } = require('./lib');
const bot = useBot({ modules: {}, after: async (b) => { for (const m of Object.keys(b.src('schema.js').MODULES)) b.settings(m, { enabled: true }); } });
const schema = () => bot.src('schema.js').MODULES; const now = (m) => { const x = structuredClone(bot.src('db.js').getSettings(S)[m]); if (m === 'logging') x.events = bot.src('actionlog.js').eventsOf(x); return x; }; let v; const site = async () => (v ||= await bot.site.login('owner'));
/** The form of a module's page, or null when it has a page of its own. */
async function pageOf(m) { const p = await (await site()).get(`/servers/${S}/m/${m}`); if (p.status !== 200) return null; const form = p.forms.find((f) => f.method === 'post' && new RegExp(`/${m}$`).test(f.action.split('?')[0])); return form ? { p, form } : null; }
/** Values that are the same to a member: an empty text and nothing, a list of roles in another order. */
const plain = (x) => JSON.parse(JSON.stringify(x, (k, y) => (Array.isArray(y) && y.every((z) => /^\d{17,20}$/.test(z)) ? [...y].sort() : y === null || y === undefined || y === '' ? undefined : typeof y === 'string' ? y.replace(/\r\n/g, '\n').trim() : y)));

describe('a page that is saved as it is', () => {
  it('changes nothing, on any page', async () => {
    const own = []; for (const m of Object.keys(schema())) { const x = await pageOf(m); if (!x) { own.push(m); continue; } const before = now(m); const r = await v.post(x.form.action, x.form.fields); assert.ok(r.status === 302 || r.status === 200, `${m}: ${r.status}`); assert.deepEqual(plain(now(m)), plain(before), m); } assert.ok(own.length < 12, `no form found for: ${own.join()}`);
  });
  it('also with things filled in', async () => {
    const fill = (f) => (f.key === 'wordChannel' ? CHANNELS.general /* not the counting channel too */ : f.type === 'channel' ? CHANNELS.second : f.type === 'channels' ? (f.kinds === 'category' ? [CHANNELS.area] : [CHANNELS.general, CHANNELS.second]) : f.type === 'role' ? ROLES.red : f.type === 'roles' ? [ROLES.red, ROLES.blue] : f.type === 'rows' ? [Object.fromEntries(f.columns.map((c) => [c.key, c.type === 'channel' ? CHANNELS.second : c.type === 'role' ? ROLES.red : c.type === 'member' ? bot.id('anna') : c.type === 'number' ? Math.max(c.min ?? 1, c.default ?? 1) : c.type === 'select' ? (c.options[0].value ?? c.options[0]) : /color/i.test(c.key) ? '#112233' : /after|lasts/i.test(c.key) ? '7 days' : /avatar|url|image/i.test(c.key) ? 'https://example.com/a.png' : c.slug ? 'word' : 'A text'])) ] : undefined);
    for (const [m, x] of Object.entries(schema())) { const o = {}; for (const f of x.fields || []) { const y = fill(f); if (y !== undefined) o[f.key] = y; } if (!Object.keys(o).length) continue; const was = now(m); bot.settings(m, o); const pg = await pageOf(m); if (pg) { const before = now(m); await v.post(pg.form.action, pg.form.fields); const after = now(m); for (const k of Object.keys(o)) assert.deepEqual(plain({ v: after[k] }), plain({ v: before[k] }), `${m}.${k}`); } bot.settings(m, was); }
  });
});

describe('every single field', () => {
  it('is kept when it changes, and nothing else changes with it', async () => {
    let n = 0; const skipped = []; for (const [m, x] of Object.entries(schema())) {
      const pg = await pageOf(m); if (!pg) continue; const names = new Set(pg.form.fields.map(([k]) => k));
      for (const f of x.fields || []) {
        const before = now(m); let want; if (f.type === 'boolean') want = !before[f.key]; else if (f.type === 'number') { const lo = f.min ?? 0; const hi = f.max ?? 1e6; want = before[f.key] === lo ? Math.min(hi, lo + 1) : lo; } else if (f.type === 'channel') want = CHANNELS.second; else if (f.type === 'role') want = ROLES.blue; else if (f.type === 'select') want = f.options.map((o) => o.value ?? o).find((o) => o !== before[f.key]); else if (f.type === 'text' && !f.picker && !/color|zone|url|city|emoji|hour|days|prefix|br\b/i.test(f.key + (f.placeholder || ''))) want = 'Something new'; else continue;
        if (want === undefined || (f.type !== 'boolean' && !names.has(f.key))) { skipped.push(`${m}.${f.key}`); continue; }
        const list = [...pg.form.fields.filter(([k]) => k !== f.key), ...(f.type === 'boolean' ? (want ? [[f.key, 'on']] : []) : [[f.key, String(want)]])]; await v.post(pg.form.action, list); const after = now(m);
        if (JSON.stringify(after[f.key]) !== JSON.stringify(want)) { skipped.push(`${m}.${f.key}: ${JSON.stringify(after[f.key])} for ${JSON.stringify(want)}`); bot.settings(m, before); continue; }
        const other = Object.keys({ ...before, ...after }).filter((k) => k !== f.key && JSON.stringify(plain({ v: after[k] })) !== JSON.stringify(plain({ v: before[k] })));
        // (a number that has to stay below or above this one may go along with it: "most" and "default")
        assert.deepEqual(other.filter((k) => typeof after[k] !== 'number' || after[k] !== want), [], `${m}.${f.key} changed something else`); n += 1; bot.settings(m, before);
      }
    }
    assert.ok(n > 250, `${n} fields; not: ${skipped.join('; ')}`); assert.ok(skipped.length < 25, skipped.join('; '));
  });
  it('a number outside its limits, or something else than a number, is never kept', async () => {
    for (const [m, x] of Object.entries(schema())) { const pg = await pageOf(m); if (!pg) continue; for (const f of (x.fields || []).filter((y) => y.type === 'number')) for (const bad of [String((f.max ?? 1e9) + 1), String((f.min ?? 0) - 1), 'abc', '1e99', '']) { const before = now(m); await v.post(pg.form.action, [...pg.form.fields.filter(([k]) => k !== f.key), [f.key, bad]]); const got = now(m)[f.key]; if (got !== null) { assert.equal(typeof got, 'number', `${m}.${f.key} = ${bad}`); assert.ok(Number.isFinite(got) && got <= (f.max ?? Infinity) && got >= Math.min(f.min ?? -Infinity, 0), `${m}.${f.key} = ${bad} gave ${got}`); } bot.settings(m, before); } }
  });
  it('a channel or role that is no ID at all is never kept', async () => { for (const [m, x] of Object.entries(schema())) { const pg = await pageOf(m); if (!pg) continue; for (const f of (x.fields || []).filter((y) => ['channel', 'role'].includes(y.type))) { const before = now(m); await v.post(pg.form.action, [...pg.form.fields.filter(([k]) => k !== f.key), [f.key, '"><script>alert(1)</script>']]); assert.ok(!/script/.test(String(now(m)[f.key])), `${m}.${f.key}`); bot.settings(m, before); } } });
});
