/**
 * A member's look of the website, saved to their Discord account so it follows them to every device ("follows the
 * Discord account when logged in, otherwise the browser").
 *
 *  - site_prefs: one row per Discord account (not per server):
 *      theme a theme slug from src/themes.js, or one of the member's own custom themes (NULL = not picked:
 *               the server's public default or Celadon)
 *      mode     auto (follow my device) | light | dark | amoled (NULL = not picked: the device setting)
 *      density  comfortable | compact (NULL = comfortable)
 *
 * Personal data: /privacy info lists it, /privacy delete removes it (src/modules/system.js PERSONAL). Values are checked
 * against the registry here, so nothing else can be stored. Reading is one indexed SELECT per page for someone logged in.
 */
const { db } = require('./db');
const themes = require('./themes');

db.exec(`
CREATE TABLE IF NOT EXISTS site_prefs (
  user_id    TEXT PRIMARY KEY,
  theme      TEXT,
  mode       TEXT,
  density    TEXT,
  updated_at INTEGER NOT NULL
);
`);

const getStmt = db.prepare('SELECT theme, mode, density FROM site_prefs WHERE user_id = ?');

/** The saved look of an account, or null when it never saved one. Unknown values (a theme removed later) read as unset. */
function get(userId) {
  if (!userId) return null;
  const r = getStmt.get(String(userId));
  if (!r) return null;
  const out = { theme: themes.cleanTheme(r.theme), mode: themes.cleanMode(r.mode), density: themes.cleanDensity(r.density) };
  return out.theme || out.mode || out.density ? out : null;
}

/**
 * Saves the parts that are given (a part left out keeps its saved value). Returns the saved look, or null when nothing
 * valid was given. `onlyIfNone`: only when the account has no saved look yet (the login rule: a choice made in the
 * browser before logging in is kept only if the account has none).
 */
function save(userId, look, { onlyIfNone = false, web = false } = {}) {
  if (!userId || !look) return null;
  const clean = { theme: pickable(userId, look.theme, { web }), mode: themes.cleanMode(look.mode), density: themes.cleanDensity(look.density) };
  if (!clean.theme && !clean.mode && !clean.density) return null;
  const id = String(userId);
  return db.transaction(() => {
    const before = get(id);
    if (onlyIfNone && before) return null;
    const next = { theme: clean.theme || before?.theme || null, mode: clean.mode || before?.mode || null, density: clean.density || before?.density || null };
    db.prepare(`INSERT INTO site_prefs (user_id, theme, mode, density, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET theme = excluded.theme, mode = excluded.mode, density = excluded.density, updated_at = excluded.updated_at`)
      .run(id, next.theme, next.mode, next.density, Date.now());
    return next;
  })();
}

/**
 * A theme this account may pick as its look: a built-in one, or one of its own custom themes (never another member's,
 * whatever id is sent). `web`: only one that passes every website check (the website picker; a theme that fails is kept
 * for the cards, never used as a website look until fixed). /preferences in Discord picks without `web`: the cards use
 * it, the website shows the house look until it is fixed.
 */
function pickable(userId, id, { web = false } = {}) {
  if (themes.isTheme(id)) return id;
  const t = themes.isCustomId(id) ? require('./customthemes').canUse(id, { userId }) : null;
  return t && (!web || t.use.includes('ui')) ? id : null;
}
/** A theme id that may colour the website (a built-in one, or a custom theme that passes every check), else null. */
function webTheme(id) {
  if (themes.isTheme(id)) return id;
  const t = themes.isCustomId(id) ? themes.resolve(id) : null;
  return t && t.use.includes('ui') ? id : null;
}

/** The theme a server picked for its public pages (Server settings → Bot personalizer), or null for the house look. */
function pageTheme(settings) {
  return webTheme(settings?.system?.pageTheme) || null;
}

/**
 * The member's personal theme for their own rank card and quote cards, in every server. It IS the theme of their
 * website look. Celadon (the house look and the default, which many accounts saved just by switching light/dark) leaves
 * the cards as they are: null. Any other theme: its id.
 */
function cardTheme(userId) {
  const look = get(userId);
  return look?.theme && look.theme !== themes.DEFAULT ? look.theme : null;
}

module.exports = { get, save, pageTheme, cardTheme, pickable, webTheme };
