/**
 * Sending the command list to Discord. Used by index.js at start-up and by scripts/check-commands.js.
 *
 *  - serialize(): the list exactly as Discord receives it (JSON text and back), so checks and log lines see the same
 *    names Discord sees. The objects in memory can be right while the text sent is not (see merged.js).
 *  - register(): Discord refuses the WHOLE list when one command is wrong. Repeated names are taken out before
 *    sending; when Discord still refuses commands, those are left out and the rest is sent again (at most MAX_TRIES
 *    requests). The result says what was registered and what was left out, and why.
 * No requires: safe to load anywhere (tests, the check script).
 */
const MAX_TRIES = 5;
const TYPE_NAMES = { 1: 'slash command', 2: 'right-click user command', 3: 'right-click message command' };

/** The command list as plain JSON, the way it goes over the wire. datas = command builders or JSON objects. */
function serialize(datas) {
  return [...datas].map((d) => JSON.parse(JSON.stringify(typeof d?.toJSON === 'function' ? d.toJSON() : d)));
}

/** "translate" or "Use this image (right-click message command)". */
function label(json) {
  const type = json?.type ?? 1;
  return type === 1 ? `/${json?.name}` : `"${json?.name}" (${TYPE_NAMES[type] || `type ${type}`})`;
}

/**
 * Commands Discord would refuse for their name: the same name as an earlier command of the same type (case does not
 * count; a right-click command may share a name with a slash command). Returns [{ index, name, reason }].
 */
function repeatedNames(body) {
  const seen = new Map();
  const out = [];
  body.forEach((json, index) => {
    const key = `${json?.type ?? 1}:${String(json?.name || '').toLowerCase()}`;
    if (seen.has(key)) out.push({ index, name: label(json), reason: `same name as ${label(body[seen.get(key)])} (number ${seen.get(key)} in the list)` });
    else seen.set(key, index);
  });
  return out;
}

/** Every message in a Discord error tree: "name: Application command names must be unique". */
function reasonsOf(node, path = []) {
  if (!node || typeof node !== 'object') return [];
  const out = [];
  for (const e of node._errors || []) out.push(`${path.length ? `${path.join('.')}: ` : ''}${e.message || e.code}${e.code && e.message ? ` (${e.code})` : ''}`);
  for (const [k, v] of Object.entries(node)) if (k !== '_errors') out.push(...reasonsOf(v, [...path, k]));
  return out;
}

/**
 * The commands a Discord error points at. Discord reports problems per position in the list ("4": {...}).
 * Returns [{ index, reason }] for positions inside the list; empty when the error names no position.
 */
function refusedPlaces(err, size) {
  const errors = err?.rawError?.errors || {};
  return Object.keys(errors)
    .filter((k) => /^\d+$/.test(k) && Number(k) < size)
    .map((k) => ({ index: Number(k), reason: reasonsOf(errors[k]).join('; ') || err.message }));
}

/**
 * Send the list. send(list) does the Discord call (commands.set). Never throws.
 * Returns { registered, left: [{ name, reason }], error } — error is set when nothing was registered
 * (the list that was in Discord before stays there).
 */
async function register(send, body, maxTries = MAX_TRIES) {
  let list = body.map((json, index) => ({ json, index }));
  const left = [];
  const drop = (positions) => {
    const gone = new Set(positions.map((p) => p.index));
    for (const p of positions) left.push({ name: label(list[p.index].json), reason: p.reason });
    list = list.filter((_, i) => !gone.has(i));
  };
  drop(repeatedNames(list.map((x) => x.json)));
  let lastError = null;
  for (let attempt = 1; attempt <= maxTries && list.length; attempt++) {
    try {
      await send(list.map((x) => x.json));
      return { registered: list.length, left, error: null };
    } catch (err) {
      lastError = err;
      const bad = refusedPlaces(err, list.length);
      if (!bad.length) return { registered: 0, left, error: err }; // not about one command (network, token, rate limit…)
      drop(bad);
    }
  }
  return { registered: 0, left, error: lastError || new Error('No commands left to register') };
}

module.exports = { MAX_TRIES, serialize, label, repeatedNames, reasonsOf, refusedPlaces, register };
