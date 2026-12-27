require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../package.json');

// Every version has a short name in its CHANGELOG heading ("## 1.0.0 · Hello, I'm Kesley · 26 Dec 2026"). /status, the
// owner page and the /owner panel show "1.0.0 · Hello, I'm Kesley"; the website's footer and the asset links keep the
// plain number. Read once at the start; no name (or another version on top): null.
function versionNameOf(v) {
  try {
    const head = (fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8').match(/^## (.+)$/m) || [])[1] || '';
    const parts = head.split(' · ').map((x) => x.trim());
    return parts.length === 3 && parts[0] === v && parts[1] ? parts[1] : null;
  } catch { return null; }
}
const versionName = versionNameOf(version);

// Signs the website's login cookie and the addresses of pictures in transcripts. Without SESSION_SECRET in .env a random
// one is made at every start, which is just as safe: logins are kept in memory and end at a restart anyway. The old
// placeholder ('change-me') counts as not set.
const fromEnv = String(process.env.SESSION_SECRET || '').trim();
const sessionSecret = fromEnv === 'change-me' ? '' : fromEnv;

const config = {
  version,
  versionName,
  versionLabel: versionName ? `${version} · ${versionName}` : version,
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.CLIENT_ID,
  clientSecret: process.env.CLIENT_SECRET,
  devGuildId: process.env.DEV_GUILD_ID || null,
  dashboard: {
    port: Number(process.env.DASHBOARD_PORT) || 3000,
    url: (process.env.DASHBOARD_URL || 'http://localhost:3000').replace(/\/$/, ''),
    sessionSecret: sessionSecret || crypto.randomBytes(32).toString('hex'),
  },
  // A relative DATA_DIR ("./data", the default) is inside the bot's own folder, wherever node was started. Before, it
  // was read against the folder a command was started in, so a `node` line started inside src/ or src/dashboard/ made
  // an empty database of its own there.
  dataDir: require('node:path').resolve(__dirname, '..', process.env.DATA_DIR || './data'),
};

module.exports = config;
