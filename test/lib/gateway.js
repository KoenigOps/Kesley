'use strict';
/**
 * For a child process that starts the real bot (node -r ./test/lib/gateway.js src/index.js): stands in for Discord's
 * answer to the very first login. GATEWAY says what Discord does: "token" (refuses it), "intents" (closes the connection,
 * because the privileged intents are off), "offline" (nothing can be reached). Nothing leaves this machine.
 */
const D = require('discord.js');
const { WebSocketServer } = require('ws');

const how = process.env.GATEWAY;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const socket = new WebSocketServer({ port: 0, host: '127.0.0.1' });
socket.on('connection', (s) => { s.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } })); s.on('message', () => s.close(4014)); }); // 4014 = disallowed intents
D.DefaultRestOptions.makeRequest = async () => {
  if (how === 'token') return json(401, { message: '401: Unauthorized', code: 0 });
  if (how === 'offline') throw Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' });
  if (!socket.address()) await new Promise((r) => { socket.once('listening', r); });
  return json(200, { url: `ws://127.0.0.1:${socket.address().port}`, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } });
};
if (how === 'offline') require('../../src/discordretry')._internal.setScale(0.001); // the waits between the tries
