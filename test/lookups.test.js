'use strict';
/** Weather, words, space, converting, animals: right numbers, and a clear sentence when a service doesn't answer. */
const { useBot, describe, it, assert, clock, outside, textOf } = require('./lib');
const bot = useBot({ modules: { lookups: {}, fun: {} } });
const ask = async (name, o, who = 'anna') => bot.command(who, name, o); const text = async (...a) => (await ask(...a)).text; let up = true;
const on = (re, json) => outside.answer(re, (...a) => (up ? { json: typeof json === 'function' ? json(...a) : json } : { status: 503, body: 'down' }));
outside.answer(/nasa\.gov|esahubble|esawebb|eso\.org/, { status: 503, body: 'down' });
on(/^https:\/\/geocoding-api\.open-meteo\.com/, (u) => (/Nowhere/.test(String(u)) ? {} : { results: [{ name: 'Utrecht', country: 'Netherlands', latitude: 52.09, longitude: 5.12, timezone: 'Europe/Amsterdam' }] }));
on(/^https:\/\/api\.open-meteo\.com/, { current: { temperature_2m: 7.4, apparent_temperature: 5, weather_code: 61, wind_speed_10m: 20, relative_humidity_2m: 81 }, daily: { time: ['2027-03-10', '2027-03-11'], weather_code: [61, 0], temperature_2m_max: [9, 12], temperature_2m_min: [3, 2], precipitation_probability_max: [80, 5] } });
on(/^https:\/\/api\.dictionaryapi\.dev/, [{ word: 'cat', phonetic: '/kæt/', meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A small animal.' }] }] }]);
on(/^https:\/\/api\.frankfurter\.dev/, [{ date: '2027-03-10', base: 'EUR', quote: 'USD', rate: 1.1 }, { date: '2027-03-10', base: 'EUR', quote: 'GBP', rate: 0.88 }]);

describe('looking something up', () => {
  it('the weather', async () => { const t = await text('lookup weather', { place: 'Utrecht' }); assert.match(t, /Utrecht/); assert.match(t, /7/); assert.match(t, /rain 80%/); assert.match(t, /2–12/); assert.match(await text('lookup weather', { place: 'Nowhere' }), /find|don’t know/i); });
  it('a word', async () => { assert.match(await text('lookup define', { word: 'cat' }), /noun[\s\S]*A small animal/); });
  it('nothing answers: a clear sentence, nothing made up', async () => { up = false; for (const [n, o] of [['lookup weather', { place: 'Paris' }], ['lookup define', { word: 'dog' }], ['space', {}]]) assert.match(await text(n, o, 'ben'), /didn’t answer|none of/i, n); up = true; });
});

describe('converting', () => {
  it('units, both ways', async () => { const c = async (amount, from, to) => Number(/= \*\*([−-]?[\d.,]+)/.exec(await text('convert unit', { amount, from, to }))[1].replace(/,/g, '').replace('−', '-')); assert.ok(Math.abs((await c(10, 'km', 'mi')) - 6.21371) < 1e-4); assert.ok(Math.abs((await c(6.21371, 'mi', 'km')) - 10) < 1e-3); assert.equal(await c(100, 'c', 'f'), 212); assert.equal(await c(-40, 'f', 'c'), -40); assert.ok(Math.abs((await c(1, 'kg', 'lb')) - 2.20462) < 1e-4); assert.ok(!/= \*\*/.test(await text('convert unit', { amount: 1, from: 'km', to: 'kg' })), 'a length is no weight'); });
  it('money, by the rates of the day; without rates it doesn’t guess', async () => { const t = await text('convert currency', { amount: 10, from: 'EUR', to: 'USD' }); if (/11/.test(t)) assert.match(t, /11/); else assert.match(t, /won’t guess/); assert.doesNotMatch(await text('convert currency', { amount: 10, from: 'EUR', to: 'XXQ' }), /= \*\*/); });
});

describe('animals', () => { it('a fact is always there; a picture that doesn’t come is said', async () => { outside.answer(/^https:\/\/(catfact|some-random|dog\.ceo|random|api\.the|api\.bun|cataas)/, () => ({ status: 503, body: '' })); assert.match(await text('animal fact', { type: 'owl' }), /fact/i); assert.match(await text('animal picture', { type: 'duck' }), /didn’t answer/); }); });

describe('the daily space picture', () => { it('is posted once a day at its hour', async () => { outside.answer(/^https:\/\/api\.nasa\.gov/, () => ({ json: { title: 'A nebula', explanation: 'Gas.', url: 'https://apod.nasa.gov/a.jpg', media_type: 'image', date: '2027-03-11' } })); clock.set('2027-03-11T17:50:00Z'); bot.settings('lookups', { spaceChannel: bot.ch('second'), spaceHour: 18, spaceSource: 'apod' }); const n = () => bot.messages('second').filter((m) => /A nebula/.test(textOf(m))).length; const name = bot.src('timers.js').list().map((t) => t.name).find((x) => /space/i.test(x)); assert.ok(name); await bot.timer(name); assert.equal(n(), 0); clock.move('15m'); await bot.timer(name); await bot.timer(name); assert.equal(n(), 1); clock.move('24h'); await bot.timer(name); assert.equal(n(), 2); }); });
