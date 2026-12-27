/**
 * Polls with times.
 *
 * 1. Typed times become Discord timestamps (`/poll times:` "Read times", the default): times written in the question and
 *    the options are read in the creator's time zone (else the server's "Time zone for typed event times") and shown as
 *    <t:…:F>, so every voter sees their own time. What is read (readTimes):
 *      - a clock with a colon ("20:00", "9:30") or with am/pm ("9pm", "9:30 pm"), with a day or date before it when there
 *        is one ("fri 20:00", "tomorrow 9pm", "5 dec 20:00", "2026-12-05 20:00", "fri at 20:00");
 *      - a clock alone only with am/pm, or as hh:mm with two digits and :00, :15, :30 or :45 ("20:00" = the next 20:00);
 *    and what is never read:
 *      - anything in "quotes" (straight or curly), a Discord time code already there, links;
 *      - scores and ratios ("3:2", "2:10", "16:10", "16:9"), versions ("1.2.3"), dots ("20.00"), plain numbers;
 *      - a clock glued to more digits or colons ("1:20:00", "12:345").
 *    `times:` "Keep as text" reads nothing (polls made by an older version too).
 * 2. A time poll (`times:` "Time poll"): every option is a time (typed or picked with the time picker); each shows
 *    <t:…:F> and the relative time; "Make this an event" for event managers once it ended.
 */
const { parseWhen, formatIn, isValidTimezone } = require('./timeparse');

const TOKEN = /<t:(-?\d{1,13})(?::[tTdDfFR])?>/g;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|„[^“”\n]*[“”]/g;
const LINK = /https?:\/\/\S+/g;
// a clock: 20:00, 9:30, 9:30pm, 9:30 pm, 9pm, 9 pm (not glued to digits, colons or dots before; not to digits after)
const CLOCK = /(?<![\d:.,])(\d{1,2}):(\d{2})(?:\s?([ap]m))?(?![\d:])|(?<![\d:.,])(\d{1,2})\s?([ap]m)(?![a-z\d])/gi;
const CONNECTORS = new Set(['at', 'om', 'on', 'op']);
const QUARTERS = new Set(['00', '15', '30', '45']);
const MAX_TIMES = 10;

/** Spans [start, end) of text that are never read: quotes, time codes, links. */
function shieldOf(text) {
  const out = [];
  for (const re of [QUOTED, TOKEN, LINK]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}
const inside = (spans, a, b) => spans.some(([s, e]) => a < e && b > s);

/**
 * Reads the times in a text. Returns { text (with <t:…:F> in place of each time), found: [{ typed, ms }] }.
 * tz: the creator's zone; now: the moment "fri 20:00" is counted from.
 */
function readTimes(text, tz, now = Date.now()) {
  const src = String(text ?? '');
  if (!isValidTimezone(tz)) tz = 'UTC';
  const shield = shieldOf(src);
  const found = [];
  const edits = []; // [start, end, replacement]
  CLOCK.lastIndex = 0;
  let m;
  while ((m = CLOCK.exec(src))) {
    const cs = m.index;
    const ce = cs + m[0].length;
    if (inside(shield, cs, ce) || edits.some(([s, e]) => cs < e && ce > s)) continue;
    const clock = m[0];
    const ampm = Boolean(m[3] || m[5]);
    // the words before the clock: up to 3 ("5 dec 2026", "next friday at")
    const before = src.slice(0, cs);
    const words = [];
    const wordRe = /(\S+)\s+$/;
    let rest = before;
    for (let k = 0; k < 4; k++) {
      const w = wordRe.exec(rest);
      if (!w) break;
      words.unshift({ word: w[1], start: w.index });
      rest = rest.slice(0, w.index);
    }
    let best = null;
    for (let k = 0; k < words.length; k++) {
      const first = words[k];
      const lead = first.word.toLowerCase().replace(/^[([{]+/, '');
      if (CONNECTORS.has(lead)) continue; // "at 20:00": the "at" stays text
      const start = first.start + (first.word.length - first.word.replace(/^[([{]+/, '').length);
      if (inside(shield, start, cs)) continue;
      const phrase = src.slice(start, ce).replace(/\s+/g, ' ');
      if (/[,;!?]/.test(phrase.slice(0, phrase.length - clock.length))) continue; // "night, fri 20:00": not across a comma
      const ms = parseWhen(phrase, tz, now);
      if (ms) { best = { start, ms, typed: src.slice(start, ce) }; break; }
    }
    if (!best) {
      const hh = m[1];
      const mm = m[2];
      const bareOk = ampm || (hh && hh.length === 2 && QUARTERS.has(mm));
      if (!bareOk) continue;
      const ms = parseWhen(clock.replace(/\s+/g, ''), tz, now);
      if (!ms) continue;
      best = { start: cs, ms, typed: clock };
    }
    edits.push([best.start, ce, `<t:${Math.floor(best.ms / 1000)}:F>`]);
    found.push({ typed: best.typed, ms: best.ms });
  }
  edits.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [s, e, r] of edits) { out += src.slice(at, s) + r; at = e; }
  out += src.slice(at);
  return { text: out, found };
}

/** The moments of the time codes in a text (in order). */
const timesIn = (text) => [...String(text ?? '').matchAll(TOKEN)].map((x) => Number(x[1]) * 1000);

/** "5 Dec 2026 20:00" in tz: a form parseWhen reads back to the same moment (for the Edit form). */
const plainOne = (ms, tz) => formatIn(ms, isValidTimezone(tz) ? tz : 'UTC', { weekday: undefined, year: 'numeric' }).replace(',', '');
/** Time codes back to typed times (the Edit form shows what can be typed). */
const plainTimes = (text, tz) => String(text ?? '').replace(TOKEN, (_, sec) => plainOne(Number(sec) * 1000, tz));
/** Time codes as plain text with a short weekday ("Fri 5 Dec 20:00"), for an embed title (titles don't show time codes). */
const titleTimes = (text, tz) => String(text ?? '').replace(TOKEN, (_, sec) => formatIn(Number(sec) * 1000, isValidTimezone(tz) ? tz : 'UTC').replace(',', ''));

/**
 * The options of a time poll: every one must be a time (typed, or a time code). Returns { options (time codes), times
 * (ms), error }. Sorted by time; no two the same; none in the past; at most 10.
 */
function readTimeOptions(list, tz, now = Date.now(), { sort = true } = {}) {
  const times = [];
  for (const [n, raw] of list.entries()) {
    const typed = String(raw).trim();
    const ms = parseWhen(typed.replace(/^<t:(\d+)(?::\w)?>$/, '<t:$1>'), tz, now);
    if (!ms) return { error: `Option ${n + 1} (“${typed.slice(0, 40)}”) isn’t a time I can read. Try \`fri 20:00\`, \`5 dec 20:00\` or \`tomorrow 9pm\`.` };
    if (ms < now - 60e3) return { error: `Option ${n + 1} (${plainOne(ms, tz)}) is in the past.` };
    const rounded = Math.floor(ms / 60e3) * 60e3;
    if (times.includes(rounded)) return { error: `Two options are the same time (${plainOne(ms, tz)}).` };
    times.push(rounded);
  }
  if (times.length > MAX_TIMES) return { error: `A time poll can have at most ${MAX_TIMES} times.` };
  if (sort) times.sort((a, b) => a - b);
  return { options: times.map((ms) => `<t:${Math.floor(ms / 1000)}:F>`), times };
}

/** The private note after posting: what was read, and how to keep text as text. */
function readNote(found, tz, own) {
  if (!found.length) return '';
  const list = found.slice(0, 10).map((f) => `“${f.typed.slice(0, 40)}” → <t:${Math.floor(f.ms / 1000)}:F>`).join('\n');
  return `🕒 I read ${found.length === 1 ? 'this time' : 'these times'} (${own ? 'in your time zone' : 'in the server’s time zone'}, ${tz}), so everyone sees their own time:\n${list}\n-# To keep a piece as text, put it in "quotes", or use \`times:Keep as text\`. ⚙️ Manage → Edit reads the times again.`;
}

module.exports = { readTimes, readTimeOptions, timesIn, plainTimes, plainOne, titleTimes, readNote, MAX_TIMES, TOKEN };
