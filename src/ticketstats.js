/**
 * Ticket analytics. Pure functions over ticket rows, so they're easy to test. "Expected" = what a normal day/period
 * looks like on this server: the average of the same weekday (or the same length of period) over the 4 weeks/periods
 * before.
 */
const fmt = require('./fmt'); // shared, kept formatters
const DAY = 86400e3;
const HOUR = 3600e3;

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
function quantile(xs, q) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.ceil(pos)] - s[lo]) * (pos - lo);
}

/** Start of the day (00:00) in a time zone, as a timestamp. */
function dayStart(ts, tz) {
  const p = parts(ts, tz);
  return ts - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (ts % 1000);
}
function parts(ts, tz) {
  let f;
  try {
    f = fmt.dateFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  } catch {
    f = fmt.dateFormat('en-GB', { timeZone: 'UTC', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  }
  const o = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(o.weekday), hour: Number(o.hour), minute: Number(o.minute), second: Number(o.second) };
}

const SPREAD = [
  ['<5m', 5 * 60e3], ['15m', 15 * 60e3], ['30m', 30 * 60e3], ['1h', HOUR], ['2h', 2 * HOUR], ['4h', 4 * HOUR],
  ['8h', 8 * HOUR], ['1d', DAY], ['2d', 2 * DAY], ['3d', 3 * DAY], ['7d', 7 * DAY], ['7d+', Infinity],
];
function spread(values) {
  const bars = SPREAD.map(([label]) => ({ label, value: 0 }));
  for (const v of values) bars[SPREAD.findIndex(([, max]) => v < max)].value++;
  return { bars, median: quantile(values, 0.5), p90: quantile(values, 0.9), average: avg(values), count: values.length };
}

const wrote = (t) => (t.member_msgs || 0) > 0 || Boolean(t.answers);
const claimedTs = (t) => t.claimed_at || null;

/** Compares a period's value against "normal". Returns { label, pct } */
function versus(value, normal, lowerIsBetter = false) {
  if (value === null || normal === null || !normal) return null;
  const pct = Math.round(((value - normal) / normal) * 100);
  if (lowerIsBetter) return { pct: Math.abs(pct), better: pct <= 0, label: `${Math.abs(pct)}% ${pct <= 0 ? 'faster' : 'slower'}` };
  return { pct, label: Math.abs(pct) < 30 ? 'Normal' : pct > 0 ? 'Busy' : 'Quiet' };
}

/**
 * rows: all tickets of the server (already filtered to the panels you may see).
 * panels: [{ id, name }] to name panel rows.
 */
function ticketAnalytics(rows, { now = Date.now(), days = 7, tz = require('./homezone').ZONE, panels = [], panelName = (t) => t.type || 'General', staffName = (id) => id, extra = {} } = {}) {
  const start = dayStart(now, tz) - (days - 1) * DAY;
  const inPeriod = (ts, from = start, to = now + 1) => ts && ts >= from && ts < to;
  const opened = rows.filter((t) => inPeriod(t.created_at));
  const closed = rows.filter((t) => t.closed && inPeriod(t.closed_at));
  const open = rows.filter((t) => !t.closed);

  // Earlier periods of the same length, for "normal"
  const prev = [1, 2, 3, 4].map((k) => [start - k * days * DAY, start - (k - 1) * days * DAY]);
  const hasHistory = rows.some((t) => t.created_at < start);
  const normalCount = (pick) => (hasHistory ? avg(prev.map(([a, b]) => rows.filter((t) => inPeriod(pick(t), a, b)).length)) : null);
  const firstReplies = (list) => list.filter((t) => t.first_response_at).map((t) => t.first_response_at - t.created_at);
  const claimTimes = (list) => list.filter(claimedTs).map((t) => claimedTs(t) - t.created_at);
  const closeTimes = (list) => list.filter((t) => t.closed && t.closed_at && t.close_kind !== 'deleted').map((t) => t.closed_at - t.created_at);
  const prevOpened = rows.filter((t) => t.created_at >= start - 4 * days * DAY && t.created_at < start);
  const prevClosed = rows.filter((t) => t.closed && t.closed_at >= start - 4 * days * DAY && t.closed_at < start);

  const rated = rows.filter((t) => t.rating);
  const allTime = {
    created: rows.length,
    closed: rows.filter((t) => t.closed).length,
    claimed: rows.filter((t) => t.claimed_by || t.claimed_at).length,
    rating: avg(rated.map((t) => t.rating)),
    ratings: rated.length,
  };
  const unclaimed = open.filter((t) => !t.claimed_by);
  const live = {
    open: open.length,
    waiting: open.filter((t) => !t.first_response_at).length,
    unclaimed: unclaimed.length,
    unclaimedPct: open.length ? Math.round((unclaimed.length / open.length) * 100) : 0,
    oldest: open.length ? now - Math.min(...open.map((t) => t.created_at)) : null,
    // On hold, and closed with the channel kept
    held: open.filter((t) => t.on_hold).length,
    kept: rows.filter((t) => t.closed && t.kept).length,
  };
  const firstReplyAvg = avg(firstReplies(opened));
  const period = {
    opened: opened.length, openedVs: versus(opened.length, normalCount((t) => t.created_at)),
    closed: closed.length, closedVs: versus(closed.length, normalCount((t) => (t.closed ? t.closed_at : null))),
    timeToClaim: avg(claimTimes(opened)),
    firstReply: firstReplyAvg, firstReplyVs: versus(firstReplyAvg, avg(firstReplies(prevOpened)), true),
    timeToClose: avg(closeTimes(closed)), timeToCloseVs: versus(avg(closeTimes(closed)), avg(closeTimes(prevClosed)), true),
  };

  // Per day + "expected" (same weekday over the 4 weeks before)
  const dayStarts = Array.from({ length: days }, (_, k) => start + k * DAY);
  const label = (ts) => fmt.dateFormat('en-GB', { timeZone: tz, ...(days <= 7 ? { weekday: 'short' } : { day: 'numeric', month: 'short' }) }).format(new Date(ts + 12 * HOUR));
  const labels = dayStarts.map(label);
  const sameWeekday = (d0, fn) => (hasHistory ? avg([1, 2, 3, 4].map((w) => fn(d0 - w * 7 * DAY, d0 - w * 7 * DAY + DAY))) : null);
  const countIn = (pick) => (a, b) => rows.filter((t) => inPeriod(pick(t), a, b)).length;
  const avgIn = (pick, value) => (a, b) => avg(rows.filter((t) => inPeriod(pick(t), a, b) && value(t) !== null).map(value));
  const firstReplyOf = (t) => (t.first_response_at ? t.first_response_at - t.created_at : null);
  const closeTimeOf = (t) => (t.closed && t.closed_at && t.close_kind !== 'deleted' ? t.closed_at - t.created_at : null);
  const daily = (fn) => dayStarts.map((d) => fn(d, d + DAY));
  const expected = (fn) => dayStarts.map((d) => sameWeekday(d, fn));
  const created = (t) => t.created_at;
  const closedAt = (t) => (t.closed ? t.closed_at : null);
  const flow = {
    labels,
    opened: daily(countIn(created)), closed: daily(countIn(closedAt)), expected: expected(countIn(created)),
    firstReply: daily(avgIn(created, firstReplyOf)), firstReplyExpected: expected(avgIn(created, firstReplyOf)),
    timeToClose: daily(avgIn(closedAt, closeTimeOf)), timeToCloseExpected: expected(avgIn(closedAt, closeTimeOf)),
  };

  // Hour of the week, last 4 weeks
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const t of rows) {
    if (t.created_at < now - 28 * DAY) continue;
    const p = parts(t.created_at, tz);
    heat[p.weekday][p.hour]++;
  }

  // Panels: what happened to the tickets each panel took in this period
  const byPanel = new Map();
  for (const t of opened) {
    const key = panelName(t);
    if (!byPanel.has(key)) byPanel.set(key, []);
    byPanel.get(key).push(t);
  }
  const panelRows = [...byPanel.entries()].map(([name, list]) => {
    const done = list.filter((t) => t.closed);
    return {
      name, opened: list.length, stillOpen: list.filter((t) => !t.closed).length,
      claimedPct: Math.round((list.filter((t) => t.claimed_by || t.claimed_at).length / list.length) * 100),
      closeTime: avg(closeTimes(list)),
      silentPct: done.length ? Math.round((done.filter((t) => !wrote(t)).length / done.length) * 100) : 0,
    };
  }).sort((a, b) => b.opened - a.opened);

  const lifecycle = {
    opened: opened.length,
    wrote: opened.filter(wrote).length,
    staffReplied: opened.filter((t) => t.first_response_at).length,
    claimed: opened.filter((t) => t.claimed_by || t.claimed_at).length,
    claimAvg: avg(claimTimes(opened)),
    closed: opened.filter((t) => t.closed).length,
    rated: opened.filter((t) => t.rating).length,
  };

  const queueAge = [
    ['Under 1h', 0, HOUR, 'good'], ['1h to 1d', HOUR, DAY, 'series'], ['1d to 3d', DAY, 3 * DAY, 'warning'], ['Over 3d', 3 * DAY, Infinity, 'critical'],
  ].map(([lab, a, b, tone]) => ({ label: lab, tone, value: open.filter((t) => now - t.created_at >= a && now - t.created_at < b).length }));

  const KINDS = { staff: 'Closed by staff', member: 'Closed by the member', inactivity: 'Closed by inactivity', left: 'Member left the server', deleted: 'Channel deleted by hand' };
  const ends = Object.entries(KINDS).map(([k, lab]) => ({ label: lab, value: closed.filter((t) => (t.close_kind || (t.closed_by ? 'staff' : 'inactivity')) === k).length }))
    .filter((x) => x.value);

  const reasons = new Map();
  for (const t of rows) {
    const r = String(t.close_reason || '').trim().replace(/\s+/g, ' ');
    if (!r || /^No activity \(/.test(r) || r === 'Member left the server') continue;
    const key = r.toLowerCase().replace(/[.!]+$/, '');
    const cur = reasons.get(key) || { label: r, value: 0 };
    cur.value++;
    reasons.set(key, cur);
  }
  const topReasons = [...reasons.values()].sort((a, b) => b.value - a.value).slice(0, 6);

  const ratedPeriod = closed.filter((t) => t.rating);
  const satisfaction = {
    average: avg(ratedPeriod.map((t) => t.rating)),
    count: ratedPeriod.length,
    ofCloses: closed.length ? Math.round((ratedPeriod.length / closed.length) * 100) : 0,
    stars: [5, 4, 3, 2, 1].map((n) => ({ stars: n, value: ratedPeriod.filter((t) => t.rating === n).length })),
  };
  const feedback = closed.filter((t) => t.feedback).sort((a, b) => (a.rating || 0) - (b.rating || 0) || b.closed_at - a.closed_at).slice(0, 20)
    .map((t) => ({ rating: t.rating, text: t.feedback, user: t.user_tag || t.user_id, number: t.number, panel: panelName(t), at: t.closed_at }));

  // The tickets each staff member claimed (opened in this period) and closed (in this period)
  const byStaff = new Map();
  const of = (id) => { if (!byStaff.has(id)) byStaff.set(id, { id, claimed: [], closed: [] }); return byStaff.get(id); };
  for (const t of opened) if (t.claimed_by) of(t.claimed_by).claimed.push(t);
  for (const t of closed) if (t.closed_by) of(t.closed_by).closed.push(t);
  const staff = [...byStaff.values()].map((x) => ({
    id: x.id, name: staffName(x.id), claimed: x.claimed.length, closed: x.closed.length,
    toClaim: avg(claimTimes(x.claimed)), firstReply: avg(firstReplies(x.claimed)), toClose: avg(closeTimes(x.closed)),
    rating: avg(x.claimed.filter((t) => t.rating).map((t) => t.rating)), ratings: x.claimed.filter((t) => t.rating).length,
  })).sort((a, b) => b.claimed - a.claimed || b.closed - a.closed).slice(0, 25);

  return {
    days, allTime, live, period, flow, heat, staff, extra,
    spreads: { claim: spread(claimTimes(opened)), reply: spread(firstReplies(opened)), close: spread(closeTimes(closed)) },
    panels: panelRows, lifecycle, queueAge, ends, topReasons, satisfaction, feedback,
  };
}

/** Simple analytics for the other tabs: totals and a per-day chart. */
function simpleDaily(timestamps, { now = Date.now(), days = 7, tz = require('./homezone').ZONE } = {}) {
  const start = dayStart(now, tz) - (days - 1) * DAY;
  const dayStarts = Array.from({ length: days }, (_, k) => start + k * DAY);
  const label = (ts) => fmt.dateFormat('en-GB', { timeZone: tz, ...(days <= 7 ? { weekday: 'short' } : { day: 'numeric', month: 'short' }) }).format(new Date(ts + 12 * HOUR));
  return { labels: dayStarts.map(label), values: dayStarts.map((d) => timestamps.filter((ts) => ts >= d && ts < d + DAY).length), start };
}

module.exports = { ticketAnalytics, simpleDaily, spread, quantile, versus, dayStart };
