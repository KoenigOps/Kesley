# For AI helpers

Kesley is a Discord bot with its own website: one Node.js 22 program (JavaScript, CommonJS, no build step), discord.js 14, better-sqlite3, Express with EJS. This file is what you need before you change anything. People read `README.md` and `docs/`.

## Run and test
```bash
npm install                        # with the development packages
npm test                           # the quick set, about two minutes. No token, no Discord, no internet
npm run test:one -- tickets        # one file of test/, by a part of its name
npm run test:full                  # everything, also the website in Chrome. Ten to fifteen minutes
node scripts/check-commands.js     # would Discord accept the command list?
```
- After every change: the test of that part, then `npm test`. A change that shows on the website: `npm run test:full`.
- `npm start` needs a real `.env` with a real token. You don't need it to test. Don't ask the user for their token.
- `test/README.md` says how to write a test. `docs/customize.md` has one whole example: a command, its test, a setting.

## Never touch, never show
- `.env`: keys. Don't open it, print it, or put it in a commit. `.env.example` has all names.
- `data/`: the database of a running bot, its copies, and the word file. Never open `data/bot.sqlite` with a second program while the bot runs. Never delete it.
- `data/never-repeat.txt`, the word file: slurs the bot must never say. Don't open it, don't quote it, don't write such a file yourself. In tests the words are "zebra" and "okapi".
- `THIRD_PARTY.md`: only add to it. Every font, picture or piece of code from elsewhere has its line there. No GPL or AGPL code.

## Where things are
`docs/architecture.md` is one page; read it first. The short version:

| Looking for | Look in |
|---|---|
| Commands, buttons and events of a feature | `src/modules/<feature>.js`, with helpers in `src/` |
| Settings: defaults and fields of every module | `src/schema.js` |
| Sub-commands (`/earn daily` is the command `daily` inside) | `src/merged.js` |
| Every step before a command runs | `src/index.js`, `src/guard.js`, `src/commandrun.js` |
| The website | `src/dashboard/`, templates in `src/dashboard/views/` |
| Tables | `src/db.js`, and the file that uses them. A new column on an existing table: `ALTER TABLE` there, when it is missing. There are no migration files |
| What members switch off for themselves (`/preferences`: pings, quotes, pranks and more) | `src/prefs.js`. Look here first when somebody asks for an opt-out |
| What goes when a server's data is deleted | `TABLES` in `src/serverdata.js` |
| What `/privacy delete` deletes | `PERSONAL` and `ANONYMISE` in `src/modules/system.js`; `STAYS` is what waits until it is over |
| `/help` and the website's Commands page | made from the commands themselves: nothing to add by hand |

The first comment of each file says what it is for and which rules it keeps. Read it before you edit that file.

## Rules that break things when you ignore them
1. **Text from a member that the bot posts again** goes through `automod.textProblem()` first (`src/modules/automod.js`; `badText()` in `src/modules/fun.js` shows how). When a feature repeats whole messages, it also asks `slurs.ready()` and has a line in `PARTS` in `src/slurs.js`: without a word file it is off, and says so.
2. **A refused text is never shown back,** also not in an error.
3. **Pings:** every message that names a member, or holds their text, has `allowedMentions`. Use `src/mentions.js`.
4. **Three seconds:** Discord wants the first answer within three seconds. `await i.deferReply()` before anything slow. A new button that opens a pop-up needs its line in `SELF_PRESSES` in `src/firstmodes.js`.
5. **Anything kept about a member** has their Discord ID in a column, and a line in `PERSONAL` or `ANONYMISE`. Then `/privacy` and the page `privacy.ejs` say so too. `test/privacy.test.js` fails until it is right.
6. **Rights** are checked in code at the moment of doing, not only by what Discord shows. A right for the whole server comes from `member.permissions`, not from `i.memberPermissions`: that one is about the channel.
7. **A form on the website** has `checkCsrf` and a check on who may do it. `test/website-rights.test.js` fails for a route it doesn't know.
8. **The name of the bot** comes from `identity.name(client)`, never typed in a text. A request to another website carries `identity.userAgent()`.
9. **A repeating job** goes through `timers.every(name, fn, ms)`, never `setInterval`. Mind the order.
10. **A new module starts switched off,** unless it does nothing until somebody uses it. It needs an entry in `src/schema.js`, a line in `src/introtext.js`, and a recipe in `src/simplesetup.js`.
11. **A new setting:** look in `src/schema.js` whether it exists already. If not: `defaults` and `fields` there, its "?" text in `src/helptext.js`, and `src/textcheck.js` when it is a text the bot posts. `src/simplesetup.js` only when Simple setup should show it.
12. **Many servers share one bot.** A new table has its line in `TABLES` (or `WITHOUT`, with the reason) in `src/serverdata.js`, so the data of one server can be deleted. A map in memory with something of a server in it is made with `perServer()` (`src/servermem.js`). `test/server-delete.test.js` fails until both are right.
13. **A timer that does something for servers** goes round them with `src/fairly.js`, so none of them waits for another, and a server the bot can't reach now keeps its rows. With `{ posts: true }` when the bot says something by itself: not in a paused server.
14. **An outside service with an allowance, or a queue for all servers,** has a share per server: `src/fairshare.js`. Alone in one server no share counts.
15. **An address somebody typed** is only opened with `safeLookup` and `checkUrl` (`src/httpevents.js`), a time limit for the whole request, and a limit on its size. `test/abuse.test.js` tries the bad ones.
16. **No new environment variable** without its line in `.env.example` and in `docs/`. `test/docs.test.js` checks both.

## Known traps
- **The database is not asynchronous.** Every call holds up the whole bot. No query without an index on a table that grows, no loop with a query per member.
- `getSettings(guildId)` gives the object in memory. Don't change it: write with `setModuleSettings()`. That one adds to what is there, so an emptied list has to be given as `[]`.
- **Module events** only arrive when the first thing Discord hands over belongs to a server and the module is on. `init(client)` runs for every module, also when it is off.
- **A command's name in the code** can differ from the one in Discord, because of `src/merged.js`. Take the name for a text from what Discord has: `/help`, or `scripts/check-commands.js`.
- **Sending the new layout** (Components V2) needs `MessageFlags.IsComponentsV2` in every edit too, and can't be mixed with `content` or `embeds`.
- **discord.js sends all roles at once** when you add several. Two parts of the bot that do so at the same moment undo each other. Use `addRoles()` in `src/util.js`.
- Text fields take no empty pre-filled value: leave `setValue('')` out.
- Starting `node` by hand makes a folder `data/` next to `src/` when `DATA_DIR` isn't set. `git` ignores it.
- Tests: the clock stands at a fixed day and chance is the same every run. A test that waits for real time is wrong; use `bot.clock.move('2d')` and `bot.timer('…')`.

## Style
- Plain words in every text members see. Short sentences. Say what happened and what they can do.
- A comment says why, not what. No dates, no version numbers, no names.
- Small changes. Don't reformat a file you only change one line of.
- A new feature gets a bullet under the newest `## ` heading of `CHANGELOG.md`, in words for members. That heading has a fixed form, `version · name · date`: the bot reads it.

## When you are done
Say what you changed, which tests you ran and what they said. Name what you couldn't try, like anything on the real Discord. A test you could not get to pass is something to say, not something to take out.
