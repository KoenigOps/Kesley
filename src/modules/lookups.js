/**
 * Weather, words & space: /weather (Open-Meteo, free, no key), /define (dictionaryapi.dev, English, free, no key) and
 * /space with an optional daily post.
 *
 * Space pictures, all free:
 *  - apod:    NASA Astronomy Picture of the Day (NASA_API_KEY in .env; without one, NASA's shared DEMO_KEY with a low limit)
 *  - hubble:  ESA/Hubble picture of the week (RSS feed, no key, CC BY 4.0)
 *  - webb:    ESA/Webb picture of the month (RSS feed, no key, CC BY 4.0)
 *  - eso:     ESO picture of the week (RSS feed, no key, CC BY 4.0)
 *  - library: a random picture from NASA's Image and Video Library (no key)
 * When a source doesn't answer, the next one is tried. Feeds are cached for an hour, so a small machine hardly notices.
 *
 * /convert: units (length, weight, temperature, volume, speed, area, data size, time) and currencies. The sums are pure
 * functions in src/convertlogic.js; the currency rates (ECB, through Frankfurter) are fetched once a day and saved in
 * the database by src/rates.js, so an answer never waits for the rate service.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { db, getSettings, getState, setState } = require('../db');
const net = require('../netget'); // redirects looked at, answers cut off at a size
const { COLORS, embed, getTextChannel } = require('../util');
const { isValidTimezone } = require('../schema');
const { reportError } = require('../errors');
const convert = require('../convertlogic');
const rates = require('../rates');

const settingsOf = (guildId) => getSettings(guildId).lookups;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...(type ? { _type: type } : {}) });
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/**
 * An answer is kept for a while, for all servers: ten minutes for the weather and a word, an hour for NASA's newest
 * picture, a day for the picture of one date (without a key of your own NASA takes 50 questions a day).
 */
const kept = new Map(); // address → { at, data }
const KEPT_MAX = 300;
const keepFor = (url) => (/^https:\/\/api\.nasa\.gov\//.test(url) ? (/[?&]date=/.test(url) ? 24 : 1) * 3600e3 : 10 * 60e3);
async function getJson(url, timeoutMs = 6000) {
  const had = kept.get(url);
  if (had && Date.now() - had.at < keepFor(url)) return had.data;
  const data = await askJson(url, timeoutMs);
  kept.delete(url);
  kept.set(url, { at: Date.now(), data });
  if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value);
  return data;
}
async function askJson(url, timeoutMs) {
  const res = await net.open(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': require('../identity').userAgent() } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return net.json(res);
}

// ---------- weather ----------
const WMO = {
  0: ['☀️', 'Clear sky'], 1: ['🌤️', 'Mostly clear'], 2: ['⛅', 'Partly cloudy'], 3: ['☁️', 'Overcast'], 45: ['🌫️', 'Fog'], 48: ['🌫️', 'Freezing fog'],
  51: ['🌦️', 'Light drizzle'], 53: ['🌦️', 'Drizzle'], 55: ['🌧️', 'Heavy drizzle'], 56: ['🌧️', 'Freezing drizzle'], 57: ['🌧️', 'Freezing drizzle'],
  61: ['🌦️', 'Light rain'], 63: ['🌧️', 'Rain'], 65: ['🌧️', 'Heavy rain'], 66: ['🌧️', 'Freezing rain'], 67: ['🌧️', 'Freezing rain'],
  71: ['🌨️', 'Light snow'], 73: ['🌨️', 'Snow'], 75: ['❄️', 'Heavy snow'], 77: ['🌨️', 'Snow grains'],
  80: ['🌦️', 'Light showers'], 81: ['🌧️', 'Showers'], 82: ['⛈️', 'Heavy showers'], 85: ['🌨️', 'Snow showers'], 86: ['❄️', 'Heavy snow showers'],
  95: ['⛈️', 'Thunderstorm'], 96: ['⛈️', 'Thunderstorm with hail'], 99: ['⛈️', 'Thunderstorm with heavy hail'],
};
const wmo = (c) => WMO[c] || ['🌡️', 'Unknown'];

async function weather(city, { units = 'metric', days = 3 } = {}) {
  const geo = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
  const place = geo?.results?.[0];
  if (!place) return null;
  const imp = units === 'imperial';
  const q = new URLSearchParams({
    latitude: place.latitude, longitude: place.longitude, timezone: 'auto', forecast_days: String(days),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    ...(imp ? { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph' } : {}),
  });
  const w = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
  return { place, w, deg: imp ? '°F' : '°C', wind: imp ? 'mph' : 'km/h' };
}

function weatherEmbed(r) {
  const { place, w, deg, wind } = r;
  const c = w.current;
  const [icon, text] = wmo(c.weather_code);
  const days = (w.daily?.time || []).map((d, n) => {
    const [di, dt] = wmo(w.daily.weather_code[n]);
    const name = fmt.localeDateString(new Date(`${d}T12:00:00Z`), 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    return `**${name}** ${di} ${dt}, ${Math.round(w.daily.temperature_2m_min[n])}–${Math.round(w.daily.temperature_2m_max[n])}${deg}, rain ${w.daily.precipitation_probability_max[n] ?? 0}%`;
  });
  return embed(COLORS.primary)
    .setTitle(`${icon} ${place.name}${place.admin1 && place.admin1 !== place.name ? `, ${place.admin1}` : ''}${place.country ? `, ${place.country}` : ''}`)
    .setDescription(`**${Math.round(c.temperature_2m)}${deg}** ${text}\nFeels like ${Math.round(c.apparent_temperature)}${deg} · humidity ${c.relative_humidity_2m}% · wind ${Math.round(c.wind_speed_10m)} ${wind}\n\n${days.join('\n')}`)
    .setFooter({ text: 'Open-Meteo' });
}

// ---------- dictionary ----------
async function define(word) {
  const data = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
  const entry = Array.isArray(data) ? data[0] : null;
  if (!entry) return null;
  const lines = [];
  for (const m of entry.meanings || []) {
    for (const d of (m.definitions || []).slice(0, 2)) {
      lines.push(`*${m.partOfSpeech}* · ${clip(d.definition, 300)}${d.example ? `\n> ${clip(d.example, 200)}` : ''}`);
      if (lines.length >= 5) break;
    }
    if (lines.length >= 5) break;
  }
  const phonetic = entry.phonetic || entry.phonetics?.find((p) => p.text)?.text || '';
  return embed(COLORS.primary).setTitle(`📖 ${entry.word}${phonetic ? `  ${phonetic}` : ''}`).setDescription(lines.join('\n\n') || 'No definition found.')
    .setFooter({ text: 'Free Dictionary API · Wiktionary' });
}

/**
 * Does the dictionary service know this word? The word chain asks this for a word that is not in its own list. true /
 * false when the service answered; THROWS when it could not (down, too slow, an error), so "no answer" is never taken
 * for "not a word".
 */
async function wordExists(word, timeoutMs = 4000) {
  const data = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, timeoutMs);
  return Array.isArray(data) && data.length > 0;
}

// ---------- space ----------
async function apod(date) {
  const key = process.env.NASA_API_KEY || 'DEMO_KEY';
  const q = new URLSearchParams({ api_key: key, thumbs: 'true', ...(date ? { date } : {}) });
  const a = await getJson(`https://api.nasa.gov/planetary/apod?${q}`);
  if (!a?.title) return null;
  return a;
}
function apodEmbed(a) {
  const e = embed(COLORS.primary).setTitle(`🔭 ${clip(a.title, 240)}`).setURL(`https://apod.nasa.gov/apod/ap${a.date.slice(2).replace(/-/g, '')}.html`)
    .setDescription(clip(a.explanation, 900))
    .setFooter({ text: `NASA Astronomy Picture of the Day · ${a.date}${a.copyright ? ` · © ${String(a.copyright).replace(/\s+/g, ' ').trim()}` : ''}` });
  const img = a.media_type === 'image' ? a.url : a.thumbnail_url;
  if (img && /^https:\/\//.test(img)) e.setImage(img);
  return e;
}

const SPACE = {
  apod: { label: 'NASA picture of the day' },
  hubble: { label: 'ESA/Hubble picture of the week', feed: 'https://esahubble.org/images/potw/feed/', credit: 'ESA/Hubble · CC BY 4.0', host: /^https:\/\/(cdn\.)?esahubble\.org\// },
  webb: { label: 'ESA/Webb picture of the month', feed: 'https://esawebb.org/images/potm/feed/', credit: 'ESA/Webb · CC BY 4.0', host: /^https:\/\/(cdn\.)?esawebb\.org\// },
  eso: { label: 'ESO picture of the week', feed: 'https://www.eso.org/public/images/potw/feed/', credit: 'ESO · CC BY 4.0', host: /^https:\/\/(cdn\.|www\.)?eso\.org\// },
  library: { label: 'NASA Image Library' },
};
const SPACE_ORDER = ['apod', 'hubble', 'webb', 'eso', 'library'];
const FEED_MAX = 1024 * 1024; // bytes of a feed read at most
const FEED_ITEMS = 100;
const feedCache = new Map(); // url -> { at, items }

const decode = (t) => String(t || '').replaceAll('<![CDATA[', '').replaceAll(']]>', '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const stripTags = (h) => decode(h).replace(/<[^<>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();

/** Reads an RSS feed (djangoplicity sites: ESA/Hubble, ESA/Webb, ESO) into { title, link, image, text, date } items. */
function parseFeed(xml, src) {
  const items = [];
  // Looked up with indexOf(), piece by piece: a pattern over the whole text takes minutes on a broken feed
  for (const part of String(xml).split('<item>').slice(1, 1 + FEED_ITEMS)) {
    const end = part.indexOf('</item>');
    if (end < 0) continue;
    const raw = part.slice(0, end);
    const get = (tag) => {
      const at = raw.search(new RegExp(`<${tag}[\\s>]`));
      const from = at < 0 ? 0 : raw.indexOf('>', at) + 1;
      const to = from ? raw.indexOf(`</${tag}>`, from) : -1;
      return to < 0 ? '' : decode(raw.slice(from, to)).trim();
    };
    const html = get('description');
    // the feeds glue the site name in front of the picture link ("https://www.esahubble.orghttps://cdn…"), so look for the cdn link itself
    const image = html.split(/[\s"'<>]+/).filter((u) => u.length < 2000 && u.includes('https://')).map((u) => {
      const pic = /\.(?:jpe?g|png)/i.exec(u.slice(u.lastIndexOf('https://')));
      return pic ? pic.input.slice(0, pic.index + pic[0].length) : '';
    }).find((u) => src.host.test(u));
    const link = get('link');
    if (!image) continue;
    items.push({ title: stripTags(get('title')), link: /^https:\/\//.test(link) ? link : null, image, text: stripTags(html), date: get('pubDate') });
  }
  return items;
}
async function feedItems(key) {
  const src = SPACE[key];
  const hit = feedCache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.items;
  const res = await net.open(src.feed, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': require('../identity').userAgent() } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await net.text(res, FEED_MAX);
  const items = parseFeed(text, src);
  feedCache.set(key, { at: Date.now(), items });
  return items;
}

const LIBRARY_TOPICS = ['nebula', 'galaxy', 'aurora', 'saturn', 'jupiter', 'mars surface', 'earth from space', 'moon', 'nebula hubble', 'star cluster', 'astronaut spacewalk', 'rocket launch', 'international space station', 'comet', 'solar flare'];
async function libraryPick(rng = Math.random) {
  const topic = LIBRARY_TOPICS[Math.floor(rng() * LIBRARY_TOPICS.length)];
  const page = 1 + Math.floor(rng() * 3);
  const q = new URLSearchParams({ q: topic, media_type: 'image', page: String(page) });
  const data = await getJson(`https://images-api.nasa.gov/search?${q}`);
  const items = (data?.collection?.items || []).filter((x) => x.links?.[0]?.href && x.data?.[0]?.title);
  if (!items.length) return null;
  const it = items[Math.floor(rng() * items.length)];
  const d = it.data[0];
  // the search gives a small preview; the same picture exists in a bigger size next to it
  const thumb = it.links.find((l) => l.rel === 'preview')?.href || it.links[0].href;
  const image = /~thumb\.jpg$/i.test(thumb) ? thumb.replace(/~thumb\.jpg$/i, '~medium.jpg') : thumb;
  return {
    title: d.title, link: `https://images.nasa.gov/details/${encodeURIComponent(d.nasa_id)}`, image, text: stripTags(d.description || ''), date: (d.date_created || '').slice(0, 10), credit: `NASA Image Library${d.center ? ` · ${d.center}` : ''}`,
  };
}

/** One space picture from a source; null when the source has nothing. */
async function spacePick(key, { date, rng = Math.random, latest = true } = {}) {
  if (key === 'apod') {
    const a = await apod(date);
    return a ? { apod: a } : null;
  }
  if (key === 'library') return libraryPick(rng);
  const items = await feedItems(key);
  if (!items.length) return null;
  const it = latest ? items[0] : items[Math.floor(rng() * Math.min(items.length, 10))];
  return { ...it, credit: SPACE[key].credit };
}
/** Tries `first`, then the other sources. Returns { key, pick } or null. */
async function spaceAny(first, opts = {}) {
  const order = [first, ...SPACE_ORDER.filter((k) => k !== first)];
  for (const key of order) {
    try {
      const pick = await spacePick(key, opts);
      if (pick) return { key, pick };
    } catch { /* try the next one */ }
  }
  return null;
}
function spaceEmbed(key, pick) {
  if (pick.apod) return apodEmbed(pick.apod);
  const e = embed(COLORS.primary).setTitle(`🔭 ${clip(pick.title || SPACE[key].label, 240)}`).setDescription(clip(pick.text || '', 900) || null)
    .setFooter({ text: clip(`${SPACE[key].label} · ${pick.credit || SPACE[key].credit}`, 200) });
  if (pick.link) e.setURL(pick.link);
  if (/^https:\/\//.test(pick.image)) e.setImage(pick.image);
  return e;
}
/** Source for today's daily post ("rotate" = a different one each day). */
function dailySource(setting, today) {
  if (setting !== 'rotate') return SPACE[setting] ? setting : 'apod';
  const day = Math.floor(Date.parse(`${today}T00:00:00Z`) / 86400e3);
  return SPACE_ORDER[day % SPACE_ORDER.length];
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Daily space post: once per day, at the chosen hour in the server's time zone. */
async function dailySpace(client) {
  await fairly.servers(client, 'daily space post', async (guild) => {
    const s = settingsOf(guild.id);
    if (!s?.enabled || !s.spaceChannel) return;
    const tz = isValidTimezone(s.timezone) ? s.timezone : require('../homezone').ZONE;
    const parts = fmt.partsOf(new Date(), 'en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    if (Number(parts.hour) < (Number(s.spaceHour) || 0) || getState(`space.${guild.id}`) === today) return;
    setState(`space.${guild.id}`, today);
    try {
      const got = await spaceAny(dailySource(s.spaceSource, today), { latest: dailySource(s.spaceSource, today) !== 'library' });
      const ch = got ? await getTextChannel(guild, s.spaceChannel) : null;
      if (ch) await ch.send({ embeds: [spaceEmbed(got.key, got.pick)] });
    } catch (err) {
      reportError('lookups › daily space', err, guild);
    }
  }, { posts: true });
}

// Each member's own weather units (kept across servers; removed with /privacy delete)
db.exec('CREATE TABLE IF NOT EXISTS user_units (user_id TEXT PRIMARY KEY, units TEXT NOT NULL)');
const unitsOf = (userId) => db.prepare('SELECT units FROM user_units WHERE user_id = ?').get(userId)?.units || null;
const setUnits = (userId, units) => db.prepare('INSERT INTO user_units (user_id, units) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET units = excluded.units').run(userId, units);

// ---------- /convert ----------
const dayText = (d) => fmt.localeDateString(new Date(`${d}T12:00:00Z`), 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** Rates older than this get a warning line: the source has not answered for days (a weekend alone is 3 days). */
const STALE_MS = 4 * 86400e3;

/** The answer of /convert unit: an embed, or an error text. */
function unitAnswer(amount, from, to) {
  const r = convert.convertUnit(amount, from, to);
  if (!r.ok) return { error: r.error };
  const f = convert.FAMILIES[r.family];
  const same = r.from.key === r.to.key ? '\n-# That’s the same unit, so nothing changes.' : '';
  return {
    embed: embed(COLORS.primary).setDescription(`${f.emoji} **${convert.formatNumber(amount, 10)} ${r.from.key}** = **${convert.formatNumber(r.value)} ${r.to.key}**\n-# ${r.from.name} → ${r.to.name}${same}`),
  };
}

/**
 * The answer of /convert currency, from the saved rates only: an embed, or an error text. With nothing saved it says so
 * and never guesses a rate. Every answer shows when the rate was last updated and names the source.
 */
function currencyAnswer(amount, from, to, now = Date.now()) {
  const have = rates.saved();
  if (!have) {
    return { error: 'I have no exchange rates saved yet, and the rate service isn’t answering right now, so I can’t convert currencies. I won’t guess a rate. Please try again later.', type: 'warning' };
  }
  const r = convert.convertCurrency(amount, from, to, have.rates);
  if (!r.ok) return { error: r.error };
  const lines = [
    `💱 **${convert.formatMoney(amount)} ${r.from}** = **${convert.formatMoney(r.value)} ${r.to}**`,
    `-# 1 ${r.from} = ${convert.formatNumber(r.rate, 6)} ${r.to}${r.date ? ` · ECB reference rate of ${dayText(r.date)}` : ''}`,
    `-# Rates last updated <t:${Math.floor(have.fetchedAt / 1000)}:R> · Source: ${rates.SOURCE} · for information only`,
  ];
  if (now - have.fetchedAt > STALE_MS) lines.push('-# ⚠️ The rate service hasn’t answered for a while, so this is the last rate I saved.');
  return { embed: embed(COLORS.primary).setDescription(lines.join('\n')) };
}

const convertCommand = {
  data: new SlashCommandBuilder().setName('convert').setDescription('Convert units (km to miles, °C to °F, GB to MB …) or currencies')
    .addSubcommand((s) => s.setName('unit').setDescription('Length, weight, temperature, volume, speed, area, data size or time')
      .addNumberOption((o) => o.setName('amount').setDescription('How much, like 5 or 2.5').setRequired(true))
      .addStringOption((o) => o.setName('from').setDescription('The unit you have, like km, lb, °C or GB').setRequired(true).setMaxLength(40).setAutocomplete(true))
      .addStringOption((o) => o.setName('to').setDescription('The unit you want, like mi, kg, °F or MB').setRequired(true).setMaxLength(40).setAutocomplete(true)))
    .addSubcommand((s) => s.setName('currency').setDescription('Money, with the European Central Bank’s daily reference rates')
      .addNumberOption((o) => o.setName('amount').setDescription('How much, like 100 or 19.99').setRequired(true).setMinValue(0))
      .addStringOption((o) => o.setName('from').setDescription('The currency you have, like EUR, USD or GBP').setRequired(true).setMaxLength(12).setAutocomplete(true))
      .addStringOption((o) => o.setName('to').setDescription('The currency you want').setRequired(true).setMaxLength(12).setAutocomplete(true))),
  async execute(i) {
    const amount = i.options.getNumber('amount', true);
    const from = i.options.getString('from', true);
    const to = i.options.getString('to', true);
    let out;
    if (i.options.getSubcommand() === 'currency') {
      // nothing saved yet (a new install, or the source was down since then): try once now, at most one try a minute
      if (!rates.saved()) { await i.deferReply(); await rates.refreshIfDue(); }
      out = currencyAnswer(amount, from, to);
    } else {
      out = unitAnswer(amount, from, to);
    }
    const payload = out.error
      ? { content: out.error, _type: out.type || 'error', allowedMentions: { parse: [] }, ...(i.deferred ? {} : { flags: MessageFlags.Ephemeral }) }
      : { embeds: [out.embed], allowedMentions: { parse: [] } };
    return i.deferred ? i.editReply(payload) : i.reply(payload);
  },
  async autocomplete(i) {
    const focused = i.options.getFocused(true);
    if (i.options.getSubcommand(false) === 'currency') return i.respond(convert.currencyChoices(focused.value, rates.saved()?.rates));
    // the other box decides the family: with "km" in from, to only offers lengths
    const other = convert.findUnit(i.options.getString(focused.name === 'from' ? 'to' : 'from') || '');
    return i.respond(convert.unitChoices(focused.value, other ? other.family : null));
  },
};

module.exports = {
  name: 'lookups',
  commands: [
    {
      data: new SlashCommandBuilder().setName('weather').setDescription('The weather and a short forecast for a place')
        .addStringOption((o) => o.setName('place').setDescription('A city or town (default: the server’s city)').setMaxLength(80))
        .addIntegerOption((o) => o.setName('days').setDescription('Days of forecast (1–3)').setMinValue(1).setMaxValue(3))
        .addStringOption((o) => o.setName('units').setDescription('°C or °F. Your choice is remembered for next time')
          .addChoices({ name: 'Metric (°C, km/h)', value: 'metric' }, { name: 'Imperial (°F, mph)', value: 'imperial' })),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const picked = i.options.getString('units');
        if (picked) setUnits(i.user.id, picked);
        const units = picked || unitsOf(i.user.id) || s.units;
        const place = (i.options.getString('place') || s.defaultCity || '').trim();
        if (!place) return i.reply(eph('Which place? For example `/lookup weather place:Amsterdam`.'));
        const placeProblem = require('./automod').textProblem(i.guildId, i.channel, place); // I repeat this text in my reply
        if (placeProblem) return i.reply(eph(require('./automod').textRefusal('place name', placeProblem), 'warning'));
        await i.deferReply();
        try {
          const r = await weather(place, { units, days: i.options.getInteger('days') || Number(s.days) || 3 });
          if (!r) return i.editReply({ content: `I couldn’t find a place called “${clip(place, 60)}”.`, _type: 'warning', allowedMentions: { parse: [] } });
          return i.editReply({ embeds: [weatherEmbed(r)], ...(picked ? { content: `-# Saved: you’ll see ${picked === 'imperial' ? '°F and mph' : '°C and km/h'} from now on.` } : {}) });
        } catch {
          return i.editReply({ content: 'The weather service didn’t answer just now. Try again in a minute.', _type: 'warning' });
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('define').setDescription('What an English word means')
        .addStringOption((o) => o.setName('word').setDescription('The word').setRequired(true).setMaxLength(60)),
      async execute(i) {
        const word = i.options.getString('word', true).trim().toLowerCase();
        if (!/^[a-z][a-z '-]{0,58}$/.test(word)) return i.reply(eph('Type one English word (letters only).'));
        const wordProblem = require('./automod').textProblem(i.guildId, i.channel, word); // I post this word and what it means
        if (wordProblem) return i.reply(eph(require('./automod').textRefusal('word', wordProblem), 'warning'));
        await i.deferReply();
        try {
          const e = await define(word);
          if (!e) return i.editReply({ content: `I couldn’t find “${word}” in the dictionary.`, _type: 'warning', allowedMentions: { parse: [] } });
          return i.editReply({ embeds: [e] });
        } catch {
          return i.editReply({ content: 'The dictionary didn’t answer just now. Try again in a minute.', _type: 'warning' });
        }
      },
    },
    {
      data: new SlashCommandBuilder().setName('space').setDescription('A space picture from NASA, ESA/Hubble, ESA/Webb or ESO')
        .addStringOption((o) => o.setName('source').setDescription('Where from (default: the server’s choice)')
          .addChoices(...Object.entries(SPACE).map(([k, v]) => ({ name: v.label, value: k })), { name: 'Surprise me', value: 'random' }))
        .addStringOption((o) => o.setName('date').setDescription('NASA picture of the day only: another day, like 2024-04-08').setMaxLength(10)),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const date = i.options.getString('date')?.trim();
        if (date && (!DATE.test(date) || date < '1995-06-16' || date > new Date().toISOString().slice(0, 10))) return i.reply(eph('Use a date like `2024-04-08`, between 1995-06-16 and today.'));
        let source = i.options.getString('source') || (date ? 'apod' : (SPACE[s.spaceSource] ? s.spaceSource : 'apod'));
        if (source === 'random') source = SPACE_ORDER[Math.floor(Math.random() * SPACE_ORDER.length)];
        if (date && source !== 'apod') return i.reply(eph('A date only works with NASA’s picture of the day.'));
        await i.deferReply();
        try {
          if (date) {
            const a = await apod(date);
            if (!a) return i.editReply({ content: 'NASA has no picture for that day.', _type: 'warning' });
            return i.editReply({ embeds: [apodEmbed(a)] });
          }
          // a picked source shows a random recent one, so asking twice gives something new
          const got = await spaceAny(source, { latest: false });
          if (!got) return i.editReply({ content: 'None of the space picture services answered just now. Try again in a minute.', _type: 'warning' });
          return i.editReply({ embeds: [spaceEmbed(got.key, got.pick)] });
        } catch {
          return i.editReply({ content: 'The space picture service didn’t answer just now. Try again in a minute.', _type: 'warning' });
        }
      },
    },
    convertCommand,
  ],
  init(client) {
    timers.every('daily space post', () => dailySpace(client).catch(() => {}), 10 * 60e3).unref();
    rates.start(); // the currency rates for /convert, once a day
  },
  _internal: {
    unitAnswer, currencyAnswer, convertCommand, STALE_MS,
    unitsOf, setUnits,
    weather, weatherEmbed, define, wordExists, apod, apodEmbed, dailySpace, wmo, SPACE, SPACE_ORDER, parseFeed, spacePick, spaceAny, spaceEmbed, dailySource, libraryPick, feedCache,
  },
};
