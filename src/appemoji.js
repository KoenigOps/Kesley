'use strict';
/**
 * The bot's own emojis ("app emojis"), which an application owns and can use in every server it is in, without the Use
 * External Emojis permission.
 *
 * A **set** is a folder `assets/emoji/<set>/` with `set.json` ({ prefix, icons: [{ key, file, fallback }] }) and its PNG
 * files (at most 256 KiB each). The emoji's name is `<prefix><key>_<first 6 hex of the file's hash>` (2 to 32 letters,
 * digits and _), so a changed picture has a new name and an old one is known by its name.
 *
 * At start (`sync(client)`, never on a member's action): the app's emojis are listed once; an icon whose name is there
 * is used as it is; a missing one is uploaded (one at a time, a pause between, discord.js keeps to Discord's rate
 * limits); an older version of the bot's own (its id is in the kept map) is deleted after the new one is up. **An
 * emoji the bot did not upload is never touched.** The name → id map is one row of `bot_state` (`appemoji:map`) and
 * lives in memory. Any failure (no network, a refusal, the 2,000 limit) is one line in Bot errors and the start goes on.
 *
 * Use: `text(set, key)` gives `<:name:id>` or the set's standard emoji for that key; `obj(set, key)` the same as a
 * component's emoji object. Wherever an icon is missing (not uploaded yet, deleted in the Developer Portal, a failed
 * upload) the standard emoji is used, so a post never shows a broken `<:name:id>`. The list is read again at most every
 * 5 minutes when a post asks (`fresh()`), so an emoji deleted in the portal stops being used soon after.
 *
 * A later build adds a set for another module: a folder with its `set.json` and pictures (drawn by
 * `scripts/emoji-build.js`), and `SETS` below gets its name.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', 'assets', 'emoji');
const SETS = ['actionlog'];
const MAX_BYTES = 256 * 1024;
const STATE_KEY = 'appemoji:map';
const PAUSE_MS = 1200;
const FRESH_MS = 5 * 60e3;
const NAME = /^[\w]{2,32}$/;

let sets = null; // set → { prefix, icons: Map(key → { key, file, fallback, name, hash }) }
let map = {}; // emoji name → id (the bot's own, uploaded or found)
let ours = {}; // emoji id → name, every emoji this bot uploaded (only these may be deleted)
let listedAt = 0;
let syncing = null;
let clientRef = null;

/** The sets from the files (read once). */
function loadSets() {
  if (sets) return sets;
  sets = {};
  for (const set of SETS) {
    const dir = path.join(ROOT, set);
    let spec;
    try { spec = JSON.parse(fs.readFileSync(path.join(dir, 'set.json'), 'utf8')); } catch { continue; }
    const icons = new Map();
    for (const ic of spec.icons || []) {
      let hash = null;
      try { hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, ic.file))).digest('hex'); } catch { /* the fallback only */ }
      const name = hash ? `${spec.prefix}${ic.key}_${hash.slice(0, 6)}`.slice(0, 32) : null;
      icons.set(ic.key, { ...ic, set, dir, hash, name: name && NAME.test(name) ? name : null });
    }
    sets[set] = { prefix: spec.prefix, icons, version: crypto.createHash('sha256').update([...icons.values()].map((i) => `${i.key}:${i.hash}`).join('|')).digest('hex').slice(0, 12) };
  }
  return sets;
}

function readState() {
  try {
    const raw = JSON.parse(require('./db').getState(STATE_KEY) || '{}');
    map = raw.map && typeof raw.map === 'object' ? raw.map : {};
    ours = raw.ours && typeof raw.ours === 'object' ? raw.ours : {};
  } catch { map = {}; ours = {}; }
}
function writeState() {
  try { require('./db').setState(STATE_KEY, JSON.stringify({ map, ours })); } catch { /* memory still has it */ }
}

const icon = (set, key) => loadSets()[set]?.icons.get(key) || null;

/** The icon as message text: `<:name:id>`, or the standard emoji (or '' when the key is unknown). */
function text(set, key) {
  const ic = icon(set, key);
  if (!ic) return '';
  const id = ic.name && map[ic.name];
  return id ? `<:${ic.name}:${id}>` : ic.fallback || '';
}
/** The icon as a component's emoji object ({ id, name } or { name: standard emoji }), or null. */
function obj(set, key) {
  const ic = icon(set, key);
  if (!ic) return null;
  const id = ic.name && map[ic.name];
  return id ? { id, name: ic.name } : (ic.fallback ? { name: ic.fallback } : null);
}
/** The standard emoji of a key (for places where a custom emoji can't show: an embed's author or footer). */
const fallback = (set, key) => icon(set, key)?.fallback || '';

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
const report = (what, err) => { try { require('./errors').saveError(null, `app emojis › ${what}`, err); } catch { /* never crash */ } };

/** The app's emojis now: Map(name → id). Throws when Discord can't be asked. */
async function list(client) {
  const got = await client.application.emojis.fetch();
  const out = new Map();
  for (const e of got.values()) out.set(e.name, e.id);
  return out;
}

/**
 * At start: upload what is missing, adopt what is there, replace the bot's own older versions. Returns
 * { uploaded, kept, replaced, failed } (also when nothing could be done).
 */
async function sync(client, { pause = PAUSE_MS } = {}) {
  clientRef = client;
  readState();
  const out = { uploaded: 0, kept: 0, replaced: 0, failed: 0 };
  if (!client?.application?.emojis) return out;
  let have;
  try { have = await list(client); } catch (err) { report('list', err); return out; }
  listedAt = Date.now();
  // the map only keeps names that are still there
  map = Object.fromEntries(Object.entries(map).filter(([name, id]) => have.get(name) === id));
  const wanted = new Set();
  for (const s of Object.values(loadSets())) {
    for (const ic of s.icons.values()) {
      if (!ic.name) continue;
      wanted.add(ic.name);
      if (have.has(ic.name)) { map[ic.name] = have.get(ic.name); out.kept += 1; continue; }
      let file;
      try { file = fs.readFileSync(path.join(ic.dir, ic.file)); } catch (err) { report(`read ${ic.file}`, err); out.failed += 1; continue; }
      if (file.length > MAX_BYTES) { report(`upload ${ic.name}`, new Error(`${ic.file} is ${file.length} bytes (Discord allows 256 KiB)`)); out.failed += 1; continue; }
      try {
        const e = await client.application.emojis.create({ attachment: file, name: ic.name });
        map[ic.name] = e.id;
        ours[e.id] = ic.name;
        out.uploaded += 1;
        writeState();
      } catch (err) { report(`upload ${ic.name}`, err); out.failed += 1; }
      if (pause) await sleep(pause);
    }
  }
  // the bot's own older versions (only ids it uploaded, and only of a set's prefix)
  const prefixes = Object.values(loadSets()).map((s) => s.prefix);
  for (const [id, name] of Object.entries(ours)) {
    if (wanted.has(name)) continue;
    if (!prefixes.some((p) => name.startsWith(p))) continue;
    if (!have.has(name) || have.get(name) !== id) { delete ours[id]; continue; }
    const base = name.replace(/_[0-9a-f]{6}$/, '');
    const newer = [...wanted].find((w) => w.replace(/_[0-9a-f]{6}$/, '') === base && map[w]);
    if (!newer) continue; // not replaced yet: keep it until the new one is up
    try { await client.application.emojis.delete(id); delete ours[id]; out.replaced += 1; } catch (err) { report(`delete ${name}`, err); }
    if (pause) await sleep(pause);
  }
  writeState();
  return out;
}

/** Before a post: read the list again when it is older than 5 minutes (at most 2 s; a failure keeps the map). */
async function fresh() {
  if (!clientRef || Date.now() - listedAt < FRESH_MS) return;
  if (!syncing) {
    syncing = (async () => {
      try {
        const have = await list(clientRef);
        map = Object.fromEntries(Object.entries(map).filter(([name, id]) => have.get(name) === id));
        writeState();
      } catch { /* keep the map */ }
      listedAt = Date.now();
    })().finally(() => { syncing = null; });
  }
  await Promise.race([syncing, sleep(2000)]);
}

/** A post was refused because of an emoji: forget the map until the next list. */
function forget() { map = {}; listedAt = 0; }

/** What the start writes in the journal. */
function summary(r) {
  const total = Object.values(loadSets()).reduce((n, s) => n + s.icons.size, 0);
  return `[app emojis] ${total} icons: ${r.kept} already there, ${r.uploaded} uploaded${r.replaced ? `, ${r.replaced} older version(s) removed` : ''}${r.failed ? `, ${r.failed} failed (Bot errors; the standard emojis are used for those)` : ''}`;
}

module.exports = {
  SETS, MAX_BYTES, STATE_KEY, loadSets, text, obj, fallback, sync, fresh, forget, summary,
  _internal: { reset: () => { sets = null; map = {}; ours = {}; listedAt = 0; clientRef = null; }, setMap: (m) => { map = { ...m }; }, getMap: () => ({ ...map }), getOurs: () => ({ ...ours }), setClient: (c) => { clientRef = c; listedAt = 0; } },
};
