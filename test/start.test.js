'use strict';
/**
 * A start that goes wrong says what to do, and ends: a service or Docker then tries again by itself. (A bot that stays
 * alive without a connection looks healthy and never answers.) Starts the real program, each time as a process of its own.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');

function start(env, gateway = null) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'kesley-start-'));
  try {
    const r = spawnSync(process.execPath, [...(gateway ? ['-r', path.join(__dirname, 'lib', 'gateway.js')] : []), path.join(ROOT, 'src', 'index.js')], {
      cwd: ROOT, encoding: 'utf8', timeout: 60e3, env: { ...process.env, DATA_DIR: data, GATEWAY: gateway || '', NO_LINK_LISTS: '1', ERROR_WEBHOOK_URL: '', ...env },
    });
    return { code: r.status, text: r.stdout + r.stderr };
  } finally { fs.rmSync(data, { recursive: true, force: true }); }
}

describe('a start that can’t work', () => {
  it('without a token', () => { const r = start({ DISCORD_TOKEN: '' }); assert.equal(r.code, 1); assert.match(r.text, /DISCORD_TOKEN is missing.*\.env/); });
  it('with a token Discord refuses, which is never shown', () => { const r = start({ DISCORD_TOKEN: 'a-wrong-token' }, 'token'); assert.equal(r.code, 1); assert.match(r.text, /refused the token/); assert.match(r.text, /Reset Token/); assert.doesNotMatch(r.text, /a-wrong-token|\bat .*index\.js/); });
  it('with the two switches of the application off', () => { const r = start({ DISCORD_TOKEN: 'x' }, 'intents'); assert.equal(r.code, 1); assert.match(r.text, /Server Members Intent.*Message Content Intent/); });
  it('without a connection: it ends, so it is started again later', () => { const r = start({ DISCORD_TOKEN: 'x' }, 'offline'); assert.equal(r.code, 1); assert.match(r.text, /can’t be reached \(ENOTFOUND\)/); });
});
