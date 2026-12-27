/**
 * Trivia questions and member suggestions. Part of the Games module (`/game trivia`, `/trivia suggest`).
 *
 *  - Table `trivia_questions`: the questions the games ask. `guild_id` is NULL for the starting list (loaded once,
 *    shared by every server) and the server's id for what members suggested.
 *  - `/trivia suggest` opens a form: the question, the correct answer, three wrong answers (one per line) and an optional
 *    explanation (up to 200 characters). A modal has room for five boxes, so the correct answer has its own box and the answers
 *    are shuffled when the question is asked. Limits per member: `triviaMaxPending` waiting at once (3) and one suggestion every
 *    `triviaWaitMinutes` (10). The text goes through automod.textProblem() like /suggest does.
 *  - Each suggestion is posted in the staff channel `triviaReviewChannel` with Approve and Deny buttons. Only moderators (the mod
 *    roles and Manage Server) can press them. Deny asks for an optional reason, which goes to the member by DM. Approve puts the
 *    question in the default category (War Thunder) and posts nothing in public; the website's Trivia queue has a category picker.
 *  - "suggested by <name>" is shown when an approved question is asked, unless the member switched `trivia credit` off in /preferences.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, PermissionFlagsBits,
  LabelBuilder, StringSelectMenuBuilder,
} = require('discord.js');
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings } = require('./db');
const rowmem = require('./rowmem'); // rows a pop-up button needs before it opens come from memory when they were read before
const { COLORS, embed, getTextChannel } = require('./util');

const DEFAULT_CATEGORY = 'History';

db.exec(`CREATE TABLE IF NOT EXISTS trivia_questions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id       TEXT,
  category       TEXT NOT NULL,
  question       TEXT NOT NULL,
  a1             TEXT NOT NULL,
  a2             TEXT NOT NULL,
  a3             TEXT NOT NULL,
  a4             TEXT NOT NULL,
  correct        INTEGER NOT NULL,
  explanation    TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending',
  suggested_by   TEXT,
  suggested_name TEXT,
  reviewed_by    TEXT,
  reason         TEXT,
  created_at     INTEGER NOT NULL,
  reviewed_at    INTEGER,
  channel_id     TEXT,
  message_id     TEXT,
  seed           TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS trivia_questions_state ON trivia_questions (guild_id, status)`);
// The level of a server's own question (1 Easy, 2 Medium, 3 Hard; NULL = Medium, every question of an older version). A
// starting question's level is the bot's (STARTING_LEVELS) or the server's (the list editor).
if (!db.prepare('PRAGMA table_info(trivia_questions)').all().some((c) => c.name === 'level')) db.exec('ALTER TABLE trivia_questions ADD COLUMN level INTEGER');

// ---------- the starting list: question, four answers, the correct one, the explanation ----------
// [question, [answers], correct (0-3), explanation, category]. A question without a category is History.
const STARTING = [
  ['Which company develops War Thunder?', ['Wargaming', 'Gaijin Entertainment', 'Bohemia Interactive', 'Wargaming Europe'], 1, 'Gaijin Entertainment is the studio behind War Thunder.', 'War Thunder'],
  ['What do the vehicle tiers in War Thunder use?', ['Stars', 'Letters', 'Roman numerals', 'Colours'], 2, 'Tiers run from I to XIII.', 'War Thunder'],
  ['Which of these is NOT a game branch in War Thunder?', ['Ground forces', 'Aviation', 'Fleet', 'Space'], 3, 'The branches are ground forces, aviation and fleet.', 'War Thunder'],
  ['Which game mode has the simplest controls and the most forgiving damage?', ['Simulator', 'Realistic', 'Arcade', 'Historical'], 2, 'Arcade is the mode for casual play.', 'War Thunder'],
  ['The Supermarine Spitfire is a fighter from which country?', ['Germany', 'Britain', 'USA', 'Soviet Union'], 1, 'The Spitfire was designed in Britain.'],
  ['The Mitsubishi A6M, known as the Zero, is from which country?', ['China', 'Japan', 'Italy', 'France'], 1, 'It was Japan’s main carrier fighter of the early war.'],
  ['The T-34 was a medium tank from which country?', ['Germany', 'USA', 'Soviet Union', 'Britain'], 2, 'The T-34 was built in the Soviet Union.'],
  ['The Tiger I was a heavy tank from which country?', ['Germany', 'Italy', 'Japan', 'USA'], 0, 'The Tiger I entered service with the German army in 1942.'],
  ['What material was the de Havilland Mosquito mostly built from?', ['Aluminium', 'Steel', 'Wood', 'Carbon fibre'], 2, 'Its wooden airframe is why it was called the “Wooden Wonder”.'],
  ['In which year did the Second World War end?', ['1943', '1944', '1945', '1946'], 2, 'Japan surrendered in September 1945.', 'History'],
  ['What was the date of D-Day, the Allied landings in Normandy?', ['6 June 1944', '6 June 1943', '1 September 1939', '8 May 1945'], 0, 'The landings were on 6 June 1944.', 'History'],
  ['Which country was the Panzer IV built in?', ['Italy', 'Germany', 'Czechoslovakia', 'Sweden'], 1, 'The Panzer IV was a German medium tank.'],
  ['What is the Japanese battleship Yamato known for?', ['Being the smallest battleship', 'Being the largest battleship ever built', 'Being the first aircraft carrier', 'Being a submarine'], 1, 'Yamato was the largest battleship ever built.', 'History'],
  ['Which country is the Canadian flag from?', ['Australia', 'New Zealand', 'Canada', 'Denmark'], 2, 'The red maple leaf is on Canada’s flag.', 'General'],
  ['What is the capital of Australia?', ['Sydney', 'Melbourne', 'Canberra', 'Perth'], 2, 'Canberra was chosen as the capital, not Sydney.', 'General'],
  ['Which planet is known as the Red Planet?', ['Venus', 'Mars', 'Jupiter', 'Saturn'], 1, 'Its red colour comes from iron oxide on its surface.', 'General'],
  ['How many players are on a football (soccer) team on the pitch at once?', ['9', '10', '11', '12'], 2, 'Each team has 11 players on the pitch.', 'General'],
  ['What is 12 × 12?', ['124', '132', '144', '156'], 2, 'Twelve times twelve is 144.', 'General'],
  ['Which Dutch word means tank?', ['Kanon', 'Tank', 'Pantser', 'Vliegtuig'], 1, '“Tank” is the same word in Dutch.', 'General'],
  ['What does “tier” mean in War Thunder?', ['A map area', 'A rank of vehicles from weakest to strongest', 'A game mode', 'A type of ammunition'], 1, 'Tiers group vehicles by how strong they are.', 'War Thunder'],
  // 30 more, mostly Medium and Hard; their levels are in STARTING_LEVELS below
  ['The P-51 Mustang was first ordered by the air force of which country?', ['USA', 'Canada', 'Britain', 'Australia'], 2, 'North American designed it in 1940 for the British, who ordered it before the US did.', 'History'],
  ['Which bomber was nicknamed the “Flying Fortress”?', ['Boeing B-17', 'Consolidated B-24', 'Avro Lancaster', 'Boeing B-29'], 0, 'The B-17 got the name for its many defensive guns.', 'History'],
  ['What was the Messerschmitt Me 262 the first of?', ['The first helicopter in service', 'The first jet fighter used in combat', 'The first carrier aircraft', 'The first rocket plane'], 1, 'It entered service in 1944 as the first operational jet fighter.', 'History'],
  ['Which Soviet aircraft was called the “flying tank”?', ['Yak-3', 'La-5', 'Ilyushin Il-2', 'Tupolev Tu-2'], 2, 'The Il-2 ground attack aircraft had an armoured shell around its engine and crew.', 'History'],
  ['How does the Swedish Strv 103 “S-tank” aim its gun?', ['With a turret on top', 'By turning and tilting its whole hull', 'With a remote turret at the back', 'It can only fire straight ahead on flat ground'], 1, 'It has no turret: the tracks turn it and the suspension tilts it up and down.', 'History'],
  ['What is the German Maus known for?', ['Being the heaviest tank ever built', 'Being able to float', 'Having no gun', 'Being built of wood'], 0, 'It weighed close to 190 tonnes; only two were finished.', 'History'],
  ['Which aircraft hit the Bismarck’s rudder with a torpedo in 1941?', ['A Spitfire', 'A Fairey Swordfish', 'An Avro Lancaster', 'A Hawker Hurricane'], 1, 'A slow biplane torpedo bomber jammed its rudder, and the fleet caught up with it.', 'History'],
  ['Which ship sank HMS Hood in 1941?', ['Tirpitz', 'Scharnhorst', 'Admiral Graf Spee', 'Bismarck'], 3, 'Hood blew up in the Battle of the Denmark Strait against Bismarck and Prinz Eugen.', 'History'],
  ['The French AMX-13 has an “oscillating” turret. What does that mean?', ['The upper part of the turret tilts with the gun', 'The turret can be lifted off', 'The turret turns on its own', 'The gun can only swing sideways'], 0, 'The gun is fixed in the upper half, which tilts up and down as one piece.', 'History'],
  ['Which country built the Centurion tank?', ['USA', 'France', 'Britain', 'Canada'], 2, 'The Centurion was designed in Britain at the end of the Second World War.', 'History'],
  ['Where is the engine of the Israeli Merkava tank?', ['At the back', 'At the front', 'Under the turret', 'On the left side'], 1, 'An engine at the front gives the crew extra protection.', 'History'],
  ['The A-10 Thunderbolt II is built around which weapon?', ['A 30 mm rotary cannon', 'A 105 mm howitzer', 'An anti-ship missile', 'A 20 mm rotary cannon'], 0, 'Its GAU-8 Avenger cannon is about as long as a car.', 'History'],
  ['Which jet fought the F-86 Sabre over Korea?', ['MiG-21', 'MiG-15', 'Su-27', 'MiG-29'], 1, 'The MiG-15 and the Sabre met in the first big jet against jet battles.', 'History'],
  ['What was “Schräge Musik” on German night fighters?', ['A radio jammer', 'A rocket booster', 'Guns that fired upwards at an angle', 'A song played to the crew'], 2, 'The guns let a night fighter fire into a bomber from below, where it could not see.', 'History'],
  ['The Panther tank was the German Panzerkampfwagen number…', ['III', 'IV', 'V', 'VI'], 2, 'The Panther was the Panzer V; the Tiger I was the Panzer VI.', 'History'],
  ['Which of these was the first tank with a smoothbore main gun?', ['M60', 'T-62', 'Chieftain', 'Leopard 1'], 1, 'The Soviet T-62 of the early 1960s had a 115 mm smoothbore gun.', 'History'],
  ['Which gun did the Sherman “Firefly” have?', ['The 6-pounder', 'The 75 mm M3', 'The 88 mm', 'The 17-pounder'], 3, 'The British put their 17-pounder anti-tank gun in a Sherman turret.', 'History'],
  ['What was the Italian Fiat G.55 called?', ['Folgore', 'Centauro', 'Veltro', 'Freccia'], 1, 'Centauro means centaur; Folgore and Veltro were Macchi fighters, Freccia the Fiat G.50.', 'History'],
  ['Which city was under siege for about 900 days in the Second World War?', ['Stalingrad', 'Moscow', 'Warsaw', 'Leningrad'], 3, 'The siege of Leningrad lasted from 1941 to 1944.', 'History'],
  ['What was the aim of Operation Market Garden in 1944?', ['To take bridges in the Netherlands up to Arnhem', 'To land in the south of France', 'To bomb German dams', 'To retake the Philippines'], 0, 'Airborne troops were to hold a road of bridges; the last one, at Arnhem, was not held.', 'History'],
  ['Which operation used bouncing bombs against German dams in 1943?', ['Operation Torch', 'Operation Overlord', 'Operation Chastise', 'Operation Barbarossa'], 2, 'The “Dambusters” raid was flown by Lancasters of 617 Squadron.', 'History'],
  ['In which year did the Berlin Wall fall?', ['1987', '1989', '1991', '1961'], 1, 'It was opened on 9 November 1989; 1961 is the year it was built.', 'History'],
  ['In which year did tanks first go into battle?', ['1914', '1918', '1916', '1925'], 2, 'British tanks first attacked at Flers-Courcelette on the Somme in September 1916.', 'History'],
  ['What was the code name of the German invasion of the Soviet Union in 1941?', ['Sea Lion', 'Barbarossa', 'Overlord', 'Market Garden'], 1, 'Operation Barbarossa began on 22 June 1941.', 'History'],
  ['What is the capital of Canada?', ['Toronto', 'Vancouver', 'Ottawa', 'Montreal'], 2, 'Ottawa, in Ontario, is the capital; Toronto is the largest city.', 'General'],
  ['Which is the smallest country in the world by area?', ['Monaco', 'Vatican City', 'San Marino', 'Liechtenstein'], 1, 'Vatican City is less than half a square kilometre.', 'General'],
  ['What is the chemical symbol for tungsten?', ['Tu', 'Tg', 'W', 'Ts'], 2, 'W comes from its other name, wolfram.', 'General'],
  ['How many bones does an adult human have?', ['186', '206', '216', '256'], 1, 'A baby has more; some of them grow together.', 'General'],
  ['Which planet has the shortest day?', ['Mercury', 'Earth', 'Mars', 'Jupiter'], 3, 'Jupiter turns once in about ten hours.', 'General'],
  ['What is the longest river in South America?', ['Amazon', 'Paraná', 'Orinoco', 'São Francisco'], 0, 'The Amazon is also the largest river in the world by the water it carries.', 'General'],
];
/**
 * The bot's own level of each starting question, in the order of STARTING (seed start-NN): 1 Easy, 2 Medium, 3 Hard
 * (src/levels.js). A server changes one in the list editor (the trivia list's `tune`).
 */
const STARTING_LEVELS = [
  1, 2, 1, 1, 1, 1, 1, 1, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1, 1, 1, // 1 to 20
  3, 2, 2, 2, 3, 2, 3, 2, 3, 2, 3, 3, 2, 3, 2, 3, 2, 3, // 21 to 38: tanks, planes and ships
  2, 2, 3, 2, 3, 2, // 39 to 44: History
  2, 2, 3, 2, 3, 2, // 45 to 50: General
];
const seedOf = (n) => `start-${String(n + 1).padStart(2, '0')}`;
const LEVEL_OF_SEED = Object.fromEntries(STARTING_LEVELS.map((l, n) => [seedOf(n), l]));

/** Puts the starting list in the table. Safe to run again and again: every question has a fixed `seed` key, so it is never added twice. */
function loadStartingList() {
  const insert = db.prepare(`INSERT OR IGNORE INTO trivia_questions
    (guild_id, category, question, a1, a2, a3, a4, correct, explanation, status, created_at, seed) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`);
  const now = Date.now();
  let added = 0;
  db.transaction(() => {
    STARTING.forEach(([question, answers, correct, explanation, category], n) => {
      added += insert.run(category || DEFAULT_CATEGORY, question, ...answers, correct, explanation, now, `start-${String(n + 1).padStart(2, '0')}`).changes;
    });
  })();
  return added;
}
loadStartingList();

// ---------- reading ----------
const answersOf = (row) => [row.a1, row.a2, row.a3, row.a4];
const get = (id, guildId) => rowmem.read('trivia_questions', `${Number(id) || 0}|${guildId}`, () => db.prepare('SELECT * FROM trivia_questions WHERE id = ? AND (guild_id = ? OR guild_id IS NULL)').get(Number(id) || 0, guildId) || null);
const settingsOf = (guildId) => getSettings(guildId).games || {};
const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const clean = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The categories this server offers (the Games → Trivia list; the default one first). */
function categoriesOf(guildId) {
  const list = Array.isArray(settingsOf(guildId).triviaCategories) ? settingsOf(guildId).triviaCategories.map((c) => clean(c, 30)).filter(Boolean) : [];
  return list.length ? list : [DEFAULT_CATEGORY];
}
/** The category /game trivia asks from: the setting, when it is one of the categories, else History. */
function activeCategory(guildId) {
  const want = clean(settingsOf(guildId).triviaCategory, 30).toLowerCase();
  return categoriesOf(guildId).find((c) => c.toLowerCase() === want) || categoriesOf(guildId)[0] || DEFAULT_CATEGORY;
}

// ---------- levels (src/levels.js) ----------
const LV = require('./levels');
/** The bot's own level of a starting question (by its seed): 1 to 3; 2 for one it doesn't know. */
const botLevel = (seed) => LEVEL_OF_SEED[seed] || 2;
/** A question's level in this server: an own question's column (NULL = Medium), a starting one's menu in the list editor. */
function levelOf(row, guildId) {
  if (!row) return 2;
  if (row.guild_id) return LV.parse(row.level) || 2;
  try { return require('./listedit').tuneOf(guildId, 'trivia', row.seed, 'level') || botLevel(row.seed); } catch { return botLevel(row.seed); }
}

const recent = perServer(new Map()); // guild id → ids asked lately (so the same question doesn't come twice in a row)
/**
 * A random approved question of this category (the starting list and this server's own), avoiding the last few.
 * `want` is the level a member asked for ('easy', 'medium', 'hard', 'mixed'): the level is chosen first
 * (levels.choose(): Mixed a third each among the levels that have a question here, a level with none falls back), then
 * a question of it. The row comes back with `pickedLevel` ({ level, wanted, fell }). Without `want` (older callers)
 * every question of the category is as likely, as before.
 */
function pick(guildId, category, random = Math.random, want = null) {
  // A starting question this server switched off in the list editor (Games → Trivia questions) is never asked here
  const off = new Set(require('./listedit').state(guildId, 'trivia').off);
  const all = db.prepare(`SELECT * FROM trivia_questions WHERE status = 'approved' AND (guild_id IS NULL OR guild_id = ?) AND category = ? COLLATE NOCASE`).all(guildId, category)
    .filter((r) => r.guild_id || !off.has(r.seed));
  if (!all.length) return null;
  let rows = all;
  let picked = null;
  if (want !== null && want !== undefined) {
    const by = { 1: [], 2: [], 3: [] };
    for (const r of all) by[levelOf(r, guildId)].push(r);
    picked = LV.choose(want, (l) => by[l].length > 0, random);
    if (!picked) return null;
    rows = by[picked.level];
  }
  const last = recent.get(guildId) || [];
  const fresh = rows.filter((r) => !last.includes(r.id));
  const pool = fresh.length ? fresh : rows;
  const row = pool[Math.floor(random() * pool.length)];
  const keep = Math.min(10, Math.max(0, all.length - 1));
  recent.set(guildId, keep ? [...last, row.id].slice(-keep) : []);
  return picked ? { ...row, pickedLevel: picked } : row;
}

/** "suggested by Name", or '' when there is nobody to credit or they switched the credit off in /preferences. */
function creditLine(row, guildId) {
  if (!row?.suggested_by) return '';
  const prefs = require('./prefs');
  if (!prefs.isIn(guildId, row.suggested_by, 'triviaCredit')) return '';
  return `suggested by ${row.suggested_name || 'a member'}`;
}

/** Everything the website's Trivia queue shows. */
function listFor(guildId, status, category = null) {
  const own = status === 'approved' ? '(guild_id IS NULL OR guild_id = ?)' : 'guild_id = ?';
  const rows = db.prepare(`SELECT * FROM trivia_questions WHERE status = ? AND ${own} ORDER BY ${status === 'pending' ? 'created_at ASC' : 'id ASC'}`).all(status, guildId);
  return category ? rows.filter((r) => r.category.toLowerCase() === String(category).toLowerCase()) : rows;
}
const counts = (guildId) => Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM trivia_questions WHERE guild_id = ? GROUP BY status').all(guildId).map((r) => [r.status, r.n]));

// ---------- the list editor (src/listedit.js, the list `trivia`) ----------
/** A row as the editor's item: the correct answer in its own field, the three wrong ones after it. */
function rowToItem(r) {
  const all = answersOf(r);
  const wrong = all.filter((_, n) => n !== r.correct);
  // `level` as the editor's word: an own question's column, a starting question's bot level (its menu is the list's tune)
  const level = ['easy', 'medium', 'hard'][(r.guild_id ? LV.parse(r.level) || 2 : botLevel(r.seed)) - 1];
  return { question: r.question, answer: all[r.correct] ?? all[0], wrong1: wrong[0] || '', wrong2: wrong[1] || '', wrong3: wrong[2] || '', explanation: r.explanation || '', category: r.category, level };
}
/** The starting list as it is in the table (shared by every server): [{ id (its seed, which never changes), …, group }]. */
function builtinItems() {
  return db.prepare(`SELECT * FROM trivia_questions WHERE guild_id IS NULL AND seed IS NOT NULL AND status = 'approved' ORDER BY seed`).all()
    .map((r) => ({ id: r.seed, ...rowToItem(r), group: r.category, row: r.id }));
}
/** This server's own questions that are asked (added on the website, or suggested by a member and approved): [{ oid, …, by }]. */
function ownItems(guildId) {
  return db.prepare(`SELECT * FROM trivia_questions WHERE guild_id = ? AND status = 'approved' ORDER BY id`).all(String(guildId))
    .map((r) => ({ oid: String(r.id), ...rowToItem(r), by: r.suggested_by ? (r.suggested_name || 'a member') : '' }));
}
/** Adds a question of the server's own, approved at once (an admin typed or imported it on the website). Nothing about a person is kept. */
function addOwn(guildId, item, now = Date.now()) {
  const info = db.prepare(`INSERT INTO trivia_questions (guild_id, category, question, a1, a2, a3, a4, correct, explanation, status, created_at, reviewed_at, level)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'approved', ?, ?, ?)`).run(String(guildId), item.category, item.question, item.answer, item.wrong1, item.wrong2, item.wrong3, item.explanation || '', now, now, LV.parse(item.level) || 2);
  return Number(info.lastInsertRowid);
}
/** Takes one of the server's own approved questions away for good. Never a starting question, never another server's. */
function removeOwn(guildId, id) {
  const gone = db.prepare(`DELETE FROM trivia_questions WHERE id = ? AND guild_id = ? AND status = 'approved'`).run(Number(id) || 0, String(guildId)).changes > 0;
  if (gone) db.prepare(`DELETE FROM quiz_record WHERE guild_id = ? AND game = 'trivia' AND item = ?`).run(String(guildId), String(Number(id) || 0));
  return gone;
}

// ---------- staff ----------
/** The mod roles and Manage Server, as for the other staff tools. */
function isStaff(member, guildId) {
  if (!member?.permissions) return false;
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
  return (getSettings(guildId).moderation?.modRoles || []).some((r) => member.roles?.cache?.has(r));
}

// ---------- the review post ----------
const FIELD = { q: 300, answer: 80, explanation: 200 };
function reviewEmbed(row, state = null) {
  const answers = answersOf(row).map((a, n) => `${n === row.correct ? '✅' : '▫️'} ${a}`).join('\n');
  const e = embed(state?.color || COLORS.warning).setTitle(`🧠 Trivia suggestion #${row.id}`)
    .setDescription(`**${row.question}**\n\n${answers}${row.explanation ? `\n\n💡 ${row.explanation}` : ''}\n\n${LV.label(LV.parse(row.level) || 2)}${row.status === 'pending' ? ' (as suggested; a moderator can change it in the list editor after approving)' : ''}`)
    .setFooter({ text: `Suggested by ${row.suggested_name || 'a member'}` });
  if (state) e.addFields({ name: state.title, value: state.text.slice(0, 1000) });
  return e;
}
const reviewButtons = (id, disabled = false) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`games:tvok:${id}`).setLabel('Approve').setStyle(ButtonStyle.Success).setDisabled(disabled),
  new ButtonBuilder().setCustomId(`games:tvno:${id}`).setLabel('Deny').setStyle(ButtonStyle.Danger).setDisabled(disabled),
);

// ---------- /trivia suggest ----------
const input = (id, label, style, max, { required = true, placeholder = '' } = {}) => new ActionRowBuilder().addComponents(
  new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setMaxLength(max).setRequired(required).setPlaceholder(placeholder.slice(0, 100)),
);

/** What stops this member from suggesting right now: a text, or null. */
function suggestProblem(guildId, userId, now = Date.now()) {
  const s = settingsOf(guildId);
  if (!s.triviaReviewChannel) return 'Trivia suggestions aren’t set up yet. An admin has to pick a review channel on the website (Games → Trivia).';
  const maxPending = Math.max(1, Number(s.triviaMaxPending) || 3);
  const waitMs = Math.max(0, Number(s.triviaWaitMinutes ?? 10)) * 60e3;
  const waiting = rowmem.read('trivia_questions', `waiting|${guildId}|${userId}`, () => db.prepare(`SELECT COUNT(*) AS n FROM trivia_questions WHERE guild_id = ? AND suggested_by = ? AND status = 'pending'`).get(guildId, userId).n);
  if (waiting >= maxPending) return `You already have ${waiting} suggestion${waiting === 1 ? '' : 's'} waiting for review (the limit is ${maxPending}). Wait until a moderator has looked at them.`;
  const last = rowmem.read('trivia_questions', `last|${guildId}|${userId}`, () => db.prepare('SELECT MAX(created_at) AS at FROM trivia_questions WHERE guild_id = ? AND suggested_by = ?').get(guildId, userId).at || 0);
  if (waitMs && now - last < waitMs) {
    const left = Math.ceil((waitMs - (now - last)) / 60e3);
    return `You can send one suggestion every ${Math.round(waitMs / 60e3)} minutes. Try again in about ${left} minute${left === 1 ? '' : 's'}.`;
  }
  return null;
}

async function openSuggestForm(i) {
  const problem = suggestProblem(i.guildId, i.user.id);
  if (problem) return i.reply(eph(problem));
  // The boxes are labels (Discord's newer pop-up parts), so the fifth can be a menu: how hard the member thinks it is the Label
  // carries the name: a text box inside one may not have its own, Discord refuses the whole pop-up
  const noLabel = (t) => { delete t.data.label; return t; };
  const box = (id, label, style, max, opts) => new LabelBuilder().setLabel(label).setTextInputComponent(noLabel(input(id, label, style, max, opts).components[0]));
  const modal = new ModalBuilder().setCustomId('games:tvsuggest').setTitle('Suggest a trivia question')
    .addLabelComponents(
      box('q', 'Question', TextInputStyle.Paragraph, FIELD.q, { placeholder: 'Which country built the Spitfire?' }),
      box('right', 'The correct answer', TextInputStyle.Short, FIELD.answer),
      box('wrong', 'Three wrong answers (one per line)', TextInputStyle.Paragraph, FIELD.answer * 3 + 4, { placeholder: 'One wrong answer on each line' }),
      box('why', 'Explanation (optional, up to 200 characters)', TextInputStyle.Paragraph, FIELD.explanation, { required: false }),
      new LabelBuilder().setLabel('How hard is it? (optional)').setDescription('A moderator can change it. Harder questions pay more.')
        .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('level').setRequired(false).setMinValues(0).setMaxValues(1).setPlaceholder('Medium')
          .addOptions(LV.LEVELS.map((l) => ({ label: LV.name(l), value: String(l), emoji: LV.ICONS[l] })))),
    );
  return i.showModal(modal);
}

/** Checks the form. Returns { question, answers: [correct, wrong, wrong, wrong], explanation } or { error }. */
function readForm(form) {
  const question = clean(form.q, FIELD.q);
  const right = clean(form.right, FIELD.answer);
  const wrong = String(form.wrong ?? '').split(/\r?\n/).map((l) => clean(l, FIELD.answer)).filter(Boolean);
  const explanation = clean(form.why, FIELD.explanation);
  if (question.length < 8) return { error: 'The question is too short.' };
  if (!right) return { error: 'Fill in the correct answer.' };
  if (wrong.length !== 3) return { error: `I need exactly 3 wrong answers, one per line (you gave ${wrong.length}).` };
  const all = [right, ...wrong];
  if (new Set(all.map((a) => a.toLowerCase())).size !== 4) return { error: 'The four answers must all be different.' };
  return { question, answers: all, explanation };
}

async function submit(i) {
  const problem = suggestProblem(i.guildId, i.user.id);
  if (problem) return i.reply(eph(problem));
  const form = readForm({ q: i.fields.getTextInputValue('q'), right: i.fields.getTextInputValue('right'), wrong: i.fields.getTextInputValue('wrong'), why: i.fields.getTextInputValue('why') });
  let level = 2; // the member's guess of its level (Medium when the menu was left empty)
  try { level = LV.parse(i.fields.getStringSelectValues('level')?.[0]) || 2; } catch { level = 2; }
  if (form.error) return i.reply(eph(`${form.error} Use /trivia suggest to try again.`));
  // the same blocked-word and link checks as /suggest; a refused suggestion is refused privately and does not count
  const automod = require('./modules/automod');
  const bad = automod.textProblem(i.guildId, i.channel, form.question, ...form.answers, form.explanation);
  if (bad) return i.reply(eph(automod.textRefusal('suggestion', bad)));
  const name = clean(i.member?.displayName || i.user.globalName || i.user.username, 40);
  const info = db.prepare(`INSERT INTO trivia_questions (guild_id, category, question, a1, a2, a3, a4, correct, explanation, status, suggested_by, suggested_name, created_at, level)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'pending', ?, ?, ?, ?)`).run(i.guildId, DEFAULT_CATEGORY, form.question, ...form.answers, form.explanation, i.user.id, name, Date.now(), level);
  const row = get(info.lastInsertRowid, i.guildId);
  const channel = await getTextChannel(i.guild, settingsOf(i.guildId).triviaReviewChannel);
  let posted = false;
  if (channel) {
    const msg = await channel.send({ embeds: [reviewEmbed(row)], components: [reviewButtons(row.id)], allowedMentions: { parse: [] } }).catch(() => null);
    if (msg) {
      db.prepare('UPDATE trivia_questions SET channel_id = ?, message_id = ? WHERE id = ?').run(channel.id, msg.id, row.id);
      posted = true;
    }
  }
  return i.reply(eph(posted
    ? '✅ Thanks! Your question was sent to the moderators. If they approve it, it can come up in /game trivia.'
    : '✅ Thanks! Your question is saved and waits for the moderators (I couldn’t post it in the review channel, so they will find it on the website).'));
}

// ---------- approve and deny (Discord buttons and the website both end up here) ----------
/** Edits the review post (buttons gone, the outcome added). Never throws. */
async function markReviewPost(guild, row, state) {
  try {
    if (!row.channel_id || !row.message_id) return;
    const channel = await getTextChannel(guild, row.channel_id);
    const msg = channel && await channel.messages.fetch(row.message_id).catch(() => null);
    if (msg) await msg.edit({ embeds: [reviewEmbed(row, state)], components: [], allowedMentions: { parse: [] } });
  } catch { /* the post is gone or not editable: the database is the record */ }
}

/**
 * Approves or denies a waiting suggestion. Returns { ok, row } or { error }. `by` = { id, name }.
 * Approving: category (default War Thunder); posts nothing in public. Denying: the reason goes to the member by DM.
 */
async function decide(guild, id, decision, { by, category = null, reason = '' } = {}) {
  const row = get(id, guild.id);
  if (!row || row.guild_id !== guild.id) return { error: 'I can’t find that question.' };
  if (row.status !== 'pending') return { error: `This question was already ${row.status}.` };
  const when = Date.now();
  if (decision === 'approve') {
    const cat = clean(category, 30) || DEFAULT_CATEGORY;
    db.prepare(`UPDATE trivia_questions SET status = 'approved', category = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'`).run(cat, by.id, when, row.id);
    const now = get(row.id, guild.id);
    await markReviewPost(guild, now, { color: COLORS.success, title: '✅ Approved', text: `By ${by.name || 'a moderator'}. Category: ${cat}.` });
    return { ok: true, row: now };
  }
  const why = clean(reason, 200);
  db.prepare(`UPDATE trivia_questions SET status = 'denied', reviewed_by = ?, reason = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'`).run(by.id, why, when, row.id);
  const now = get(row.id, guild.id);
  await markReviewPost(guild, now, { color: COLORS.danger, title: '❌ Denied', text: `By ${by.name || 'a moderator'}.${why ? ` Reason: ${why}` : ''}` });
  try {
    const user = await guild.client.users.fetch(row.suggested_by);
    await user.send({ content: `Your trivia question in **${guild.name}** wasn’t approved: “${row.question.slice(0, 200)}”${why ? `\n**Reason:** ${why}` : ''}`, allowedMentions: { parse: [] } });
  } catch { /* DMs closed: nothing more to do */ }
  return { ok: true, row: now };
}

/**
 * A moderator edits a question (website). Returns { ok, row } or { error }.
 * A question of the starting list is shared by every server, so only the bot's owner changes one (opts.owner); a server
 * switches it off in the list editor and adds its own version. The new text goes through the server's text check (its
 * words the bot never repeats, its blocked words and link guards), like a suggestion does.
 */
function edit(guildId, id, f, opts = {}) {
  const row = get(id, guildId);
  if (!row) return { error: 'I can’t find that question.' };
  if (row.guild_id && row.guild_id !== guildId) return { error: 'That question belongs to another server.' };
  if (!row.guild_id && !opts.owner) return { error: 'That is one of the bot’s own questions, shared by every server. Switch it off in the list editor (Games → Trivia → Edit this list) and add your own version there.' };
  const question = clean(f.question, FIELD.q);
  const answers = [0, 1, 2, 3].map((n) => clean(f.answers?.[n], FIELD.answer));
  const correct = Number(f.correct);
  const explanation = clean(f.explanation, FIELD.explanation);
  const category = clean(f.category, 30) || row.category;
  const level = f.level === undefined ? row.level : (LV.parse(f.level) || 2); // an own question's level (kept when not given)
  if (question.length < 8) return { error: 'The question is too short.' };
  if (answers.some((a) => !a)) return { error: 'All four answers must be filled in.' };
  if (new Set(answers.map((a) => a.toLowerCase())).size !== 4) return { error: 'The four answers must all be different.' };
  if (![0, 1, 2, 3].includes(correct)) return { error: 'Pick which answer is the correct one.' };
  const automod = require('./modules/automod');
  const bad = automod.textProblem(guildId, null, question, ...answers, explanation, category);
  if (bad) return { error: `Not saved: the text has ${automod.problemWords(bad)}.` };
  db.prepare('UPDATE trivia_questions SET question = ?, a1 = ?, a2 = ?, a3 = ?, a4 = ?, correct = ?, explanation = ?, category = ?, level = ? WHERE id = ?')
    .run(question, ...answers, correct, explanation, category, row.guild_id ? level : null, row.id);
  return { ok: true, row: get(row.id, guildId), before: row };
}

// ---------- the Discord buttons ----------
const components = {
  async tvsuggest(i) { return submit(i); },
  async tvok(i, [id]) {
    if (!isStaff(i.member, i.guildId)) { require('./achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can approve trivia questions.')); }
    const out = await decide(i.guild, id, 'approve', { by: { id: i.user.id, name: i.member?.displayName || i.user.username } });
    return i.reply(eph(out.error ? out.error : `✅ Approved in the category **${out.row.category}**. Use the website (Games → Trivia queue) to put it in another category.`));
  },
  async tvno(i, [id]) {
    if (!isStaff(i.member, i.guildId)) { require('./achievements').unlock(i, 'nice_try'); return i.reply(eph('Only moderators can deny trivia questions.')); }
    const row = get(id, i.guildId);
    if (!row || row.status !== 'pending') return i.reply(eph(row ? `This question was already ${row.status}.` : 'I can’t find that question.'));
    return i.showModal(new ModalBuilder().setCustomId(`games:tvdeny:${row.id}`).setTitle('Deny this question')
      .addComponents(input('reason', 'Reason (optional, sent to the member)', TextInputStyle.Paragraph, 200, { required: false })));
  },
  async tvdeny(i, [id]) {
    if (!isStaff(i.member, i.guildId)) return i.reply(eph('Only moderators can deny trivia questions.'));
    const out = await decide(i.guild, id, 'deny', { by: { id: i.user.id, name: i.member?.displayName || i.user.username }, reason: i.fields.getTextInputValue('reason') });
    return i.reply(eph(out.error ? out.error : '❌ Denied. The member got a message with your reason.'));
  },
};

function suggestCommand(SlashCommandBuilder) {
  return {
    data: new SlashCommandBuilder().setName('trivia').setDescription('Trivia questions: suggest one for /game trivia').setDMPermission(false)
      .addSubcommand((sc) => sc.setName('suggest').setDescription('Suggest a trivia question (the moderators check it first)')),
    async execute(i) { return openSuggestForm(i); },
  };
}

module.exports = {
  DEFAULT_CATEGORY, STARTING, loadStartingList, answersOf, get, pick, creditLine, listFor, counts, categoriesOf, activeCategory, isStaff,
  builtinItems, ownItems, addOwn, removeOwn, rowToItem, // the list editor
  STARTING_LEVELS, botLevel, levelOf,
  suggestProblem, readForm, decide, edit, reviewEmbed, reviewButtons, components, suggestCommand, openSuggestForm, FIELD,
  _internal: { recent, clean, submit },
};
