'use strict';
/** Typing @, #, { or : in a text box of the website opens a list; the box for one member; the arrows of a list that has an order. */
const { useBot, describe, it, assert, S, ROLES } = require('../lib'); const chrome = require('../lib/browser'); const { after } = require('node:test');
const skip = chrome.path ? false : chrome.why; const bot = useBot({ modules: { welcome: {}, roletools: { staffRanks: [{ role: ROLES.red, side: '', show: 'highest', label: '' }, { role: ROLES.blue, side: '', show: 'highest', label: '' }] } } }); let b; after(async () => { await b?.close(); });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); }); const list = (page) => page.evaluate(() => (document.querySelector('.af-pop')?.hidden === false ? [...document.querySelectorAll('#af-list li')].map((x) => x.textContent) : []));
const until = async (page, re) => { for (let k = 0; k < 60; k += 1) { const l = await list(page); if (l.some((x) => re.test(x))) return l; await page.evaluate(() => new Promise((r) => { requestAnimationFrame(r); })); await wait(50); } return list(page); };

describe('a list while you type', { skip }, () => {
  it('a role in a message: picked with Enter, its code in the box and its name under it', async () => {
    b = await chrome.open(bot); const page = await b.page('owner', `/servers/${S}/m/welcome`, { width: 1280 }); const box = 'textarea[name="message"]'; await page.$eval(box, (x) => { x.scrollIntoView({ block: 'center' }); x.value = ''; x.focus(); }); await page.keyboard.type('Ask @re'); assert.match((await until(page, /red/i))[0], /red/i);
    await page.keyboard.press('Enter'); assert.equal(await page.$eval(box, (x) => x.value), `Ask <@&${ROLES.red}> `); assert.match(await page.$eval(box, (x) => x.nextElementSibling.textContent), /@red/i); await page.done();
  });
  for (const width of [390, 1280]) it(`the staff list at ${width}: a member by name, one pair of arrows for each row`, async () => {
    const page = await b.page('owner', `/servers/${S}/m/roletools?tab=Staff%20list`, { width }); await page.$$eval('[role="tab"]', (x) => x.find((t) => /Staff list/.test(t.textContent))?.click()); const sel = 'input[name="staffExtras__member"]'; await page.$eval(sel, (x) => { x.scrollIntoView({ block: 'center' }); x.focus(); });
    await page.keyboard.type('ann'); assert.match((await until(page, /ann/i))[0], /ann/i); assert.equal(await page.$eval(sel, (x) => x.checkValidity()), false, 'nobody yet'); await page.keyboard.press('Enter'); assert.equal(await page.$eval(sel, (x) => x.value), `<@${bot.id('anna')}>`); assert.equal(await page.$eval(sel, (x) => x.checkValidity()), true);
    assert.equal((await page.$$('.row-box .row-move')).length, (await page.$$('.rows[data-sortable] .row-box')).length); assert.deepEqual(await chrome.problems(page, { touch: width < 500 }), []); await page.done();
  });
});
