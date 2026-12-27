/**
 * Tiny server-side SVG charts for the Analytics page (no libraries, no outside scripts).
 * Colors are roles (CSS variables in style.css → .viz), so light/dark is handled there.
 * Every point, bar and cell carries data-tip; public/app.js shows it as a tooltip on hover/focus.
 */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Short durations for axes and tooltips: 45s, 12m, 4.5h, 2.3d */
function dur(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0).replace(/\.0$/, '')}h`;
  return `${(s / 86400).toFixed(1).replace(/\.0$/, '')}d`;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Smooth path through points that never overshoots (monotone cubic). */
function smoothPath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`;
  const n = pts.length;
  const dx = [];
  const m = [];
  for (let k = 0; k < n - 1; k++) {
    dx.push(pts[k + 1][0] - pts[k][0]);
    m.push((pts[k + 1][1] - pts[k][1]) / dx[k]);
  }
  const t = [m[0]];
  for (let k = 1; k < n - 1; k++) t.push(m[k - 1] * m[k] <= 0 ? 0 : (m[k - 1] + m[k]) / 2);
  t.push(m[n - 2]);
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let k = 0; k < n - 1; k++) {
    const h = dx[k] / 3;
    d += ` C${(pts[k][0] + h).toFixed(1)},${(pts[k][1] + t[k] * h).toFixed(1)} ${(pts[k + 1][0] - h).toFixed(1)},${(pts[k + 1][1] - t[k + 1] * h).toFixed(1)} ${pts[k + 1][0].toFixed(1)},${pts[k + 1][1].toFixed(1)}`;
  }
  return d;
}

/**
 * Line/area chart. series: [{ name, values: [number|null], role: 'series-1'|'series-2'|'solo'|'expected', area }
 * series-1 and series-2 are the two validated categorical colours (the same in every theme); 'solo' is a chart with one
 * series (the theme's accent where it passes, src/themes.js chartSolo()). Colours live in themes.css.] format(v)
 * formats values for the axis and tooltip.
 */
function lineChart({ labels, series, format = (v) => String(Math.round(v * 10) / 10), height = 240, width = 720, title = '' }) {
  const W = width;
  const H = height;
  const L = 46;
  const R = 12;
  const T = 12;
  const B = 26;
  const all = series.flatMap((s) => s.values).filter((v) => v !== null && v !== undefined);
  const max = niceMax(Math.max(0, ...all));
  const n = labels.length;
  const x = (i) => L + (n <= 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  // The parts of a chart no longer take keyboard focus (they had no visible ring, and a picture with role="img" holds
  // nothing focusable); the tooltips show on hover and on a tap
  let svg = `<svg class="viz-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">`;
  for (const v of ticks) {
    svg += `<line class="viz-grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>`;
    svg += `<text class="viz-axis" x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(format(v))}</text>`;
  }
  const step = Math.max(1, Math.ceil(n / (W < 500 ? 5 : 8)));
  labels.forEach((lab, i) => {
    // The last label ends at the last point (it was cut off at the right edge)
    if ((i % step === 0 && n - 1 - i >= step / 2) || i === n - 1) svg += `<text class="viz-axis" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="${i === n - 1 && n > 1 ? 'end' : 'middle'}">${esc(lab)}</text>`;
  });
  for (const s of series) {
    const pts = s.values.map((v, i) => (v === null || v === undefined ? null : [x(i), y(v)])).filter(Boolean);
    if (!pts.length) continue;
    const d = smoothPath(pts);
    if (s.area) svg += `<path class="viz-area ${s.role}" d="${d} L${pts[pts.length - 1][0].toFixed(1)},${y(0).toFixed(1)} L${pts[0][0].toFixed(1)},${y(0).toFixed(1)} Z"/>`;
    svg += `<path class="viz-line ${s.role}${s.role === 'expected' ? ' dashed' : ''}" d="${d}"/>`;
  }
  // Hover columns: one per x, the tooltip lists every series at that point
  const colW = n <= 1 ? W - L - R : (W - L - R) / (n - 1);
  labels.forEach((lab, i) => {
    const tip = [lab, ...series.map((s) => `${s.name}: ${s.values[i] === null || s.values[i] === undefined ? '—' : format(s.values[i])}`)].join('\n');
    svg += `<g class="viz-col" data-tip="${esc(tip)}"><rect x="${(x(i) - colW / 2).toFixed(1)}" y="${T}" width="${colW.toFixed(1)}" height="${H - T - B}"/>`
      + `<line class="viz-cross" x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${T}" y2="${H - B}"/>`
      + series.filter((s) => s.role !== 'expected' && s.values[i] !== null && s.values[i] !== undefined)
        .map((s) => `<circle class="viz-dot ${s.role}" cx="${x(i).toFixed(1)}" cy="${y(s.values[i]).toFixed(1)}" r="4"/>`).join('')
      + '</g>';
  });
  return `${svg}</svg>`;
}

/** Histogram: bars = [{ label, value }]; the tallest bar is highlighted. */
function barChart({ bars, title = '', height = 170, width = 300 }) {
  const W = width;
  const H = height;
  const L = 30;
  const B = 34;
  const T = 10;
  const max = niceMax(Math.max(0, ...bars.map((b) => b.value)));
  const top = Math.max(...bars.map((b) => b.value));
  const bw = (W - L - 8) / bars.length;
  let svg = `<svg class="viz-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">`;
  for (const f of [0, 0.5, 1]) {
    const yy = T + (H - T - B) * (1 - f);
    svg += `<line class="viz-grid" x1="${L}" x2="${W - 4}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/><text class="viz-axis" x="${L - 5}" y="${(yy + 4).toFixed(1)}" text-anchor="end">${Math.round(f * max)}</text>`;
  }
  bars.forEach((b, i) => {
    const h = max ? ((H - T - B) * b.value) / max : 0;
    const bx = L + i * bw + 1;
    const by = H - B - h;
    const r = Math.min(4, h / 2, (bw - 2) / 2);
    const w = bw - 2;
    // Rounded top, square base on the axis
    const path = h > 0
      ? `M${bx.toFixed(1)},${(H - B).toFixed(1)} V${(by + r).toFixed(1)} Q${bx.toFixed(1)},${by.toFixed(1)} ${(bx + r).toFixed(1)},${by.toFixed(1)} H${(bx + w - r).toFixed(1)} Q${(bx + w).toFixed(1)},${by.toFixed(1)} ${(bx + w).toFixed(1)},${(by + r).toFixed(1)} V${(H - B).toFixed(1)} Z`
      : '';
    svg += `<g class="viz-bar${b.value === top && top > 0 ? ' peak' : ''}" data-tip="${esc(`${b.label}\n${b.value} ticket${b.value === 1 ? '' : 's'}`)}">`
      + `<rect class="viz-hit" x="${bx.toFixed(1)}" y="${T}" width="${w.toFixed(1)}" height="${H - T - B}"/>${path ? `<path d="${path}"/>` : ''}</g>`;
    if (i % 3 === 0) svg += `<text class="viz-axis" x="${(bx + w / 2).toFixed(1)}" y="${H - 18}" text-anchor="middle">${esc(b.label)}</text>`;
  });
  return `${svg}</svg>`;
}

/** Hour-of-week heatmap: grid[day 0=Mon][hour 0..23] = count */
function heatmap({ grid, title = '' }) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const W = 760;
  const L = 40;
  const T = 4;
  const cw = (W - L) / 24;
  const ch = 22;
  const H = T + ch * 7 + 22;
  const max = Math.max(1, ...grid.flat());
  let svg = `<svg class="viz-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">`;
  grid.forEach((row, d) => {
    svg += `<text class="viz-axis" x="${L - 6}" y="${T + d * ch + ch / 2 + 4}" text-anchor="end">${days[d]}</text>`;
    row.forEach((v, h) => {
      const step = v ? Math.min(5, 1 + Math.floor((v / max) * 5)) : 0; // 5 validated steps (themes.js CHART.heat)
      svg += `<rect class="viz-heat h${step}" x="${(L + h * cw + 1).toFixed(1)}" y="${T + d * ch + 1}" width="${(cw - 2).toFixed(1)}" height="${ch - 2}" rx="3"`
        + ` data-tip="${esc(`${days[d]} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00\n${v} ticket${v === 1 ? '' : 's'}`)}"/>`;
    });
  });
  for (let h = 0; h < 24; h += 3) svg += `<text class="viz-axis" x="${(L + h * cw + cw / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle">${String(h).padStart(2, '0')}</text>`;
  return `${svg}</svg>`;
}

/**
 * "Show as a table" under every drawn chart: the same numbers as the chart, folded (<details>, no scripts), not
 * sortable: the rows keep the chart's own order (by day, by time span, by hour). For screen readers too: the chart
 * itself is one picture (role="img"), the table says every value. The rows of bars with their numbers written next to
 * them get none.
 */
function tableView(title, head, rows) {
  return `<details class="table-view"><summary>Show as a table<span class="sr-only">: ${esc(title)}</span></summary>`
    + `<div class="tv-wrap"><table class="table tv-table"><caption class="sr-only">${esc(title)}</caption>`
    + `<thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>`
    + `<tbody>${rows.map((r) => `<tr><th scope="row">${esc(r[0])}</th>${r.slice(1).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
}
/** The table of a line chart: one row per label (a day), one column per line ("—" where it has no value). */
function lineTable({ labels, series, format = (v) => String(Math.round(v * 10) / 10), title = '', first = 'Day' }) {
  const cell = (v) => (v === null || v === undefined ? '—' : format(v));
  return tableView(title, [first, ...series.map((s) => s.name)], labels.map((l, i) => [l, ...series.map((s) => cell(s.values[i]))]));
}
/** The table of a bar chart: one row per bar. */
function barTable({ bars, title = '', first = 'How long', unit = 'Tickets' }) {
  return tableView(title, [first, unit], bars.map((b) => [b.label, String(b.value)]));
}
/** The table of the hour-of-week heat map: one row per hour (24), one column per day, so it fits a phone. */
function heatTable({ grid, title = '' }) {
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const rows = [];
  for (let h = 0; h < 24; h += 1) rows.push([`${String(h).padStart(2, '0')}:00`, ...days.map((_, d) => String(grid?.[d]?.[h] ?? 0))]);
  return tableView(title, ['Hour', ...days], rows);
}

module.exports = { lineChart, barChart, heatmap, lineTable, barTable, heatTable, tableView, dur, esc, smoothPath }; // tableView too (the status page's own tables)
