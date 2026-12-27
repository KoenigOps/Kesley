'use strict';
/**
 * Questboard: the game engine. Campaigns, characters, rounds, fights, the story's memory. No Discord in here: every
 * function takes plain values and gives back plain values and lines of text; the Discord side (src/questdiscord.js)
 * posts them. The dice are src/questdice.js (crypto random), the rules src/questrules.js.
 *
 * A normal module: `questboard` in src/schema.js, off by default; its settings are the module's settings. In older
 * versions it was the owner's hidden feature, switched on per server in `bot_state` (`questboard:on:<server>`); that
 * key now means only "the AI game master is allowed in this server" (the owner's switch), and migrate() moves the old
 * per-server settings into the module once. Its four tables are made in bot.sqlite the first time a server switches the
 * module on (or uses /quest), never before: a bot that never uses Questboard has no trace of it (and the tests' schema
 * fingerprint of a fresh database stays what it was).
 *
 * Text that members type (names, backstories, actions, narration, notes) is checked by the Discord side before it
 * gets here (the server's blocked words, the link guards and the words the bot never repeats).
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db: realDb, getState, setState: realSetState, getSettings, setModuleSettings, afterSettingsWrite } = require('./db');

// What a first answer needs (is Questboard on here, the running campaign, its characters, the open round's actions) is
// kept in memory, so a command, button or pop-up never has to read the database before it answers Discord (peek(),
// below). Every write of this file passes through these two wrappers, which mark the memory copy as old; it is read
// again right after the work that wrote, never before an answer.
let touched = () => {};
const db = {
  prepare(sql) { if (/^\s*(INSERT|UPDATE|DELETE|CREATE)/i.test(sql)) touched(); return realDb.prepare(sql); },
  exec(sql) { touched(); return realDb.exec(sql); },
};
const setState = (key, value) => { touched(); return realSetState(key, value); };
const R = require('./questrules');
const D = require('./questdice');

const ON = (guildId) => `questboard:on:${guildId}`;
const SET = (guildId) => `questboard:settings:${guildId}`;
const TIMER_MIN = 5;
const TIMER_MAX = 24 * 60;
const MISSED_AWAY = 3; // after this many missed rounds in a row a character is away until its player acts again
const MAX_ENEMIES = 12;
const LOG_KEEP = 60; // rows of quest_log kept per campaign
const LIMITS = { title: 80, name: 32, backstory: 600, action: 500, narration: 1800, summary: 2000, fact: 160, facts: 40, place: 60, notes: 500 };

// ---------------------------------------------------------------- the owner switch and a server's settings
let hasTables = null;
function tables() {
  if (hasTables === null) hasTables = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quest_campaigns'").get());
  return hasTables;
}
/** Makes Questboard's tables (the first switch-on). Small rows, for a slow disk. */
function ensure() {
  if (tables()) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS quest_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, thread_id TEXT, card_id TEXT, title TEXT NOT NULL, host_id TEXT NOT NULL,
      content TEXT NOT NULL, timer_min INTEGER NOT NULL, pings INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'lobby', mode TEXT NOT NULL DEFAULT 'explore', level INTEGER NOT NULL DEFAULT 1,
      round INTEGER NOT NULL DEFAULT 0, round_state TEXT NOT NULL DEFAULT 'idle', round_ends_at INTEGER, round_left INTEGER, round_msg TEXT,
      summary TEXT NOT NULL DEFAULT '', facts TEXT NOT NULL DEFAULT '[]', combat TEXT, ask TEXT, created_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS quest_campaigns_guild ON quest_campaigns (guild_id, state);
    CREATE INDEX IF NOT EXISTS quest_campaigns_thread ON quest_campaigns (thread_id);
    CREATE TABLE IF NOT EXISTS quest_characters (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      name TEXT NOT NULL, class TEXT NOT NULL, species TEXT NOT NULL, backstory TEXT NOT NULL DEFAULT '', level INTEGER NOT NULL DEFAULT 1,
      hp INTEGER NOT NULL, missed INTEGER NOT NULL DEFAULT 0, away INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'active',
      data TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (campaign_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS quest_characters_user ON quest_characters (guild_id, user_id);
    CREATE TABLE IF NOT EXISTS quest_actions (
      campaign_id INTEGER NOT NULL, round INTEGER NOT NULL, user_id TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (campaign_id, round, user_id)
    );
    CREATE TABLE IF NOT EXISTS quest_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, round INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quest_log_campaign ON quest_log (campaign_id, id);
  `);
  hasTables = true;
}

/** Is the Questboard module switched on in this server? (Its settings are cached in memory by src/db.js.) */
const isOn = (guildId) => Boolean(guildId) && Boolean(getSettings(String(guildId)).questboard?.enabled);
/**
 * The owner's switch now means only this: may the AI game master work in this server? Kept in memory (read once, then
 * changed with the switch), because the host's tools ask it before their first answer to Discord.
 */
let aiSet = null;
const aiAllowed = (guildId) => {
  if (!guildId) return false;
  if (!aiSet) aiSet = new Set(listAiAllowed());
  return aiSet.has(String(guildId));
};
/** A server's data was deleted (src/serverdata.js): everything kept in memory is read again. */
function forgetServer() { aiSet = null; touched(); }
function setAiAllowed(guildId, on) {
  setState(ON(guildId), on ? '1' : '0');
  if (!aiSet) aiSet = new Set(listAiAllowed());
  if (on) aiSet.add(String(guildId)); else aiSet.delete(String(guildId));
  load(guildId);
  return aiAllowed(guildId);
}
/** Every server the owner allows the AI game master in. */
const listAiAllowed = () => db.prepare("SELECT key FROM bot_state WHERE key LIKE 'questboard:on:%' AND value = '1'").all().map((r) => r.key.slice('questboard:on:'.length));
/** Every server with the Questboard module switched on (read from the stored settings; at the start only). */
function listOn() {
  try {
    return realDb.prepare("SELECT guild_id FROM guild_settings WHERE json_extract(data, '$.questboard.enabled') = 1").all().map((r) => r.guild_id);
  } catch { return []; }
}

const DEFAULTS = { forum: null, hostRole: null, content: 'pg13', timer: 60 };
const MIGRATED = 'questboard:public';
/**
 * Once ("nothing changes" for a server where the owner had switched Questboard on): the module is switched on there
 * with the settings it had in bot_state, and the AI game master stays allowed there (the same key). Marked done in
 * bot_state, so a server the owner switches off later is never switched on again by this.
 */
function migrate() {
  if (getState(MIGRATED) === '1') return [];
  const moved = [];
  for (const g of listAiAllowed()) {
    let old = {};
    try { old = JSON.parse(getState(SET(g)) || '{}') || {}; } catch { old = {}; }
    const s = cleanSettings({ ...DEFAULTS, ...old });
    try { setModuleSettings(g, 'questboard', { enabled: true, ...s }); moved.push(g); } catch (err) { require('./errors').reportError('questboard › move the settings', err); }
  }
  if (moved.length) ensure();
  realSetState(MIGRATED, '1');
  return moved;
}
// the module switched on (website, Simple setup, /config, an import): its tables are made, the copy in memory read again
afterSettingsWrite((guildId, moduleName, before, after) => {
  if (moduleName !== 'questboard') return;
  if (after?.enabled) { try { ensure(); } catch { /* made at the first /quest then */ } }
  touched();
});

// ---------------------------------------------------------------- the copy in memory (answer in time)
const mirror = perServer(new Map()); // server id -> { on, c, chars, acts, gm }
let dirty = false;
let refreshing = null;
/** Reads one server's Questboard state from the database (work time: never called before a first answer by peek() unless the copy is cold). */
function load(guildId) {
  const g = String(guildId);
  const on = isOn(g);
  const c = tables() ? campaignOf(realDb.prepare("SELECT * FROM quest_campaigns WHERE guild_id = ? AND state != 'ended' ORDER BY id DESC").get(g)) : null;
  const chars = c ? realDb.prepare('SELECT * FROM quest_characters WHERE campaign_id = ? ORDER BY id').all(c.id).map(characterOf) : [];
  const acts = new Map();
  if (c) for (const row of realDb.prepare('SELECT user_id, data FROM quest_actions WHERE campaign_id = ? AND round = ?').all(c.id, c.round)) acts.set(row.user_id, J(row.data, {}));
  const entry = { on, c, chars, acts, gm: c ? gmState(c.id) : null, settings: settings(g) };
  mirror.set(g, entry);
  return entry;
}
function refreshAll() {
  dirty = false;
  refreshing = null;
  for (const g of [...mirror.keys()]) { try { load(g); } catch { mirror.delete(g); } }
}
/** A write happened: the copy in memory is read again as soon as the work that wrote gives the thread back. */
touched = () => {
  dirty = true;
  if (!refreshing) { refreshing = setImmediate(refreshAll); refreshing.unref?.(); }
};
/**
 * A server's Questboard state from memory: { on, c (the campaign that has not ended, or null), chars (all of its
 * characters), acts (the open round's actions by member), gm (the AI game master's state), settings }. Read from the
 * database only the first time a server is asked for, or when something was written a moment ago in the same breath
 * (a test, or work that is still under way).
 */
function peek(guildId) {
  const g = String(guildId);
  if (dirty) { if (refreshing) clearImmediate(refreshing); refreshAll(); }
  const entry = mirror.get(g) || load(g);
  entry.on = isOn(g); // the module's switch and settings live in the settings cache, always current
  entry.settings = settings(g);
  return entry;
}
/** The switched-on servers, from memory (the round timer's tick asks every 30 seconds). */
function listOnCached() {
  if (dirty) { if (refreshing) clearImmediate(refreshing); refreshAll(); }
  return [...mirror.keys()].filter((g) => isOn(g));
}
/** At the start of the bot: every switched-on server's state is read once, so the first press after a restart answers from memory. */
function warm() { migrate(); aiSet = new Set(listAiAllowed()); if (tables()) for (const g of listOn()) load(g); }

// ---------------------------------------------------------------- the game master of a campaign (AI or a member)
const GM = (campaignId) => `questboard:gm:${campaignId}`;
const GM_DEFAULTS = { gm: 'human', length: 'medium', premise: '', job: null, last: null, lastLong: 0, drafts: {}, refused: [] };
const LENGTHS = { short: { name: 'Short', words: 80, tokens: 380 }, medium: { name: 'Medium', words: 140, tokens: 520 }, long: { name: 'Long', words: 250, tokens: 760 } };
/** Who tells a campaign's story and what the AI game master remembers about its own work (kept in bot_state: no new table or column). */
function gmState(campaignId) {
  const saved = J(getState(GM(campaignId)), {}) || {};
  const out = { ...GM_DEFAULTS, ...saved };
  if (out.gm !== 'ai') out.gm = 'human';
  if (!Object.hasOwn(LENGTHS, out.length)) out.length = 'medium';
  return out;
}
function saveGm(campaignId, patch) {
  const next = { ...gmState(campaignId), ...patch };
  setState(GM(campaignId), JSON.stringify(next));
  return next;
}
function dropGm(campaignId) { touched(); realDb.prepare('DELETE FROM bot_state WHERE key = ?').run(GM(campaignId)); }
/** A server's Questboard settings are the module's settings (src/schema.js). */
function settings(guildId) {
  return cleanSettings({ ...DEFAULTS, ...(getSettings(String(guildId)).questboard || {}) });
}
const snow = (v) => (/^\d{17,20}$/.test(String(v || '')) ? String(v) : null);
const clampTimer = (n) => Math.min(TIMER_MAX, Math.max(TIMER_MIN, Math.round(Number(n)) || DEFAULTS.timer));
function cleanSettings(s) {
  return { forum: snow(s.forum), forumTag: String(s.forumTag ?? '').trim().slice(0, 20), hostRole: snow(s.hostRole), content: Object.hasOwn(R.CONTENT, s.content) ? s.content : DEFAULTS.content, timer: clampTimer(s.timer) };
}
function saveSettings(guildId, patch) {
  const next = cleanSettings({ ...settings(guildId), ...patch });
  setModuleSettings(String(guildId), 'questboard', next);
  return next;
}

/** "45 min", "1 hour", "1 day". */
function timerText(min) {
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`;
  if (min % 60 === 0) return `${min / 60} hour${min === 60 ? '' : 's'}`;
  return min > 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
}
/** Minutes from "30", "30m", "2h", "1d", "1h30m"; null when it isn't a time between 5 minutes and 24 hours. */
function parseTimer(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, '');
  if (!t) return null;
  let min = 0;
  if (/^\d+$/.test(t)) min = Number(t);
  else if (/^(\d+d)?(\d+h)?(\d+m(in)?)?$/.test(t)) {
    const g = (re) => Number((re.exec(t) || [0, 0])[1]);
    min = g(/(\d+)d/) * 1440 + g(/(\d+)h/) * 60 + g(/(\d+)m/);
  } else return null;
  return min >= TIMER_MIN && min <= TIMER_MAX ? min : null;
}

// ---------------------------------------------------------------- rows
const J = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
function campaignOf(row) {
  if (!row) return null;
  return { ...row, facts: J(row.facts, []), combat: J(row.combat, null), ask: J(row.ask, null) };
}
function characterOf(row) {
  if (!row) return null;
  const data = J(row.data, {});
  // `restart` is a start-over request ({ state: 'asked' | 'ok', at }: src/questchange.js); there only while one is open
  return { ...row, data: { base: data.base || [...R.CLASSES[row.class].array], slots: data.slots || [0, 0, 0], uses: data.uses || {}, effects: data.effects || [], potions: data.potions ?? 0, pack: data.pack || [], gold: data.gold ?? 0, ...(data.restart && typeof data.restart === 'object' ? { restart: data.restart } : {}) } };
}
const getCampaign = (id) => (tables() ? campaignOf(db.prepare('SELECT * FROM quest_campaigns WHERE id = ?').get(id)) : null);
/** The one campaign of a server that has not ended (lobby, running or paused). */
const activeCampaign = (guildId) => (tables() ? campaignOf(db.prepare("SELECT * FROM quest_campaigns WHERE guild_id = ? AND state != 'ended' ORDER BY id DESC").get(String(guildId))) : null);
const byThread = (threadId) => (tables() ? campaignOf(db.prepare('SELECT * FROM quest_campaigns WHERE thread_id = ? ORDER BY id DESC').get(String(threadId))) : null);
const lastCampaigns = (guildId, n = 5) => (tables() ? db.prepare('SELECT * FROM quest_campaigns WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(String(guildId), n).map(campaignOf) : []);

function patchCampaign(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return getCampaign(id);
  const val = (k) => (['facts', 'combat', 'ask'].includes(k) && patch[k] !== null && typeof patch[k] !== 'string' ? JSON.stringify(patch[k]) : patch[k]);
  db.prepare(`UPDATE quest_campaigns SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(val), id);
  return getCampaign(id);
}
function saveCharacter(ch) {
  db.prepare('UPDATE quest_characters SET name = ?, backstory = ?, level = ?, hp = ?, missed = ?, away = ?, state = ?, data = ? WHERE id = ?')
    .run(ch.name, ch.backstory, ch.level, ch.hp, ch.missed, ch.away, ch.state, JSON.stringify(ch.data), ch.id);
  return ch;
}
/** A campaign's characters: 'active' ones by default; all: also those who left or died. */
function characters(campaignId, { all = false } = {}) {
  if (!tables()) return [];
  const rows = db.prepare(`SELECT * FROM quest_characters WHERE campaign_id = ? ${all ? '' : "AND state = 'active'"} ORDER BY id`).all(campaignId);
  return rows.map(characterOf);
}
const characterFor = (campaignId, userId) => (tables() ? characterOf(db.prepare('SELECT * FROM quest_characters WHERE campaign_id = ? AND user_id = ?').get(campaignId, String(userId))) : null);
const characterById = (id) => (tables() ? characterOf(db.prepare('SELECT * FROM quest_characters WHERE id = ?').get(id)) : null);

function logLine(campaignId, round, kind, text) {
  const info = db.prepare('INSERT INTO quest_log (campaign_id, round, kind, text, at) VALUES (?, ?, ?, ?, ?)').run(campaignId, round, kind, String(text).slice(0, 3900), Date.now());
  db.prepare('DELETE FROM quest_log WHERE campaign_id = ? AND id <= (SELECT id FROM quest_log WHERE campaign_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)').run(campaignId, campaignId, LOG_KEEP);
  return Number(info.lastInsertRowid);
}
/** One line of the log is taken away again (the AI game master's reply, at a redo). */
function dropLog(campaignId, id) { if (id) db.prepare('DELETE FROM quest_log WHERE campaign_id = ? AND id = ?').run(campaignId, id); }
/** What was typed for rounds after this one is thrown away (a redo that changes what kind of round comes next). */
function dropActionsAfter(campaignId, round) { db.prepare('DELETE FROM quest_actions WHERE campaign_id = ? AND round > ?').run(campaignId, round); }
const recentLog = (campaignId, n = 10) => (tables() ? db.prepare('SELECT * FROM quest_log WHERE campaign_id = ? ORDER BY id DESC LIMIT ?').all(campaignId, n).reverse() : []);

// ---------------------------------------------------------------- characters
const effectKeys = (ch) => ch.data.effects.map((e) => e.key);
const hasEffect = (who, key) => (who.data ? who.data.effects : who.effects).some((e) => e.key === key);
function addEffect(who, effect) {
  const list = who.data ? who.data.effects : who.effects;
  const at = list.findIndex((e) => e.key === effect.key);
  if (at >= 0) list.splice(at, 1);
  list.push(effect);
}
function dropEffect(who, key) {
  const list = who.data ? who.data.effects : who.effects;
  const at = list.findIndex((e) => e.key === key);
  if (at < 0) return false;
  list.splice(at, 1);
  return true;
}

/** Everything the sheet shows, worked out from the row: scores, modifiers, Hit Points, Armor Class, attacks, spells… */
function sheet(ch) {
  const cls = ch.class;
  const c = R.CLASSES[cls];
  const scores = R.scoresAt(cls, ch.data.base, ch.level);
  const fx = effectKeys(ch);
  const max = R.maxHp(cls, scores, ch.level) + (fx.includes('aid') ? 5 : 0);
  const slotsMax = R.slotsAt(cls, ch.level);
  const uses = {};
  for (const key of R.LIMITED) {
    const n = R.featureUses(cls, scores, ch.level, key);
    if (n) uses[key] = { max: n, left: Math.max(0, n - (ch.data.uses[key] || 0)) };
  }
  return {
    cls, className: c.name, color: c.color, species: ch.species, level: ch.level, scores,
    mods: Object.fromEntries(R.ABILITIES.map((a) => [a, R.mod(scores[a])])),
    pb: R.proficiency(ch.level), hp: Math.min(ch.hp, max), maxHp: max, ac: R.armorClass(cls, scores, fx), down: ch.hp <= 0,
    saves: Object.fromEntries(R.ABILITIES.map((a) => [a, R.saveBonus(cls, scores, ch.level, a)])),
    skills: Object.fromEntries(Object.keys(R.SKILLS).map((s) => [s, R.skillBonus(cls, scores, ch.level, s, fx)])),
    skillSets: R.skillSets(cls, ch.level),
    attacks: c.weapons.map((w) => R.weaponAttack(cls, scores, ch.level, w.key)), attacksPerAction: R.attacksPerAction(cls, ch.level),
    casting: R.casting(cls, scores, ch.level), spells: R.spellsKnown(cls, ch.level),
    slots: slotsMax.map((n, k) => ({ level: k + 1, max: n, left: Math.max(0, n - (ch.data.slots[k] || 0)) })).filter((s) => s.max),
    features: R.features(cls, ch.level), uses, effects: ch.data.effects, potions: ch.data.potions, pack: ch.data.pack, gold: ch.data.gold,
  };
}

/**
 * A new character for a campaign (or the same member's old one put back when they rejoin).
 * input: { name, cls, species, scores: [six numbers in the order str, dex, con, int, wis, cha], backstory }
 * Returns { character } or { error }.
 */
function createCharacter(campaign, userId, input) {
  const cls = input.cls;
  if (!Object.hasOwn(R.CLASSES, cls)) return { error: 'Pick one of the six classes.' };
  if (!R.SPECIES.includes(input.species)) return { error: 'Pick a species from the list.' };
  if (!R.isStandardArray(input.scores)) return { error: `The ability scores must be the numbers ${R.STANDARD_ARRAY.join(', ')}, each used once, in the order Strength, Dexterity, Constitution, Intelligence, Wisdom, Charisma.` };
  const name = String(input.name || '').trim().slice(0, LIMITS.name);
  if (name.length < 2) return { error: 'The name needs at least 2 characters.' };
  const old = characterFor(campaign.id, userId);
  const active = characters(campaign.id).filter((c) => c.user_id !== String(userId));
  if (active.length >= R.MAX_PLAYERS) return { error: `This campaign is full (${R.MAX_PLAYERS} players).` };
  if (active.some((c) => c.name.toLowerCase() === name.toLowerCase())) return { error: 'Another character in this campaign already has that name.' };
  const level = campaign.level;
  const scores = R.scoresAt(cls, input.scores.map(Number), level);
  const data = { base: input.scores.map(Number), slots: [0, 0, 0], uses: {}, effects: [], potions: R.STARTING_POTIONS, pack: [...R.CLASSES[cls].gear], gold: R.CLASSES[cls].gold };
  const hp = R.maxHp(cls, scores, level);
  const backstory = String(input.backstory || '').trim().slice(0, LIMITS.backstory);
  if (old) {
    db.prepare("UPDATE quest_characters SET name = ?, class = ?, species = ?, backstory = ?, level = ?, hp = ?, missed = 0, away = 0, state = 'active', data = ? WHERE id = ?")
      .run(name, cls, input.species, backstory, level, hp, JSON.stringify(data), old.id);
    return { character: characterById(old.id), remade: true };
  }
  const info = db.prepare('INSERT INTO quest_characters (campaign_id, guild_id, user_id, name, class, species, backstory, level, hp, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(campaign.id, campaign.guild_id, String(userId), name, cls, input.species, backstory, level, hp, JSON.stringify(data), Date.now());
  return { character: characterById(info.lastInsertRowid) };
}

/**
 * A character changed in place (src/questchange.js). Small changes: the name, the species and the backstory; the
 * numbers stay. Returns { character } or { error }.
 */
function retouchCharacter(ch, input) {
  if (!R.SPECIES.includes(input.species)) return { error: 'Pick a species from the list.' };
  const name = String(input.name || '').trim().slice(0, LIMITS.name);
  if (name.length < 2) return { error: 'The name needs at least 2 characters.' };
  const others = characters(ch.campaign_id).filter((x) => x.id !== ch.id);
  if (others.some((x) => x.name.toLowerCase() === name.toLowerCase())) return { error: 'Another character in this campaign already has that name.' };
  db.prepare('UPDATE quest_characters SET name = ?, species = ?, backstory = ? WHERE id = ?').run(name, input.species, String(input.backstory || '').trim().slice(0, LIMITS.backstory), ch.id);
  return { character: characterById(ch.id) };
}
/**
 * Start over: a new class and scores (and name, species, backstory) in the old character's place, with the new class's
 * Hit Points, gear, spells, potions and gold. The level is the party's while the campaign has not ended (a level
 * belongs to the party), else the character's own. A start-over request on the character is used up; the member's
 * action of an open round is taken back (it was the old character's). Who may, and when, is the caller's to check
 * (src/questchange.js startOverRule()). input: as createCharacter(). Returns { character } or { error }.
 */
function remakeCharacter(ch, campaign, input) {
  const cls = input.cls;
  if (!Object.hasOwn(R.CLASSES, cls)) return { error: 'Pick one of the six classes.' };
  if (!R.SPECIES.includes(input.species)) return { error: 'Pick a species from the list.' };
  if (!R.isStandardArray(input.scores)) return { error: `The ability scores must be the numbers ${R.STANDARD_ARRAY.join(', ')}, each used once, in the order Strength, Dexterity, Constitution, Intelligence, Wisdom, Charisma.` };
  const name = String(input.name || '').trim().slice(0, LIMITS.name);
  if (name.length < 2) return { error: 'The name needs at least 2 characters.' };
  const others = characters(ch.campaign_id).filter((x) => x.id !== ch.id);
  if (others.some((x) => x.name.toLowerCase() === name.toLowerCase())) return { error: 'Another character in this campaign already has that name.' };
  const running = campaign && campaign.state !== 'ended';
  const level = running ? campaign.level : ch.level;
  const scores = R.scoresAt(cls, input.scores.map(Number), level);
  const data = { base: input.scores.map(Number), slots: [0, 0, 0], uses: {}, effects: [], potions: R.STARTING_POTIONS, pack: [...R.CLASSES[cls].gear], gold: R.CLASSES[cls].gold };
  db.prepare('UPDATE quest_characters SET name = ?, class = ?, species = ?, backstory = ?, level = ?, hp = ?, missed = 0, data = ? WHERE id = ?')
    .run(name, cls, input.species, String(input.backstory || '').trim().slice(0, LIMITS.backstory), level, R.maxHp(cls, scores, level), JSON.stringify(data), ch.id);
  if (running) db.prepare('DELETE FROM quest_actions WHERE campaign_id = ? AND round = ? AND user_id = ?').run(campaign.id, campaign.round, String(ch.user_id));
  return { character: characterById(ch.id) };
}

/** "Aria (Elf Wizard 3)". */
const title = (ch) => `${ch.name} (${ch.species} ${R.CLASSES[ch.class].name} ${ch.level})`;

function hurt(ch, amount) {
  const before = ch.hp;
  ch.hp = Math.max(0, ch.hp - Math.max(0, Math.floor(amount)));
  return { lost: before - ch.hp, down: before > 0 && ch.hp === 0 };
}
function heal(ch, amount) {
  const max = sheet(ch).maxHp;
  const before = Math.min(ch.hp, max);
  ch.hp = Math.min(max, before + Math.max(0, Math.floor(amount)));
  return { gained: ch.hp - before, up: before === 0 && ch.hp > 0 };
}

// ---------------------------------------------------------------- campaigns
/** Returns { campaign } or { error }. One campaign per server that has not ended. */
function createCampaign({ guildId, hostId, title: name, content, timer }) {
  ensure();
  if (activeCampaign(guildId)) return { error: 'This server already has a campaign. It has to end before a new one can start.' };
  const s = settings(guildId);
  const info = db.prepare('INSERT INTO quest_campaigns (guild_id, title, host_id, content, timer_min, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(String(guildId), String(name).trim().slice(0, LIMITS.title), String(hostId), Object.hasOwn(R.CONTENT, content) ? content : s.content, clampTimer(timer || s.timer), Date.now());
  // The AI is the game master when the owner's AI box is set up (the host can switch); else a member is.
  // And only in a server where the owner allows the AI game master.
  saveGm(info.lastInsertRowid, { gm: require('./questai').ready(guildId) ? 'ai' : 'human' });
  return { campaign: getCampaign(info.lastInsertRowid) };
}
/** A campaign whose thread could not be made is taken away again, as if it never started. */
function dropCampaign(id) {
  for (const t of ['quest_characters', 'quest_actions', 'quest_log']) db.prepare(`DELETE FROM ${t} WHERE campaign_id = ?`).run(id);
  db.prepare('DELETE FROM quest_campaigns WHERE id = ?').run(id);
  dropGm(id);
}

function leave(campaign, userId) {
  const ch = characterFor(campaign.id, userId);
  if (!ch || ch.state !== 'active') return null;
  ch.state = 'left';
  saveCharacter(ch);
  db.prepare('DELETE FROM quest_actions WHERE campaign_id = ? AND round = ? AND user_id = ?').run(campaign.id, campaign.round, String(userId));
  dropFromFight(campaign.id, ch.id);
  return ch;
}
function dropFromFight(campaignId, charId) {
  const c = getCampaign(campaignId);
  if (!c?.combat) return;
  c.combat.order = c.combat.order.filter((o) => !(o.kind === 'pc' && o.id === charId));
  for (const e of c.combat.enemies) if (e.target === charId) e.target = null;
  patchCampaign(campaignId, { combat: c.combat });
}

// ---------------------------------------------------------------- memory: the summary and the key facts
const FACT_KINDS = ['person', 'place', 'quest', 'item'];
/** Key facts from lines like "person: Marla - the innkeeper of Brindle". A line without a kind is a "quest" note. */
function parseFacts(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim().slice(0, LIMITS.fact + 20);
    if (!line) continue;
    const m = /^(person|people|place|quest|item)s?\s*[:：]\s*(.+)$/i.exec(line);
    const kind = m ? (m[1].toLowerCase().startsWith('pe') ? 'person' : m[1].toLowerCase()) : 'quest';
    out.push({ kind, text: (m ? m[2] : line).trim().slice(0, LIMITS.fact) });
    if (out.length >= LIMITS.facts) break;
  }
  return out;
}
const factsText = (facts) => facts.map((f) => `${f.kind}: ${f.text}`).join('\n');

// ---------------------------------------------------------------- rounds
const actionsOf = (campaignId, round) => {
  const out = new Map();
  for (const row of db.prepare('SELECT * FROM quest_actions WHERE campaign_id = ? AND round = ?').all(campaignId, round)) out.set(row.user_id, J(row.data, {}));
  return out;
};
function saveAction(campaign, userId, data) {
  db.prepare('INSERT INTO quest_actions (campaign_id, round, user_id, data, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (campaign_id, round, user_id) DO UPDATE SET data = excluded.data, at = excluded.at')
    .run(campaign.id, campaign.round, String(userId), JSON.stringify(data), Date.now());
}
/** A player has acted when their main action is chosen (a bonus action alone doesn't end their turn) or they said "done". */
const acted = (action) => Boolean(action && (action.main || action.done));

/** Who the round still waits for: active characters that are not away, not down in a fight, and have not acted. */
function waitingFor(campaign) {
  const acts = actionsOf(campaign.id, campaign.round);
  return characters(campaign.id).filter((ch) => !ch.away && !(campaign.mode === 'combat' && ch.hp <= 0) && !acted(acts.get(ch.user_id)));
}

/** Opens the next round. Returns the campaign. */
function openRound(campaign, now = Date.now()) {
  db.prepare('DELETE FROM quest_actions WHERE campaign_id = ? AND round <= ?').run(campaign.id, campaign.round); // what was typed for a round goes when the next one opens (its result is in quest_log)
  return patchCampaign(campaign.id, { round: campaign.round + 1, round_state: 'open', round_ends_at: now + campaign.timer_min * 60e3, round_left: null, round_msg: null, ask: null });
}

/**
 * A player's action for the open round. slot: 'main' | 'bonus'. act: see perform(). Returns { error } or { action }.
 * A character that was away is back the moment its player acts.
 */
function setAction(campaign, ch, slot, act) {
  if (campaign.state !== 'running' || campaign.round_state !== 'open') return { error: 'There is no open round right now.' };
  if (ch.state !== 'active') return { error: 'Your character is not in this campaign any more.' };
  const acts = actionsOf(campaign.id, campaign.round);
  const cur = acts.get(ch.user_id) || {};
  if (slot === 'done') cur.done = true;
  else {
    const problem = checkAction(campaign, ch, slot, act, cur);
    if (problem) return { error: problem };
    cur[slot] = act;
  }
  saveAction(campaign, ch.user_id, cur);
  if (ch.away || ch.missed) { ch.away = 0; ch.missed = 0; saveCharacter(ch); }
  return { action: cur };
}

/** Does this action spend a spell slot? (Cantrips, rituals and free casts don't.) */
function spendsSlot(ch, act) {
  if (!act || act.k !== 'spell') return false;
  const sp = R.SPELLS[act.spell];
  if (!sp || sp.level === 0) return false;
  if (sp.ritual && R.hasFeature(ch.class, ch.level, 'ritual_adept')) return false;
  if (sp.free && sheet(ch).uses[sp.free]?.left > 0) return false;
  return true;
}
/** The lowest spell slot that can cast a spell of this level, or 0. */
function slotFor(ch, level) {
  const s = sheet(ch).slots;
  for (const slot of s) if (slot.level >= level && slot.left > 0) return slot.level;
  return 0;
}
const FEATURE_TIME = { second_wind: 'bonus', action_surge: 'bonus', steady_aim: 'bonus', bardic_inspiration: 'bonus', divine_spark: 'main', turn_undead: 'main', preserve_life: 'main' };
const FEATURE_POOL = { second_wind: 'second_wind', action_surge: 'action_surge', bardic_inspiration: 'bardic_inspiration', divine_spark: 'channel_divinity', turn_undead: 'channel_divinity', preserve_life: 'channel_divinity' };
const FEATURE_NAMES = { second_wind: 'Second Wind', action_surge: 'Action Surge', steady_aim: 'Steady Aim', bardic_inspiration: 'Bardic Inspiration', divine_spark: 'Divine Spark', turn_undead: 'Turn Undead', preserve_life: 'Preserve Life' };

/** What stops this action, in words for the player; null when it can be done. cur: what they already chose this round. */
function checkAction(campaign, ch, slot, act, cur = {}) {
  const fight = campaign.mode === 'combat' && campaign.combat;
  const s = sheet(ch);
  if (!act || typeof act !== 'object') return 'Pick an action.';
  if (ch.hp <= 0 && fight) return `${ch.name} is down and can’t act until healed.`;
  const enemy = (id) => fight && campaign.combat.enemies.find((e) => e.id === id && e.hp > 0);
  const ally = (id) => characters(campaign.id).find((c) => c.id === id);
  if (act.k === 'other') {
    if (slot !== 'main') return 'Say what you do as your main action.';
    return String(act.text || '').trim() ? null : 'Say what your character does.';
  }
  if (act.k === 'attack') {
    if (slot !== 'main') return 'An attack is your main action.';
    if (!fight) return 'There is nobody to attack: no fight is going on.';
    if (!s.attacks.some((w) => w.key === act.weapon)) return 'Pick one of your weapons.';
    return enemy(act.target) ? null : 'Pick an enemy that is still standing.';
  }
  if (act.k === 'spell') {
    const sp = R.SPELLS[act.spell];
    if (!sp || !s.spells.includes(act.spell)) return 'Your character doesn’t know that spell.';
    if ((sp.time === 'bonus') !== (slot === 'bonus')) return sp.time === 'bonus' ? `${sp.name} is a bonus action.` : `${sp.name} takes your main action.`;
    if (spendsSlot(ch, act)) {
      if (!slotFor(ch, sp.level)) return `No spell slot left for ${sp.name}.`;
      const other = slot === 'main' ? cur.bonus : cur.main;
      if (spendsSlot(ch, other)) return 'Only one spell that uses a spell slot per round (the other one can be a cantrip).';
    }
    const offensive = ['attack', 'save', 'auto', 'debuff', 'mark'].includes(sp.kind);
    if (offensive) {
      if (!fight) return `${sp.name} needs an enemy: no fight is going on.`;
      const t = enemy(act.target);
      if (!t) return 'Pick an enemy that is still standing.';
      if (sp.only && t.type !== sp.only) return `${sp.name} only works on a ${sp.only.toLowerCase()}; ${t.name} is a ${String(t.type || 'creature').toLowerCase()}.`;
    }
    if (sp.kind === 'rider' && !(fight && (cur.main?.k === 'attack' || slot === 'bonus'))) return `${sp.name} goes with a weapon attack in a fight.`;
    if (['heal', 'buff', 'cleanse'].includes(sp.kind) && !sp.self && sp.max === 1 && act.target && !ally(act.target)) return 'Pick someone in the party.';
    return null;
  }
  if (act.k === 'feature') {
    const time = FEATURE_TIME[act.feature];
    if (!time || !R.hasFeature(ch.class, ch.level, act.feature)) return 'Your character doesn’t have that feature.';
    if ((time === 'bonus') !== (slot === 'bonus')) return time === 'bonus' ? `${FEATURE_NAMES[act.feature]} is a bonus action.` : `${FEATURE_NAMES[act.feature]} takes your main action.`;
    const pool = FEATURE_POOL[act.feature];
    if (pool && !(s.uses[pool]?.left > 0)) return `${FEATURE_NAMES[act.feature]} has no uses left until you rest.`;
    if (['action_surge', 'steady_aim', 'turn_undead'].includes(act.feature) && !fight) return `${FEATURE_NAMES[act.feature]} is for a fight.`;
    if (act.feature === 'bardic_inspiration' && (!ally(act.target) || act.target === ch.id)) return 'Pick an ally to inspire (not yourself).';
    if (act.feature === 'divine_spark' && !(ally(act.target) || enemy(act.target))) return 'Pick someone in the party, or an enemy that is still standing.';
    return null;
  }
  if (act.k === 'item') {
    if (act.item !== 'potion') return 'Only a Potion of Healing has rules; describe anything else you use as your action.';
    if (slot !== 'bonus') return 'Drinking a potion is a bonus action.';
    if (s.potions < 1) return 'You have no Potion of Healing.';
    return act.target && !ally(act.target) ? 'Pick someone in the party.' : null;
  }
  return 'Pick an action.';
}

// ---------------------------------------------------------------- the executor: one action, with its rolls
/**
 * The state one resolution works on. chars: every active character (changed in place and saved at the end);
 * enemies: the fight's enemies (changed in place); lines: what happened, in words; r: the die source.
 */
function context(campaign, { r = D.rnd } = {}) {
  const chars = characters(campaign.id);
  return {
    campaign, chars, enemies: campaign.combat ? campaign.combat.enemies : [], r, lines: [],
    once: { sneak: new Set(), colossus: new Set(), dodge: new Set() }, aim: new Set(), surge: new Set(), rider: new Map(),
    char: (id) => chars.find((c) => c.id === id), enemy: (id) => (campaign.combat ? campaign.combat.enemies.find((e) => e.id === id) : null),
  };
}
const standingEnemies = (ctx) => ctx.enemies.filter((e) => e.hp > 0);
const standingChars = (ctx) => ctx.chars.filter((c) => c.hp > 0);

/** An enemy's saving throw bonus (typed enemies have one number for every save). */
const enemySave = (e, ability) => (e.saves && typeof e.saves === 'object' ? (e.saves[ability] ?? 0) : Number(e.save || 0));

function damageEnemy(ctx, e, amount, lines) {
  const n = Math.max(0, Math.floor(amount));
  e.hp = Math.max(0, e.hp - n);
  if (n > 0) for (const key of ['asleep', 'charmed', 'turned']) dropEffect(e, key); // these end when it is damaged
  if (e.hp === 0) { e.effects = []; lines.push(`☠️ **${e.name}** is down.`); }
}

/** Advantage and Disadvantage of an attack by `who` on `target` (either can be a character or an enemy). */
function attackMode(ctx, who, target, { aimed = false } = {}) {
  const adv = aimed || ['outlined', 'lit', 'restrained', 'paralyzed', 'asleep'].some((k) => hasEffect(target, k));
  const dis = hasEffect(target, 'defending') || ['poisoned', 'frightened', 'restrained', 'prone', 'mocked'].some((k) => hasEffect(who, k));
  return D.mix(adv, dis);
}
/** The one-use marks an attack uses up: "lit" on the target, "mocked" on the attacker. */
function spendMarks(who, target) { dropEffect(target, 'lit'); dropEffect(who, 'mocked'); }

/** Blessed (+1d4) and, on a failure, a waiting Bardic Inspiration die. Returns { total, notes }. */
function boosts(ctx, ch, total, need, { bless = true } = {}) {
  const notes = [];
  let t = total;
  if (bless && hasEffect(ch, 'blessed')) { const b = ctx.r(4); t += b; notes.push(`Bless +${b}`); }
  const insp = ch.data.effects.find((e) => e.key === 'inspired');
  if (insp && need !== null && t < need) {
    const b = ctx.r(insp.die || 6);
    t += b;
    notes.push(`Bardic Inspiration +${b}`);
    dropEffect(ch, 'inspired');
  }
  return { total: t, notes };
}

/** One weapon attack of a character against an enemy. Returns true when it hit. */
function weaponHit(ctx, ch, weaponKey, target) {
  const s = sheet(ch);
  const w = s.attacks.find((x) => x.key === weaponKey) || s.attacks[0];
  const mode = attackMode(ctx, ch, target, { aimed: ctx.aim.has(ch.id) });
  ctx.aim.delete(ch.id); // Steady Aim: the next attack only
  const t = D.d20({ bonus: w.bonus, mode, r: ctx.r });
  spendMarks(ch, target);
  const critOn = R.hasFeature(ch.class, ch.level, 'improved_critical') ? 19 : 20;
  const crit = t.die >= critOn;
  const b = t.natural1 ? { total: t.total, notes: [] } : boosts(ctx, ch, t.total, crit ? null : target.ac);
  const hit = !t.natural1 && (crit || b.total >= target.ac);
  const rollText = `${D.showD20(t)}${b.notes.length ? ` ${b.notes.join(', ')} = **${b.total}**` : ''} vs AC ${target.ac}`;
  if (!hit) { ctx.lines.push(`🗡️ **${ch.name}** attacks **${target.name}** with the ${w.name}: ${rollText}. ${t.natural1 ? 'A natural 1: a miss.' : 'A miss.'}`); return false; }
  const parts = [];
  const dmg = D.roll(w.dice, { crit, r: ctx.r });
  let total = dmg.total + w.mod;
  parts.push(`${w.dice}${w.mod ? ` ${R.signed(w.mod)}` : ''}`);
  const others = standingChars(ctx).some((c) => c.id !== ch.id);
  if (R.hasFeature(ch.class, ch.level, 'sneak_attack') && !ctx.once.sneak.has(ch.id) && mode !== 'dis' && (mode === 'adv' || others) && w.finesse) {
    const n = R.sneakDice(ch.level);
    total += D.roll(`${n}d6`, { crit, r: ctx.r }).total;
    parts.push(`Sneak Attack ${n}d6`);
    ctx.once.sneak.add(ch.id);
  }
  const mark = target.effects.find((e) => e.key === 'marked' && e.by === ch.id);
  if (mark) { total += D.roll('1d6', { crit, r: ctx.r }).total; parts.push('Hunter’s Mark 1d6'); }
  if (R.hasFeature(ch.class, ch.level, 'colossus_slayer') && !ctx.once.colossus.has(ch.id) && target.hp < target.max) {
    total += D.roll('1d8', { crit, r: ctx.r }).total;
    parts.push('Colossus Slayer 1d8');
    ctx.once.colossus.add(ch.id);
  }
  total = Math.max(0, total);
  ctx.lines.push(`🗡️ **${ch.name}** attacks **${target.name}** with the ${w.name}: ${rollText}. ${crit ? '**Critical hit!** ' : 'A hit: '}**${total}** damage (${parts.join(' + ')}${crit ? ', dice doubled' : ''}).`);
  damageEnemy(ctx, target, total, ctx.lines);
  // Ensnaring Strike rides on the first hit of the round
  const rider = ctx.rider.get(ch.id);
  if (rider && target.hp > 0) {
    ctx.rider.delete(ch.id);
    const save = D.d20({ bonus: enemySave(target, 'str'), r: ctx.r });
    if (save.total >= rider.dc) ctx.lines.push(`🌿 Ensnaring Strike: **${target.name}** saves (${D.showD20(save)} vs DC ${rider.dc}).`);
    else { addEffect(target, { key: 'restrained', rounds: 2, thorns: true }); ctx.lines.push(`🌿 Ensnaring Strike: **${target.name}** fails (${D.showD20(save)} vs DC ${rider.dc}) and is restrained by vines.`); }
  }
  return true;
}

/** The next enemy to take what was meant for one that already fell. */
const fallback = (ctx, wanted) => (wanted && wanted.hp > 0 ? wanted : standingEnemies(ctx)[0] || null);

function spendSlotFor(ch, sp) {
  if (sp.level === 0) return '';
  if (sp.ritual && R.hasFeature(ch.class, ch.level, 'ritual_adept')) return ' (as a ritual, no spell slot)';
  if (sp.free && sheet(ch).uses[sp.free]?.left > 0) { ch.data.uses[sp.free] = (ch.data.uses[sp.free] || 0) + 1; return ' (Favored Enemy, no spell slot)'; }
  const lvl = slotFor(ch, sp.level);
  if (!lvl) return null;
  ch.data.slots[lvl - 1] = (ch.data.slots[lvl - 1] || 0) + 1;
  return ` (a level ${lvl} spell slot)`;
}

/** The allies a spell or feature reaches: the picked one first, then the most wounded, up to max. */
function allyTargets(ctx, ch, act, max, { standing = false } = {}) {
  const pool = ctx.chars.filter((c) => !standing || c.hp > 0);
  const first = ctx.char(act.target) || ch;
  const rest = pool.filter((c) => c.id !== first.id).sort((a, b) => (a.hp / sheet(a).maxHp) - (b.hp / sheet(b).maxHp));
  return [first, ...rest].slice(0, max);
}
function healLine(ctx, who, target, amount, what) {
  const res = heal(target, amount);
  ctx.lines.push(`💚 ${what}: **${target.name}** regains **${res.gained}** Hit Point${res.gained === 1 ? '' : 's'} (${target.hp}/${sheet(target).maxHp})${res.up ? ' and is back on their feet' : ''}.`);
}

function castSpell(ctx, ch, act) {
  const sp = R.SPELLS[act.spell];
  const s = sheet(ch);
  const cast = s.casting;
  if (!sp || !cast || !s.spells.includes(act.spell)) return;
  const fight = ctx.campaign.mode === 'combat';
  const offensive = ['attack', 'save', 'auto', 'debuff', 'mark'].includes(sp.kind);
  let target = offensive ? fallback(ctx, ctx.enemy(act.target)) : null;
  if (offensive && sp.only && target && target.type !== sp.only) target = standingEnemies(ctx).find((e) => e.type === sp.only) || null;
  if (offensive && !target) { ctx.lines.push(`✨ **${ch.name}** holds back ${sp.name}: no enemy is left standing.`); return; }
  const slotNote = spendSlotFor(ch, sp);
  if (slotNote === null) { ctx.lines.push(`✨ **${ch.name}** tries to cast ${sp.name}, but has no spell slot left.`); return; }
  const head = `✨ **${ch.name}** casts **${sp.name}**${slotNote}`;
  const dice = sp.level === 0 && sp.dice5 && ch.level >= 5 ? sp.dice5 : sp.dice;
  const potent = sp.level === 0 && R.hasFeature(ch.class, ch.level, 'potent_cantrip');

  if (sp.kind === 'attack') {
    for (let k = 0; k < (sp.rays || 1); k += 1) {
      target = fallback(ctx, target);
      if (!target) break;
      const mode = attackMode(ctx, ch, target, { aimed: ctx.aim.has(ch.id) });
      ctx.aim.delete(ch.id);
      const t = D.d20({ bonus: cast.attack, mode, r: ctx.r });
      spendMarks(ch, target);
      const b = t.natural1 ? { total: t.total, notes: [] } : boosts(ctx, ch, t.total, t.natural20 ? null : target.ac);
      const hit = !t.natural1 && (t.natural20 || b.total >= target.ac);
      const rollText = `${D.showD20(t)}${b.notes.length ? ` ${b.notes.join(', ')} = **${b.total}**` : ''} vs AC ${target.ac}`;
      const what = `${k === 0 ? head : `✨ ${sp.name}, ray ${k + 1}`} at **${target.name}**: ${rollText}.`;
      if (hit) {
        const dmg = D.roll(dice, { crit: t.natural20, r: ctx.r });
        ctx.lines.push(`${what} ${t.natural20 ? '**Critical hit!** ' : 'A hit: '}**${dmg.total}** ${sp.type} damage (${dice}${t.natural20 ? ', dice doubled' : ''}).`);
        damageEnemy(ctx, target, dmg.total, ctx.lines);
        if (sp.mark && target.hp > 0) addEffect(target, { key: sp.mark });
      } else if (potent) {
        const half = Math.floor(D.roll(dice, { r: ctx.r }).total / 2);
        ctx.lines.push(`${what} A miss, but Potent Cantrip still deals **${half}** ${sp.type} damage.`);
        damageEnemy(ctx, target, half, ctx.lines);
      } else ctx.lines.push(`${what} A miss.`);
    }
    return;
  }
  if (sp.kind === 'auto') {
    const hits = [];
    for (let k = 0; k < sp.darts; k += 1) {
      target = fallback(ctx, target);
      if (!target) break;
      const dmg = D.roll(sp.dice, { r: ctx.r });
      hits.push(`**${dmg.total}** to ${target.name}`);
      const sub = [];
      damageEnemy(ctx, target, dmg.total, sub);
      hits.push(...sub.map((x) => x.replace(/^☠️ /, '')));
    }
    ctx.lines.push(`${head}: ${hits.join(', ')} (${sp.darts} darts of ${sp.dice} ${sp.type}, no roll to hit).`);
    return;
  }
  if (sp.kind === 'save' || sp.kind === 'debuff') {
    const pool = standingEnemies(ctx).filter((e) => !sp.only || e.type === sp.only);
    const targets = [target, ...pool.filter((e) => e.id !== target.id)].slice(0, sp.max || 1);
    const dmg = sp.kind === 'save' ? D.roll(dice, { r: ctx.r }) : null;
    ctx.lines.push(`${head}${dmg ? `: ${dice} = **${dmg.total}** ${sp.type} damage` : ''} (${R.ABILITY_NAMES[sp.save]} save, DC ${cast.dc}).`);
    for (const e of targets) {
      const save = D.d20({ bonus: enemySave(e, sp.save), r: ctx.r });
      const ok = save.total >= cast.dc;
      if (sp.kind === 'debuff') {
        if (ok) ctx.lines.push(`  • **${e.name}** saves (${D.showD20(save)}).`);
        else {
          addEffect(e, { key: sp.effect, dc: cast.dc, save: sp.save, rounds: sp.effect === 'asleep' ? 2 : null });
          ctx.lines.push(`  • **${e.name}** fails (${D.showD20(save)}): ${R.EFFECTS[sp.effect].name.toLowerCase()}.`);
        }
        continue;
      }
      const amount = ok ? (sp.half || potent ? Math.floor(dmg.total / 2) : 0) : dmg.total;
      ctx.lines.push(`  • **${e.name}** ${ok ? 'saves' : 'fails'} (${D.showD20(save)}): **${amount}** damage${ok && !sp.half && potent && amount ? ' (Potent Cantrip)' : ''}.`);
      const sub = [];
      damageEnemy(ctx, e, amount, sub);
      ctx.lines.push(...sub.map((x) => `  ${x}`));
      if (!ok && sp.mark && e.hp > 0) addEffect(e, { key: sp.mark });
    }
    return;
  }
  if (sp.kind === 'mark') {
    for (const e of ctx.enemies) { const at = e.effects.findIndex((x) => x.key === sp.effect && x.by === ch.id); if (at >= 0) e.effects.splice(at, 1); }
    target.effects.push({ key: sp.effect, by: ch.id });
    ctx.lines.push(`${head} on **${target.name}**: ${ch.name}’s weapon hits deal 1d6 extra damage to it.`);
    return;
  }
  if (sp.kind === 'rider') {
    ctx.rider.set(ch.id, { dc: cast.dc });
    ctx.lines.push(`${head}: the next weapon hit this round may restrain its target.`);
    return;
  }
  if (sp.kind === 'heal') {
    const extra = R.hasFeature(ch.class, ch.level, 'disciple_of_life') ? 2 + sp.level : 0;
    const rolled = D.roll(sp.dice, { r: ctx.r });
    const amount = rolled.total + cast.mod + extra;
    ctx.lines.push(`${head}: ${sp.dice} ${R.signed(cast.mod)}${extra ? ` + ${extra} (Disciple of Life)` : ''} = **${Math.max(0, amount)}**.`);
    const targets = sp.max > 1 ? allyTargets(ctx, ch, act, sp.max).filter((c) => c.hp < sheet(c).maxHp || c.id === (ctx.char(act.target) || ch).id) : [ctx.char(act.target) || ch];
    for (const t of targets) healLine(ctx, ch, t, amount, sp.name);
    return;
  }
  if (sp.kind === 'pool') {
    let left = sp.amount;
    const got = [];
    while (left > 0) {
      const t = ctx.chars.filter((c) => c.hp < sheet(c).maxHp).sort((a, b) => (a.hp / sheet(a).maxHp) - (b.hp / sheet(b).maxHp))[0];
      if (!t) break;
      const give = Math.min(left, sheet(t).maxHp - t.hp, Math.max(1, Math.ceil(sp.amount / 2)));
      heal(t, give);
      left -= give;
      got.push(`**${t.name}** +${give} (${t.hp}/${sheet(t).maxHp})`);
    }
    ctx.lines.push(`${head}: ${got.length ? got.join(', ') : 'nobody is wounded, the berries keep for later (story only)'}.`);
    return;
  }
  if (sp.kind === 'buff') {
    const targets = sp.self ? [ch] : sp.max > 1 ? allyTargets(ctx, ch, act, sp.max) : [ctx.char(act.target) || ch];
    for (const t of targets) {
      const had = hasEffect(t, sp.effect);
      addEffect(t, { key: sp.effect, until: sp.until || (fight ? 'fight' : 'rest') });
      if (sp.effect === 'aid' && !had) t.hp = Math.min(sheet(t).maxHp, t.hp + 5);
    }
    ctx.lines.push(`${head} on ${targets.map((t) => `**${t.name}**`).join(', ')}: ${R.EFFECTS[sp.effect].text}`);
    return;
  }
  if (sp.kind === 'cleanse') {
    const t = ctx.char(act.target) || ch;
    const gone = ['poisoned', 'paralyzed', 'restrained'].filter((k) => dropEffect(t, k));
    ctx.lines.push(`${head} on **${t.name}**: ${gone.length ? `no longer ${gone.join(' or ')}` : 'nothing to end'}.`);
    return;
  }
  ctx.lines.push(`${head}. ${sp.text}`);
}

function useFeature(ctx, ch, act) {
  const key = act.feature;
  const pool = FEATURE_POOL[key];
  const s = sheet(ch);
  if (!R.hasFeature(ch.class, ch.level, key)) return;
  if (pool) {
    if (!(s.uses[pool]?.left > 0)) { ctx.lines.push(`**${ch.name}** has no ${FEATURE_NAMES[key]} left.`); return; }
    ch.data.uses[pool] = (ch.data.uses[pool] || 0) + 1;
  }
  if (key === 'second_wind') { const d = D.roll('1d10', { r: ctx.r }); healLine(ctx, ch, ch, d.total + ch.level, `**${ch.name}** uses Second Wind (1d10 + ${ch.level})`); return; }
  if (key === 'action_surge') { ctx.surge.add(ch.id); ctx.lines.push(`⚡ **${ch.name}** uses Action Surge: the Attack action twice this round.`); return; }
  if (key === 'steady_aim') { ctx.aim.add(ch.id); ctx.lines.push(`🎯 **${ch.name}** takes Steady Aim: Advantage on the next attack.`); return; }
  if (key === 'bardic_inspiration') {
    const t = ctx.char(act.target);
    if (!t) return;
    addEffect(t, { key: 'inspired', die: R.inspirationDie(ch.level), until: 'use' });
    ctx.lines.push(`🎶 **${ch.name}** inspires **${t.name}**: a d${R.inspirationDie(ch.level)} for their next failed attack, check or save.`);
    return;
  }
  if (key === 'divine_spark') {
    const amount = D.roll('1d8', { r: ctx.r }).total + Math.max(0, s.mods.wis);
    const friend = ctx.char(act.target);
    if (friend) { healLine(ctx, ch, friend, amount, `**${ch.name}** channels Divine Spark (1d8 ${R.signed(s.mods.wis)})`); return; }
    const e = fallback(ctx, ctx.enemy(act.target));
    if (!e) { ctx.lines.push(`**${ch.name}** holds back Divine Spark: no enemy is left standing.`); ch.data.uses[pool] -= 1; return; }
    const save = D.d20({ bonus: enemySave(e, 'con'), r: ctx.r });
    const ok = save.total >= s.casting.dc;
    const dealt = ok ? Math.floor(amount / 2) : amount;
    ctx.lines.push(`✨ **${ch.name}** channels Divine Spark at **${e.name}** (1d8 ${R.signed(s.mods.wis)} = ${amount}; Constitution save ${D.showD20(save)} vs DC ${s.casting.dc}): **${dealt}** radiant damage.`);
    damageEnemy(ctx, e, dealt, ctx.lines);
    return;
  }
  if (key === 'turn_undead') {
    const undead = standingEnemies(ctx).filter((e) => e.type === 'Undead');
    if (!undead.length) { ctx.lines.push(`**${ch.name}** raises the holy symbol, but no undead is here (the use is not spent).`); ch.data.uses[pool] -= 1; return; }
    ctx.lines.push(`✨ **${ch.name}** turns the undead (Wisdom save, DC ${s.casting.dc}).`);
    for (const e of undead) {
      const save = D.d20({ bonus: enemySave(e, 'wis'), r: ctx.r });
      if (save.total >= s.casting.dc) { ctx.lines.push(`  • **${e.name}** saves (${D.showD20(save)}).`); continue; }
      let sear = '';
      if (ch.level >= 5) {
        const dmg = D.roll(`${Math.max(1, s.mods.wis)}d8`, { r: ctx.r }).total;
        sear = ` and is seared for **${dmg}** radiant damage`;
        e.hp = Math.max(0, e.hp - dmg);
      }
      if (e.hp > 0) addEffect(e, { key: 'turned' });
      ctx.lines.push(`  • **${e.name}** fails (${D.showD20(save)})${sear}: ${e.hp > 0 ? 'it can’t attack until it is damaged' : 'it is destroyed'}.`);
      if (e.hp === 0) e.effects = [];
    }
    return;
  }
  if (key === 'preserve_life') {
    let left = 5 * ch.level;
    const got = [];
    const wounded = ctx.chars.filter((c) => c.hp <= sheet(c).maxHp / 2).sort((a, b) => a.hp - b.hp);
    for (const t of wounded) {
      const give = Math.min(left, Math.max(0, Math.floor(sheet(t).maxHp / 2) - t.hp));
      if (give <= 0) continue;
      const res = heal(t, give);
      left -= give;
      got.push(`**${t.name}** +${res.gained} (${t.hp}/${sheet(t).maxHp})${res.up ? ', back up' : ''}`);
    }
    if (!got.length) { ch.data.uses[pool] -= 1; ctx.lines.push(`**${ch.name}** would use Preserve Life, but nobody is at half their Hit Points or less (the use is not spent).`); return; }
    ctx.lines.push(`💚 **${ch.name}** channels Preserve Life (${5 * ch.level} Hit Points to share): ${got.join(', ')}.`);
  }
}

function useItem(ctx, ch, act) {
  if (act.item !== 'potion' || ch.data.potions < 1) return;
  ch.data.potions -= 1;
  const t = ctx.char(act.target) || ch;
  const d = D.roll(R.ITEMS.potion.dice, { r: ctx.r });
  healLine(ctx, ch, t, d.total, `🧪 **${ch.name}** ${t.id === ch.id ? 'drinks' : `gives **${t.name}**`} a Potion of Healing (2d4 + 2)`);
}

/** One action of a character (a main or a bonus action), with everything it rolls and changes. */
function perform(ctx, ch, act) {
  if (!act) return;
  if (act.k === 'attack') {
    const rounds = ctx.surge.has(ch.id) ? 2 : 1;
    let target = ctx.enemy(act.target);
    for (let n = 0; n < rounds * R.attacksPerAction(ch.class, ch.level); n += 1) {
      target = fallback(ctx, target);
      if (!target) { if (n === 0) ctx.lines.push(`**${ch.name}** looks for a target, but no enemy is left standing.`); break; }
      weaponHit(ctx, ch, act.weapon, target);
    }
  } else if (act.k === 'spell') castSpell(ctx, ch, act);
  else if (act.k === 'feature') useFeature(ctx, ch, act);
  else if (act.k === 'item') useItem(ctx, ch, act);
  else if (act.k === 'other') ctx.lines.push(`💬 **${ch.name}**: ${String(act.text || '').trim()}`);
}

function commit(ctx) {
  for (const ch of ctx.chars) saveCharacter(ch);
  if (ctx.campaign.combat) patchCampaign(ctx.campaign.id, { combat: ctx.campaign.combat });
}

/**
 * Outside a fight: a healing or helping spell, a feature or a potion, used at once (not as the round's action).
 * Returns { lines } or { error }.
 */
function useNow(campaign, ch, act, { r = D.rnd } = {}) {
  if (campaign.state !== 'running' && campaign.state !== 'lobby' && campaign.state !== 'paused') return { error: 'This campaign has ended.' };
  if (campaign.mode === 'combat') return { error: 'In a fight, use the Act button: spells, features and potions are part of your turn.' };
  const slot = act.k === 'spell' ? (R.SPELLS[act.spell]?.time === 'bonus' ? 'bonus' : 'main') : act.k === 'feature' ? (FEATURE_TIME[act.feature] === 'bonus' ? 'bonus' : 'main') : 'bonus';
  const problem = checkAction(campaign, ch, slot, act, {});
  if (problem) return { error: problem };
  const ctx = context(campaign, { r });
  const me = ctx.char(ch.id);
  if (!me) return { error: 'Your character is not in this campaign.' };
  perform(ctx, me, act);
  commit(ctx);
  return { lines: ctx.lines };
}

// ---------------------------------------------------------------- checks and saves
/**
 * A check for a character. what: { skill } | { ability } | { save }. mode: 'normal' | 'adv' | 'dis'. dc: optional.
 * Returns { total, text, label, success (when a dc was given) }.
 */
function rollCheck(ch, what, { mode = 'normal', dc = null, r = D.rnd } = {}) {
  const s = sheet(ch);
  let bonus;
  let label;
  let adv = mode === 'adv';
  let dis = mode === 'dis';
  const isSave = Boolean(what.save);
  if (what.skill && R.SKILLS[what.skill]) {
    bonus = s.skills[what.skill];
    label = `${R.SKILLS[what.skill].name} check`;
    if (what.skill === 'athletics' && R.hasFeature(ch.class, ch.level, 'remarkable_athlete')) adv = true;
  } else if (isSave && R.ABILITY_NAMES[what.save]) { bonus = s.saves[what.save]; label = `${R.ABILITY_NAMES[what.save]} save`; }
  else if (what.ability && R.ABILITY_NAMES[what.ability]) { bonus = s.mods[what.ability]; label = `${R.ABILITY_NAMES[what.ability]} check`; }
  else return null;
  if (!isSave && (hasEffect(ch, 'poisoned') || hasEffect(ch, 'frightened'))) dis = true;
  const t = D.d20({ bonus, mode: D.mix(adv, dis), r });
  let total = t.total;
  const notes = [];
  if (what.skill && hasEffect(ch, 'guidance')) { const g = r(4); total += g; notes.push(`Guidance +${g}`); dropEffect(ch, 'guidance'); }
  const b = boosts({ r }, ch, total, dc, { bless: isSave });
  total = b.total;
  notes.push(...b.notes);
  saveCharacter(ch);
  const success = dc === null ? null : total >= dc;
  const text = `${D.showD20(t)}${notes.length ? ` ${notes.join(', ')} = **${total}**` : ''}${dc === null ? '' : ` vs DC ${dc}: ${success ? '**success**' : '**failure**'}`}`;
  return { total, text, label, success, d20: t };
}

// ---------------------------------------------------------------- fights
const enemyName = (list, base) => {
  const same = list.filter((e) => e.base === base).length;
  return same ? `${base} ${same + 1}` : base;
};
/** Adds enemies to the fight being set up (or the one going on). spec: { key } of MONSTERS or a typed { name, ac, hp, bonus, dice }. */
function addEnemies(campaign, spec, count = 1) {
  const c = getCampaign(campaign.id);
  const combat = c.combat || { started: false, enemies: [], order: [], n: 0 };
  const n = Math.min(8, Math.max(1, Math.floor(Number(count)) || 1));
  if (combat.enemies.filter((e) => e.hp > 0).length + n > MAX_ENEMIES) return { error: `At most ${MAX_ENEMIES} enemies stand in a fight at once.` };
  let stat;
  if (spec.key) {
    const m = R.MONSTERS[spec.key];
    if (!m) return { error: 'Pick an enemy from the list.' };
    stat = { base: m.name, type: m.type, ac: m.ac, max: m.hp, init: m.init, attack: { ...m.attack }, attacks: m.attacks, saves: { ...m.saves } };
  } else {
    const name = String(spec.name || '').trim().slice(0, 40);
    const dice = D.parse(spec.dice);
    const ac = Math.floor(Number(spec.ac));
    const hp = Math.floor(Number(spec.hp));
    const bonus = Math.floor(Number(String(spec.bonus).replace(/[^\d-]/g, '')));
    if (name.length < 2) return { error: 'The enemy needs a name.' };
    if (!(ac >= 5 && ac <= 25)) return { error: 'Armor Class: a number from 5 to 25.' };
    if (!(hp >= 1 && hp <= 400)) return { error: 'Hit Points: a number from 1 to 400.' };
    if (!(bonus >= -5 && bonus <= 15)) return { error: 'Attack bonus: a number from −5 to 15, like +4.' };
    if (!dice || !dice.terms.length) return { error: 'Damage: dice like 1d6+2.' };
    stat = { base: name, type: 'Creature', ac, max: hp, init: 0, attack: { name: 'Attack', bonus, dice: D.show(dice).replace(/ /g, '') }, attacks: 1, save: 0 };
  }
  // the first of its name gets a number as soon as a second one comes
  const made = [];
  for (let k = 0; k < n; k += 1) {
    combat.n += 1;
    const same = combat.enemies.filter((e) => e.base === stat.base);
    if (same.length === 1 && same[0].name === stat.base) same[0].name = `${stat.base} 1`;
    const e = { id: `e${combat.n}`, ...structuredClone(stat), name: enemyName(combat.enemies, stat.base), hp: stat.max, effects: [], target: null };
    combat.enemies.push(e);
    made.push(e);
  }
  if (combat.started) {
    // newcomers in a running fight act with their kind, or get a place of their own at the end of the order
    for (const e of made) if (!combat.order.some((o) => o.kind === 'enemy' && o.base === e.base)) combat.order.push({ kind: 'enemy', base: e.base, init: 0 });
  }
  patchCampaign(c.id, { combat });
  return { enemies: made, combat };
}
function clearEnemies(campaign) { return patchCampaign(campaign.id, { combat: null }); }

/** Begins the fight: Initiative for every character and one roll per kind of enemy. Returns { campaign, lines } or { error }. */
function beginFight(campaign, { r = D.rnd } = {}) {
  const c = getCampaign(campaign.id);
  if (!c.combat || !c.combat.enemies.some((e) => e.hp > 0)) return { error: 'Add at least one enemy first.' };
  if (c.combat.started) return { error: 'A fight is already going on.' };
  const order = [];
  const lines = [];
  for (const ch of characters(c.id)) {
    const s = sheet(ch);
    const t = D.d20({ bonus: s.mods.dex, mode: R.hasFeature(ch.class, ch.level, 'remarkable_athlete') ? 'adv' : 'normal', r });
    order.push({ kind: 'pc', id: ch.id, init: t.total, dex: s.mods.dex });
    lines.push(`**${ch.name}** ${t.total}`);
  }
  for (const base of [...new Set(c.combat.enemies.map((e) => e.base))]) {
    const e = c.combat.enemies.find((x) => x.base === base);
    const t = D.d20({ bonus: e.init, r });
    order.push({ kind: 'enemy', base, init: t.total, dex: e.init });
    lines.push(`${base} ${t.total}`);
  }
  order.sort((a, b) => b.init - a.init || (a.kind === 'pc' ? -1 : 1) - (b.kind === 'pc' ? -1 : 1) || b.dex - a.dex);
  c.combat.order = order;
  c.combat.started = true;
  const next = patchCampaign(c.id, { combat: c.combat, mode: 'combat' });
  return { campaign: next, lines };
}

/** Ends the fight: the enemies are gone, everyone who was down gets up with 1 Hit Point, fight-long effects end. */
function endFight(campaign) {
  const got = [];
  for (const ch of characters(campaign.id)) {
    if (ch.hp <= 0) { ch.hp = 1; got.push(ch.name); }
    ch.data.effects = ch.data.effects.filter((e) => !['fight', 'round'].includes(e.until));
    saveCharacter(ch);
  }
  return { campaign: patchCampaign(campaign.id, { combat: null, mode: 'explore' }), up: got };
}

/** The game master picks who an enemy goes for this round (a character id), or null for "by itself". */
function setEnemyTarget(campaign, enemyId, charId) {
  const c = getCampaign(campaign.id);
  const e = c?.combat?.enemies.find((x) => x.id === enemyId);
  if (!e) return { error: 'That enemy is not in the fight.' };
  e.target = charId || null;
  patchCampaign(c.id, { combat: c.combat });
  return { enemy: e };
}

function enemyTurn(ctx, e) {
  if (e.hp <= 0) return;
  const thorns = e.effects.find((x) => x.key === 'restrained' && x.thorns);
  if (thorns) {
    const d = D.roll('1d6', { r: ctx.r }).total;
    ctx.lines.push(`🌿 The vines cut **${e.name}** for **${d}** damage.`);
    damageEnemy(ctx, e, d, ctx.lines);
    if (e.hp <= 0) return;
  }
  const stopped = ['paralyzed', 'asleep', 'charmed'].find((k) => hasEffect(e, k));
  if (stopped) ctx.lines.push(`💤 **${e.name}** is ${R.EFFECTS[stopped].name.toLowerCase()} and can’t act.`);
  else if (hasEffect(e, 'turned')) ctx.lines.push(`🙈 **${e.name}** is turned and keeps away.`);
  else {
    let target = ctx.char(e.target);
    for (let k = 0; k < (e.attacks || 1); k += 1) {
      if (!target || target.hp <= 0) {
        const up = standingChars(ctx);
        if (!up.length) break;
        target = up[ctx.r(up.length) - 1];
      }
      const ac = sheet(target).ac;
      const t = D.d20({ bonus: e.attack.bonus, mode: attackMode(ctx, e, target), r: ctx.r });
      spendMarks(e, target);
      const hit = !t.natural1 && (t.natural20 || t.total >= ac);
      const head = `👹 **${e.name}** attacks **${target.name}** (${e.attack.name}): ${D.showD20(t)} vs AC ${ac}.`;
      if (!hit) { ctx.lines.push(`${head} A miss.`); continue; }
      let dmg = D.roll(e.attack.dice, { crit: t.natural20, r: ctx.r }).total;
      let note = '';
      if (R.hasFeature(target.class, target.level, 'uncanny_dodge') && !ctx.once.dodge.has(target.id)) { dmg = Math.floor(dmg / 2); note = ' (halved by Uncanny Dodge)'; ctx.once.dodge.add(target.id); }
      const res = hurt(target, dmg);
      ctx.lines.push(`${head} ${t.natural20 ? '**Critical hit!** ' : 'A hit: '}**${dmg}** damage${note} (${target.hp}/${sheet(target).maxHp}).${res.down ? ` 💥 **${target.name}** is down.` : ''}`);
    }
  }
  // the end of its turn: a new save against being paralyzed; counted effects run out
  for (const fx of [...e.effects]) {
    if (fx.key === 'paralyzed' && fx.dc) {
      const save = D.d20({ bonus: enemySave(e, fx.save || 'wis'), r: ctx.r });
      if (save.total >= fx.dc) { dropEffect(e, 'paralyzed'); ctx.lines.push(`**${e.name}** shakes off the paralysis (${D.showD20(save)} vs DC ${fx.dc}).`); }
    }
    if (fx.rounds) { fx.rounds -= 1; if (fx.rounds <= 0) dropEffect(e, fx.key); }
  }
}

/**
 * The fight's round, rolled in Initiative order: every character's bonus action and action, every enemy's attacks.
 * Returns { lines, missed, awayNow, won, partyDown, campaign }.
 */
function resolveFight(campaign, { r = D.rnd, timeUp = true } = {}) {
  const c = getCampaign(campaign.id);
  const ctx = context(c, { r });
  const acts = actionsOf(c.id, c.round);
  const missed = [];
  const awayNow = [];
  // who did not act defends from the start of the round (attacks against them have Disadvantage)
  // a bonus action alone doesn't end a turn while the round is open, but it is done when the round closes
  const took = (a) => Boolean(a && (a.main || a.bonus || a.done));
  for (const ch of ctx.chars) {
    const a = acts.get(ch.user_id);
    if (ch.hp > 0 && !took(a)) {
      addEffect(ch, { key: 'defending', until: 'round' });
      if (!ch.away && timeUp) { ch.missed += 1; missed.push(ch); if (ch.missed >= MISSED_AWAY) { ch.away = 1; awayNow.push(ch); } }
    } else if (took(a)) ch.missed = 0;
  }
  for (const o of c.combat.order) {
    if (o.kind === 'pc') {
      const ch = ctx.char(o.id);
      if (!ch) continue;
      if (ch.hp <= 0) { ctx.lines.push(`💤 **${ch.name}** is down.`); continue; }
      if (hasEffect(ch, 'paralyzed')) { ctx.lines.push(`💤 **${ch.name}** is paralyzed and can’t act.`); continue; }
      const a = acts.get(ch.user_id);
      if (!took(a)) { ctx.lines.push(`🛡️ **${ch.name}** ${ch.away ? 'is away and' : 'follows the party and'} defends.`); continue; }
      if (a.bonus) perform(ctx, ch, a.bonus);
      if (a.main) perform(ctx, ch, a.main);
      else if (!a.bonus) ctx.lines.push(`**${ch.name}** holds their ground.`);
    } else {
      for (const e of c.combat.enemies.filter((x) => x.base === o.base)) enemyTurn(ctx, e);
    }
  }
  for (const ch of ctx.chars) ch.data.effects = ch.data.effects.filter((e) => e.until !== 'round');
  for (const e of c.combat.enemies) e.target = null;
  commit(ctx);
  const won = !c.combat.enemies.some((e) => e.hp > 0);
  const partyDown = !ctx.chars.some((ch) => ch.hp > 0);
  return { lines: ctx.lines, missed, awayNow, won, partyDown, campaign: getCampaign(c.id) };
}

/**
 * Closes the open round. Exploring: the actions are gathered for the game master. A fight: everything is rolled.
 * timeUp (default true): the round's time ran out, so who did not act has missed it (three in a row: away).
 * Returns { mode, lines, missed, awayNow, won, partyDown, campaign }.
 */
function closeRound(campaign, { r = D.rnd, timeUp = true } = {}) {
  const c = getCampaign(campaign.id);
  if (!c || c.round_state !== 'open') return null;
  if (c.mode === 'combat' && c.combat?.started) {
    const out = resolveFight(c, { r, timeUp });
    let next = patchCampaign(c.id, { round_state: 'gm', round_ends_at: null, round_left: null });
    let up = [];
    if (out.won) { const end = endFight(next); next = end.campaign; up = end.up; }
    logLine(c.id, c.round, 'fight', out.lines.join('\n'));
    return { mode: 'combat', ...out, up, campaign: next };
  }
  const acts = actionsOf(c.id, c.round);
  const lines = [];
  const missed = [];
  const awayNow = [];
  for (const ch of characters(c.id)) {
    const a = acts.get(ch.user_id);
    if (acted(a)) {
      lines.push(`**${title(ch)}**: ${a.main?.k === 'other' ? String(a.main.text).trim() : 'is ready.'}`);
      if (ch.missed) { ch.missed = 0; saveCharacter(ch); }
    } else if (ch.away) lines.push(`**${title(ch)}** is away and follows the party.`);
    else {
      if (timeUp) {
        ch.missed += 1;
        missed.push(ch);
        if (ch.missed >= MISSED_AWAY) { ch.away = 1; awayNow.push(ch); }
        saveCharacter(ch);
      }
      lines.push(`**${title(ch)}** follows the party and defends.`);
    }
  }
  logLine(c.id, c.round, 'actions', lines.join('\n'));
  return { mode: 'explore', lines, missed, awayNow, won: false, partyDown: false, up: [], campaign: patchCampaign(c.id, { round_state: 'gm', round_ends_at: null, round_left: null }) };
}

/** Running campaigns whose open round's time is up. */
const dueRounds = (now = Date.now()) => (tables() ? db.prepare("SELECT * FROM quest_campaigns WHERE state = 'running' AND round_state = 'open' AND round_ends_at IS NOT NULL AND round_ends_at <= ?").all(now).map(campaignOf) : []);

function pause(campaign, now = Date.now()) {
  const left = campaign.round_state === 'open' && campaign.round_ends_at ? Math.max(60e3, campaign.round_ends_at - now) : null;
  return patchCampaign(campaign.id, { state: 'paused', round_left: left, round_ends_at: null });
}
function resume(campaign, now = Date.now()) {
  return patchCampaign(campaign.id, { state: 'running', round_ends_at: campaign.round_state === 'open' ? now + (campaign.round_left || campaign.timer_min * 60e3) : null, round_left: null });
}
function endCampaign(campaign, now = Date.now()) {
  return patchCampaign(campaign.id, { state: 'ended', round_state: 'idle', round_ends_at: null, round_left: null, combat: null, mode: 'explore', ask: null, ended_at: now });
}

// ---------------------------------------------------------------- rests and levels
/** A short rest (light): Hit Dice for half the level (at least one), short-rest features, Arcane Recovery. */
function shortRest(campaign, { r = D.rnd } = {}) {
  const lines = [];
  for (const ch of characters(campaign.id)) {
    const s = sheet(ch);
    const notes = [];
    if (ch.hp < s.maxHp) {
      const n = Math.max(1, Math.floor(ch.level / 2));
      let total = 0;
      for (let k = 0; k < n; k += 1) total += Math.max(1, r(R.CLASSES[ch.class].die) + s.mods.con);
      const res = heal(ch, total);
      notes.push(`+${res.gained} Hit Points (${ch.hp}/${s.maxHp})`);
    }
    const u = ch.data.uses;
    if (u.second_wind) u.second_wind -= 1;
    if (u.channel_divinity) u.channel_divinity -= 1;
    if (u.action_surge) u.action_surge = 0;
    if (u.bardic_inspiration && R.hasFeature(ch.class, ch.level, 'font_of_inspiration')) u.bardic_inspiration = 0;
    if (R.hasFeature(ch.class, ch.level, 'arcane_recovery') && !u.arcane_recovery && ch.data.slots.some((x) => x > 0)) {
      let budget = Math.ceil(ch.level / 2);
      const back = [];
      for (let lvl = 3; lvl >= 1 && budget > 0; lvl -= 1) {
        while (ch.data.slots[lvl - 1] > 0 && budget >= lvl) { ch.data.slots[lvl - 1] -= 1; budget -= lvl; back.push(`level ${lvl}`); }
      }
      if (back.length) { u.arcane_recovery = 1; notes.push(`Arcane Recovery: a ${back.join(' and a ')} spell slot back`); }
    }
    ch.data.effects = ch.data.effects.filter((e) => e.until === 'long');
    saveCharacter(ch);
    lines.push(`**${ch.name}**: ${notes.length ? notes.join('; ') : 'rested'}.`);
  }
  return lines;
}
/** A long rest: all Hit Points, spell slots and features back; every effect ends. */
function longRest(campaign) {
  const lines = [];
  for (const ch of characters(campaign.id)) {
    ch.data.effects = [];
    ch.data.slots = [0, 0, 0];
    ch.data.uses = {};
    ch.hp = sheet(ch).maxHp;
    saveCharacter(ch);
    lines.push(`**${ch.name}**: ${ch.hp}/${ch.hp} Hit Points, everything back.`);
  }
  return lines;
}
/** The party gains a level (milestones, by the host). Returns { campaign, lines } or { error }. */
function levelUp(campaign) {
  if (campaign.level >= R.MAX_LEVEL) return { error: `The party is level ${R.MAX_LEVEL}, the highest in Questboard for now.` };
  const level = campaign.level + 1;
  const lines = [];
  for (const ch of characters(campaign.id, { all: true })) {
    if (ch.state === 'dead') continue;
    const before = sheet(ch).maxHp;
    ch.level = level;
    const after = sheet(ch).maxHp;
    if (ch.hp > 0) ch.hp += after - before;
    saveCharacter(ch);
    if (ch.state === 'active') lines.push(`**${title(ch)}**: ${after} Hit Points (+${after - before}).\n${R.gainsAt(ch.class, level).map((g) => `  • ${g}`).join('\n')}`);
  }
  return { campaign: patchCampaign(campaign.id, { level }), lines };
}

// ---------------------------------------------------------------- the game master's tools
/** A character who joins while a fight is going on acts last in the order. */
function enterFight(campaign, ch) {
  const c = getCampaign(campaign.id);
  if (!c?.combat?.started || c.combat.order.some((o) => o.kind === 'pc' && o.id === ch.id)) return;
  c.combat.order.push({ kind: 'pc', id: ch.id, init: 0, dex: sheet(ch).mods.dex });
  patchCampaign(c.id, { combat: c.combat });
}

/** "c12" → a character of this campaign, "e3" → an enemy of its fight. Returns { ch } | { enemy, campaign } | null. */
function target(campaign, ref) {
  const c = getCampaign(campaign.id);
  const m = /^c(\d+)$/.exec(String(ref));
  if (m) { const ch = characterById(Number(m[1])); return ch && ch.campaign_id === c.id ? { ch } : null; }
  const enemy = c.combat?.enemies.find((e) => e.id === ref);
  return enemy ? { enemy, campaign: c } : null;
}

/** Hit Points by the game master: "-5" (damage), "+8" (healing), "=12" (set). Returns { line } or { error }. */
function changeHp(campaign, ref, text) {
  const m = /^([+\-−=]?)\s*(\d{1,4})$/.exec(String(text || '').trim());
  if (!m) return { error: 'Type a number like -5 (damage), +8 (healing) or =12 (set to 12).' };
  const n = Number(m[2]);
  const t = target(campaign, ref);
  if (!t) return { error: 'Pick a character or an enemy.' };
  if (t.ch) {
    const ch = t.ch;
    const max = sheet(ch).maxHp;
    const before = ch.hp;
    if (m[1] === '=') ch.hp = Math.min(max, n);
    else if (m[1] === '+') heal(ch, n);
    else hurt(ch, n);
    saveCharacter(ch);
    return { line: `**${ch.name}**: ${before} → **${ch.hp}**/${max} Hit Points${ch.hp === 0 ? ' (down)' : before === 0 && ch.hp > 0 ? ' (back up)' : ''}.` };
  }
  const e = t.enemy;
  const before = e.hp;
  e.hp = m[1] === '=' ? Math.min(e.max, n) : m[1] === '+' ? Math.min(e.max, e.hp + n) : Math.max(0, e.hp - n);
  if (e.hp === 0) e.effects = [];
  patchCampaign(t.campaign.id, { combat: t.campaign.combat });
  return { line: `**${e.name}**: ${before} → **${e.hp}**/${e.max} Hit Points${e.hp === 0 ? ' (down)' : ''}.` };
}

/** Sets or clears one of the conditions the game master may set by hand. Returns { line } or { error }. */
function setCondition(campaign, ref, key, on) {
  const fx = R.EFFECTS[key];
  if (!fx || !fx.gm) return { error: 'Pick a condition from the list.' };
  const t = target(campaign, ref);
  if (!t) return { error: 'Pick a character or an enemy.' };
  const who = t.ch || t.enemy;
  if (t.enemy && fx.on === 'pc') return { error: `${fx.name} is for characters only.` };
  if (on) addEffect(who, { key, until: 'gm' }); else dropEffect(who, key);
  if (t.ch) saveCharacter(t.ch); else patchCampaign(t.campaign.id, { combat: t.campaign.combat });
  return { line: `**${who.name}** is ${on ? '' : 'no longer '}${fx.name.toLowerCase()}${on ? `: ${fx.text}` : '.'}` };
}

/** Gives or takes an item. "Potion of Healing" counts as the potion with rules; "25 gp" is gold; anything else is a pack item. */
function changeItem(ch, give, text, count = 1) {
  const name = String(text || '').trim().slice(0, 60);
  const n = Math.min(20, Math.max(1, Math.floor(Number(count)) || 1));
  if (!name) return { error: 'Name the item.' };
  const gold = /^(\d{1,5})\s*(gp|gold)$/i.exec(name);
  if (gold) {
    ch.data.gold = Math.max(0, ch.data.gold + (give ? 1 : -1) * Number(gold[1]));
    saveCharacter(ch);
    return { line: `**${ch.name}** ${give ? 'gets' : 'pays'} ${gold[1]} gp (now ${ch.data.gold} gp).` };
  }
  if (/^potions? of healing$/i.test(name) || /^healing potions?$/i.test(name)) {
    ch.data.potions = Math.max(0, ch.data.potions + (give ? n : -n));
    saveCharacter(ch);
    return { line: `**${ch.name}** ${give ? 'gets' : 'loses'} ${n} Potion${n === 1 ? '' : 's'} of Healing (now ${ch.data.potions}).` };
  }
  if (give) {
    if (ch.data.pack.length >= 30) return { error: 'That pack is full (30 things).' };
    ch.data.pack.push(n > 1 ? `${n} × ${name}` : name);
  } else {
    const at = ch.data.pack.findIndex((x) => x.toLowerCase() === name.toLowerCase() || x.toLowerCase().endsWith(`× ${name.toLowerCase()}`));
    if (at < 0) return { error: `${ch.name} has no “${name}”. The pack holds: ${ch.data.pack.join(', ') || 'nothing'}.` };
    ch.data.pack.splice(at, 1);
  }
  saveCharacter(ch);
  return { line: `**${ch.name}** ${give ? 'gets' : 'no longer has'} ${n > 1 && give ? `${n} × ` : ''}${name}.` };
}

/** The game master lets a character die, or brings one back (with 1 Hit Point). */
function setDead(campaign, ch, dead) {
  ch.state = dead ? 'dead' : 'active';
  if (!dead && ch.hp <= 0) ch.hp = 1;
  saveCharacter(ch);
  if (dead) { db.prepare('DELETE FROM quest_actions WHERE campaign_id = ? AND round = ? AND user_id = ?').run(campaign.id, campaign.round, ch.user_id); dropFromFight(campaign.id, ch.id); }
  else enterFight(campaign, ch);
  return ch;
}

/** A check the game master asks for. what: { skill } | { save }; who: 'all' or a character id. */
function setAsk(campaign, what, dc, who) {
  const n = Math.floor(Number(dc));
  if (!(n >= 1 && n <= 30)) return { error: 'The DC is a number from 1 to 30.' };
  return { campaign: patchCampaign(campaign.id, { ask: { what, dc: n, who: who === 'all' ? 'all' : Number(who), done: {} } }) };
}
/** One roll per character for the check that was asked. Returns { result } or { error }. */
function answerAsk(campaign, ch, { mode = 'normal', r = D.rnd } = {}) {
  const c = getCampaign(campaign.id);
  const ask = c?.ask;
  if (!ask) return { error: 'No check is being asked for right now.' };
  if (ask.who !== 'all' && ask.who !== ch.id) return { error: 'This check is for someone else.' };
  if (ask.done[ch.id]) return { error: `${ch.name} already rolled this check.` };
  const result = rollCheck(ch, ask.what, { mode, dc: ask.dc, r });
  ask.done[ch.id] = { total: result.total, success: result.success };
  patchCampaign(c.id, { ask });
  return { result, ask };
}

// ---------------------------------------------------------------- privacy
/**
 * What the AI game master's own notes hold about one character goes too: what its player typed for the round being
 * answered or redone, the character's numbers kept for a redo, and its count of backstory drafts.
 */
function forgetInGm(campaignId, charId) {
  if (!getState(GM(campaignId))) return;
  const gm = gmState(campaignId);
  const strip = (x) => {
    if (!x) return x;
    const out = { ...x, actions: (x.actions || []).filter((a) => a.id !== charId) };
    if (out.undo) { out.undo = { ...out.undo, before: { ...(out.undo.before || {}) }, after: { ...(out.undo.after || {}) } }; delete out.undo.before[charId]; delete out.undo.after[charId]; }
    return out;
  };
  const drafts = { ...(gm.drafts || {}) };
  delete drafts[charId];
  saveGm(campaignId, { job: strip(gm.job), last: strip(gm.last), drafts });
}
/** /privacy delete: a member's characters and waiting actions in this server; a campaign they host keeps going without their id. */
function forgetMember(guildId, userId) {
  if (!tables()) return { characters: 0 };
  const g = String(guildId);
  const u = String(userId);
  const mine = db.prepare('SELECT id, campaign_id FROM quest_characters WHERE guild_id = ? AND user_id = ?').all(g, u);
  for (const row of mine) { dropFromFight(row.campaign_id, row.id); forgetInGm(row.campaign_id, row.id); }
  db.prepare('DELETE FROM quest_actions WHERE user_id = ? AND campaign_id IN (SELECT id FROM quest_campaigns WHERE guild_id = ?)').run(u, g);
  const n = db.prepare('DELETE FROM quest_characters WHERE guild_id = ? AND user_id = ?').run(g, u).changes;
  db.prepare("UPDATE quest_campaigns SET host_id = '0' WHERE guild_id = ? AND host_id = ?").run(g, u);
  return { characters: n };
}
/**
 * /privacy delete, before the rows go (src/modules/system.js deletes them with its own list, in every server): the
 * member's characters step out of any fight that is going on, so no Initiative order points at a character that is gone.
 */
function leaveFights(userId) {
  if (!tables()) return 0;
  const mine = db.prepare('SELECT id, campaign_id FROM quest_characters WHERE user_id = ?').all(String(userId));
  for (const row of mine) { dropFromFight(row.campaign_id, row.id); forgetInGm(row.campaign_id, row.id); }
  touched(); // the rows themselves are deleted by system.js right after: the copy in memory is read again then
  return mine.length;
}
/** What Questboard keeps about a member in this server (for /privacy): how many characters. */
const memberData = (guildId, userId) => (tables() ? db.prepare('SELECT COUNT(*) AS n FROM quest_characters WHERE guild_id = ? AND user_id = ?').get(String(guildId), String(userId)).n : 0);

module.exports = {
  LIMITS, TIMER_MIN, TIMER_MAX, MISSED_AWAY, MAX_ENEMIES, FACT_KINDS, FEATURE_TIME, FEATURE_NAMES, FEATURE_POOL, DEFAULTS,
  tables, ensure, isOn, forgetServer, aiAllowed, setAiAllowed, listAiAllowed, listOn, migrate, settings, saveSettings, timerText, parseTimer,
  peek, warm, listOnCached, touch: () => touched(), gmState, saveGm, dropGm, LENGTHS, GM_DEFAULTS,
  getCampaign, activeCampaign, byThread, lastCampaigns, patchCampaign, createCampaign, dropCampaign, endCampaign, pause, resume,
  characters, characterFor, characterById, saveCharacter, createCharacter, retouchCharacter, remakeCharacter, sheet, title, leave, hurt, heal, hasEffect, addEffect, dropEffect,
  parseFacts, factsText, logLine, recentLog, dropLog, dropActionsAfter,
  actionsOf, acted, waitingFor, openRound, setAction, checkAction, spendsSlot, closeRound, dueRounds, useNow, rollCheck,
  addEnemies, clearEnemies, beginFight, endFight, setEnemyTarget, resolveFight,
  shortRest, longRest, levelUp, forgetMember, leaveFights, memberData,
  enterFight, target, changeHp, setCondition, changeItem, setDead, setAsk, answerAsk,
  _internal: { context, perform, commit, enemySave },
};
