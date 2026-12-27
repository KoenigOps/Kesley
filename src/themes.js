/**
 * The theme registry.
 *
 * One place for every theme: the theme data as code. Everything reads from here: the website's CSS (`cssText()`, served
 * as /static/themes.css), the theme picker in the options panel, the saved choices (by slug), and later the canvas code
 * (rank and quote cards, covers, the gradient map) and the bot's embed colours.
 *
 * GTN, one block per theme:
 *   theme <slug> #<nn> <mood>
 *     ramp    s0 s1 s2 s3 s4             stops 0/25/50/75/100 %, 180°
 *     light   accent A / on T · heading H · wash = the two lightest stops (soft corners)
 *     dark    accent A / on T · heading H · wash = the two darkest stops
 *     amoled  as dark, page and panels #000000, washes very faint, hairline borders
 *     embed   E                           the one colour Discord shows on an embed's side bar
 *     card    plate | ink X               how text goes on a gradient picture
 *     use     ui card embed chart-no      where the theme may be used
 *
 * Rules: Celadon is the house look and the default; all themes are free for everyone; a theme TINTS the site (washes,
 * accent, headings, buttons, tab pills, links) and body text stays the neutral ink; status colours (success, warning,
 * danger) never change with a theme; the accessibility options win over a theme. The values are measured by a test
 * against the site's real backgrounds and panels in all three modes.
 *
 * Set after measuring against the real CSS:
 *  - Summer Slice light heading 1F7A4C (5.17:1 on the light page) → 19633E (7.05:1), the nearest passing step.
 *  - Blush light heading 7A4A57 (6.93:1 on the light page #FBFCFB) → 794956 (7.04:1), the nearest passing step.
 *  - Celadon light accent 6FC491 (2.05:1 against the page) is kept as it is (the house look); buttons, toggles and the
 *    selected tab get a 1 px edge in `edge` (3:1 or more), so their shape is still clear. The one allowed exception.
 *
 * Room for 1b: `custom` is a reserved slug (the custom theme builder adds member and server themes, checked with
 * `problems()`, the same measurements as the built-in ones). Nothing here reads the database.
 */
'use strict';

const MODES = ['light', 'dark', 'amoled'];
// what a member can pick in the mode picker ("auto" = follow my device: light or dark, never AMOLED by itself)
const MODE_CHOICES = ['auto', 'light', 'dark', 'amoled'];
const DENSITIES = ['comfortable', 'compact'];
const DEFAULT = 'celadon';
const RESERVED = ['custom']; // 1b: the custom theme builder
/**
 * A custom theme's id is "c-" + 6 random lower-case letters or digits (c-k4x9q2): 8 characters, so it fits the quote
 * card's 16, can't be counted or guessed, is never used twice, and can't clash with a built-in slug (none has a "-" in
 * second place). The rows live in the database (src/customthemes.js), which plugs in here with setCustomLookup(); this
 * file still reads no database itself.
 */
const CUSTOM_ID = /^c-[a-z0-9]{6}$/;
const isCustomId = (id) => typeof id === 'string' && CUSTOM_ID.test(id);
let customLookup = null;
/** src/customthemes.js gives the registry a way to find a custom theme by id (null when there is none). */
const setCustomLookup = (fn) => { customLookup = typeof fn === 'function' ? fn : null; };

// The site's real backgrounds (src/dashboard/public/style.css). Light: page `--bg` and panels; dark: page, panels and
// the second panel colour; AMOLED: pure black everywhere. A test checks these against the CSS.
const SURFACES = {
  light: { bg: 'fbfcfb', panel: 'ffffff', panel2: 'edf3ef' },
  dark: { bg: '111615', panel: '181f1d', panel2: '212a27' },
  amoled: { bg: '000000', panel: '000000', panel2: '0c0c0c' },
};
// body text stays the neutral ink of the current look in every theme (AMOLED uses the dark mode's)
const INK = {
  light: { text: '17231d', muted: '5d7167' },
  dark: { text: 'ecf2ee', muted: '8fa097' },
  amoled: { text: 'ecf2ee', muted: '8fa097' },
};

// light: [accent, on, heading]; dark (and AMOLED): [accent, on, heading]. `111` = #111111, `fff` = white.
// Celadon's values are the real CSS (style.css: `--accent`, `--on-accent`, `--ink`, `--link`, the washes).
const RAW = [
  ['celadon', 0, 'Celadon', 'house', '1c3b2b 6fc491 9bd8b2 f2924a dc6f1c', ['6fc491', '0b2216', '1c3b2b'], ['9bd8b2', '0d2017', 'd9f0e1'], '9bd8b2', 'plate', 'ui card embed'],
  ['northern-drift', 1, 'Northern Drift', 'night', '0b1033 3b1e8a 2e8bc0 4ff0b4 d6ffe9', ['2e8bc0', '111', '0b1033'], ['4ff0b4', '111', 'd6ffe9'], '2e8bc0', 'plate', 'ui card embed'],
  ['marmalade', 2, 'Marmalade', 'warm', 'fff1b8 ffc24b ff8a3d f2545b 8e1f4a', ['f2545b', '111', '8e1f4a'], ['ff8a3d', '111', 'fff1b8'], 'f2545b', 'plate', 'ui card embed'],
  ['summer-slice', 3, 'Summer Slice', 'fresh', 'ffe3e3 ff8fa3 ff4d6d 6fd08c 1f7a4c', ['ff4d6d', '111', '19633e'], ['ff4d6d', '111', 'ffe3e3'], 'ff4d6d', 'plate', 'ui card embed chart-no'],
  ['tidepool', 4, 'Tidepool', 'calm', 'f2fff9 c7f2e3 8fd9c4 5ba7a0 2f5d62', ['2f5d62', 'fff', '2f5d62'], ['8fd9c4', '111', 'f2fff9'], '5ba7a0', 'plate', 'ui card embed'],
  ['dune', 6, 'Dune', 'earthy', 'fff5e1 f4d6a0 e0a96d b5674d 5e3023', ['b5674d', '111', '5e3023'], ['e0a96d', '111', 'fff5e1'], 'b5674d', 'plate', 'ui card embed'],
  ['wisteria', 7, 'Wisteria', 'soft', 'f6f0ff dcc8ff b49cff 7c6cf2 3b2e9e', ['7c6cf2', '111', '3b2e9e'], ['b49cff', '111', 'f6f0ff'], '7c6cf2', 'plate', 'ui card embed'],
  ['peach-fizz', 8, 'Peach Fizz', 'warm', 'ffe5d9 ffb4a2 ff6f61 e63e6d 6b1e4f', ['e63e6d', '111', '6b1e4f'], ['ff6f61', '111', 'ffe5d9'], 'e63e6d', 'plate', 'ui card embed'],
  ['fjord', 9, 'Fjord', 'cool', 'e0f7ff 7fd4f5 2a8fd8 1446a0 0a1a4a', ['1446a0', 'fff', '0a1a4a'], ['2a8fd8', '111', 'e0f7ff'], '2a8fd8', 'plate', 'ui card embed'],
  ['fern', 10, 'Fern', 'earthy', 'f7f3e3 dce6b8 a9c97a 5e8f4a 24452c', ['5e8f4a', '111', '24452c'], ['a9c97a', '111', 'f7f3e3'], '5e8f4a', 'plate', 'ui card embed'],
  // Bubblegum's embed colour d6b8ff (1.73:1 on Discord's light theme) → af97d1, the nearest step that reaches 2.5:1 on
  // both Discord themes (2.57 light, 4.92 dark). Only the embed bar; the ramp stays.
  ['bubblegum', 11, 'Bubblegum', 'pastel', 'ffd6ec ffb3de d6b8ff a9c8ff c9f2ff', ['b5179e', 'fff', '1a1a1a'], ['ffb3de', '111', 'c9f2ff'], 'af97d1', 'ink 111111', 'ui card embed'],
  ['ember', 12, 'Ember', 'dark', '0d0d0d 3a0a0a a10e0e ff4d1c ffb347', ['a10e0e', 'fff', '0d0d0d'], ['ff4d1c', '111', 'ffb347'], 'ff4d1c', 'plate', 'ui card embed'],
  ['carnival', 13, 'Carnival', 'bold', 'ffe14d ff9f1c ff4f79 b5179e 5a189a', ['b5179e', 'fff', '5a189a'], ['ff4f79', '111', 'ffe14d'], 'ff4f79', 'plate', 'ui card embed'],
  ['slate', 14, 'Slate', 'neutral', 'f1f5f9 cbd5e1 94a3b8 475569 0f172a', ['475569', 'fff', '0f172a'], ['94a3b8', '111', 'f1f5f9'], '94a3b8', 'plate', 'ui card embed'],
  ['blush', 15, 'Blush', 'elegant', 'fff4ec f8d7c9 e8a598 c27c7e 7a4a57', ['c27c7e', '111', '794956'], ['e8a598', '111', 'fff4ec'], 'c27c7e', 'plate', 'ui card embed'],
  ['black-cherry', 16, 'Black Cherry', 'deep', 'ffe4e1 f28882 c0262e 6e0f1a 2a0a0d', ['c0262e', 'fff', '2a0a0d'], ['f28882', '111', 'ffe4e1'], 'f28882', 'plate', 'ui card embed'],
  ['arcade', 17, 'Arcade', 'neon', '00f5d4 00bbf9 4361ee 9b5de5 f15bb5', ['4361ee', 'fff', '1a1a1a'], ['00f5d4', '111', '00f5d4'], '9b5de5', 'ink 111111 large', 'ui card embed'],
  ['kingfisher', 18, 'Kingfisher', 'jewel', '0b3d2e 0f7b6c 1c9bb8 3e5fd9 2a1e7a', ['0f7b6c', 'fff', '2a1e7a'], ['1c9bb8', '111', 'f2f5f7'], '1c9bb8', 'ink ffffff large', 'ui card embed'],
  ['amethyst', 19, 'Amethyst', 'vivid', 'f3e8ff c084fc 9333ea 6b21a8 2e1065', ['9333ea', 'fff', '2e1065'], ['c084fc', '111', 'f3e8ff'], 'c084fc', 'plate', 'ui card embed'],
  ['nightshade', 20, 'Nightshade', 'night', '0a0a1f 2a1650 7b2cbf e05297 ffc2e0', ['7b2cbf', 'fff', '0a0a1f'], ['e05297', '111', 'ffc2e0'], 'e05297', 'plate', 'ui card embed'],
];
/**
 * 13 pride themes, a group of their own ("Pride"). The ramp is the flag's own colours in the flag's order (colours
 * only: no chevron, ring or other shape is drawn). Where a flag colour misses a website role, the role is an own shade
 * of that flag colour (the nearest passing step, as the custom builder's "Apply fix" makes it); every value is measured
 * by tests. All `plate` (text on a gradient picture sits on the measured plate). `chart-no` on Rainbow and Progress:
 * they hold red and green, which stay decoration only, so their charts use the fixed blue and violet, as Summer
 * Slice's. Slugs are the plain names (at most 11 characters: the quote card's look code allows 16). Columns as RAW,
 * plus a one-line description (Discord menus and the website picker).
 */
const PRIDE_RAW = [
  ['rainbow', 'Rainbow', 'e40303 ffed00 008026 24408e 732982', ['24408e', 'fff', '732982'], ['ff8c00', '111', 'ffed00'], '935a9f', 'ui card embed chart-no', 'The six-stripe rainbow flag'],
  ['progress', 'Progress', '5bcefa f5a9b8 ff8c00 008026 732982', ['732982', 'fff', '774e17'], ['5bcefa', '111', 'f5a9b8'], 'f58600', 'ui card embed chart-no', 'The Progress pride flag'],
  ['trans', 'Trans', '5bcefa f5a9b8 ffffff f5a9b8 5bcefa', ['449bbc', '111', '295d70'], ['5bcefa', '111', 'f5a9b8'], '4cadd2', 'ui card embed', 'The transgender flag'],
  ['bi', 'Bi', 'd60270 d60270 9b4f96 0038a8 0038a8', ['d60270', 'fff', '0038a8'], ['d60270', 'fff', 'c69bc3'], 'd70773', 'ui card embed', 'The bisexual flag'],
  ['pan', 'Pan', 'ff218c ff218c ffd800 21b1ff 21b1ff', ['ff218c', '111', 'a6155b'], ['ff218c', '111', 'ffd800'], 'ff218c', 'ui card embed', 'The pansexual flag'],
  ['lesbian', 'Lesbian', 'd52d00 ff9a56 ffffff d362a4 a30262', ['d362a4', '111', 'a30262'], ['ff9a56', '111', 'ffffff'], 'd362a4', 'ui card embed', 'The five-stripe lesbian flag'],
  // The gay men's flag (in /image flag); its 7 stripes cut to 5, as the others
  ['gay', 'Gay', '078d70 26ceaa ffffff 7bade2 3d1a78', ['078d70', '111', '3d1a78'], ['26ceaa', '111', 'ffffff'], '078d70', 'ui card embed', 'The gay men’s flag'],
  ['nonbinary', 'Nonbinary', 'fcf434 ffffff 9c59d1 2c2c2c 2c2c2c', ['9957cd', 'fff', '2c2c2c'], ['fcf434', '111', 'ffffff'], '9c59d1', 'ui card embed', 'The nonbinary flag'],
  ['asexual', 'Asexual', '000000 a3a3a3 ffffff 800080 800080', ['800080', 'fff', '800080'], ['a142a1', 'fff', 'ffffff'], 'a3a3a3', 'ui card embed', 'The asexual flag'],
  ['aromantic', 'Aromantic', '3da542 a7d379 ffffff a9a9a9 000000', ['3da542', '111', '256328'], ['3da542', '111', 'a7d379'], '3da542', 'ui card embed', 'The aromantic flag'],
  ['genderfluid', 'Genderfluid', 'ff76a4 ffffff c011d7 000000 2f3cbe', ['c011d7', 'fff', '2f3cbe'], ['c011d7', 'fff', 'ffffff'], 'c011d7', 'ui card embed', 'The genderfluid flag'],
  ['agender', 'Agender', '000000 bcc4c7 b7f684 bcc4c7 000000', ['759d54', '111', '000000'], ['b7f684', '111', 'b7f684'], '82af5e', 'ui card embed', 'The agender flag'],
  ['intersex', 'Intersex', 'ffd800 ffd800 7902aa ffd800 ffd800', ['7902aa', 'fff', '7902aa'], ['ffd800', '111', 'ffd800'], '9f49c2', 'ui card embed', 'The intersex flag'],
  ['ally', 'Ally', '000000 ffffff 000000 ffffff 000000', ['732982', 'fff', '000000'], ['ff8c00', '111', 'ffffff'], '935a9f', 'ui card embed', 'The ally flag (with the rainbow as its accent)'],
];
/** The groups of built-in themes, in the order the pickers show them. */
const GROUPS = [{ key: 'main', label: 'Themes' }, { key: 'pride', label: 'Pride' }];

// ---------- colour maths (WCAG 2.x) ----------
const norm = (h) => {
  let s = String(h || '').replace(/^#/, '').toLowerCase();
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/.test(s)) throw new Error(`not a colour: ${h}`);
  return s;
};
const rgb = (h) => { const s = norm(h); return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)); };
const toHex = (c) => c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
const luminance = (h) => {
  const [r, g, b] = rgb(h).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio of two colours, 1 to 21 */
const contrast = (a, b) => { const x = luminance(a); const y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
/** a colour laid over another with this much opacity (0–1) */
const over = (top, under, alpha) => { const t = rgb(top); const u = rgb(under); return toHex(t.map((v, i) => v * alpha + u[i] * (1 - alpha))); };
/** mixed toward white (k > 0) or black (k < 0) */
const shade = (h, k) => toHex(rgb(h).map((v) => (k >= 0 ? v + (255 - v) * k : v * (1 + k))));
const rgba = (h, a) => `rgba(${rgb(h).join(', ')}, ${a})`;
const hash = (h) => `#${norm(h)}`;
const expandOn = (o) => (o === '111' ? '111111' : o === 'fff' ? 'ffffff' : norm(o));

// how strong the corner washes are, per mode (Celadon keeps its own)
const WASH_ALPHA = { light: [0.3, 0.2], dark: [0.2, 0.14], amoled: [0.08, 0.05] };
// the washes are radial gradients centred just off screen (style.css); the most of their colour they reach on screen is
// at the window's corners: 63 % (top left) and 68 % (bottom right). Measured with the larger of the two.
const WASH_REACH = 0.68;
// what a role must reach (WCAG): accent 3:1 against the page and panels (non-text: buttons, toggles, selected tabs),
// text on the accent 4.5:1, headings 7:1 (AAA; also used for small bold text), links in running text 4.5:1
const MIN = { accent: 3, on: 4.5, heading: 7, link: 4.5, edge: 3 };

/**
 * The roles of one theme in one mode. `link` is the accent where it reaches 4.5:1 against the page and panels, else the
 * heading colour (links in running text use the heading colour where the accent is under 4.5:1). `edge` is the colour
 * of a 1 px edge on accent-filled controls: the accent itself where it reaches 3:1, else the nearest darker (light) or
 * lighter (dark) step that does (only Celadon light needs one).
 */
function rolesFor(t, mode) {
  const src = mode === 'light' ? t.light : t.dark;
  const surf = SURFACES[mode];
  const against = (c) => Math.min(contrast(c, surf.bg), contrast(c, surf.panel));
  const accent = src.accent;
  let link = src.link || (against(accent) >= MIN.link ? accent : src.heading);
  if (mode === 'amoled' && t.slug === DEFAULT) link = t.dark.link || accent;
  let edge = accent;
  for (let k = 0; against(edge) < MIN.edge && k < 1; k += 0.01) edge = shade(accent, mode === 'light' ? -k : k);
  // washes: (light: the two lightest stops, dark: the two darkest); Celadon keeps its own washes
  const byLum = [...t.ramp].sort((a, b) => luminance(b) - luminance(a));
  const pair = t.washes ? t.washes[mode === 'light' ? 'light' : 'dark'] : (mode === 'light' ? [byLum[0], byLum[1]] : [byLum[4], byLum[3]]);
  // the strength: the mode's default, lowered where needed so that body text (4.5:1) and headings (7:1) stay readable
  // where a wash is strongest on screen (the window's corners: WASH_REACH of its colour, see below)
  const alpha = (t.washAlpha ? t.washAlpha[mode] : WASH_ALPHA[mode]).map((a, i) => {
    let x = a;
    const ok = (al) => {
      const under = over(pair[i], surf.bg, al * WASH_REACH);
      const m = 0.03; // a small margin: the browser mixes the colours a little differently than this rounded hex
      return contrast(INK[mode].text, under) >= MIN.link + m && contrast(INK[mode].muted, under) >= MIN.link + m && contrast(src.heading, under) >= MIN.heading + m;
    };
    while (x > 0 && !ok(x)) x = Math.round((x - 0.01) * 100) / 100;
    return x;
  });
  return {
    accent, on: src.on, heading: src.heading, link, edge,
    hover: shade(accent, mode === 'light' ? -0.12 : 0.15),
    soft: [accent, mode === 'light' ? 0.18 : 0.13],
    tint: mode === 'light' ? over(accent, surf.panel, 0.1) : [accent, mode === 'amoled' ? 0.08 : 0.06],
    wash: [[pair[0], alpha[0]], [pair[1], alpha[1]]],
  };
}

function build(row) {
  const [slug, num, name, mood, ramp, light, dark, embed, card, use, group = 'main', desc = ''] = row;
  const t = {
    slug, num, name, mood, group, desc,
    ramp: ramp.split(' ').map(norm),
    light: { accent: norm(light[0]), on: expandOn(light[1]), heading: norm(light[2]) },
    dark: { accent: norm(dark[0]), on: expandOn(dark[1]), heading: norm(dark[2]) },
    embed: norm(embed),
    card: card.startsWith('ink') ? { plate: false, ink: norm(card.split(' ')[1]), largeOnly: card.endsWith('large') } : { plate: true },
    use: use.split(' '),
  };
  if (slug === DEFAULT) {
    // the house look, written from the real CSS: links in light mode are a deeper green than the accent, the washes are
    // the celadon and orange of style.css, and they are softer than the other themes' washes
    t.light.link = '247a52';
    t.dark.link = '9bd8b2';
    t.washes = { light: ['6fc491', 'dc6f1c'], dark: ['9bd8b2', 'f2924a'] };
    t.washAlpha = { light: [0.16, 0.07], dark: [0.07, 0.05], amoled: [0.04, 0.03] };
    t.house = true;
  }
  t.modes = Object.fromEntries(MODES.map((m) => [m, rolesFor(t, m)]));
  return Object.freeze(t);
}

// A pride row has no card number and its own group; the mood shown next to its name is "pride"
const prideRow = ([slug, name, ramp, light, dark, embed, use, desc]) => [slug, 0, name, 'pride', ramp, light, dark, embed, 'plate', use, 'pride', desc];
const THEMES = [...RAW, ...PRIDE_RAW.map(prideRow)].map(build);
const BY_SLUG = new Map(THEMES.map((t) => [t.slug, t]));

const get = (slug) => BY_SLUG.get(slug) || null;
/** A built-in theme's slug (the registry's own list; custom themes are not "built-in"). */
const isTheme = (slug) => typeof slug === 'string' && BY_SLUG.has(slug);
/**
 * A theme id as it is READ back (a saved choice): a built-in slug or a custom theme that still exists, else null. A
 * deleted custom theme reads as "not picked" everywhere, so the house look or the plain card takes over (never a crash).
 * Whether someone may PICK a custom theme is checked where it is saved (src/customthemes.js canUse()).
 */
const cleanTheme = (slug) => (isTheme(slug) ? slug : isCustomId(slug) && resolve(slug) ? slug : null);
const cleanMode = (m) => (MODE_CHOICES.includes(m) ? m : null);
const cleanDensity = (d) => (DENSITIES.includes(d) ? d : null);

/**
 * Every role of every mode that fails its measurement, as text (empty = all pass). Used by the test and, in 1b, by the
 * custom theme builder (a theme that fails can't be used on the website).
 */
function problems(t) {
  return measure(t).filter((m) => !m.pass).map((m) => m.text);
}
/**
 * Every website role of every mode, measured (problems() is the failing part of this, as text). One entry per role and
 * mode: { mode, role, color, ratio, min, pass, text } (ratio = the lower of page and panel; for `on`, against the
 * accent). The custom theme builder shows these in plain words and offers the nearest passing step (nearestPass()).
 */
function measure(t) {
  const out = [];
  for (const mode of MODES) {
    const r = t.modes[mode];
    const s = SURFACES[mode];
    const page = [s.bg, s.panel];
    const onPage = (c) => Math.min(...page.map((b) => contrast(c, b)));
    const add = (role, color, ratio, min, text, exempt = false) => out.push({ mode, role, color, ratio: Math.round(ratio * 100) / 100, min, pass: exempt || ratio >= min, text });
    add('accent', r.accent, onPage(r.accent), MIN.accent, `${t.slug} ${mode}: accent #${r.accent} under ${MIN.accent}:1 against the page`, t.slug === DEFAULT && mode === 'light');
    add('edge', r.edge, onPage(r.edge), MIN.edge, `${t.slug} ${mode}: edge #${r.edge} under ${MIN.edge}:1`);
    add('on', r.on, contrast(r.on, r.accent), MIN.on, `${t.slug} ${mode}: text on the accent #${r.on} on #${r.accent} under ${MIN.on}:1`);
    add('heading', r.heading, onPage(r.heading), MIN.heading, `${t.slug} ${mode}: heading #${r.heading} under ${MIN.heading}:1`);
    add('link', r.link, onPage(r.link), MIN.link, `${t.slug} ${mode}: link #${r.link} under ${MIN.link}:1`);
  }
  return out;
}

// The light look of the base CSS (style.css: the `[data-theme="light"]` block). Without scripts a page has no
// data-theme, so the device setting decides with these (dark is the base). A test checks they are the same as
// style.css. `--float-shade` is the soft shadow under the floating Save button (it was typed in style.css).
const BASE_LIGHT = {
  '--bg': '#fbfcfb', '--panel': '#ffffff', '--panel-2': '#edf3ef', '--border': '#dce6e0', '--text': '#17231d', '--muted': '#5d7167',
  '--accent': '#6fc491', '--accent-hover': '#58b57c', '--on-accent': '#0b2216', '--accent-soft': 'rgba(111, 196, 145, .18)',
  '--orange': '#dc6f1c', '--link': '#247a52', '--green': '#2f9e63', '--red': '#d23b40', '--warn': '#b7791f', '--danger-text': '#c0282d', '--ok-text': '#1f7d4b',
  '--switch-off': '#c3d0c9', '--topbar': 'rgba(255, 255, 255, .86)', '--input': '#f7faf8', '--tip': '#ffffff', '--shadow': '0 8px 24px rgba(30, 60, 45, .12)',
  '--ink': '#1c3b2b', '--wash-1': 'rgba(111, 196, 145, .16)', '--wash-2': 'rgba(220, 111, 28, .07)', '--tint': '#eef6f1', '--rule': '#e1eae4',
};
const STATUS_VARS = ['--green', '--red', '--warn', '--danger-text', '--ok-text', '--orange'];

// ---------- CSS ----------
// The selectors only apply without the high-contrast option (it has its own palette and wins over a theme), and Celadon
// in light and dark needs no rule (it IS the base CSS; a test checks the two agree).
const NOT_HC = ':not([data-a11y-contrast])';
function varsFor(t, mode) {
  const r = t.modes[mode];
  const v = {
    '--accent': hash(r.accent), '--accent-hover': hash(r.hover), '--on-accent': hash(r.on), '--accent-soft': rgba(r.soft[0], r.soft[1]),
    '--accent-edge': hash(r.edge), '--link': hash(r.link), '--ink': hash(r.heading),
    '--tint': Array.isArray(r.tint) ? rgba(r.tint[0], r.tint[1]) : hash(r.tint),
    '--wash-1': rgba(r.wash[0][0], r.wash[0][1]), '--wash-2': rgba(r.wash[1][0], r.wash[1][1]),
  };
  return v;
}
const block = (sel, vars) => `${sel} { ${Object.entries(vars).map(([k, v]) => `${k}: ${v};`).join(' ')} }`;

/** The website rules of one theme (one per mode; Celadon light and dark are the base CSS). Also custom themes. */
function uiRules(t) {
  const lines = [];
  for (const mode of MODES) {
    if (t.slug === DEFAULT && mode !== 'amoled') continue;
    // no data-gt (a page drawn before any choice, without scripts) is Celadon
    const sel = mode === 'amoled'
      ? (t.slug === DEFAULT ? `html[data-amoled]:not([data-gt])${NOT_HC}, ` : '') + `html[data-amoled][data-gt="${t.slug}"]${NOT_HC}`
      : `html[data-gt="${t.slug}"][data-theme="${mode}"]${NOT_HC}`;
    lines.push(block(sel, varsFor(t, mode)));
  }
  return lines;
}

/** The whole theme stylesheet (served once, kept in memory: about 12 KB). */
let cssCache = null;
function cssText() {
  if (cssCache) return cssCache;
  const lines = [
    '/* Generated from src/themes.js (the theme registry). Do not edit: change the registry. */',
    ':root { --float-shade: rgba(20, 50, 35, .14); }',
    // without scripts: the device setting (light here; dark is the base CSS). Celadon, with its edge.
    `@media (prefers-color-scheme: light) { ${block('html:not([data-theme])', { 'color-scheme': 'light', ...BASE_LIGHT, '--accent-edge': hash(get(DEFAULT).modes.light.edge) })} }`,
    // AMOLED: pure black page and panels, hairline borders, no shadows; the dark mode's neutral text
    block(`html[data-amoled]${NOT_HC}`, {
      '--bg': '#000000', '--panel': '#000000', '--panel-2': hash(SURFACES.amoled.panel2), '--border': '#2e2e2e', '--rule': '#2e2e2e',
      '--input': '#000000', '--tip': '#000000', '--topbar': 'rgba(0, 0, 0, .9)', '--switch-off': '#3a3a3a', '--shadow': 'none',
    }),
  ];
  for (const t of THEMES) lines.push(...uiRules(t));
  // Celadon light: the accent stays the house green, with an edge on filled controls
  lines.push(block(`html[data-theme="light"]${NOT_HC}:not([data-gt]), html[data-theme="light"][data-gt="${DEFAULT}"]${NOT_HC}`, { '--accent-edge': hash(get(DEFAULT).modes.light.edge) }));
  // The picker tiles' five-colour strips (the options panel on every page, the Bot personalizer): one rule per built-in
  // theme here (cached once) instead of an inline style on every tile of every page (33 tiles: about 5 KB less HTML per
  // page, which keeps the home page light with the 13 pride tiles)
  for (const t of THEMES) lines.push(`.tg-sw[data-sw="${t.slug}"] { background: linear-gradient(90deg, ${t.ramp.map((c, i) => `#${c} ${i ? '0 ' : ''}${(i + 1) * 20}%`).join(', ')}); }`);
  cssCache = lines.join('\n') + '\n' + pictureCss(); // pictures and charts
  return cssCache;
}

/** What the picker shows: one entry per theme (the 5 stops for its swatch strip). */
const pickerList = () => THEMES.map((t) => ({ slug: t.slug, name: t.name, mood: t.mood, ramp: t.ramp.map(hash), house: Boolean(t.house), group: t.group, desc: t.desc }));
/** The picker's entries per group ([{ key, label, list }]), for the website's grids with a heading per group. */
const pickerGroups = (list = pickerList()) => GROUPS.map((g) => ({ ...g, list: list.filter((t) => (t.group || 'main') === g.key) })).filter((g) => g.list.length);

// ======================================================================================================================
// The themes in the pictures the bot draws, its embeds and the charts. Everything below takes "a theme id" (a slug of
// the registry; custom themes plug in through `resolve()`), and only ever a value that `resolve()` accepted, so no
// colour typed by a member reaches a picture or a page.
// ======================================================================================================================

/** The bot's house embed colour (util.COLORS.primary, Celadon): what a server that picked no theme keeps. */
const EMBED_HOUSE = 0x9bd8b2;
/**
 * A theme id → its theme, or null. The one door: a built-in slug, or a custom theme's id, found through the lookup
 * src/customthemes.js plugs in (a deleted one is null, so every caller falls back to plain / Celadon). A theme object
 * the registry built is passed through as it is (the CSS and preview code hand those around).
 */
function resolve(id) {
  if (id && typeof id === 'object') return id.slug && id.modes ? id : null;
  if (typeof id !== 'string') return null;
  const t = get(id);
  if (t) return t;
  if (!isCustomId(id)) return null;
  if (!customLookup) { try { require('./customthemes'); } catch { return null; } } // only a custom id loads the table
  try { return customLookup ? customLookup(id) || null : null; } catch { return null; }
}
/**
 * The key of a theme in the caches: a custom theme's key holds its colours, so an edit (or a builder draft that is not
 * saved yet) is a new key and shows at once.
 */
const cacheKey = (t) => (t.custom ? `${t.slug}@${t.ramp.join('')}${t.light.accent}${t.light.heading}${t.dark.accent}${t.dark.heading}` : t.slug);
/** The embed colour of a theme as Discord wants it (a number), or null for no / an unknown theme. */
const embedColor = (id) => { const t = resolve(id); return t ? parseInt(t.embed, 16) : null; };

// ---------- the gradient of a picture: the 5 stops at 0/25/50/75/100 %, 180° (top to bottom), mixed in sRGB ----------
const mix = (a, b, f) => toHex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * f));
/** The ramp's colour at f (0 = the first stop, 1 = the last), as the canvas draws it (straight sRGB between stops). */
function rampAt(t, f) {
  const x = Math.max(0, Math.min(1, f)) * (t.ramp.length - 1);
  const i = Math.min(t.ramp.length - 2, Math.floor(x));
  return mix(t.ramp[i], t.ramp[i + 1], x - i);
}
/** n + 1 colours along the whole ramp (every colour text could sit on, for the measurements). */
const rampSamples = (t, n = 40) => Array.from({ length: n + 1 }, (_, k) => rampAt(t, k / n));

/**
 * How text goes on a gradient picture of this theme. variant 'dark': white text on a black plate; 'light': near-black
 * text on a white plate. The plate's opacity is the lowest (from 0.6, so the picture still shows through) at which the
 * text, the soft second line and (dark) the theme's accent stay readable over EVERY colour of the ramp: text and the
 * second line 4.5:1, the accent 3:1 (large numbers, bars, the avatar ring); light: the accent is the light heading
 * (text colour, 4.5:1). A theme whose card rule is `ink X` (not "large") takes its text straight on the gradient in the
 * light variant: no plate (Bubblegum). `largeOnly` inks (Arcade, Kingfisher) still get a plate: every card has small
 * text too. Measured again on the drawn pixels by a test.
 */
const CARD_TEXT = { dark: { plate: '000000', ink: 'ffffff', soft: 'c8c8c8' }, light: { plate: 'ffffff', ink: '111111', soft: '474747' } };
const CARD_MIN = { text: 4.5, accent: 3 };
const CARD_MARGIN = 0.1; // the canvas mixes a little differently than these rounded colours
const cardCache = new Map();
function cardText(id, variant = 'dark') {
  const t = resolve(id);
  if (!t) return null;
  const v = variant === 'light' ? 'light' : 'dark';
  const key = `${cacheKey(t)}|${v}`;
  if (cardCache.has(key)) return cardCache.get(key);
  const base = CARD_TEXT[v];
  let accent = v === 'dark' ? t.modes.dark.accent : t.light.heading;
  // A custom theme's card accent is moved to the nearest step that a full plate still reaches (3:1 dark, 4.5:1 light),
  // so a picture is readable whatever colours the member picked; the built-in values are never moved
  if (t.custom) accent = nearestPass(accent, (c) => contrast(c, base.plate) >= (v === 'dark' ? CARD_MIN.accent : CARD_MIN.text) + CARD_MARGIN) || accent;
  const samples = rampSamples(t);
  let out;
  if (v === 'light' && !t.card.plate && !t.card.largeOnly) {
    // text straight on the gradient in the card's own ink (only where the table allows it for every size)
    out = { plate: null, ink: t.card.ink, soft: t.card.ink, accent: t.card.ink, min: Math.min(...samples.map((s) => contrast(t.card.ink, s))) };
  } else {
    // in plain numbers (no colour strings per step: this runs once per theme at start-up and must stay light on a small machine)
    const lin = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    const lumOf = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const ratio = (x, y) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    const plate = rgb(base.plate);
    const under = samples.map(rgb);
    const L = { ink: luminance(base.ink), soft: luminance(base.soft), accent: luminance(accent) };
    const need = { text: CARD_MIN.text + CARD_MARGIN, accent: (v === 'dark' ? CARD_MIN.accent : CARD_MIN.text) + CARD_MARGIN };
    const ok = (a) => under.every((u) => {
      const l = lumOf(u.map((c, i) => Math.round(plate[i] * a + c * (1 - a)))); // as over() mixes them
      return ratio(L.ink, l) >= need.text && ratio(L.soft, l) >= need.text && ratio(L.accent, l) >= need.accent;
    });
    let a = 0.6;
    while (a < 1 && !ok(a)) a = Math.round((a + 0.01) * 100) / 100;
    // `ok` = the plate reaches the minimums (the custom theme builder refuses a theme where it can't)
    out = { plate: { color: base.plate, alpha: a }, ink: base.ink, soft: base.soft, accent, ok: ok(a) };
  }
  if (out.ok === undefined) out.ok = out.min >= CARD_MIN.text;
  if (cardCache.size > 400) cardCache.delete(cardCache.keys().next().value); // custom themes: keep the cache small
  cardCache.set(key, Object.freeze(out));
  return cardCache.get(key);
}
/** The CSS of a plate (for the website's mock pictures). */
const plateCss = (p) => (p ? rgba(p.color, p.alpha) : 'transparent');

/**
 * The gradient map of /image: a 256-entry table from a pixel's brightness to the theme's colour. The ramp is laid from
 * its darkest end to its lightest (a ramp that runs dark → light is used as it is, light → dark is turned around), so
 * shadows take the dark end and highlights the light end; a flat ramp (Bubblegum, Arcade) keeps its order.
 */
const mapCache = new Map();
function gradientMap(id) {
  const t = resolve(id);
  if (!t) return null;
  const mk = cacheKey(t);
  if (mapCache.has(mk)) return mapCache.get(mk);
  const first = luminance(t.ramp[0]);
  const last = luminance(t.ramp[t.ramp.length - 1]);
  const flip = first > last;
  const lut = Buffer.alloc(256 * 3);
  for (let k = 0; k < 256; k++) {
    const c = rgb(rampAt(t, flip ? 1 - k / 255 : k / 255));
    lut[k * 3] = c[0]; lut[k * 3 + 1] = c[1]; lut[k * 3 + 2] = c[2];
  }
  if (mapCache.size > 60) mapCache.delete(mapCache.keys().next().value); // custom themes: 768 bytes each, a few kept
  mapCache.set(mk, lut);
  return lut;
}

// ---------- charts (Analytics): the dataviz method (validated palette) ----------
// Two categorical series, fixed for every theme (the theme ramps are never series colours: several stops look alike to
// colour-blind readers). Slot 1 blue (the reference palette's slot 1), slot 2 a violet-magenta: orange, green, yellow
// and red were left out (they are, or sit next to, the status colours warning, success and danger), violet beside blue
// fails for colour-blind readers, and the palette's own magentas came within ΔE 9 of the danger red, so the magenta is
// stepped toward violet until it is 15 or more from every status colour. Checked with the dataviz validator (CVD ΔE ≥ 8
// between the two: 11.3 light, 9.8 dark; normal vision ≥ 15: 21.5 / 21.9; lightness band; chroma; 3:1 on the panel) in
// light, dark and AMOLED. The heat map: one blue hue, 5 steps (light: more = darker; dark and AMOLED: more = lighter),
// validated as an ordinal ramp.
const CHART = {
  light: { series: ['257de0', 'a8459e'], heat: ['84b9f3', '519ced', '2370cd', '1757ac', '0e3d7e'], expected: '6b7280' },
  dark: { series: ['338ced', 'c75db5'], heat: ['1757ac', '2370cd', '338ced', '6aabf1', '9dc8f7'], expected: '9ca3af' },
  amoled: { series: ['338ced', 'c75db5'], heat: ['1757ac', '2370cd', '338ced', '6aabf1', '9dc8f7'], expected: '9ca3af' },
};
// the status colours (style.css and util.COLORS): never a chart colour, and a theme's accent too close to one isn't used
const STATUS_HEX = ['2f9e63', 'd23b40', 'b7791f', 'c0282d', '1f7d4b', 'dc6f1c', 'f2924a', '5fbf86', 'e5534b'];
/** OKLab distance ×100 (normal vision), as the dataviz validator measures it. */
function okDistance(a, b) {
  const lab = (h) => {
    const [r, g, bl] = rgb(h).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bl);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bl);
    const q = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bl);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * q, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * q, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * q];
  };
  const A = lab(a); const B = lab(b);
  return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]) * 100;
}
/** OKLab of a colour, optionally as a colour-blind reader sees it (Machado 2009, full strength), as the dataviz validator. */
const MACHADO = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
};
function okLab(h, kind = null) {
  let c = rgb(h).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  if (kind) c = MACHADO[kind].map((r) => Math.min(1, Math.max(0, r[0] * c[0] + r[1] * c[1] + r[2] * c[2])));
  const l = Math.cbrt(0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]);
  const m = Math.cbrt(0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]);
  const q = Math.cbrt(0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * q, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * q, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * q];
}
const labDist = (a, b, kind = null) => { const A = okLab(a, kind); const B = okLab(b, kind); return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]) * 100; };
/** The colour-blind distance of two colours: the smaller of protan and deutan (the dataviz validator's check, ≥ 8). */
const cvdDist = (a, b) => Math.min(labDist(a, b, 'protan'), labDist(a, b, 'deutan'));

/** The nearest step of a colour that reaches `min`:1 on the panel (darker on light, lighter on dark), or null. */
function readable(h, mode, min = 3) {
  const panel = SURFACES[mode === 'light' ? 'light' : 'dark'].panel;
  for (let k = 0; k <= 0.9; k = Math.round((k + 0.02) * 100) / 100) {
    const c = k ? shade(h, mode === 'light' ? -k : k) : norm(h);
    if (contrast(c, panel) >= min) return c;
  }
  return null;
}

/**
 * The chart colours of a theme in one mode.
 *  - solo / series 1: the theme's accent, at the nearest step that reaches 3:1 on the panel (Celadon light 6fc491 → a
 *    darker green); dark and AMOLED share one set (black only adds contrast).
 *  - series 2 (charts that compare two lines): a partner that colour-blind readers can still tell from series 1 (CVD
 *    ΔE ≥ 8, normal vision ≥ 15, 3:1 on the panel): the theme's own ramp stops and other-mode accent first (so it stays
 *    the theme's), else the validated palette candidates; the one furthest apart for colour-blind readers.
 *  - heat map: 5 steps of the accent's hue (light: more = darker; dark: more = lighter), the faintest 2:1 on the panel,
 *    each step at least 0.05 apart in lightness.
 *  - `chart-no` themes (Summer Slice: red beside green) keep the fixed blue / violet-magenta and the blue heat map.
 */
const PARTNERS = {
  light: ['257de0', 'a8459e', '00876c', 'c8407f', '6a4ce2', 'd9601c', '1757ac', '7a5c00'],
  dark: ['338ced', 'c75db5', '14b8a6', 'e24d8b', '9887ef', 'e76624', '6aabf1', 'd4a72c'],
};
const chartCache = new Map();
function chartColors(id, mode) {
  const t = resolve(id) || get(DEFAULT);
  const m = mode === 'light' ? 'light' : 'dark';
  const key = `${cacheKey(t)}|${m}`;
  if (chartCache.has(key)) return chartCache.get(key);
  const fixed = { solo: CHART[m].series[0], series: [...CHART[m].series], heat: [...CHART[m].heat], expected: CHART[m].expected, themed: false };
  let out = fixed;
  const a = t.use.includes('chart-no') ? null : readable(t.modes[m].accent, m);
  if (a) {
    // a partner must look like a colour, not like text: some colour (OKLab chroma ≥ 0.06) and a middle lightness
    const band = m === 'light' ? [0.35, 0.8] : [0.5, 0.9];
    const looksLikeColour = (c) => { const [L, x, y] = okLab(c); return Math.hypot(x, y) >= 0.06 && L >= band[0] && L <= band[1]; };
    const ok = (c) => c && c !== a && looksLikeColour(c) && cvdDist(a, c) >= 8 && labDist(a, c) >= 15;
    const own = [...t.ramp, t.modes[m === 'light' ? 'dark' : 'light'].accent].map((c) => readable(c, m)).filter(ok);
    const pool = own.length ? own : PARTNERS[m].map((c) => readable(c, m)).filter(ok);
    const partner = pool.sort((x, y) => cvdDist(a, y) - cvdDist(a, x))[0] || (cvdDist(a, CHART[m].series[1]) >= 8 ? CHART[m].series[1] : CHART[m].series[0]);
    out = { solo: a, series: [a, partner], heat: heatSteps(a, m) || fixed.heat, expected: CHART[m].expected, themed: true };
  }
  if (chartCache.size > 400) chartCache.delete(chartCache.keys().next().value);
  chartCache.set(key, Object.freeze(out));
  return chartCache.get(key);
}
/** 5 steps of one hue for the heat map (null when the accent can't give them). */
function heatSteps(a, mode) {
  const panel = SURFACES[mode].panel;
  const L = (c) => okLab(c)[0];
  // the faint end: the palest tint (light) / darkest shade (dark) that still reaches 2:1 on the panel
  let faint = null;
  for (let k = 0.9; k >= 0; k = Math.round((k - 0.02) * 100) / 100) {
    const c = shade(a, mode === 'light' ? k : -k);
    if (contrast(c, panel) >= 2) { faint = c; break; }
  }
  if (!faint) return null;
  const strong = shade(a, mode === 'light' ? -0.55 : 0.6); // the far end: much darker (light) / lighter (dark) than the accent
  const steps = [0, 0.25, 0.5, 0.75, 1].map((f) => mix(faint, strong, f));
  const Ls = steps.map(L);
  for (let k = 1; k < 5; k++) if (Math.abs(Ls[k] - Ls[k - 1]) < 0.05 || (mode === 'light' ? Ls[k] >= Ls[k - 1] : Ls[k] <= Ls[k - 1])) return null;
  return steps;
}
/** The colour of a chart with ONE series (kept for older callers): chartColors().solo. */
const chartSolo = (id, mode) => chartColors(id, mode === 'light' ? 'light' : 'dark').solo;

/** The CSS of the theme parts (appended to themes.css): pictures on the website and the chart colours. */
function pictureCss() {
  const lines = ['/* Pictures (quote card example, event headers, Create preview) and the chart colours */'];
  // dark is the base CSS; light by the device without scripts, or picked; AMOLED. Celadon's here (the default look).
  lines.push(block(':root', chartVars('dark', DEFAULT)));
  lines.push(`@media (prefers-color-scheme: light) { ${block('html:not([data-theme])', chartVars('light', DEFAULT))} }`);
  lines.push(block('html[data-theme="light"]', chartVars('light', DEFAULT)));
  lines.push(block('html[data-amoled]', chartVars('amoled', DEFAULT)));
  for (const t of THEMES) lines.push(...pictureRules(t));
  return lines.join('\n') + '\n';
}
/** The chart colours of a theme in a mode as CSS variables (chartColors(): dark and AMOLED share one set). */
function chartVars(mode, id) {
  const c = chartColors(id, mode === 'light' ? 'light' : 'dark');
  return {
    '--series-1': hash(c.series[0]), '--series-2': hash(c.series[1]), '--expected': hash(c.expected), '--chart-solo': hash(c.solo),
    ...Object.fromEntries(c.heat.map((h, i) => [`--heat-${i + 1}`, hash(h)])),
  };
}
/** The picture and chart rules of one theme (its gradient, its plate, its chart colours). Also custom themes. */
function pictureRules(t) {
  const lines = [];
  const gradient = `linear-gradient(180deg, ${t.ramp.map((c, i) => `${hash(c)} ${i * 25}%`).join(', ')})`;
  const sel = t.slug === DEFAULT ? ':root, html[data-gt="celadon"]' : `html[data-gt="${t.slug}"]`;
  lines.push(block(sel, { '--gt-ramp': gradient, '--gt-plate': plateCss(cardText(t, 'dark').plate) }));
  if (t.slug === DEFAULT) return lines; // Celadon's chart colours are the base rules above
  // Every theme's own chart colours (light; dark and AMOLED share one set). The expected line's grey stays from the
  // base rules.
  const themed = (mode) => { const v = chartVars(mode, t); delete v['--expected']; return v; };
  lines.push(block(`html[data-gt="${t.slug}"][data-theme="light"]`, themed('light')));
  lines.push(block(`html[data-gt="${t.slug}"][data-theme="dark"]`, themed('dark'))); // AMOLED is data-theme="dark" too
  return lines;
}

/** The look of a theme for one event header / cover mock on a page (inline style values; registry values only). */
function headerStyle(id) {
  const t = resolve(id);
  if (!t) return null;
  const p = cardText(t, 'dark');
  return {
    gradient: `linear-gradient(180deg, ${t.ramp.map((c, i) => `${hash(c)} ${i * 25}%`).join(', ')})`,
    plate: plateCss(p.plate), ink: hash(p.ink), soft: hash(p.soft), embed: hash(t.embed), name: t.name,
  };
}

// ======================================================================================================================
// Custom themes. The same shape as a built-in theme (5 stops; the roles per mode made by rolesFor(); measured by
// measure()/problems()), built from a row of src/customthemes.js. Nothing a member types reaches CSS or a picture: the
// stops and roles are checked hex colours, the name is only ever printed as escaped text.
// ======================================================================================================================

/**
 * The nearest step of a colour that passes `test` (1 % steps toward black and toward white; the smaller step wins), or
 * null when none does. The builder's "apply fix" and the custom cards' accent use it.
 */
function nearestPass(h, test) {
  const c = norm(h);
  if (test(c)) return c;
  for (let k = 0.01; k <= 1.0001; k = Math.round((k + 0.01) * 100) / 100) {
    const darker = shade(c, -k);
    if (test(darker)) return darker;
    const lighter = shade(c, k);
    if (test(lighter)) return lighter;
  }
  return null;
}
const HEX6 = /^[0-9a-f]{6}$/;
/** A stop or role colour as a member may give it: 6 hex digits (a leading # and upper case are fine), else null. */
const cleanHex = (v) => { const x = String(v ?? '').trim().replace(/^#/, '').toLowerCase(); return HEX6.test(x) ? x : null; };
/** The text on an accent button: near-black or white, whichever reads better (chosen for the member). */
const onFor = (accent) => (contrast('111111', accent) >= contrast('ffffff', accent) ? '111111' : 'ffffff');
/** OKLab chroma and hue (degrees) of a colour. */
const chromaHue = (h) => { const [, a, b] = okLab(h); return { c: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 }; };
const isRed = (h) => { const x = chromaHue(h); return x.c >= 0.07 && (x.h <= 45 || x.h >= 345); };
const isGreen = (h) => { const x = chromaHue(h); return x.c >= 0.07 && x.h >= 115 && x.h <= 170; };
/** Red right next to green in the ramp (as in Summer Slice): such a theme never colours a chart. */
const redBesideGreen = (ramp) => ramp.slice(1).some((c, i) => (isRed(c) && isGreen(ramp[i])) || (isGreen(c) && isRed(ramp[i])));

/**
 * The roles of a custom theme picked from its 5 stops ("picked from your 5 colours"): per mode the most colourful stop
 * that reaches 3:1 on the page as the accent (else the stop closest to it), the stop with the most contrast as the
 * heading; the embed bar the stop that does best on both Discord themes. Returns stop numbers.
 */
function autoRoles(ramp) {
  const r = ramp.map(norm);
  const onPage = (c, mode) => Math.min(contrast(c, SURFACES[mode].bg), contrast(c, SURFACES[mode].panel));
  const best = (score) => r.map((c, i) => [i, score(c)]).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  const accent = (mode) => {
    const ok = r.map((c, i) => i).filter((i) => onPage(r[i], mode) >= MIN.accent && contrast(onFor(r[i]), r[i]) >= MIN.on);
    return ok.length ? ok.sort((a, b) => chromaHue(r[b]).c - chromaHue(r[a]).c || a - b)[0] : best((c) => onPage(c, mode));
  };
  const heading = (mode) => best((c) => onPage(c, mode));
  const embed = best((c) => Math.min(contrast(c, '313338'), contrast(c, 'ffffff')));
  return { light: { accent: accent('light'), heading: heading('light') }, dark: { accent: accent('dark'), heading: heading('dark') }, embed };
}
/** A role as stored: 'auto', a stop ('s0'…'s4') or a fixed colour (6 hex, from "apply fix"). */
const cleanRoleRef = (v) => { const x = String(v ?? '').toLowerCase(); return x === 'auto' || /^s[0-4]$/.test(x) ? x : cleanHex(x) || 'auto'; };
/** A role reference → its colour (auto = autoRoles()). */
const roleColor = (ref, ramp, autoIndex) => (/^s[0-4]$/.test(ref) ? ramp[Number(ref[1])] : ref !== 'auto' && cleanHex(ref) ? cleanHex(ref) : ramp[autoIndex]);

/**
 * Builds a custom theme from its definition { id, name, ramp: [5 hex], roles: { light: { accent, heading }, dark: {…},
 * embed }, rev }, or returns null when the definition isn't valid. `use` is worked out: 'ui' only when every website
 * role passes (a theme that fails is kept for pictures, never used as a website look until fixed), 'card' and 'embed'
 * always (the plate makes text readable on any ramp), 'chart-no' when red sits right beside green.
 */
function buildCustom(def) {
  if (!def || !isCustomId(def.id)) return null;
  const ramp = (Array.isArray(def.ramp) ? def.ramp : String(def.ramp || '').split(/[\s,]+/)).map(cleanHex);
  if (ramp.length !== 5 || ramp.some((c) => !c)) return null;
  const refs = def.roles && typeof def.roles === 'object' ? def.roles : {};
  const auto = autoRoles(ramp);
  const pick = (mode, role) => roleColor(cleanRoleRef(refs[mode]?.[role]), ramp, auto[mode][role]);
  const la = pick('light', 'accent'); const da = pick('dark', 'accent');
  const t = {
    slug: def.id, num: 0, name: String(def.name || 'Custom theme').slice(0, 32), mood: 'custom', ramp,
    light: { accent: la, on: onFor(la), heading: pick('light', 'heading') },
    dark: { accent: da, on: onFor(da), heading: pick('dark', 'heading') },
    embed: roleColor(cleanRoleRef(refs.embed), ramp, auto.embed),
    card: { plate: true }, custom: true, rev: Number(def.rev) || 0, owner: def.owner || null,
  };
  t.modes = Object.fromEntries(MODES.map((m) => [m, rolesFor(t, m)]));
  const web = measure(t).every((m) => m.pass);
  t.use = [...(web ? ['ui'] : []), 'card', 'embed', ...(redBesideGreen(ramp) ? ['chart-no'] : [])];
  return Object.freeze(t);
}

// the embed bar: about 2.5:1 on both Discord themes (decoration; a warning, never a block, as Celadon 1.63 and Black Cherry)
const DISCORD_BG = { dark: '313338', light: 'ffffff' };
const EMBED_MIN = 2.5;
const passFor = (role, mode) => {
  const s = SURFACES[mode];
  const onPage = (c) => Math.min(contrast(c, s.bg), contrast(c, s.panel));
  if (role === 'accent') return (c) => onPage(c) >= MIN.accent && contrast(onFor(c), c) >= MIN.on;
  if (role === 'heading') return (c) => onPage(c) >= MIN.heading;
  return null;
};

/**
 * Everything the builder shows about a custom theme, from the registry's own measurements (no second copy of the
 * maths): the website roles in all three modes with a fix for each failing one, the pictures (the plate), the embed bar
 * on both Discord themes, the charts, and in plain words which uses are allowed.
 */
function report(t) {
  const roles = measure(t);
  // a fix = the nearest passing step of the colour the member can change (the accent fixes `on` and `edge` too; the
  // heading fixes `link` where the link is the heading)
  const fixes = [];
  for (const m of roles.filter((x) => !x.pass)) {
    const mode = m.mode === 'amoled' ? 'dark' : m.mode; // AMOLED uses the dark mode's colours
    const role = ['accent', 'on', 'edge'].includes(m.role) ? 'accent' : m.role === 'link' && t.modes[m.mode].link === t.modes[m.mode].heading ? 'heading' : m.role === 'link' ? 'accent' : 'heading';
    if (fixes.some((f) => f.mode === mode && f.role === role)) continue;
    const from = t[mode][role];
    // fixed in the stricter of the modes that use it (dark and AMOLED share the dark colours)
    const tests = (mode === 'dark' ? ['dark', 'amoled'] : ['light']).map((md) => passFor(role, md));
    const to = nearestPass(from, (c) => tests.every((f) => f(c)));
    fixes.push({ mode, role, from, to });
  }
  const plates = ['dark', 'light'].map((v) => ({ variant: v, ...cardText(t, v) }));
  const embed = { color: t.embed, dark: Math.round(contrast(t.embed, DISCORD_BG.dark) * 100) / 100, light: Math.round(contrast(t.embed, DISCORD_BG.light) * 100) / 100 };
  embed.pass = embed.dark >= EMBED_MIN && embed.light >= EMBED_MIN;
  if (!embed.pass) embed.fix = nearestPass(t.embed, (c) => contrast(c, DISCORD_BG.dark) >= EMBED_MIN && contrast(c, DISCORD_BG.light) >= EMBED_MIN);
  const charts = { redBesideGreen: t.use.includes('chart-no'), light: chartColors(t, 'light'), dark: chartColors(t, 'dark') };
  const website = roles.every((m) => m.pass);
  const pictures = plates.every((p) => p.ok);
  return {
    roles, fixes, plates, embed, charts, website, pictures,
    uses: {
      website, // a website look, a server's public pages, an event page's colours
      pictures, // quote and rank cards, level-up pictures, event covers and bands, the gradient map
      embeds: pictures, // the bot's message colour (the embed bar is decoration: a weak one is a warning)
      charts: website && !charts.redBesideGreen, // charts use the theme's colours (else the fixed blue and violet)
    },
  };
}

/**
 * The CSS of ONE theme (a custom theme's own stylesheet, served per page and never added to themes.css): its website
 * rules (only when it may be used on the website) and its picture and chart rules, made from the checked values.
 */
function themeCss(id) {
  const t = resolve(id);
  if (!t) return '';
  return [...(t.use.includes('ui') ? uiRules(t) : []), ...pictureRules(t)].join('\n') + '\n';
}

/** What the Discord menus and the website lists show: the house look first, then the themes. */
/**
 * The built-in themes as menu choices. The 20 of the main group only (Discord's menus hold 25 options, so the pride
 * themes sit behind one "Pride themes…" entry: prideChoices()); `{ all: true }` lists every group (website menus,
 * type-to-search).
 */
const themeChoices = ({ all = false } = {}) => THEMES.filter((t) => all || t.group === 'main').map((t) => ({ value: t.slug, name: t.name, mood: t.house ? 'house look' : t.mood, group: t.group, desc: t.desc }));
/** The pride themes (14) as menu choices (the "Pride themes…" page of a Discord menu). */
const prideChoices = () => THEMES.filter((t) => t.group === 'pride').map((t) => ({ value: t.slug, name: t.name, mood: t.mood, group: t.group, desc: t.desc }));
const isPride = (id) => get(id)?.group === 'pride';

module.exports = {
  THEMES, MODES, MODE_CHOICES, DENSITIES, DEFAULT, RESERVED, SURFACES, INK, MIN, BASE_LIGHT, STATUS_VARS,
  get, isTheme, cleanTheme, cleanMode, cleanDensity, problems, cssText, pickerList,
  contrast, luminance, over, shade,
  // Pride themes
  GROUPS, PRIDE_RAW, pickerGroups, prideChoices, isPride,
  EMBED_HOUSE, CARD_TEXT, CARD_MIN, CHART, STATUS_HEX, okDistance, okLab, labDist, cvdDist, readable, chartColors, heatSteps, resolve, embedColor, rampAt, rampSamples, cardText, plateCss, gradientMap, chartSolo, pictureCss, headerStyle, themeChoices,
  // Custom themes
  CUSTOM_ID, isCustomId, setCustomLookup, varsFor, measure, nearestPass, cleanHex, onFor, redBesideGreen, autoRoles, cleanRoleRef, buildCustom, report, themeCss, uiRules, pictureRules, DISCORD_BG, EMBED_MIN,
};
