/**
 * Settings in words: the name of a setting and what a value says, for the Changes history, the Copy settings preview
 * and Reset to recommended. The names are the find index's (the quick jump and the settings search show the same
 * "Welcome & Goodbye › Channel"); switches, numbers and choices read exactly as the search shows them
 * (findindex.shortValue). Texts are shown here too (cut, with the whole text behind "Show all"): these pages are for
 * full access only and show what the settings page itself shows. Channel and role names come from the bot's cache; a
 * deleted one reads "(deleted channel)" / "(deleted role)". Nothing here is HTML: the pages print it escaped.
 */
const { MODULES } = require('../schema');
const findindex = require('./findindex');

const CUT = 120;
/** Settings that are no field of a settings page (lists the website builds on their own pages, Server settings). */
const EXTRA = {
  '*': { enabled: 'Module' },
  commands: { disabled: 'Switched-off commands', private: 'Private replies', cooldowns: 'Cooldowns', messages: 'Custom messages', commands: 'Command rules' },
  permissions: { commands: 'Command rules' },
  tickets: { panels: 'Ticket panels', faqs: 'FAQ answers' },
  applications: { forms: 'Application forms' },
  buttonroles: { messages: 'Role messages' },
  starboard: { boards: 'Secret starboards' },
  tempvoice: { lobbies: 'Voice lobbies' },
  autodelete: { rules: 'Auto-delete rules' },
  // The three boxes the work and crime lines' list replaced
  economy: { shop: 'Store items', workMessages: '/earn work lines (the old box)', crimeWinMessages: '/earn crime lines, success (the old box)', crimeLoseMessages: '/earn crime lines, caught (the old box)' },
  // The settings boxes the list editor replaced (older entries of the Change history still name them)
  fun: { wyrQuestions: 'Would you rather: own questions (the old box)', wyrOnlyOwn: 'Would you rather: only own questions (old)', shipLow: 'Ship lines for 0–39% (the old box)', shipMid: 'Ship lines for 40–69% (the old box)', shipHigh: 'Ship lines for 70–100% (the old box)', howMeters: 'Your own /how meters (the old table)' },
  games: { speedtypeSentences: 'Speed typing sentences (the old box)', emojiList: 'Emoji guess puzzles (the old box)', twentyWords: 'Twenty questions words (the old box)' },
  // The switch and the table the fish list replaced
  fishing: { builtIn: 'The 40 built-in fish (the old switch)', customFish: 'Your own fish (the old table)' },
  honeypot: { channels: 'Trap channels', channel: 'Trap channel' },
  events: { notifyDefaults: 'Notification defaults' },
  system: {
    access: 'Website access rules', httpUrl: 'HTTP events address', httpEnabled: 'HTTP events', httpEvents: 'HTTP events that are sent',
    personalizer: 'Bot name and bio', pageTheme: 'Theme of the public pages', embedTheme: 'Theme of the bot’s messages',
    publicPage: 'Public server page',
  },
};

const listOf = (key) => (String(key).startsWith('list_') ? require('../listedit').keyToList(key) : null);
/** A list's value: the counts, and behind "Show all" what is off and what is the server's own. */
function listValue(list, v, guild) {
  const listedit = require('../listedit');
  const text = listedit.words(list.id, v, guild?.id || null);
  if (!v || typeof v !== 'object') return { text, full: null };
  const st = listedit.tidyState(list, v, guild?.id || null);
  const built = new Map(list.builtin(guild?.id || null).map((x) => [x.id, x]));
  const lines = [];
  if (st.off.length) lines.push('Switched off:', ...st.off.map((id) => `  ${list.show(built.get(id))}`));
  if (st.own.length) lines.push('Your own:', ...st.own.map((it) => `  ${list.show(it)}`));
  // The numbers a server set on built-in items (a room's loot %, a bounty type's pay %)
  const tuned = Object.entries(st.set || {}).filter(([id]) => built.has(id));
  if (tuned.length) lines.push('Their own numbers:', ...tuned.map(([id, row]) => `  ${list.show(built.get(id))}: ${(list.tune || []).filter((t) => row[t.key] !== undefined).map((t) => `${t.word} ${row[t.key]}${t.unit || ''}`).join(', ')}`));
  return { text, full: lines.length ? lines.join('\n') : null };
}

let byKey = null;
function entries() {
  if (byKey) return byKey;
  byKey = new Map();
  for (const e of findindex.serverEntries()) if (e.kind === 'setting') byKey.set(`${e.module}.${e.key}`, e);
  return byKey;
}
const fieldOf = (moduleName, key) => MODULES[moduleName]?.fields?.find((f) => f.key === key) || null;

/** { module, name, where, href }: href is relative ('@' stands for /servers/<id>), null when the setting has no place on a page. */
function nameOf(moduleName, key) {
  const mod = MODULES[moduleName];
  const modLabel = mod?.label || moduleName;
  // A list of the list editor (its value: which built-in items are off, and the server's own)
  const list = listOf(key);
  if (list && list.module === moduleName) return { module: modLabel, name: `${list.title} (the list)`, where: modLabel, href: `@/lists/${list.id}`, field: null };
  const e = entries().get(`${moduleName}.${key}`);
  if (e) return { module: modLabel, name: e.label, where: e.hint, href: e.href, field: fieldOf(moduleName, key) };
  const extra = EXTRA[moduleName]?.[key] || EXTRA['*'][key];
  const field = fieldOf(moduleName, key);
  const name = extra || findindex.tidy(field?.label || '') || key;
  return { module: modLabel, name, where: modLabel, href: mod ? `@/m/${moduleName}` : null, field };
}
/** "Welcome & Goodbye › Channel"; with the section in between where the name alone would not say enough ("… › Welcome message › Normal") */
function titleOf(moduleName, key) {
  const n = nameOf(moduleName, key);
  const section = String(n.where || '').split(' › ').pop();
  return section && section !== n.module && section !== n.name && !n.name.includes(section) ? `${n.module} › ${section} › ${n.name}` : `${n.module} › ${n.name}`;
}

const cut = (s, n = CUT) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const count = (n, one, many) => `${require('../fmt').num(n, 'en-US')} ${n === 1 ? one : many}`;
const ID = /^\d{17,20}$/;

/**
 * A value in words: { text, full } (full: the whole text when `text` was cut, else null).
 * opts.summary: the value is the short note kept for a value that was too large ("list of 900 items").
 */
function valueOf(guild, moduleName, key, v, opts = {}) {
  const list = opts.summary ? null : listOf(key);
  if (list && list.module === moduleName) return listValue(list, v, guild);
  if (opts.summary) return { text: `${typeof v === 'string' ? v : 'a large value'} (too large to keep)`, full: null };
  const f = fieldOf(moduleName, key);
  const ch = (id) => { const c = guild?.channels?.cache?.get?.(String(id)); return c ? `#${c.name}` : '(deleted channel)'; };
  const ro = (id) => { const r = guild?.roles?.cache?.get?.(String(id)); return r ? (r.id === guild.id ? '@everyone' : `@${r.name}`) : '(deleted role)'; };
  const many = (arr, fn) => { const all = arr.map(fn).join(', '); const text = arr.slice(0, 5).map(fn).join(', ') + (arr.length > 5 ? ` +${arr.length - 5}` : ''); return { text, full: arr.length > 5 ? all : null }; };
  const plain = (text) => ({ text, full: null });
  if (key === 'enabled' || f?.type === 'boolean') return plain(v ? 'on' : 'off');
  if (v === undefined || v === null || v === '') return plain(f && ['channel', 'category', 'forum', 'role'].includes(f.type) ? 'none' : 'empty');
  if (f) {
    if (f.type === 'channel' || f.type === 'category' || f.type === 'forum') return plain(ch(v));
    if (f.type === 'role') return plain(ro(v));
    if (f.type === 'channels') return Array.isArray(v) && v.length ? many(v, ch) : plain('none');
    if (f.type === 'roles') return Array.isArray(v) && v.length ? many(v, ro) : plain('none');
    if (f.type === 'number') { // with its unit, as the settings search shows it ("60 minutes")
      const short = findindex.shortValue({ module: moduleName, key }, v, guild);
      if (short !== undefined) return plain(short);
    }
    if (f.type === 'select') return plain(cut(String(v))); // the choice as the settings page lists it
  }
  if (typeof v === 'boolean') return plain(v ? 'on' : 'off');
  if (typeof v === 'number') return plain(String(v));
  if (typeof v === 'string') {
    const one = v.replace(/\s+/g, ' ').trim();
    return { text: `“${cut(one)}”`, full: one.length > CUT || /\n/.test(v.trim()) ? v : null };
  }
  if (Array.isArray(v)) {
    if (!v.length) return plain('none');
    if (v.every((x) => typeof x === 'string' || typeof x === 'number')) {
      const items = v.map(String);
      // a list of ids outside a field (trap channels): names where the cache knows them
      const shown = items.map((x) => (ID.test(x) ? (guild?.channels?.cache?.has?.(x) ? ch(x) : guild?.roles?.cache?.has?.(x) ? ro(x) : x) : x));
      const text = `${count(items.length, 'line', 'lines')}: ${cut(shown.slice(0, 6).join(', '), CUT - 12)}`;
      return { text, full: items.length > 6 || shown.join(', ').length > CUT - 12 ? shown.join('\n') : null };
    }
    return plain(count(v.length, f?.type === 'rows' || f?.type === 'levelroles' ? 'row' : 'item', f?.type === 'rows' || f?.type === 'levelroles' ? 'rows' : 'items'));
  }
  if (typeof v === 'object') return plain(count(Object.keys(v).length, 'item', 'items'));
  return plain(cut(String(v)));
}

module.exports = { nameOf, titleOf, valueOf, fieldOf, EXTRA, CUT, _reset: () => { byKey = null; } };
