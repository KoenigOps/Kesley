'use strict';
/**
 * Keeps a "key → time" map from growing without end. Several maps remember one time per member (the last voice XP, the
 * last reaction XP, a custom command's cooldown, the last /lfg post…) and were never trimmed: on a large server that
 * has run for weeks they hold every member who ever did that.
 *
 * forgetOld(map, maxAgeMs) drops the entries older than maxAgeMs, but only once the map has passed `limit` entries, and
 * after that only when it has doubled again, so a normal server never pays anything and nothing changes for it.
 * maxAgeMs is always at least the longest wait the setting allows, so an entry that still matters is never dropped:
 * nobody can use something sooner than before. `timeOf(value)` gives the time of a value (default: the value itself).
 */
const nextCheck = new WeakMap();

function forgetOld(map, maxAgeMs, { timeOf = (v) => v, limit = 5000, now = Date.now() } = {}) {
  if (map.size < (nextCheck.get(map) || limit)) return 0;
  let n = 0;
  for (const [k, v] of map) {
    const t = Number(timeOf(v));
    if (!(now - t <= maxAgeMs)) { map.delete(k); n += 1; } // also drops a value without a usable time
  }
  nextCheck.set(map, Math.max(limit, map.size * 2));
  return n;
}

const DAY = 86400e3;
module.exports = { forgetOld, DAY };
