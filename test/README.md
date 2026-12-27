# The tests

```
npm test                          the quick set, without a browser: a few minutes
npm run test:full                 everything: the website in a browser too, and the quick set again on two special days
npm run test:one -- tickets       one file (or more: -- tickets economy)
```

They need `npm install` (with the development packages) and nothing else: no Discord token, no database, no internet. A test
that asks something of the internet by accident fails and says what it asked.

The browser tests look for Chrome, Chromium or Edge in the usual places; set `CHROME_PATH` to use another one. Without a browser
they are skipped, and the last lines say so.

## How they work

`lib/index.js` starts the real bot (`src/index.js`) with a stand-in for Discord (`lib/discord.js`) that refuses what Discord
refuses: a missing right, a role that is too high, a message that is too long, a second answer to one press. What Discord refuses before the bot hears of it, like an option longer than its `setMaxLength`, is an
error of `bot.command()` itself: test that with `assert.rejects`. A test does what
members do and looks at what they would see:

```js
const { useBot, it, assert } = require('./lib');
const bot = useBot({ modules: { economy: {} } });

it('pays another member', async () => {
  await bot.command('manager', 'economy-admin add', { user: 'anna', amount: 100 });
  const answer = await bot.command('anna', 'money pay', { user: 'ben', amount: 30 });
  assert.match(answer.text, /sent/);
});
```

- **People:** owner, admin, mod, manager (Manage Server only), anna, ben, cleo, host (runs the bot), sam (in no server). More with `bot.person(name)`.
- **Doing things:** `command`, `say`, `press`, `choose`, `fill`, `react`, `join`, `leave`, `change`, `voice`; the top of `lib/index.js` lists them all.
- **Time:** `bot.clock.move('2d')` and `bot.timer('reminders')`; no test waits for real time to pass.
- **Chance:** the same every run. `TEST_SEED=7 npm test` tries other numbers, `TEST_CLOCK=2028-02-29T12:00:00Z npm test` another day.
- **The website:** `const v = await bot.site.login('manager'); await v.get('/servers')`; `v.save(page, { field: 'value' })` sends a form of a page.
- **Outside services:** `outside.answer(/deepl\.com/, { json: … })`.
- At the end of a file it also fails when the bot sent Discord something it refuses, or put anything in its list of errors. `bot.expect(/…/)` allows one.

- **Another server:** `const g = await bot.addedTo('Their place', { members: ['ben'] })`, and `bot.there(g, () => bot.command('sam', …))` does something there.

`npm run measure -- 100` is no test: it starts the bot in 100 servers of mixed size and shows its memory, how quick it answers, and how long each timer works.

## When you change the bot

- **A new command or setting:** add it to the file of its feature. The settings pages test every field there is by themselves.
- **A new page on the website:** `website-rights.test.js` fails until you say who may open it. The browser tests take it along by themselves.
- **A new table with members in it:** `privacy.test.js` fails until `/privacy delete` empties it, or until it stands in the list there with the reason.
- **A new table or a map in memory with something of a server in it:** `server-delete.test.js` fails until it goes with the server's data.
- **A test that needs words the bot never repeats:** use the stand-ins ("zebra"), never a real one.
