'use strict';
/**
 * Questboard: the connection to the bot owner's AI box.
 *
 * The AI game master is a small language model on the owner's own machine (Ollama, for example on a mini PC at home,
 * reached over a private network; nothing of the AI needs to run on the bot's machine). This file is the only place
 * that talks to it: Ollama's chat API (POST /api/chat) with `think: false` in every request and a JSON schema for the
 * answer.
 *
 * - One request at a time, for the whole bot (a queue with priorities): the box writes about 6 tokens a second, so a
 *   second request would only make both slower.
 * - A time limit per request (the owner's setting, 2 to 15 minutes, default 5). The request is read as a stream, so
 *   Node's own five-minute limits on a silent connection don't decide, and a request that is stopped (time is up,
 *   the campaign ended) also stops the box writing.
 * - ask() never throws: { ok: true, json, stats } or { ok: false, kind, error } with kind 'off' (not set up), 'away'
 *   (no connection or an error answer), 'slow' (the time limit), 'bad' (an answer that is not the JSON asked for) or
 *   'cancelled'.
 * - Nothing is sent anywhere but the address the owner typed. No key, no account: the box has no password and is only
 *   reachable inside the owner's own private network.
 *
 * No Discord in here. The game master's work is src/questgm.js (what to ask, what to accept) and
 * src/questgmflow.js (what is posted).
 */
const http = require('http');
const https = require('https');
const { getState, setState } = require('./db');

const KEY = 'questboard:ai';
const TEST_KEY = 'questboard:ai:test';
const SUGGEST = { url: 'http://localhost:11434', model: 'qwen3.5:4b' }; // Ollama on the same machine, and a small model (the page offers them; nothing is used until saved)
const LIMIT_MIN = 2;
const LIMIT_MAX = 15;
const DEFAULTS = { url: '', model: '', limitMin: 5 };
const CONNECT_MS = 10e3; // a box that is off or a tunnel that is down: no connection within this is "away"
const MAX_ANSWER = 200e3; // characters of answer read at most
const PRIO = { round: 0, redo: 0, open: 0, test: 1, colour: 2, draft: 3, compress: 4, dive: 5 }; // Dungeon Diver's extra line comes last

// ---------------------------------------------------------------- the owner's settings
let cached = null;
/** An address as the owner typed it → { url } (scheme, host and port only) or { error }. */
function cleanUrl(text) {
  const t = String(text || '').trim();
  if (!t) return { url: '' };
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`); } catch { return { error: 'That is not an address. Example: http://localhost:11434' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'The address starts with http:// or https://.' };
  if (u.username || u.password) return { error: 'No name or password in the address: the box has none.' };
  if (!u.hostname) return { error: 'The address needs a machine name, like localhost.' };
  return { url: `${u.protocol}//${u.host}` };
}
const cleanModel = (text) => String(text || '').trim().slice(0, 80);
const clampLimit = (n) => Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.round(Number(n)) || DEFAULTS.limitMin));
function settings() {
  if (cached) return cached;
  let saved = {};
  try { saved = JSON.parse(getState(KEY) || '{}') || {}; } catch { saved = {}; }
  const url = cleanUrl(saved.url).url || '';
  cached = { url, model: /^[\w.:/-]{1,80}$/.test(String(saved.model || '')) ? String(saved.model) : '', limitMin: clampLimit(saved.limitMin) };
  return cached;
}
/** Saves the owner's settings. Returns { settings } or { error }. */
function saveSettings(patch) {
  const cur = settings();
  const next = { ...cur };
  if (patch.url !== undefined) { const c = cleanUrl(patch.url); if (c.error) return { error: c.error }; next.url = c.url; }
  if (patch.model !== undefined) {
    const m = cleanModel(patch.model);
    if (m && !/^[\w.:/-]{1,80}$/.test(m)) return { error: 'A model’s name holds letters, digits and . : / - _ only, like qwen3.5:4b.' };
    next.model = m;
  }
  if (patch.limitMin !== undefined) next.limitMin = clampLimit(patch.limitMin);
  setState(KEY, JSON.stringify(next));
  cached = null;
  try { require('./questboard').touch(); } catch { /* the engine is not loaded: nothing to refresh */ }
  return { settings: settings() };
}
/** Is the AI box set up? (An address and a model. Whether it answers is another matter: health().) */
/**
 * Is the box set up? Given a server, also: does the owner allow the AI game master there (the owner's switch per
 * server)? Questboard is a public module now; the AI only works where the owner says so, and nothing of any other
 * server is ever sent to the box.
 */
const ready = (guildId) => { const s = settings(); return Boolean(s.url && s.model) && (guildId == null || (require('./slurs').ready() && require('./questboard').aiAllowed(guildId))); }; // a server's AI also needs the word file: what it writes is checked against it

// ---------------------------------------------------------------- one request
const state = {
  busy: null, // { id, kind, key, label, guildId, since, tokens, abort }
  queue: [], // { id, kind, prio, label, guildId, added, body, resolve }
  health: { state: 'unknown', since: Date.now(), error: null }, // 'unknown' | 'ok' | 'away'
  counts: { ok: 0, away: 0, slow: 0, bad: 0, cancelled: 0 },
  errors: [], // the newest 10: { at, kind, label, error }
  lastOk: null, // { at, kind, stats }
  nextId: 1,
};
const ns = (v) => Math.round(Number(v || 0) / 1e6); // Ollama gives nanoseconds
function statsOf(last, ms, tokensSeen) {
  const promptTokens = Number(last?.prompt_eval_count || 0);
  const promptMs = ns(last?.prompt_eval_duration);
  const evalTokens = Number(last?.eval_count || tokensSeen || 0);
  const evalMs = ns(last?.eval_duration);
  return {
    ms, loadMs: ns(last?.load_duration), promptTokens, promptMs, evalTokens, evalMs,
    readRate: promptTokens && promptMs ? Math.round((promptTokens / promptMs) * 10000) / 10 : null,
    writeRate: evalTokens && evalMs ? Math.round((evalTokens / evalMs) * 10000) / 10 : null,
    reason: last?.done_reason || null,
  };
}
const AWAY_CODES = { ECONNREFUSED: 'the box refused the connection (is Ollama running?)', ENOTFOUND: 'the box’s name was not found (is Tailscale up, and the hosts line there?)', EAI_AGAIN: 'the box’s name could not be looked up', EHOSTUNREACH: 'no route to the box', ENETUNREACH: 'no route to the box', ETIMEDOUT: 'the connection timed out', ECONNRESET: 'the connection was cut', EPIPE: 'the connection was cut' };
const awayText = (err) => AWAY_CODES[err?.code] || String(err?.message || err || 'no connection').slice(0, 200);

/**
 * One HTTP request to the box, read as lines of JSON. Resolves { ok, status, lines, text } or { ok: false, kind, error }.
 * onAbort(fn): gives the caller a way to stop it. limitMs: the whole request's time limit.
 */
function call(method, path, body, { limitMs, limitWords = null, onAbort, onToken } = {}) {
  return new Promise((resolve) => {
    const s = settings();
    let u;
    try { u = new URL(path, s.url); } catch { resolve({ ok: false, kind: 'off', error: 'no address is set' }); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    let done = false;
    let timer = null;
    let connectTimer = null;
    const finish = (out) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(connectTimer); resolve(out); };
    const req = lib.request(u, { method, headers: { Accept: 'application/x-ndjson, application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } });
    const stop = (kind, error) => { finish({ ok: false, kind, error }); req.destroy(); };
    if (onAbort) onAbort((kind = 'cancelled', error = 'stopped') => stop(kind, error));
    timer = setTimeout(() => stop('slow', `no complete answer within ${limitWords || `${Math.round(limitMs / 100) / 10} seconds`}`), Math.max(50, Math.ceil(limitMs)));
    connectTimer = setTimeout(() => stop('away', 'no connection within 10 seconds (is the box on, and Tailscale up on both sides?)'), CONNECT_MS);
    req.on('socket', (socket) => {
      if (!socket.connecting) { clearTimeout(connectTimer); return; }
      socket.once('connect', () => clearTimeout(connectTimer));
    });
    req.on('error', (err) => finish({ ok: false, kind: 'away', error: awayText(err) }));
    req.on('response', (res) => {
      clearTimeout(connectTimer);
      let text = '';
      let buf = '';
      const lines = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let at;
        while ((at = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, at).trim();
          buf = buf.slice(at + 1);
          if (!line) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch { obj = null; }
          if (!obj) continue;
          lines.push(obj);
          const piece = obj.message?.content;
          if (typeof piece === 'string' && piece) { text += piece; if (onToken) onToken(); }
          if (text.length > MAX_ANSWER) { stop('bad', 'the answer is far too long'); return; }
        }
      });
      res.on('error', (err) => finish({ ok: false, kind: 'away', error: awayText(err) }));
      res.on('end', () => {
        if (buf.trim()) { try { const obj = JSON.parse(buf.trim()); lines.push(obj); if (typeof obj.message?.content === 'string') text += obj.message.content; } catch { /* a cut-off line */ } }
        const status = res.statusCode || 0;
        if (status !== 200) {
          const said = String(lines.find((l) => l?.error)?.error || '').slice(0, 200);
          finish({ ok: false, kind: 'away', status, error: status === 404 && /model/i.test(said) ? `the box has no model named “${s.model}” (${said})` : `the box answered ${status}${said ? `: ${said}` : ''}` });
          return;
        }
        finish({ ok: true, status, lines, text });
      });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function note(kind, label, error) {
  state.counts[kind] = (state.counts[kind] || 0) + 1;
  if (kind === 'cancelled') return;
  state.errors.unshift({ at: Date.now(), kind, label, error: String(error || '').slice(0, 300) });
  state.errors.length = Math.min(state.errors.length, 10);
  if (kind === 'away' || kind === 'slow') { if (state.health.state !== 'away') state.health = { state: 'away', since: Date.now(), error: String(error || '') }; else state.health.error = String(error || ''); }
}

/** Runs one queued job against the box. */
async function runJob(job) {
  const s = settings();
  const started = Date.now();
  let tokens = 0;
  state.busy = { id: job.id, kind: job.kind, key: job.key, label: job.label, guildId: job.guildId, since: started, tokens: 0, abort: null };
  const body = {
    model: s.model, messages: job.body.messages, stream: true, think: false,
    ...(job.body.schema ? { format: job.body.schema } : {}),
    options: { temperature: job.body.temperature ?? 0.8, num_predict: Math.min(1200, Math.max(16, Math.round(job.body.maxTokens || 400))) },
  };
  const limitMs = job.body.limitMs || s.limitMin * 60e3;
  const res = await call('POST', '/api/chat', body, {
    limitMs: limitMs * (job.speedUp || 1), limitWords: `${Math.round(limitMs / 6e3) / 10} minute${limitMs === 60e3 ? '' : 's'}`,
    onAbort: (fn) => { if (state.busy) state.busy.abort = fn; },
    onToken: () => { tokens += 1; if (state.busy) state.busy.tokens = tokens; },
  });
  state.busy = null;
  const ms = Date.now() - started;
  if (!res.ok) { note(res.kind, job.label, res.error); return { ok: false, kind: res.kind, error: res.error, ms }; }
  const last = res.lines.filter((l) => l && l.done).pop() || null;
  const failed = res.lines.find((l) => l?.error);
  if (failed) { note('away', job.label, failed.error); return { ok: false, kind: 'away', error: String(failed.error).slice(0, 200), ms }; }
  const stats = statsOf(last, ms, tokens);
  let json = null;
  if (job.body.schema) {
    try { json = JSON.parse(res.text); } catch { json = null; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      const why = stats.reason === 'length' ? 'the answer was cut off before its end (too long)' : 'the answer is not the JSON that was asked for';
      note('bad', job.label, why);
      return { ok: false, kind: 'bad', error: why, text: res.text.slice(0, 500), stats, ms };
    }
  }
  state.counts.ok += 1;
  state.health = { state: 'ok', since: state.health.state === 'ok' ? state.health.since : Date.now(), error: null };
  state.lastOk = { at: Date.now(), kind: job.kind, stats };
  return { ok: true, json, text: res.text, stats, ms };
}
let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (state.queue.length) {
      state.queue.sort((a, b) => a.prio - b.prio || a.id - b.id);
      const job = state.queue.shift();
      let out;
      // The owner took the AI away from that server while this waited: nothing of it goes to the box
      if (job.guildId != null && !ready(job.guildId)) { job.resolve({ ok: false, kind: 'off', error: 'the AI game master is not allowed in this server' }); continue; }
      try { out = await runJob(job); } catch (err) { state.busy = null; out = { ok: false, kind: 'away', error: awayText(err) }; note('away', job.label, out.error); }
      job.resolve(out);
    }
  } finally { pumping = false; }
}
/**
 * Asks the box. body: { messages, schema, maxTokens, temperature, limitMs }. Waits its turn (one request at a time;
 * a round's reply goes before a fight's colour, a backstory draft and a summary). Never throws.
 */
function ask({ kind = 'round', label = '', guildId = null, key = null, ...body }) {
  if (!ready(guildId)) return Promise.resolve({ ok: false, kind: 'off', error: 'the AI box is not set up' });
  return new Promise((resolve) => {
    state.queue.push({ id: state.nextId++, kind, prio: PRIO[kind] ?? 2, label, guildId, key, added: Date.now(), body, resolve, speedUp: internal.speedUp });
    pump();
  });
}
/** Takes waiting jobs out (answered 'cancelled') and stops the running one when it matches. match(job) → true. */
function cancel(match) {
  let n = 0;
  for (let k = state.queue.length - 1; k >= 0; k -= 1) {
    if (!match(state.queue[k])) continue;
    const [job] = state.queue.splice(k, 1);
    state.counts.cancelled += 1;
    job.resolve({ ok: false, kind: 'cancelled', error: 'stopped' });
    n += 1;
  }
  if (state.busy && match(state.busy) && state.busy.abort) { state.busy.abort('cancelled', 'stopped'); n += 1; }
  return n;
}

// ---------------------------------------------------------------- the owner's test
let testing = null;
/**
 * The owner's Test: does the box answer, does it have the model, and how fast does it read and write? Runs in the
 * background (through the queue); the result is kept and shown on the owner page and in /owner. Returns at once.
 */
function test() {
  if (!ready()) return { started: false, error: 'Fill in the address and the model first, then Save.' };
  if (testing) return { started: false, error: 'A test is already running.' };
  const s = settings();
  testing = { since: Date.now() };
  (async () => {
    const out = { at: Date.now(), url: s.url, model: s.model, ok: false };
    const tags = await call('GET', '/api/tags', null, { limitMs: 20e3 });
    if (!tags.ok) { out.error = tags.error; note('away', 'test', tags.error); } else {
      const models = (tags.lines[0]?.models || []).map((m) => String(m?.name || '')).filter(Boolean);
      out.models = models.slice(0, 30);
      out.hasModel = models.some((m) => m === s.model || m === `${s.model}:latest` || m.replace(/:latest$/, '') === s.model);
      if (!out.hasModel) out.error = `the box answers, but has no model named “${s.model}” (it has: ${models.slice(0, 8).join(', ') || 'none'})`;
      else {
        const res = await ask({ kind: 'test', label: 'the owner’s test', messages: [{ role: 'user', content: 'Describe a smoky tavern in two sentences.' }], maxTokens: 90, temperature: 0.7 });
        if (res.ok) { out.ok = true; out.stats = res.stats; out.sample = res.text.trim().slice(0, 400); } else out.error = res.error;
      }
    }
    out.took = Date.now() - out.at;
    try { setState(TEST_KEY, JSON.stringify(out)); } catch { /* shown from memory this time */ }
    internal.lastTest = out;
    testing = null;
  })().catch(() => { testing = null; });
  return { started: true };
}
function lastTest() {
  if (internal.lastTest) return internal.lastTest;
  try { internal.lastTest = JSON.parse(getState(TEST_KEY) || 'null'); } catch { internal.lastTest = null; }
  return internal.lastTest;
}

/** Everything the owner page and /owner show. */
function status() {
  const s = settings();
  return {
    ready: ready(), settings: s, suggest: SUGGEST, limits: { min: LIMIT_MIN, max: LIMIT_MAX },
    health: { ...state.health }, busy: state.busy ? { kind: state.busy.kind, label: state.busy.label, since: state.busy.since, tokens: state.busy.tokens } : null,
    queued: state.queue.map((j) => ({ kind: j.kind, label: j.label, added: j.added })), counts: { ...state.counts }, errors: state.errors.slice(), lastOk: state.lastOk,
    testing: testing ? { since: testing.since } : null, lastTest: lastTest(),
  };
}
/** The box's state in one line, for the owner page and /owner. */
function words(st = status()) {
  if (!st.ready) return 'Not set up: fill in the address and the model. Until then every campaign is run by its host.';
  if (!require('./slurs').ready()) return 'Off until the bot has a word file (Owner panel → Settings → Word file): what the AI writes is checked against it.';
  const speed = st.lastOk?.stats?.writeRate ? `, writing ${st.lastOk.stats.writeRate} tokens a second` : '';
  if (st.busy) return `Writing now (${st.busy.label})${st.queued.length ? `; ${st.queued.length} waiting` : ''}.`;
  if (st.health.state === 'away') return `Away since ${new Date(st.health.since).toISOString().slice(11, 16)} UTC: ${String(st.health.error || 'no answer').slice(0, 160)}. Rounds wait; the bot tries again by itself.`;
  if (st.health.state === 'ok') return `Answering${speed}. ${st.counts.ok} answer${st.counts.ok === 1 ? '' : 's'} since the bot started.`;
  return 'Set up, not asked yet since the bot started. Press Test to see whether it answers.';
}
/** Resolves when nothing is being asked and nothing waits (tests). */
async function idle() { while (state.busy || state.queue.length || pumping || testing) await new Promise((r) => { setTimeout(r, 5); }); }

const internal = {
  speedUp: 1, lastTest: null, state,
  reset() { cached = null; state.queue.length = 0; state.busy = null; state.errors.length = 0; state.health = { state: 'unknown', since: Date.now(), error: null }; state.counts = { ok: 0, away: 0, slow: 0, bad: 0, cancelled: 0 }; state.lastOk = null; internal.lastTest = null; testing = null; internal.speedUp = 1; },
};
module.exports = { SUGGEST, LIMIT_MIN, LIMIT_MAX, DEFAULTS, PRIO, cleanUrl, settings, saveSettings, ready, ask, cancel, test, lastTest, status, words, idle, _internal: internal };
