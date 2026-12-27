'use strict';
/**
 * The website in a real browser (Chrome, through puppeteer-core), for the tests in test/browser/.
 *
 *   const chrome = require('../lib/browser');
 *   const skip = chrome.path ? false : chrome.why;      // no browser here: the tests are skipped and say so
 *   const b = await chrome.open(bot);                   // …close() at the end
 *   const page = await b.page('owner', '/servers', { width: 390, theme: 'dark', size: '150' });
 *   await chrome.problems(page)                         // a list of texts, [] when all is well
 *
 * Which browser: CHROME_PATH, else Chrome, Chromium or Edge in the usual places. Nothing outside this machine is loaded: a
 * picture from Discord becomes one grey dot.
 */
const fs = require('node:fs'); const path = require('node:path');
const usual = () => {
  const { env } = process; const win = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean).flatMap((d) => [path.join(d, 'Google/Chrome/Application/chrome.exe'), path.join(d, 'Chromium/Application/chrome.exe'), path.join(d, 'Microsoft/Edge/Application/msedge.exe')]);
  return [...win, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', ...['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].flatMap((n) => [`/usr/bin/${n}`, `/snap/bin/${n}`, `/usr/local/bin/${n}`])];
};
let core = null; try { core = require('puppeteer-core'); } catch { /* installed without the development packages */ }
const found = process.env.CHROME_PATH || usual().find((f) => fs.existsSync(f)) || null;
const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const TOUCH = 44; // pixels a finger needs

/** What is wrong on this page as it stands: things that stick out, are cut or lie on each other, small buttons, lost values. Runs in the page. */
function look(touch) {
  const out = []; const vw = document.documentElement.clientWidth; const short = (el) => `${el.tagName.toLowerCase()}.${String(el.className.baseVal ?? el.className).slice(0, 28)} “${(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24)}”`;
  if (document.documentElement.scrollWidth > vw + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth} in ${vw})`);
  const folded = (el) => { const s = el.closest('summary'); for (let d = el.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) if (!(s && s.parentElement === d)) return true; return false; };
  const scrolls = (el) => { for (let q = el.parentElement; q; q = q.parentElement) if (/(auto|scroll)/.test(getComputedStyle(q).overflowX)) return true; return false; };
  // what lies on top on purpose: bars that stay in place, windows, menus
  const above = (el) => { for (let q = el; q && q !== document.body; q = q.parentElement) if (/fixed|sticky/.test(getComputedStyle(q).position)) return true; return false; };
  const gone = (el) => { for (let q = el; q; q = q.parentElement) { const c = getComputedStyle(q); if (c.display === 'none' || c.visibility === 'hidden' || q.hidden) return true; } return folded(el); };
  for (const el of document.querySelectorAll('body *')) {
    const c = getComputedStyle(el); if (c.display === 'none' || c.visibility === 'hidden' || el.closest('[hidden], svg, .sr-only') || folded(el) || above(el) || el.matches('input, textarea, select')) continue;
    if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !scrolls(el) && c.display !== 'inline') { if (c.overflowX === 'visible') out.push(`sticks out: ${short(el)}`); else if (/hidden|clip/.test(c.overflowX) && c.textOverflow !== 'ellipsis' && !el.children.length) out.push(`is cut off: ${short(el)}`); }
  }
  const boxes = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const el = n.parentElement; if (!n.textContent.trim() || el.closest('[hidden], svg, script, style, textarea, select, option, .sr-only') || +getComputedStyle(el).opacity === 0 || gone(el) || above(el)) continue;
    const r = document.createRange(); r.selectNodeContents(n); const clips = []; for (let q = el; q && q !== document.body; q = q.parentElement) { const o = getComputedStyle(q); if (o.overflowX !== 'visible' || o.overflowY !== 'visible') clips.push(q.getBoundingClientRect()); }
    for (const x of r.getClientRects()) { const b = { el, l: x.left, r: x.right, t: x.top, b: x.bottom }; for (const k of clips) { b.l = Math.max(b.l, k.left); b.r = Math.min(b.r, k.right); b.t = Math.max(b.t, k.top); b.b = Math.min(b.b, k.bottom); } if (b.r - b.l > 2 && b.b - b.t > 2) boxes.push(b); }
  }
  boxes.sort((a, b) => a.t - b.t); let n = 0;
  for (let i = 0; i < boxes.length && n < 4; i += 1) for (let j = i + 1; j < boxes.length && boxes[j].t < boxes[i].b - 1; j += 1) { const a = boxes[i]; const b = boxes[j]; if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue; if (Math.min(a.r, b.r) - Math.max(a.l, b.l) > 3 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 8) { out.push(`lie on each other: ${short(a.el)} and ${short(b.el)}`); n += 1; } }
  if (touch) for (let el of document.querySelectorAll('a[href], button, summary, select, input:not([type=hidden]), textarea, [role=button]')) {
    if (gone(el) || el.closest('[aria-hidden="true"], .sr-only, .skip-link')) continue; if (el.matches('input[type=checkbox], input[type=radio]')) el = el.closest('label') || el;
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline' && [...el.parentElement.childNodes].some((x) => x !== el && x.textContent.trim().length > 1)) continue; // a link inside a sentence
    const r = el.getBoundingClientRect(); if (r.width && r.height && r.height < touch - 0.5) out.push(`too low for a finger (${Math.round(r.width)} × ${Math.round(r.height)}): ${short(el)}`);
  }
  const text = document.body.innerText; for (const x of ['undefined', 'NaN', '[object Object]', 'Invalid Date']) { const k = text.search(new RegExp(`(^|[^\\w])${x.replace(/[[\]]/g, '\\$&')}([^\\w]|$)`)); if (k >= 0) out.push(`says “${x}”: ${text.slice(Math.max(0, k - 30), k + 30).replace(/\s+/g, ' ')}`); }
  return [...new Set(out)].slice(0, 12);
}

module.exports = {
  path: core ? found : null, why: core ? 'no browser found (set CHROME_PATH)' : 'puppeteer-core is not installed (npm install without --omit=dev)',
  async open(bot) {
    const browser = await core.launch({ executablePath: found, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--force-prefers-reduced-motion', '--disable-background-networking', '--no-first-run'] }); const people = {};
    return {
      browser, close: () => browser.close(),
      /** A page as somebody sees it (null = not logged in). size: '150' = the largest text; pictures(address) → { contentType, body } instead of the grey dot. Its console errors are in page.problems. */
      async page(who, address, { width = 390, height = width < 600 ? 800 : 860, theme = 'dark', size = null, pictures = null } = {}) {
        const context = await browser.createBrowserContext(); const page = await context.newPage(); page.problems = []; page.done = () => context.close(); await page.setViewport({ width, height, isMobile: width < 600, hasTouch: width < 600 });
        if (who) { const v = (people[who] ||= await bot.site.login(who)); await page.setCookie({ name: 'dash.sid', value: decodeURIComponent(v.cookies.get('dash.sid')), url: bot.site.url }); }
        await page.evaluateOnNewDocument((t, s) => { try { localStorage.setItem('theme', t); if (s) localStorage.setItem('a11y', JSON.stringify({ size: s })); } catch { /* no storage */ } }, theme, size);
        await page.setRequestInterception(true); page.on('request', (r) => { const u = r.url(); if (u.startsWith(bot.site.url) || /^(data|blob|about):/.test(u)) r.continue(); else r.respond({ status: 200, contentType: 'image/png', body: DOT, ...pictures?.(u) }); });
        page.on('console', (m) => { if (m.type() === 'error') page.problems.push(`in the console: ${m.text().slice(0, 200)}`); }); page.on('pageerror', (e) => page.problems.push(`a script stopped: ${String(e.message || e).slice(0, 200)}`)); page.on('response', (r) => { if (r.status() >= 400 && r.request().resourceType() !== 'document') page.problems.push(`${r.status()} for ${new URL(r.url()).pathname}`); });
        page.answer = await page.goto(bot.site.url + address, { waitUntil: 'networkidle0', timeout: 30e3 }); await this.settle(page); return page;
      },
      settle: (page) => page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()).then(() => new Promise((ok) => { requestAnimationFrame(() => requestAnimationFrame(() => ok(true))); }))),
      /** The same page in another dress, without loading it again. */
      async dress(page, { theme, size, width }) { if (width) await page.setViewport({ width, height: width < 600 ? 800 : 860, isMobile: width < 600, hasTouch: width < 600 }); await page.evaluate((t, s) => { const h = document.documentElement; if (t) h.setAttribute('data-theme', t); if (s) h.setAttribute('data-a11y-size', s); else h.removeAttribute('data-a11y-size'); window.dispatchEvent(new Event('resize')); window.scrollTo(0, 0); }, theme || null, size || null); await this.settle(page); },
    };
  },
  async problems(page, { touch = false } = {}) { return [...page.problems, ...await page.evaluate(look, touch ? TOUCH : 0)]; },
};
