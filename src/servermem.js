'use strict';
/**
 * What the bot remembers per server while it runs, and one way to forget it: the last step of deleting everything of a
 * server (src/serverdata.js).
 *
 * Many files keep a small map: when a member last played, which panel stands in which channel, a member's messages of the
 * last seconds. Such a map is made with perServer():
 *
 *   const lastPost = perServer(new Map()); // guild:user → time
 *
 * It stays an ordinary Map or Set. The only difference is that this file knows it, so forget() can take one server out.
 * An entry belongs to a server when the server's ID, or one of its channels' IDs, is a part of its key ("<server>:<member>")
 * or stands in its value ({ guildId }, { guild }, { channelId } …). A timer in it is stopped.
 *
 * test/server-delete.test.js looks through every map the bot has and fails when one still knows a deleted server.
 */
const known = [];

/** Remembers a map or set of this file's kind. more: { drop(value, key) } for an entry that needs more than leaving the map. */
function perServer(collection, more = {}) {
  known.push({ collection, more });
  return collection;
}

const OWNER = ['guildId', 'guild_id', 'gid', 'g', 'channelId', 'channel_id', 'c'];
/** Is this value of the server? Looks at the value itself and the server or channel it names, no deeper. */
function belongs(v, ids) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return ids.has(v) || (v.length < 200 && v.split(/[^0-9]+/).some((p) => p && ids.has(p)));
  if (typeof v !== 'object') return false;
  for (const k of OWNER) if ((typeof v[k] === 'string') && ids.has(v[k])) return true;
  for (const k of ['guild', 'channel', 'message', 'msg']) {
    const o = v[k];
    if (o && typeof o === 'object' && [o.id, o.guildId, o.channelId, o.guild?.id].some((x) => typeof x === 'string' && ids.has(x))) return true;
  }
  return false;
}
const stop = (v) => {
  if (!v || typeof v !== 'object') return;
  for (const t of [v, v.timer, v.timeout]) if (t && typeof t === 'object' && typeof t.unref === 'function' && typeof t.hasRef === 'function') { clearTimeout(t); clearInterval(t); }
};

/** Takes everything of a server out of every known map. channels: the IDs of its channels. Returns how many entries went. */
function forget(guildId, channels = []) {
  const ids = new Set([String(guildId), ...[...channels].map(String)]);
  let n = 0;
  for (const { collection, more } of known) {
    const isMap = collection instanceof Map;
    for (const entry of [...collection.entries()]) {
      const [key, value] = entry;
      if (!belongs(key, ids) && !(isMap && belongs(value, ids))) continue;
      if (isMap) stop(value);
      try { more.drop?.(value, key); } catch { /* the entry goes all the same */ }
      collection.delete(key);
      n += 1;
    }
  }
  return n;
}

module.exports = { perServer, forget, known: () => known.map((k) => k.collection) };
