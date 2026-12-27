'use strict';
/**
 * "Complete logs":
 *  1. Audit-log entry cache + deduplication (so gateway event + guildAuditLogEntryCreate never post twice)
 *  2. Catch-up after downtime (reads audit log since last seen ID per server, max 24h / 100 entries, one summary card)
 *  3. Broken log channel circuit breaker (pauses 15m, tells staff once on website + another working channel + /status; tells once when fixed)
 *  4. Burst grouping (> 5 events of one kind in 10s → one grouped card with names in fold & IDs in footer or .txt; rate-limit fallback queue)
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const { AuditLogEvent, AttachmentBuilder } = require('discord.js');
const { db, getSettings } = require('./db');
const loopwatch = require('./loopwatch');

const DEDUP_TTL_MS = 20e3;
const AUDIT_CACHE_MS = 20e3;
const CATCHUP_MAX_AGE_MS = 24 * 3600e3;
const CATCHUP_MAX_ENTRIES = 100;
const BROKEN_PAUSE_MS = 15 * 60e3;
const BURST_THRESHOLD = 5;
const BURST_WINDOW_MS = 10e3;
const BURST_FLUSH_MS = 3e3;

// ---------- 1. Deduplication & recent audit cache ----------
const seenKeys = perServer(new Map()); // key -> expiresAt
const recentAudits = perServer(new Map()); // `${guildId}:${action}` -> Array<{ id, targetId, executor, reason, changes, extra, at }>

function pruneSeen(now = Date.now()) {
  if (seenKeys.size < 200) return;
  for (const [k, exp] of seenKeys.entries()) if (exp <= now) seenKeys.delete(k);
}

function markSeen(guildId, kind, targetId, now = Date.now()) {
  pruneSeen(now);
  const k = `${guildId}:${kind}:${targetId || ''}`;
  seenKeys.set(k, now + DEDUP_TTL_MS);
}

function wasSeen(guildId, kind, targetId, now = Date.now()) {
  const k = `${guildId}:${kind}:${targetId || ''}`;
  const exp = seenKeys.get(k);
  if (!exp) return false;
  if (exp <= now) { seenKeys.delete(k); return false; }
  return true;
}

function recordAuditEntry(guildId, entry, now = Date.now()) {
  if (!guildId || !entry) return;
  const k = `${guildId}:${entry.action}`;
  let list = recentAudits.get(k);
  if (!list) { list = []; recentAudits.set(k, list); }
  list.push({
    id: String(entry.id || ''),
    targetId: entry.targetId ? String(entry.targetId) : (entry.target?.id ? String(entry.target.id) : null),
    executor: entry.executor || null,
    executorId: entry.executorId ? String(entry.executorId) : (entry.executor?.id ? String(entry.executor.id) : null),
    reason: entry.reason || null,
    changes: entry.changes || [],
    extra: entry.extra || null,
    at: now,
  });
  while (list.length > 25 || (list.length && now - list[0].at > AUDIT_CACHE_MS)) list.shift();
  if (entry.id) {
    liveIds.add(String(entry.id));
    if (liveIds.size > 2000) liveIds.delete(liveIds.values().next().value);
    setLastAuditId(guildId, entry.id);
  }
}

function findRecentAudit(guildId, action, targetId, now = Date.now()) {
  const list = recentAudits.get(`${guildId}:${action}`);
  if (!list?.length) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (now - e.at > AUDIT_CACHE_MS) break;
    if (!targetId || e.targetId === String(targetId)) return e;
  }
  return null;
}

// ---------- 2. Last seen audit ID & downtime catch-up ----------
function stateKey(guildId) { return `audit:last:${guildId}`; }

// The newest id per server lives in memory; logstore's housekeeping writes the changed ones (one small transaction every
// few seconds instead of a write per audit-log entry: a slow disk). A crash loses seconds: the catch-up then says a bit more.
const lastIds = perServer(new Map());
const dirtyIds = perServer(new Set());
function getLastAuditId(guildId) {
  if (lastIds.has(String(guildId))) return lastIds.get(String(guildId));
  try {
    const row = db.prepare('SELECT value FROM bot_state WHERE key = ?').get(stateKey(guildId));
    return row?.value || null;
  } catch { return null; }
}

function setLastAuditId(guildId, id) {
  if (!guildId || !id) return;
  const cur = getLastAuditId(guildId);
  try {
    if (cur && BigInt(id) <= BigInt(cur)) return;
  } catch { /* compare fallback */ }
  lastIds.set(String(guildId), String(id));
  dirtyIds.add(String(guildId));
}
function flushAuditIds() {
  if (!dirtyIds.size) return 0;
  const list = [...dirtyIds];
  const put = db.prepare('INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.transaction(() => { for (const g of list) put.run(stateKey(g), lastIds.get(g)); })();
  dirtyIds.clear();
  return list.length;
}

// Entries that came in live since the bot (re)connected: the catch-up leaves them out, they were posted already.
const liveIds = new Set();

const AUDIT_LABELS = {
  [AuditLogEvent.GuildUpdate]: 'Server settings changed',
  [AuditLogEvent.ChannelCreate]: 'Channels created',
  [AuditLogEvent.ChannelUpdate]: 'Channels updated',
  [AuditLogEvent.ChannelDelete]: 'Channels deleted',
  [AuditLogEvent.ChannelOverwriteCreate]: 'Channel permissions added',
  [AuditLogEvent.ChannelOverwriteUpdate]: 'Channel permissions updated',
  [AuditLogEvent.ChannelOverwriteDelete]: 'Channel permissions removed',
  [AuditLogEvent.MemberKick]: 'Members kicked',
  [AuditLogEvent.MemberPrune]: 'Members pruned',
  [AuditLogEvent.MemberBanAdd]: 'Members banned',
  [AuditLogEvent.MemberBanRemove]: 'Members unbanned',
  [AuditLogEvent.MemberUpdate]: 'Members updated',
  [AuditLogEvent.MemberRoleUpdate]: 'Member roles changed',
  [AuditLogEvent.MemberMove]: 'Voice moves',
  [AuditLogEvent.MemberDisconnect]: 'Voice disconnects',
  [AuditLogEvent.BotAdd]: 'Bots added',
  [AuditLogEvent.RoleCreate]: 'Roles created',
  [AuditLogEvent.RoleUpdate]: 'Roles updated',
  [AuditLogEvent.RoleDelete]: 'Roles deleted',
  [AuditLogEvent.InviteCreate]: 'Invites created',
  [AuditLogEvent.InviteDelete]: 'Invites deleted',
  [AuditLogEvent.WebhookCreate]: 'Webhooks created',
  [AuditLogEvent.WebhookUpdate]: 'Webhooks updated',
  [AuditLogEvent.WebhookDelete]: 'Webhooks deleted',
  [AuditLogEvent.EmojiCreate]: 'Emojis created',
  [AuditLogEvent.EmojiUpdate]: 'Emojis renamed',
  [AuditLogEvent.EmojiDelete]: 'Emojis deleted',
  [AuditLogEvent.MessageDelete]: 'Messages deleted',
  [AuditLogEvent.MessageBulkDelete]: 'Bulk deletes',
  [AuditLogEvent.MessagePin]: 'Messages pinned',
  [AuditLogEvent.MessageUnpin]: 'Messages unpinned',
  [AuditLogEvent.IntegrationCreate]: 'Integrations added',
  [AuditLogEvent.IntegrationUpdate]: 'Integrations updated',
  [AuditLogEvent.IntegrationDelete]: 'Integrations removed',
  [AuditLogEvent.StickerCreate]: 'Stickers added',
  [AuditLogEvent.StickerUpdate]: 'Stickers updated',
  [AuditLogEvent.StickerDelete]: 'Stickers deleted',
  [AuditLogEvent.GuildScheduledEventCreate]: 'Events created',
  [AuditLogEvent.GuildScheduledEventUpdate]: 'Events updated',
  [AuditLogEvent.GuildScheduledEventDelete]: 'Events deleted',
  [AuditLogEvent.ThreadCreate]: 'Threads created',
  [AuditLogEvent.ThreadUpdate]: 'Threads updated',
  [AuditLogEvent.ThreadDelete]: 'Threads deleted',
  [AuditLogEvent.ApplicationCommandPermissionUpdate]: 'Command permissions changed',
  [AuditLogEvent.AutoModerationRuleCreate]: 'AutoMod rules created',
  [AuditLogEvent.AutoModerationRuleUpdate]: 'AutoMod rules updated',
  [AuditLogEvent.AutoModerationRuleDelete]: 'AutoMod rules deleted',
  [AuditLogEvent.AutoModerationBlockMessage]: 'AutoMod blocked messages',
  [AuditLogEvent.AutoModerationFlagToChannel]: 'AutoMod flagged messages',
  [AuditLogEvent.AutoModerationUserCommunicationDisabled]: 'AutoMod timed out members',
  [AuditLogEvent.AutoModerationQuarantineUser]: 'AutoMod quarantined members',
  [AuditLogEvent.OnboardingUpdate]: 'Onboarding updated',
  [AuditLogEvent.HomeSettingsUpdate]: 'Server Guide updated',
};

async function catchUpGuild(guild, { now = Date.now(), maxAgeMs = CATCHUP_MAX_AGE_MS, maxEntries = CATCHUP_MAX_ENTRIES, since } = {}) {
  if (!guild?.id || typeof guild.fetchAuditLogs !== 'function') return { posted: false, count: 0 };
  const s = getSettings(guild.id).logging;
  if (!s?.enabled) return { posted: false, count: 0 };

  const lastId = since !== undefined ? since : getLastAuditId(guild.id);
  const logs = await guild.fetchAuditLogs({ limit: Math.min(100, maxEntries) }).catch(() => null);
  if (!logs?.entries?.size) return { posted: false, count: 0 };

  const all = [...logs.entries.values()];
  const newestId = all[0]?.id;

  // First boot ever for this guild: seed lastId without spamming old history
  if (!lastId) {
    if (newestId) setLastAuditId(guild.id, newestId);
    return { posted: false, count: 0, seeded: true };
  }

  const cutoff = now - maxAgeMs;
  const missed = [];
  for (const e of all) {
    try {
      if (BigInt(e.id) <= BigInt(lastId)) break;
    } catch { if (String(e.id) === String(lastId)) break; }
    if (liveIds.has(String(e.id))) continue;
    if ((e.createdTimestamp || now) < cutoff) continue;
    missed.push(e);
    if (missed.length >= maxEntries) break;
  }

  if (newestId) setLastAuditId(guild.id, newestId);
  if (!missed.length) return { posted: false, count: 0 };

  const counts = new Map();
  for (const e of missed) {
    const label = AUDIT_LABELS[e.action] || `Action #${e.action}`;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const lines = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([label, n]) => `• **${label}:** ${n}`);
  const summary = `While the bot was offline: **${missed.length}** audit-log ${missed.length === 1 ? 'entry' : 'entries'} happened`;

  const actionlog = require('./actionlog');
  const chId = actionlog.categoryChannelFor(guild.id, 'server') || s.channel;
  if (!chId) return { posted: false, count: missed.length };

  const res = await actionlog.sendDirectCard(guild, chId, 'serverUpdate', {
    key: 'server_change',
    guild,
    short: false,
    head: summary,
    title: 'While the bot was offline', who: `**${missed.length}** audit log ${missed.length === 1 ? 'entry' : 'entries'}`,
    lines,
    details: [`Checked up to ${maxEntries} entries within the last ${Math.round(maxAgeMs / 3600e3)} hours.`],
    footer: { extra: [['Server', guild.id]] },
  });
  return { posted: Boolean(res), count: missed.length };
}

/** `only`: the servers of one shard. What was seen last is read for all of them first: a live entry of a later server must not hide what it missed. */
async function catchUpAll(client, only = null) {
  if (!client?.guilds?.cache) return;
  const list = [...client.guilds.cache.values()].filter((g) => !only || only(g)).map((g) => [g, getLastAuditId(g.id)]);
  for (const [guild, since] of list) {
    await catchUpGuild(guild, { since }).catch(() => {});
    await loopwatch.giveWay();
    await new Promise((r) => setTimeout(r, 250)).catch(() => {});
  }
}

// ---------- 3. Broken log channel circuit breaker ----------
const brokenMap = perServer(new Map()); // `${guildId}:${channelId}` -> { guildId, guildName, channelId, reason, since, until, notified }

function isPermOrMissingErr(err) {
  const code = Number(err?.code || err?.status || 0);
  return code === 10003 || code === 50001 || code === 50013 || code === 403 || code === 404
    || /missing access|missing permissions|unknown channel/i.test(String(err?.message || ''));
}

function isRateLimitErr(err) {
  const code = Number(err?.status || err?.code || 0);
  return code === 429 || /rate limit/i.test(String(err?.message || ''));
}

function isBroken(guildId, channelId, now = Date.now()) {
  const b = brokenMap.get(`${guildId}:${channelId}`);
  if (!b) return false;
  if (now >= b.until) return false; // allow a probe after pause
  return true;
}

function brokenChannels(guildId) {
  const out = [];
  for (const b of brokenMap.values()) {
    if (b.guildId === String(guildId)) out.push({ ...b });
  }
  return out;
}

function allBroken() {
  return [...brokenMap.values()].map((b) => ({ ...b }));
}

function findFallbackChannelId(guild, brokenId) {
  const s = getSettings(guild.id);
  const candidates = [
    s.logging?.channel,
    s.logging?.channelModeration,
    s.logging?.channelServer,
    s.logging?.channelMessages,
    s.logging?.channelMembers,
    s.logging?.channelVoice,
    s.moderation?.logChannel,
  ].filter((id) => id && String(id) !== String(brokenId) && !brokenMap.has(`${guild.id}:${id}`));
  return candidates[0] || null;
}

async function reportBroken(guild, channelId, err, now = Date.now()) {
  if (!guild?.id || !channelId) return;
  const k = `${guild.id}:${channelId}`;
  const prev = brokenMap.get(k);
  const reason = String(err?.message || 'Could not post to channel').slice(0, 140);
  const rec = {
    guildId: String(guild.id),
    guildName: String(guild.name || guild.id),
    channelId: String(channelId),
    reason,
    since: prev?.since || now,
    until: now + BROKEN_PAUSE_MS,
    notified: prev?.notified || false,
  };
  brokenMap.set(k, rec);

  if (!rec.notified) {
    rec.notified = true;
    const fbId = findFallbackChannelId(guild, channelId);
    if (fbId) {
      try {
        const { getTextChannel } = require('./util');
        const ch = await getTextChannel(guild, fbId);
        if (ch) {
          const LC = require('./logcard');
          const fold = require('./fold');
          const parts = LC.card({
            key: 'server_change',
            guild,
            short: true,
            head: `⚠️ Log channel ${LC.chanRef(channelId, guild)} stopped working`,
            lines: [`Reason: ${reason}. I’ll pause posting there for 15 minutes and let you know when it works again.`],
            footer: { channel: String(channelId) },
          });
          await fold.post(ch, 'log', [], { parts }).catch(() => null);
        }
      } catch { /* best effort */ }
    }
  }
}

async function reportFixed(guild, channelId) {
  if (!guild?.id || !channelId) return false;
  const k = `${guild.id}:${channelId}`;
  if (!brokenMap.has(k)) return false;
  brokenMap.delete(k);
  try {
    const { getTextChannel } = require('./util');
    const ch = await getTextChannel(guild, channelId);
    if (ch) {
      const LC = require('./logcard');
      const fold = require('./fold');
      const parts = LC.card({
        key: 'server_change',
        guild,
        short: true,
        head: `✅ Log channel ${LC.chanRef(channelId, guild)} is working again`,
        lines: ['Normal logging has resumed here.'],
        footer: { channel: String(channelId) },
      });
      await fold.post(ch, 'log', [], { parts }).catch(() => null);
    }
  } catch { /* best effort */ }
  return true;
}

// ---------- 4. Burst grouping & rate-limit queue ----------
const recentTimes = perServer(new Map()); // `${guildId}:${channelId}:${key}` -> number[]
const burstBuckets = perServer(new Map()); // `${guildId}:${channelId}:${key}` -> { guild, channelId, key, items: [], timer }

function checkBurst(guild, channelId, key, item, flushFn, now = Date.now()) {
  const bk = `${guild.id}:${channelId}:${key}`;
  // If already in burst mode for this key, append directly
  if (burstBuckets.has(bk)) {
    const b = burstBuckets.get(bk);
    b.items.push(item);
    const seen = recentTimes.get(bk) || []; // a raid that goes on stays grouped after the first card
    seen.push(now); while (seen.length > BURST_THRESHOLD + 1) seen.shift();
    recentTimes.set(bk, seen);
    return true;
  }
  let times = recentTimes.get(bk);
  if (!times) { times = []; recentTimes.set(bk, times); }
  times.push(now);
  while (times.length && now - times[0] > BURST_WINDOW_MS) times.shift();

  if (times.length > BURST_THRESHOLD) {
    const bucket = {
      guild,
      channelId,
      key,
      startedAt: times[0],
      items: [item],
      flushFn,
      timer: null,
    };
    bucket.timer = setTimeout(() => { flushBurst(bk).catch(() => {}); }, BURST_FLUSH_MS);
    if (typeof bucket.timer.unref === 'function') bucket.timer.unref();
    burstBuckets.set(bk, bucket);
    return true;
  }
  return false;
}

function queueRateLimited(guild, channelId, key, item, flushFn) {
  const bk = `${guild.id}:${channelId}:${key}`;
  let bucket = burstBuckets.get(bk);
  if (!bucket) {
    bucket = { guild, channelId, key, startedAt: Date.now(), items: [], flushFn, timer: null };
    bucket.timer = setTimeout(() => { flushBurst(bk).catch(() => {}); }, BURST_FLUSH_MS);
    if (typeof bucket.timer.unref === 'function') bucket.timer.unref();
    burstBuckets.set(bk, bucket);
  }
  bucket.items.push(item);
}

async function flushBurst(bk) {
  const b = burstBuckets.get(bk);
  if (!b) return null;
  if (b.timer) clearTimeout(b.timer);
  burstBuckets.delete(bk);
  if (!b.items.length) return null;

  const secs = Math.max(1, Math.round((Date.now() - b.startedAt) / 1000));
  const first = b.items[0];
  const n = b.items.length;
  const label = first.burstLabel || b.key;
  const names = b.items.map((x) => x.summary || x.head || '').filter(Boolean);
  const ids = [...new Set(b.items.map((x) => x.id).filter(Boolean))];
  const preview = names.slice(0, 5).join(', ') + (names.length > 5 ? ` … (+${names.length - 5} more)` : '');

  const files = [];
  const extra = [];
  const esc = (t) => require('./logcard').esc(t);
  for (const id of ids.slice(0, 10)) extra.push(['ID', String(id)]);
  // the texts of deleted or edited messages, and more than ten IDs, go into a file: a grouped card must not lose them
  if (ids.length > 10 || b.items.some((x) => x.text)) {
    const txt = b.items.map((x, idx) => `${idx + 1}. ${x.summary || x.head || b.key}${x.id ? ` (${x.id})` : ''}${x.text ? `\n   ${String(x.text).replace(/\n/g, '\n   ')}` : ''}`).join('\n');
    files.push(new AttachmentBuilder(Buffer.from(txt, 'utf8'), { name: `burst-${b.key}.txt` }));
    if (ids.length > 10) extra.push(['IDs', `${ids.length} in file`]);
  }

  const cardData = {
    key: first.iconKey || 'server_change',
    guild: b.guild,
    short: false,
    head: `**${n} ${label}** in ${secs} s`,
    title: `${n} ${label} in ${secs} s`,
    lines: [...(preview ? [esc(preview).slice(0, 900)] : []), ...(files.length ? ['📎 All of them are in the file below.'] : [])],
    details: b.items.slice(0, 20).map((x) => esc(`${x.summary || x.head || ''}${x.text ? `: ${String(x.text).replace(/\s+/g, ' ').slice(0, 80)}` : ''}`).slice(0, 130)),
    attachments: files.map((f) => ({ name: f.name })),
    footer: { extra },
  };
  return b.flushFn(b.guild, b.channelId, b.key, cardData, files);
}

async function flushAllBursts() {
  const keys = [...burstBuckets.keys()];
  const out = [];
  for (const k of keys) out.push(await flushBurst(k));
  return out;
}

module.exports = {
  BURST_THRESHOLD, BURST_WINDOW_MS, BROKEN_PAUSE_MS, CATCHUP_MAX_AGE_MS, CATCHUP_MAX_ENTRIES, AUDIT_LABELS,
  markSeen, wasSeen, recordAuditEntry, findRecentAudit,
  getLastAuditId, setLastAuditId, flushAuditIds, catchUpGuild, catchUpAll,
  isPermOrMissingErr, isRateLimitErr, isBroken, brokenChannels, allBroken, reportBroken, reportFixed,
  checkBurst, queueRateLimited, flushBurst, flushAllBursts,
  _internal: {
    reset: () => {
      seenKeys.clear();
      lastIds.clear(); dirtyIds.clear(); liveIds.clear();
      recentAudits.clear();
      brokenMap.clear();
      recentTimes.clear();
      for (const b of burstBuckets.values()) if (b.timer) clearTimeout(b.timer);
      burstBuckets.clear();
    },
    brokenMap,
    burstBuckets,
  },
};
