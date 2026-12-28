'use strict';
/**
 * What all servers share, divided so that one of them can't use it up: outside services with an allowance, the one place
 * where pictures are made, the files that are copied. (Repeating work: src/fairly.js. Translation: src/apibudget.js.)
 *
 *   forServer(id, fn) / serverNow()   which server the bot is working for right now (index.js sets it around everything a
 *                                     member does), so a helper deep down needs no extra argument
 *   several()                         is the bot in more than one server? Alone, a server takes nothing from another, and none
 *                                     of the shares below count
 *   askOutside(id)                    counts one question to an outside service; null, or a sentence when the server's share is
 *                                     used up
 *   new Round()                       a line that goes round the servers: one of each, then the next of each
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { perServer } = require('./servermem');

const now = new AsyncLocalStorage();
const forServer = (id, fn) => now.run(id ? String(id) : null, fn);
const serverNow = () => now.getStore() || null;

let client = null;
const useClient = (c) => { client = c; };
const several = () => (client?.guilds?.cache?.size || 0) > 1;

/** Questions to outside services (weather, dictionary, animals, space): far more than an ordinary server asks. */
const OUTSIDE = { short: { n: 300, ms: 10 * 60e3 }, long: { n: 2000, ms: 24 * 3600e3 } };
const asked = perServer(new Map()); // server → { short: { at, n }, long: { at, n } }
function askOutside(id, at = Date.now()) {
  const profiles = require('./profileapp').isPlace(id); // everybody who uses the bot from their profile, together
  if (!id || (!several() && !profiles)) return null;
  const mine = asked.get(String(id)) || {};
  for (const [k, { n, ms }] of Object.entries(OUTSIDE)) {
    if (!mine[k] || at - mine[k].at >= ms) mine[k] = { at, n: 0 };
    if (mine[k].n >= n) return `⏳ ${profiles ? 'People have' : 'This server has'} asked the outside services very often. It can go on <t:${Math.ceil((mine[k].at + ms) / 1000)}:R>.`;
  }
  for (const k of Object.keys(OUTSIDE)) mine[k].n += 1;
  asked.set(String(id), mine);
  return null;
}

class Round {
  constructor() { this.lines = new Map(); this.size = 0; }
  push(server, item) { const k = String(server || ''); if (!this.lines.has(k)) this.lines.set(k, []); this.lines.get(k).push(item); this.size += 1; }
  /** The next one: of the server that was served longest ago. */
  shift() {
    const first = this.lines.entries().next().value;
    if (!first) return undefined;
    const [k, line] = first;
    const item = line.shift();
    this.lines.delete(k);
    if (line.length) this.lines.set(k, line); // to the back
    this.size -= 1;
    return item;
  }
  of(server) { return this.lines.get(String(server || ''))?.length || 0; }
}

module.exports = { forServer, serverNow, useClient, several, askOutside, OUTSIDE, Round, _internal: { asked } };
