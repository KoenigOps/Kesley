'use strict';
/**
 * The LibreTranslate server of LIBRETRANSLATE_URL. With a DeepL key too, it is asked first; src/modules/translate.js goes to DeepL when this says null.
 *
 * THE RULE: nobody waits for a machine that is away. Before the first text (and once a minute after that) a quick question
 * for its languages; three failures in a row and it is left alone for five minutes.
 *
 * null (so: DeepL) also when it doesn't know the language asked for, has three texts at work, or gives no answer in time.
 * `unsure`: it only recognises languages it has, so Swedish gets a guess with little confidence. Then DeepL is better.
 * Texts are never logged.
 */
const CHECK_MS = 2500;
const FRESH_MS = 60e3;
const ANSWER_MS = 8000;
const REST_MS = 5 * 60e3;
const FAILS = 3;
const AT_ONCE = 3;
const SURE = 60; // percent

const st = { langs: null, checkedAt: 0, okAt: 0, fails: 0, restUntil: 0, busy: 0, day: '', today: 0, ms: 0 };
const address = () => String(process.env.LIBRETRANSLATE_URL || '').trim().replace(/\/+$/, '');
const on = () => Boolean(address());
const two = (code) => String(code || '').slice(0, 2).toUpperCase() || undefined; // zh-Hans → ZH, pt-BR → PT

const send = (path, options = {}, ms = ANSWER_MS) => fetch(`${address()}${path}`, { redirect: 'error', ...options, signal: AbortSignal.timeout(ms) });
function failed(what) {
  st.fails += 1; st.checkedAt = 0;
  if (st.fails >= FAILS) { st.restUntil = Date.now() + REST_MS; if (st.fails === FAILS) console.warn(`[translate] LibreTranslate does not answer (${what}): DeepL for now, it is asked again every ${REST_MS / 60e3} minutes`); }
}

// Discord's codes and links stay as they are: a translator turns <@123> into nonsense. Only the text between them is sent.
const KEEP = /(<(?:@[!&]?|#|a?:\w{2,32}:|t:|\/[^:>\n]{1,100}:)[\d:a-zA-Z-]*>|https?:\/\/[^\s<>]+)/g;
function pieces(text) {
  const all = String(text).split(KEEP);
  const at = all.map((x, n) => (n % 2 === 0 && /\p{L}/u.test(x) ? n : -1)).filter((n) => n >= 0);
  return { all, at };
}

// A translator that is stuck says one
// thing over and over, or leaves its own word marks (@@) in. "jajajajajaja" in the text itself is fine.
const STUCK = /((?=.{0,23}\p{L}).{2,24}?)\1{5,}/su;
const nonsense = (text, from) => (STUCK.test(text) && !STUCK.test(from)) || (/\p{L}@@/u.test(text) && !from.includes('@@'));

/** One question to the server. { text, from, confidence }, or throws an error with `.why` (never with the text). */
async function ask(text, target, ms = ANSWER_MS) {
  const p = pieces(text); const whole = p.all.length === 1 || !p.at.length;
  const fail = (why) => Object.assign(new Error(why), { why });
  let res;
  try {
    res = await send('/translate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: whole ? text : p.at.map((n) => p.all[n].trim()), source: 'auto', target: target.toLowerCase(), format: 'text', api_key: process.env.LIBRETRANSLATE_KEY || undefined }),
    }, ms);
  } catch (err) { throw fail(`time:${err?.name || 'Error'}`); }
  if (!res.ok) throw fail(`status:${res.status}`);
  const data = await require('./netget').json(res).catch(() => null);
  let out = data?.translatedText;
  if (!whole) {
    if (!Array.isArray(out) || out.length !== p.at.length) throw fail('unreadable');
    const all = [...p.all];
    p.at.forEach((n, k) => { all[n] = `${/^\s*/.exec(p.all[n])[0]}${out[k]}${/\s*$/.exec(p.all[n])[0]}`; });
    out = all.join('');
  }
  if (!out || typeof out !== 'string') throw fail('unreadable');
  if (nonsense(out, String(text))) throw fail('nonsense');
  const d = Array.isArray(data.detectedLanguage) ? data.detectedLanguage[0] : data.detectedLanguage;
  return { text: out, from: two(d?.language), confidence: Number.isFinite(d?.confidence) ? d.confidence : null };
}

/** The languages it can translate to; null when it is away. */
async function languages() {
  if (st.langs && Date.now() - st.checkedAt < FRESH_MS) return st.langs;
  try {
    const res = await send('/languages', {}, CHECK_MS);
    const list = res.ok ? await require('./netget').json(res) : null;
    if (!Array.isArray(list) || !list.length) throw new Error('no list');
    st.langs = new Set(list.map((l) => two(l.code))); st.checkedAt = Date.now(); st.okAt = Date.now();
    return st.langs;
  } catch { failed('its languages'); return null; }
}

/** LibreTranslate first: { text, from, unsure } or null (ask DeepL). Never throws. */
async function first(text, target) {
  const start = Date.now();
  if (!on() || start < st.restUntil || st.busy >= AT_ONCE) return null;
  st.busy += 1;
  try {
    const langs = await languages();
    if (!langs || !langs.has(target)) return null;
    const r = pieces(text).at.length ? await ask(text, target) : { text, from: undefined, confidence: null }; // only emoji, numbers or links
    st.fails = 0; st.restUntil = 0; st.okAt = Date.now();
    const day = new Date().toISOString().slice(0, 10); if (st.day !== day) { st.day = day; st.today = 0; st.ms = 0; }
    st.today += 1; st.ms += Date.now() - start;
    return { text: r.text, from: r.from, unsure: r.confidence != null && r.confidence < SURE, guess: r.confidence !== 0 };
  } catch (err) {
    if (/^status:4|^nonsense/.test(err.why || '')) return null; // this text: nothing is wrong with the machine
    failed(err.why || 'an error'); return null;
  } finally { st.busy -= 1; }
}

/** the languages it has, as last heard (for the lists of commands); null when it was never reached. */
const known = () => (on() && st.langs ? [...st.langs] : null);
/** At the start, so the lists know them before somebody translates. */
function warm() { if (on()) setTimeout(() => { languages().catch(() => {}); }, 15e3).unref?.(); }

/** For the owner page: no address, no texts. */
function summary() {
  const today = st.day === new Date().toISOString().slice(0, 10) ? st.today : 0;
  return { on: on(), away: Date.now() < st.restUntil, okAt: st.okAt || null, languages: st.langs ? st.langs.size : null, today, avgMs: today ? Math.round(st.ms / today) : null };
}
module.exports = { on, first, ask, summary, known, warm, pieces, SURE, _internal: { st, reset: () => Object.assign(st, { langs: null, checkedAt: 0, okAt: 0, fails: 0, restUntil: 0, busy: 0, day: '', today: 0, ms: 0 }) } };
