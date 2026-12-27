'use strict';
/**
 * The public status page, GET /status. Public, no login, nothing about servers, members or the owner: the bot's own up
 * / slow / down per hour over 90 days, its uptime, its restarts and updates, its response delay and Discord's gateway
 * ping, and the late first answers per day as counts (counts only; the handlers' names stay with the owner).
 *
 * The numbers are src/statuslog.js (a reading a minute, a row an hour) and src/health.js (first answers per day).
 * The website runs in the bot's own process: while the bot is down this page is down too, and the history shows
 * the gap afterwards. The page says so.
 *
 * Drawn here as SVG: a row of the last 48 hours, one bar an hour, and a row of 90 bars, one a day, each split top to
 * bottom into its 24 hours. Slow is dotted and down hatched as well as coloured; every drawing has "Show as a table"
 * and tooltips (public/app.js, any `data-tip`). Its styles are a file of its own, public/status.css, loaded only by
 * this page.
 */
const charts = require('./charts');
const sl = require('../statuslog');
const fmt = require('../fmt');
const config = require('../config');

const esc = charts.esc;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WORD = { up: 'Up', slow: 'Slow', down: 'Down', none: 'No reading' };
const NOW = {
  up: { word: 'Up', line: 'The bot is connected to Discord and answers in time.' },
  slow: { word: 'Slow', line: 'The bot is connected to Discord, but it answers slowly right now.' },
  off: { word: 'Not connected to Discord', line: 'The bot’s program runs, but it has lost its connection to Discord: commands do nothing until it is back. It reconnects by itself.' },
};
const num = (n) => fmt.num(Number(n || 0), 'en');
/** 0.99986 → "99.98%" (cut, never rounded up to 100); 1 → "100%"; null → "no readings yet". */
function pct(p) {
  if (p === null || p === undefined) return 'no readings yet';
  if (p >= 1) return '100%';
  return `${(Math.floor(p * 10000) / 100).toFixed(2)}%`;
}
const ms = (v) => (v === null || v === undefined ? '—' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(v < 10000 ? 1 : 0)} s`);
const two = (n) => String(n).padStart(2, '0');
const dayWords = (at, year = true) => { const d = new Date(at); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ` ${d.getUTCFullYear()}` : ''}`; };
const hm = (at) => { const d = new Date(at); return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`; };
const startWords = (s) => (s.u ? `Update to ${s.v}${s.n ? ` · ${s.n}` : ''}` : 'Restart');

/** The fills of slow (dotted) and down (hatched): the colour is never the only sign. Once per drawing (ids per drawing). */
const defs = (id) => `<defs>`
  + `<pattern id="${id}-slow" width="4" height="4" patternUnits="userSpaceOnUse"><rect class="st-f-slow" width="4" height="4"/><circle class="st-f-ink" cx="2" cy="2" r="0.9"/></pattern>`
  + `<pattern id="${id}-down" width="5" height="5" patternUnits="userSpaceOnUse"><rect class="st-f-down" width="5" height="5"/><path class="st-f-line" d="M-1,1 l2,-2 M0,5 l5,-5 M4,6 l2,-2"/></pattern>`
  + `</defs>`;
/** The class and fill of a bar: up and no-reading take their colour from status.css; slow and down are filled with their
 *  pattern here (a fill in a stylesheet would win over the attribute, so their class sets none). */
const look = (id, state) => (state === 'slow' || state === 'down' ? `class="st-b st-pat st-is-${state}" fill="url(#${id}-${state})"` : `class="st-b st-${state}"`);

/** The last 48 hours: one bar an hour, the newest on the right. */
function hoursBars(hours) {
  const W = 12; const G = 3; const H = 44;
  const count = { up: 0, slow: 0, down: 0, none: 0 };
  let svg = '';
  hours.forEach((h, i) => {
    count[h.state] += 1;
    const tip = [
      `${dayWords(h.at, false)}, ${hm(h.at)} to ${hm(h.at + 3600e3)} UTC`,
      h.state === 'none' ? 'No reading: before the first one, or still to come' : `${WORD[h.state]} · ${h.up} of ${h.expected} minute${h.expected === 1 ? '' : 's'} up${h.slow ? ` · ${h.slow} slow` : ''}`,
      ...(h.delayMax !== null ? [`Worst response delay ${ms(h.delayMax)}${h.pingAvg !== null ? ` · ping ${ms(h.pingAvg)}` : ''}`] : []),
    ].join('\n');
    svg += `<rect ${look('s48', h.state)} x="${i * (W + G)}" y="0" width="${W}" height="${H}" rx="2" data-tip="${esc(tip)}"/>`;
  });
  const label = `The last 48 hours, one bar an hour: ${count.up} up, ${count.slow} slow, ${count.down} down${count.none ? `, ${count.none} without a reading` : ''}`;
  return `<svg class="viz-svg st-svg st-svg-hours" viewBox="0 0 ${hours.length * (W + G) - G} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${defs('s48')}${svg}</svg>`;
}

/** The 90 days: one bar a day, split top to bottom into its 24 hours (00:00 UTC at the top); marks under the days with a start. */
function daysBars(days, starts) {
  const W = 6; const G = 2; const C = 5; const H = 24 * C; const M = 12;
  const byDay = new Map();
  for (const s of starts) { const k = new Date(s.at).toISOString().slice(0, 10); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(s); }
  let svg = '';
  days.forEach((d, i) => {
    const x = i * (W + G);
    const mine = byDay.get(d.day) || [];
    const off = (state) => d.hours.map((s, h) => (s === state ? `${two(h)}:00` : null)).filter(Boolean);
    const tip = [
      dayWords(d.at),
      d.expected ? `${pct(d.up / d.expected)} up (${num(d.up)} of ${num(d.expected)} minutes)` : 'No readings: before the first one, or still to come',
      ...(d.downHours ? [`Down: ${off('down').join(', ')}`] : []),
      ...(d.slowHours ? [`Slow: ${off('slow').join(', ')}`] : []),
      ...mine.map((s) => `${startWords(s)} at ${hm(s.at)}`),
    ].join('\n');
    let col = '';
    if (!d.expected) col = `<rect class="st-b st-none" x="${x}" y="0" width="${W}" height="${H}"/>`;
    else {
      col = `<rect class="st-b st-up" x="${x}" y="0" width="${W}" height="${H}"/>`;
      for (let h = 0; h < 24; h += 1) { // runs of hours that are not "up" are drawn over the column
        const s = d.hours[h];
        if (s === 'up') continue;
        let n = 1;
        while (h + n < 24 && d.hours[h + n] === s) n += 1;
        col += `<rect ${look('s90', s)} x="${x}" y="${h * C}" width="${W}" height="${n * C}"/>`;
        h += n - 1;
      }
    }
    if (mine.length) col += `<path class="st-mark${mine.some((s) => s.u) ? ' st-mark-update' : ''}" d="M${x},${H + M - 2} l${W / 2},${-(M - 4)} l${W / 2},${M - 4} z"/>`;
    svg += `<g class="st-day" data-tip="${esc(tip)}">${col}<rect class="st-hit" x="${x - G / 2}" y="0" width="${W + G}" height="${H + M}"/></g>`;
  });
  const sum = (f) => days.reduce((n, d) => n + d[f], 0);
  const label = `The last ${days.length} days, one bar a day split into its 24 hours: ${sum('downHours')} hours down, ${sum('slowHours')} hours slow; ${starts.length} restart${starts.length === 1 ? '' : 's'} and updates marked`;
  return `<svg class="viz-svg st-svg st-svg-days" viewBox="0 0 ${days.length * (W + G) - G} ${H + M}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${defs('s90')}${svg}</svg>`;
}

/** Everything the view shows, as ready HTML for the drawings and plain rows for the rest. */
function build(now = Date.now()) {
  const v = sl.view(now);
  const tracked = v.days.filter((d) => d.expected > 0);
  const startsOn = (day) => v.starts.filter((s) => new Date(s.at).toISOString().slice(0, 10) === day);

  // The late first answers per day (src/health.js): counts only
  let health = [];
  try { health = require('../health').history(now).map((d) => ({ day: d.day, n: d.n || 0, slow: d.slow || 0, late: d.late || 0 })); } catch { health = []; }
  const dayLabel = (day) => { const [, m, d] = day.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };

  const delaySeries = [
    { name: 'Typical (the average of each minute’s worst delay)', values: tracked.map((d) => d.delayAvg), role: 'series-1' },
    { name: 'Worst of the day', values: tracked.map((d) => d.delayMax), role: 'series-2' },
  ];
  const pingSeries = [
    { name: 'Average', values: tracked.map((d) => d.pingAvg), role: 'series-1' },
    { name: 'Highest', values: tracked.map((d) => d.pingMax), role: 'series-2' },
  ];
  const qs = v.quarters.filter((q) => q.n);
  const first = qs.length ? v.quarters.indexOf(qs[0]) : 0;
  const quarters = v.quarters.slice(first);
  const lateTotals = health.reduce((t, d) => ({ n: t.n + d.n, slow: t.slow + d.slow, late: t.late + d.late }), { n: 0, slow: 0, late: 0 });

  return {
    v, now: { ...NOW[v.now.state], state: v.now.state, ping: v.now.ping, delay: v.now.delay },
    version: config.versionLabel || config.version,
    uptime: v.uptime.map((u) => ({ label: u.label, text: pct(u.pct), sub: u.pct === null ? 'the first reading comes within a minute or two' : u.short ? `of the ${num(u.expected)} minutes read since ${dayWords(v.since)}` : `${num(u.expected - u.up)} of ${num(u.expected)} minutes down` })),
    hoursSvg: hoursBars(v.hours48),
    hoursTable: charts.tableView('The last 48 hours, hour by hour (UTC)', ['Hour (UTC)', 'State', 'Minutes up', 'Slow minutes', 'Worst response delay', 'Average ping'],
      v.hours48.map((h) => [`${dayWords(h.at, false)} ${hm(h.at)}`, WORD[h.state], h.expected ? `${h.up} of ${h.expected}` : '—', h.expected ? String(h.slow) : '—', ms(h.delayMax), ms(h.pingAvg)])),
    daysSvg: daysBars(v.days, v.starts),
    daysTable: charts.tableView('The last 90 days, day by day (UTC)', ['Day (UTC)', 'Up', 'Hours down', 'Hours slow', 'Restarts and updates'],
      tracked.map((d) => [dayWords(d.at), pct(d.up / d.expected), String(d.downHours), String(d.slowHours), startsOn(d.day).map((s) => `${hm(s.at)} ${startWords(s)}`).join('; ') || '—'])),
    daysFrom: v.days.length ? dayWords(v.days[0].at) : '', trackedDays: tracked.length,
    starts: [...v.starts].reverse().map((s) => ({ at: s.at, text: startWords(s), update: s.u, when: `${dayWords(s.at)} ${hm(s.at)} UTC` })),
    // a line needs two days: the first day shows its numbers as a sentence (`one`)
    delay: tracked.length ? {
      one: tracked.length === 1 ? `Today so far: typically ${ms(tracked[0].delayAvg)}, at worst ${ms(tracked[0].delayMax)}.` : null,
      svg: charts.lineChart({ labels: tracked.map((d) => dayLabel(d.day)), title: 'The bot’s response delay per day', series: delaySeries, format: ms }),
      table: charts.lineTable({ labels: tracked.map((d) => dayWords(d.at)), series: delaySeries, format: ms, title: 'The bot’s response delay per day', first: 'Day (UTC)' }),
    } : null,
    ping: tracked.some((d) => d.pingAvg !== null) ? {
      one: tracked.length === 1 ? `Today so far: ${ms(tracked[0].pingAvg)} on average, ${ms(tracked[0].pingMax)} at the highest.` : null,
      svg: charts.lineChart({ labels: tracked.map((d) => dayLabel(d.day)), title: 'Discord’s gateway ping per day', series: pingSeries, format: ms }),
      table: charts.lineTable({ labels: tracked.map((d) => dayWords(d.at)), series: pingSeries, format: ms, title: 'Discord’s gateway ping per day', first: 'Day (UTC)' }),
    } : null,
    day: quarters.length ? (() => {
      const series = [
        { name: 'Worst response delay of the quarter', values: quarters.map((q) => q.delay), role: 'series-1' },
        { name: 'Average gateway ping', values: quarters.map((q) => q.ping), role: 'series-2' },
      ];
      return {
        svg: charts.lineChart({ labels: quarters.map((q) => hm(q.at)), title: 'Response delay and gateway ping, the last 24 hours in quarters of an hour', series, format: ms }),
        table: charts.lineTable({ labels: quarters.map((q) => `${dayWords(q.at, false)} ${hm(q.at)}`), series, format: ms, title: 'Response delay and gateway ping, the last 24 hours in quarters of an hour', first: 'Quarter from (UTC)' }),
      };
    })() : null,
    late: health.length ? (() => {
      const series = [
        { name: 'Slow (sent 2 s or more after the press)', values: health.map((d) => d.slow), role: 'series-1' },
        { name: 'Late (Discord refused it as too late)', values: health.map((d) => d.late), role: 'series-2' },
      ];
      const whole = (n) => (Number.isInteger(n) ? num(n) : ''); // the axis only names whole numbers
      return {
        one: health.length === 1,
        svg: charts.lineChart({ labels: health.map((d) => dayLabel(d.day)), title: 'Slow and late first answers per day', series, format: whole }),
        table: charts.lineTable({ labels: health.map((d) => { const [y, m, dd] = d.day.split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${y}`; }), series: [{ name: 'First answers', values: health.map((d) => d.n) }, ...series], format: whole, title: 'First answers per day: all, slow and late', first: 'Day (UTC)' }),
        totals: { n: num(lateTotals.n), slow: num(lateTotals.slow), late: num(lateTotals.late), days: health.length },
      };
    })() : null,
    rules: v.rules, slowPingText: num(v.rules.slowPingMs),
    since: v.since,
    legend: ['up', 'slow', 'down', 'none'].map((s) => ({ state: s, word: WORD[s], swatch: `<svg class="st-key" viewBox="0 0 14 14" aria-hidden="true">${s === 'slow' || s === 'down' ? defs(`k${s}`) : ''}<rect ${look(`k${s}`, s)} width="14" height="14" rx="2"/></svg>` })),
  };
}

module.exports = (app) => {
  app.get('/status', async (req, res) => {
    // Its own link preview card: the state now and the uptime
    try { res.locals.og = await require('./og').tags('status', 'status', req); } catch { /* the generic card */ }
    res.render('status', { st: build() });
  });
};
Object.assign(module.exports, { build, pct, ms, hoursBars, daysBars, WORD, NOW });
