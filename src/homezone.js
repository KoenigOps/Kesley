'use strict';
/**
 * The time zone a new server starts with: DEFAULT_TIMEZONE in .env (like Europe/Paris), else UTC. Each server can pick its
 * own on the website. Needs only src/fmt.js, so src/schema.js can read it while it loads.
 */
try { require('dotenv').config(); } catch { /* without the package the environment itself still counts */ }

const typed = String(process.env.DEFAULT_TIMEZONE || '').trim();
const ZONE = typed && require('./fmt').validZone(typed) ? typed : 'UTC';
if (typed && ZONE !== typed) console.warn(`⚠️ DEFAULT_TIMEZONE “${typed}” is not a time zone I know (like Europe/Paris). New servers start with UTC.`);

module.exports = { ZONE };
