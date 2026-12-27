'use strict';
/**
 * Runs the tests with Node's own test runner:
 *   npm test                          the quick set: no browser, a few minutes
 *   npm run test:full                 everything: also the slow tests, the website in a browser, and the quick set again on
 *                                     New Year's Eve and on 29 February, in other time zones
 *   npm run test:one -- tickets       the files with this in their name (more names are fine), slow tests included
 * More: --jobs=4 (how many files at once; default: what this machine has, at most 6), --tap (the whole report).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2); const has = (n) => args.includes(`--${n}`);
const names = args.filter((a) => !a.startsWith('--'));
const all = ['', 'browser'].flatMap((d) => { const dir = path.join(__dirname, d); return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => path.join(dir, f)) : []; });
const full = has('full'); const one = has('one');
if (one && !names.length) { console.log(`Which one? ${all.map((f) => path.relative(__dirname, f).replace('.test.js', '')).join(', ')}`); process.exit(1); }
const files = one ? all.filter((f) => names.some((n) => path.relative(__dirname, f).toLowerCase().includes(n.toLowerCase()))) : full ? all : all.filter((f) => path.dirname(f) === __dirname);
if (!files.length) { console.log(`No test file has “${names.join('” or “')}” in its name.`); process.exit(1); }

const jobs = Number(args.find((a) => a.startsWith('--jobs='))?.slice(7)) || Math.min(6, Math.max(1, os.cpus().length));
const env = { ...process.env, ...(full || one ? { TEST_FULL: '1' } : {}) };
delete env.NODE_TEST_CONTEXT;
const started = Date.now(); const failed = []; const slowest = []; const total = { pass: 0, fail: 0, skipped: 0 };
const DAYS = [{ day: 'New Year’s Eve', TEST_CLOCK: '2027-12-31T22:58:00Z', TZ: 'Europe/Amsterdam' }, { day: '29 February', TEST_CLOCK: '2028-02-29T12:00:00Z', TZ: 'America/Los_Angeles' }];
const queue = files.map((file) => ({ file })); if (full) for (const { day, ...more } of DAYS) queue.push(...files.filter((f) => path.dirname(f) === __dirname).map((file) => ({ file, day, more: { ...more, TEST_FULL: '' } })));
let left = queue.length;
/** One file: a process of its own. Its report is read for the numbers, and shown when something fails. */
function next() {
  const job = queue.shift(); if (!job) return; const { file, day } = job;
  const name = path.relative(__dirname, file).replace(/\\/g, '/').replace('.test.js', '') + (day ? ` (${day})` : ''); const t0 = Date.now();
  const child = spawn(process.execPath, ['--test-reporter=tap', file], { env: { ...env, ...job.more }, cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', (d) => { out += d; }); }
  const late = setTimeout(() => { out += '\nStopped after 15 minutes.'; child.kill('SIGKILL'); }, 15 * 60e3);
  child.on('close', (code) => {
    clearTimeout(late); left -= 1;
    const n = (k) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(out)?.[1] || 0); const s = (Date.now() - t0) / 1000;
    total.pass += n('pass'); total.fail += n('fail'); total.skipped += n('skipped'); slowest.push([s, name]);
    const ok = code === 0 && !/^\s*not ok /m.test(out) && n('pass') + n('skipped') > 0; if (!ok) { failed.push(name); if (!n('fail')) total.fail += 1; }
    console.log(`${ok ? '✔' : '✘'} ${name.padEnd(full ? 42 : 24)} ${String(n('pass')).padStart(4)} passed${n('fail') ? `, ${n('fail')} FAILED` : ''}${n('skipped') ? `, ${n('skipped')} skipped` : ''}  ${s.toFixed(1)} s`);
    if (!ok || has('tap')) console.log(ok ? out : out.split('\n').filter((l, k, a) => !/^\s*(ok \d|---|\.\.\.|duration_ms|type:|# Subtest)/.test(l) || /not ok/.test(a[k + 1] || '')).join('\n'));
    if (left) next(); else end();
  });
}
function end() {
  slowest.sort((a, b) => b[0] - a[0]);
  console.log(`\n${files.length} files in ${((Date.now() - started) / 60e3).toFixed(1)} minutes: ${total.pass} passed, ${total.fail} failed, ${total.skipped} skipped${full || one ? '' : ' (npm run test:full has those too)'}.`);
  if (files.length > 5) console.log(`Longest: ${slowest.slice(0, 5).map(([s, n]) => `${n} ${s.toFixed(0)} s`).join(', ')}.`);
  if (failed.length) console.log(`Failed: ${failed.join(', ')}. One alone: npm run test:one -- ${failed[0].replace(/ \(.*/, '')}`);
  process.exitCode = failed.length ? 1 : 0;
}
console.log(`${files.length} test files, ${jobs} at a time, on Node ${process.versions.node}\n`);
for (let k = 0; k < jobs; k += 1) next();
