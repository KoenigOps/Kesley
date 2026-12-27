/**
 * Built-in lists for the Fun module. The items themselves live in src/listdata.js, each with an id that never changes,
 * so the list editor (src/listedit.js) can switch single items off per server. This file gives the same two lists in
 * the shape they always had, for the code that falls back on them.
 */
const data = require('./listdata');

/** Would you rather: "A | B", kept PG. */
const WYR = data.WYR.map(([, a, b]) => `${a} | ${b}`);

/** /ship lines per score band. */
const SHIP_LINES = { low: [], mid: [], high: [] };
for (const [, band, line] of data.SHIP) SHIP_LINES[band].push(line);

module.exports = { WYR, SHIP_LINES };
