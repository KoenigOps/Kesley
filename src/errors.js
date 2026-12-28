/**
 * Error reporting. One broken module never stops the rest of the bot:
 * every handler is wrapped, and errors are
 *  - printed in the log (the console, systemd's journal or `docker compose logs`)
 *  - posted in the server's error channel (Bot status & privacy → error channel), if set
 *  - posted to the owner's webhook (ERROR_WEBHOOK_URL in .env), if set
 *  - saved in the database, shown on the website: Errors page per server, and all of them on /owner
 * The same error is posted at most once every 10 minutes; in the database it is counted instead of repeated.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { db, getSettings } = require('./db');

// Errors saved for the website. One row per (server, where, message); repeats raise `count`.
db.exec(`
CREATE TABLE IF NOT EXISTS bot_errors (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id  TEXT NOT NULL DEFAULT '',
  where_    TEXT NOT NULL,
  message   TEXT NOT NULL,
  stack     TEXT,
  count     INTEGER NOT NULL DEFAULT 1,
  first_at  INTEGER NOT NULL,
  last_at   INTEGER NOT NULL,
  UNIQUE (guild_id, where_, message)
);
CREATE INDEX IF NOT EXISTS idx_bot_errors_last ON bot_errors (guild_id, last_at);
`);
const { mask } = require('./safelog'); // no keys in what is kept, posted or shown
const KEEP = 500; // newest rows kept in total

/** Strips the bot's folder from stack traces, so the page shows src/… paths only. */
const tidyStack = (stack) => mask(stack || '').split(process.cwd()).join('').slice(0, 4000);

function saveError(guildId, where, err) {
  try {
    const now = Date.now();
    const message = mask(err?.message || err || 'Unknown error').slice(0, 500);
    db.prepare(`INSERT INTO bot_errors (guild_id, where_, message, stack, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (guild_id, where_, message) DO UPDATE SET count = count + 1, last_at = excluded.last_at, stack = excluded.stack`)
      .run(guildId || '', String(where).slice(0, 120), message, tidyStack(err?.stack), now, now);
    if (Math.random() < 0.05) {
      db.prepare('DELETE FROM bot_errors WHERE id NOT IN (SELECT id FROM bot_errors ORDER BY last_at DESC LIMIT ?)').run(KEEP);
    }
  } catch { /* saving must never crash the bot */ }
}

/**
 * A row that stands for many of the same kind (late first answers: src/health.js). One row per `where`: its text and
 * count are replaced, not added to. No stack trace, no post in a server's error channel, nothing to the owner's
 * webhook.
 */
function saveGrouped(where, message, count) {
  try {
    const now = Date.now();
    const w = String(where).slice(0, 120);
    const text = String(message).slice(0, 500);
    const done = db.prepare("UPDATE bot_errors SET message = ?, count = ?, last_at = ?, stack = NULL WHERE guild_id = '' AND where_ = ?").run(text, Math.max(1, Number(count) || 1), now, w);
    if (!done.changes) db.prepare("INSERT OR REPLACE INTO bot_errors (guild_id, where_, message, stack, count, first_at, last_at) VALUES ('', ?, ?, NULL, ?, ?, ?)").run(w, text, Math.max(1, Number(count) || 1), now, now);
  } catch { /* saving must never crash the bot */ }
}

const isPermission = (msg) => /Missing Permissions|Missing Access|50013|50001/.test(String(msg));

/** Errors of one server (guildId) or of all servers (null), newest first. */
function listErrors(guildId = null, limit = 100) {
  const rows = guildId
    ? db.prepare('SELECT * FROM bot_errors WHERE guild_id = ? ORDER BY last_at DESC LIMIT ?').all(guildId, limit)
    : db.prepare('SELECT * FROM bot_errors ORDER BY last_at DESC LIMIT ?').all(limit);
  return rows.map((r) => ({ ...r, where: r.where_, permission: isPermission(r.message) }));
}

function clearErrors(guildId = null) {
  return guildId
    ? db.prepare('DELETE FROM bot_errors WHERE guild_id = ?').run(guildId).changes
    : db.prepare('DELETE FROM bot_errors').run().changes;
}
const { COLORS, embed, getTextChannel } = require('./util');

const recent = perServer(new Map()); // signature -> time
const stats = { count: 0, last: null };

function shouldReport(signature) {
  const now = Date.now();
  for (const [k, t] of recent) if (now - t > 10 * 60e3) recent.delete(k);
  if (recent.has(signature)) return false;
  recent.set(signature, now);
  return true;
}

/**
 * @param {string} where e.g. "tickets › messageCreate"
 * @param {Error} err
 * @param {import('discord.js').Guild} [guild]
 */
async function reportError(where, err, guild) {
  stats.count += 1;
  stats.last = { where, message: mask(err?.message || err).slice(0, 300), at: Date.now() };
  require('./alerts').noteError(where); // many errors in a short time -> owner alert
  console.error('%s', `[${where}]${guild ? ` (${guild.name} ${guild.id})` : ''}`, err);
  saveError(guild?.id, where, err);

  // Errors that are about missing permissions are useful for the server; others mostly for the owner.
  const signature = `${guild?.id || '-'}|${where}|${String(err?.message || err).slice(0, 120)}`;
  if (!shouldReport(signature)) return;
  const message = mask(err?.message || err).slice(0, 900);
  const hint = isPermission(message)
    ? '\n\n💡 The bot is missing a permission. Check its role in Server Settings → Roles, and the channel permissions.'
    : '';

  if (guild) {
    try {
      const sys = getSettings(guild.id).system || {};
      const ch = await getTextChannel(guild, sys.errorChannel);
      if (ch) {
        await ch.send({
          content: sys.errorRole ? `<@&${sys.errorRole}>` : undefined,
          allowedMentions: { roles: sys.errorRole ? [sys.errorRole] : [] },
          embeds: [embed(COLORS.danger).setTitle('⚠️ Bot error').setDescription(`**Where:** ${where}\n\`\`\`${message}\`\`\`${hint}`).setTimestamp()],
        });
      }
    } catch { /* never let reporting crash */ }
  }

  const hook = process.env.ERROR_WEBHOOK_URL;
  if (hook && /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(hook)) {
    fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Bot errors',
        content: `**${where}**${guild ? ` in ${guild.name} (\`${guild.id}\`)` : ''}\n\`\`\`${mask(err?.stack || message).slice(0, 1700)}\`\`\``,
        allowed_mentions: { parse: [] },
      }),
    }).catch(() => {});
  }
}

/**
 * What a visitor of the website reads about an error: a text made for them, or Discord's own reason ("Missing Permissions").
 * Anything else (the database, a file, a library) stays in the list of bot errors.
 */
const said = (err) => (err?.expose || err?.refused || typeof err?.code === 'number' || /^Discord/.test(err?.name) ? mask(err.message) : 'something went wrong on my side. The error is in the Bot errors list.');

/** Wraps a function so errors are reported instead of thrown. */
const safe = (where, fn, guildOf = () => null) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    reportError(where, err, guildOf(...args));
    return undefined;
  }
};

module.exports = {
  said,
  reportError, safe, stats, listErrors, clearErrors, saveError, saveGrouped,
};
