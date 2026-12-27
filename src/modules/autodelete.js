/**
 * Auto delete (Dyno style): delete messages in a channel after a delay, optionally only messages that
 * match filters (all of them, or any of them). Short delays use a timer per message; long delays
 * (and messages missed during a restart) are cleaned by a check every minute.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { PermissionFlagsBits } = require('discord.js');
const { getSettings, setModuleSettings } = require('../db');
const { reportError } = require('../errors');
const { FILTERS } = require('../autodeletefilters');

const BULK_LIMIT = 14 * 86400e3 - 60e3; // Discord only bulk-deletes messages younger than 14 days
/** An error caused by the person filling in the form: shown to them, not reported as a bot error. */
const userError = (text) => Object.assign(new Error(text), { expose: true });
const TIMER_LIMIT = 15 * 60e3; // shorter delays get their own timer
const SNOWFLAKE = /^\d{17,20}$/;

const LINK_RE = /https?:\/\/\S+/i;
const hasMedia = (msg) => msg.attachments?.size > 0
  || (msg.embeds || []).some((e) => e.image || e.video || e.data?.type === 'image' || e.data?.type === 'gifv' || e.data?.type === 'video');
const hasLink = (msg) => LINK_RE.test(msg.content || '');

function test(filter, msg) {
  if (filter.startsWith('contains:')) {
    const word = filter.slice(9).toLowerCase();
    return Boolean(word) && (msg.content || '').toLowerCase().includes(word);
  }
  switch (filter) {
    case 'images': return hasMedia(msg);
    case 'no-images': return !hasMedia(msg);
    case 'links': return hasLink(msg);
    case 'no-links': return !hasLink(msg);
    case 'embeds': return (msg.embeds || []).length > 0;
    case 'text-only': return !hasMedia(msg) && !hasLink(msg) && !msg.stickers?.size;
    case 'bots': return Boolean(msg.author?.bot);
    case 'members': return !msg.author?.bot;
    case 'replies': return Boolean(msg.reference?.messageId);
    case 'stickers': return msg.stickers?.size > 0;
    default: return false;
  }
}

/** Does this rule want this message gone? (Ignores the delay.) */
function matches(rule, msg, s) {
  if (msg.pinned && s.keepPinned !== false) return false;
  if (msg.system) return false;
  const isStaff = msg.member?.permissions?.has?.(PermissionFlagsBits.ManageMessages);
  if (isStaff && s.skipStaff !== false && !msg.author?.bot) return false;
  if (msg.author?.bot && !rule.filters?.includes('bots') && s.skipBots !== false) return false;
  const botId = msg.client?.user?.id;
  if (botId && msg.author?.id === botId && !rule.filters?.includes('bots')) return false;
  if (s.skipRoles?.some((r) => msg.member?.roles?.cache?.has(r))) return false;
  const filters = rule.filters || [];
  if (!filters.length) return true;
  return rule.match === 'any' ? filters.some((f) => test(f, msg)) : filters.every((f) => test(f, msg));
}

/** Rules of a server. Old rows are converted: minutes → seconds, "who/kind" → filters. */
function rulesOf(s) {
  if (Array.isArray(s.rules)) return s.rules;
  return (s.channels || []).filter((r) => r.channel).map((r) => {
    const filters = [];
    if (r.who === 'only bots') filters.push('bots');
    if (r.who === 'only members') filters.push('members');
    if (r.kind === 'only with pictures/files') filters.push('images');
    if (r.kind === 'only with links') filters.push('links');
    if (r.kind === 'only text (no pictures, files or links)') filters.push('text-only');
    return { channel: r.channel, filters, match: r.kind === 'only with pictures, files or links' ? 'any' : 'all', delay: (r.afterMinutes || 60) * 60 };
  });
}

function cleanRule(r) {
  const filters = [...new Set((Array.isArray(r?.filters) ? r.filters : []).map(String)
    .map((f) => (f.startsWith('contains:') ? `contains:${f.slice(9).trim().slice(0, 100)}` : f))
    .filter((f) => (f.startsWith('contains:') ? f.length > 9 : FILTERS[f] && f !== 'contains')))].slice(0, 10);
  return {
    channel: SNOWFLAKE.test(String(r?.channel)) ? String(r.channel) : null,
    filters,
    match: r?.match === 'any' ? 'any' : 'all',
    delay: Math.max(1, Math.min(Math.round(Number(r?.delay) || 0), 30 * 86400)),
  };
}

const pending = new Map(); // messageId -> timeout

async function clean(channel, rule, s) {
  const now = Date.now();
  let before;
  let deleted = 0;
  let singles = 0;
  for (let page = 0; page < 5; page++) {
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    before = batch.last().id;
    const old = batch.filter((m) => now - m.createdTimestamp >= rule.delay * 1000 && matches(rule, m, s));
    const bulk = old.filter((m) => now - m.createdTimestamp < BULK_LIMIT);
    if (bulk.size >= 2) deleted += (await channel.bulkDelete(bulk, true)).size;
    else if (bulk.size === 1) { await bulk.first().delete().catch(() => {}); deleted += 1; }
    for (const m of old.filter((x) => now - x.createdTimestamp >= BULK_LIMIT).values()) {
      if (singles >= 20) break; // older messages go one by one, slowly
      await m.delete().catch(() => {});
      singles += 1;
    }
    if (batch.size < 100) break;
  }
  return deleted + singles;
}

const describe = (rule) => {
  const names = (rule.filters || []).map((f) => (f.startsWith('contains:') ? `contains “${f.slice(9)}”` : FILTERS[f] || f));
  const d = rule.delay;
  const delay = d % 86400 === 0 ? `${d / 86400} day(s)` : d % 3600 === 0 ? `${d / 3600} hour(s)` : d % 60 === 0 ? `${d / 60} minute(s)` : `${d} second(s)`;
  return `${names.length ? names.join(rule.match === 'any' ? ' OR ' : ' AND ') : 'All messages'} · after ${delay}`;
};

module.exports = {
  name: 'autodelete',
  commands: [],
  FILTERS,
  events: {
    async messageCreate(message) {
      if (!message.guild) return;
      const s = getSettings(message.guild.id).autodelete;
      for (const rule of rulesOf(s)) {
        if (rule.channel !== message.channelId || rule.delay * 1000 > TIMER_LIMIT) continue;
        if (!matches(rule, message, s)) continue;
        pending.set(message.id, setTimeout(async () => {
          pending.delete(message.id);
          const fresh = await message.channel.messages.fetch(message.id).catch(() => null);
          if (fresh && !(fresh.pinned && s.keepPinned !== false)) await fresh.delete().catch(() => {});
        }, rule.delay * 1000));
        break;
      }
    },
    async messageDelete(message) {
      const t = pending.get(message.id);
      if (t) { clearTimeout(t); pending.delete(message.id); }
    },
  },
  init(client) {
    timers.every('auto delete', () => fairly.servers(client, 'auto delete', async (guild) => {
      const s = getSettings(guild.id).autodelete;
      if (!s.enabled) return;
      for (const rule of rulesOf(s)) {
        const channel = guild.channels.cache.get(rule.channel);
        if (!channel?.isTextBased()) continue;
        await clean(channel, rule, s).catch((e) => reportError(`autodelete › #${channel.name}`, e, guild));
      }
    }), 60e3).unref();
  },
  dashboard: {
    view(s) {
      return { ...s, rules: rulesOf(s) };
    },
    info(guild) {
      const s = getSettings(guild.id).autodelete;
      return { list: rulesOf(s).map((r, n) => ({ n, channel: guild.channels.cache.get(r.channel)?.name || 'deleted channel', text: describe(r) })) };
    },
    actions: {
      async add(guild, user, body) {
        const s = getSettings(guild.id).autodelete;
        const unit = { seconds: 1, minutes: 60, hours: 3600, days: 86400 }[body.ad_unit] || 1;
        const words = String(body.ad_words || '').split(',').map((w) => w.trim()).filter(Boolean).map((w) => `contains:${w}`);
        const filters = [].concat(body.ad_filter || []).filter((f) => f && f !== 'contains').concat([].concat(body.ad_filter || []).includes('contains') ? words : []);
        const rule = cleanRule({ channel: body.ad_channel, filters, match: body.ad_match, delay: Number(body.ad_delay) * unit });
        if (!rule.channel) throw userError('Pick a channel first.');
        const rules = rulesOf(s);
        if (rules.length >= 25) throw userError('You can have at most 25 auto delete rules.');
        setModuleSettings(guild.id, 'autodelete', { rules: [...rules, rule] });
        return `Added: #${guild.channels.cache.get(rule.channel)?.name || rule.channel} — ${describe(rule)}. Don’t forget to switch the module on.`;
      },
      async remove(guild, user, body) {
        const rules = rulesOf(getSettings(guild.id).autodelete);
        const idx = Number(body.ad_remove);
        if (!(idx >= 0 && idx < rules.length)) throw userError('That rule doesn’t exist anymore.');
        rules.splice(idx, 1);
        setModuleSettings(guild.id, 'autodelete', { rules: [...rules] });
        return 'Rule removed.';
      },
    },
  },
  _internal: { matches, rulesOf, cleanRule, describe, test },
};
