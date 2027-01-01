'use strict';
/** Translation with a LibreTranslate server and DeepL: who is asked, when, and the button for the better one. */
const { useBot, describe, it, assert, clock, outside, textOf } = require('./lib');
const bot = useBot({ modules: { translate: {} }, env: { DEEPL_API_KEY: 'key:fx', LIBRETRANSLATE_URL: 'https://translate.example' } });
const deepl = []; const own = []; let sure = 90; let say = (t) => `L(${t})`;
outside.answer(/^https:\/\/api-free\.deepl\.com\/v2\/translate/, (url, call) => { deepl.push(call.body.text[0]); return { json: { translations: [{ text: `D(${call.body.text[0]})`, detected_source_language: 'NL' }] } }; });
outside.answer(/^https:\/\/api-free\.deepl\.com\/v2\/usage/, () => ({ json: { character_count: 0, character_limit: 500000 } }));
outside.answer('https://translate.example/languages', () => ({ json: [{ code: 'en' }, { code: 'nl' }, { code: 'es' }] }));
outside.answer('https://translate.example/translate', (url, call) => { const q = typeof call.body === 'string' ? JSON.parse(call.body).q : call.body.q; own.push(q); return { json: { translatedText: Array.isArray(q) ? q.map(say) : say(q), detectedLanguage: Array.isArray(q) ? [{ language: 'nl', confidence: sure }] : { language: 'nl', confidence: sure } } }; });
const ask = async (text, to = 'EN', who = 'anna') => { clock.move('1m'); return bot.command(who, 'translate', { text, to }); };

describe('which one is asked', () => {
  it('your own first; DeepL isn’t asked, and the answer has the button', async () => { const a = await ask('goedemorgen'); assert.match(a.text, /L\(goedemorgen\)[\s\S]*LibreTranslate/); assert.equal(deepl.length, 0); assert.match(JSON.stringify(a.buttons), /Better translation/); });
  it('DeepL for a language it doesn’t have, when it isn’t sure, and when it is stuck on one word', async () => {
    assert.match((await ask('goedenavond', 'JA')).text, /D\(goedenavond\)/); sure = 20; assert.match((await ask('hej hej')).text, /D\(hej hej\)/); sure = 90; say = () => 'mainstream '.repeat(40); assert.match((await ask('wat een dag')).text, /D\(wat een dag\)/); say = (t) => `L(${t})`; assert.match((await ask('weer goed')).text, /L\(weer goed\)/);
  });
  it('mentions and links stay as they are', async () => { const id = bot.id('ben'); const a = await ask(`hallo <@${id}> kijk https://example.com/x`); assert.ok(a.text.includes(`<@${id}>`) && a.text.includes('https://example.com/x')); assert.ok(!JSON.stringify(own).includes(id)); });
});

describe('the button', () => {
  it('gives DeepL’s words in the same message, and then it is gone', async () => { const a = await ask('mooi weer'); const n = deepl.length; const b = await bot.press('anna', a, /Better/); const m = b.message || a.message; assert.match(textOf(m), /D\(mooi weer\)/); assert.equal(deepl.length, n + 1); assert.ok(!/Better/.test(JSON.stringify(m.components || []))); });
  it('not after half an hour', async () => { const a = await ask('oud bericht'); clock.move('40m'); const n = deepl.length; const b = await bot.press('anna', a, /Better/); assert.match(b.all + b.text, /too old/); assert.equal(deepl.length, n); });
});
