# How Kesley is built

One Node.js program, one SQLite file, no build step. For people who want to change something; [customize.md](customize.md#with-code) has a first example.

```
Discord ──► src/index.js ──► src/modules/*.js ──► src/db.js ──► data/bot.sqlite
                 │                  ▲
                 │                  │ settings per server (src/schema.js)
                 ▼                  │
          src/dashboard/server.js ──┘   the website, in the same program
```

## The start (`src/index.js`)
1. Reads `.env` (`src/config.js`) and stops with a message when there is no token.
2. Loads every file in `src/modules/`. Each gives its commands, buttons and events.
3. Logs in. A login that fails is explained by `src/loginproblem.js`, and the program ends, so that systemd or Docker tries again.
4. Sends the list of commands to Discord (`src/registration.js`).
5. Calls `init(client)` of every module, starts the daily copy of the database (`src/backup.js`), reads the word file (`src/slurs.js`), and starts the website.

## Modules (`src/modules/`)
44 files for 46 modules (Commands and Command permissions are settings only). What a file gives:

| Part | What it is |
|---|---|
| `name` | the key of its settings in `src/schema.js`. Without an entry there the bot doesn't start |
| `commands` | a list of `{ data, execute }`. More keys: `autocomplete`, `sameAs`, `offText` |
| `components` | what happens on a press: a button with the id `fun:again:cat` goes to `components.again` of `fun` |
| `events` | Discord's events. They only come from servers where the module is on |
| `init(client)` | called once after the login, whether the module is on or not |
| `onSave(…)`, `dashboard` | what the website needs of it |

A module whose code is large has more files next to it in `src/`, mostly with the same first word: `tickets.js` with `ticketpanels.js`, `ticketboard.js` and so on. **The first comment of every file says what it is for.**

## From a command to an answer
`src/index.js` → `src/guard.js` (blocked people, paused servers, too many at once) → `src/commandrun.js` (is the module on, may this member use it here, `src/permissions.js`) → the command's own `execute`.

- **Merged commands.** Discord allows 100 slash commands, so many small ones are one command with sub-commands: `/earn daily`. `src/merged.js` puts them together. A command in a module can therefore have another name in Discord. Its rules stay under the first name.
- **Typed commands** (`k!roll`) go the same way: `src/prefix.js`.
- **Answers in time.** Discord wants a first answer within three seconds. Presses on buttons are confirmed before their handler starts (`src/ack.js`, `src/firstmodes.js`).
- **Requests that fail** on Discord's side are tried again (`src/discordretry.js`).

## Settings (`src/schema.js`)
One entry per module: `defaults`, and `fields` that say what each setting is. From that come the pages of the website, `/config` in Discord, the checks when somebody saves, and Export / import.

- Read: `getSettings(guildId).fun`. Write: `setModuleSettings(guildId, 'fun', { … })`. Both are in `src/db.js`.
- They are stored as one text per server, in the table `guild_settings`. A new setting needs nothing in the database: servers that never chose get the default.

## The website (`src/dashboard/`)
Express with EJS templates. No framework, no build.

| Where | What |
|---|---|
| `server.js` | logging in, who may open what, the pages of the modules, saving |
| the other files | one part of the website each: `tickets.js`, `owner.js`, `me.js`, … |
| `views/` | the templates, `views/partials/` the parts they share |
| `public/` | styles, scripts and pictures |
| `access.js` | who may see or change which module |
| `security.js` | headers, and limits per visitor |

Every form carries a token against forged requests (`checkCsrf`). Pages work without JavaScript in the browser too.

## The database (`src/db.js`)
better-sqlite3, so calls are direct: no `await`. Tables are made at the start with `CREATE TABLE IF NOT EXISTS`, some in `db.js`, the rest in the file that uses them. A new column is added with `ALTER TABLE` when it isn't there. There are no migration files.

Everything runs on one thread: a slow query stops the whole bot. Give a table that can grow an index, and do large work in small pieces (`src/loopwatch.js`).

## Timers (`src/timers.js`)
Every repeating job goes through `timers.every(name, fn, ms)`: about 65 of them. It never starts one twice at a time, reports errors, and stops them all at the end. The owner panel lists them under **Health**.

## Many servers
The program is one, the servers are many. These files see to it that they don't notice each other:

| File | What it does |
|---|---|
| `src/guard.js` | who may use the bot: servers that wait, are paused or blocked, people who are blocked |
| `src/fairly.js` | work that comes back goes round the servers, each in a lane of its own |
| `src/profileapp.js` | commands used from somebody's own profile, where the bot isn't in the server: a way of their own, before `guard.js` |
| `src/fairshare.js` | shares of what all servers use: outside services, making pictures, copying files |
| `src/apibudget.js` | the shares of the translation allowance |
| `src/serverdata.js`, `src/servermem.js` | everything of one server, deleted: in the database and in memory |
| `src/growth.js`, `src/room.js` | messages to the owner in time: Discord's limits, the disk, the memory |

`npm run measure -- 100` shows how big and how quick it is with 100 servers ([the numbers](for-many-servers.md#how-big-a-machine)).

## Other places
| Looking for | Look in |
|---|---|
| The name and picture of the bot | `src/identity.js` |
| What a text may hold (blocked words, links) | `textProblem()` in `src/modules/automod.js`, and `src/slurs.js` |
| Built-in lists: trivia, fish, facts | `src/listdata.js`, `src/listedit.js` |
| Colours and themes | `src/themes.js` |
| Folded messages and "…" menus | `src/fold.js` |
| Pictures the bot draws | `src/imagetools.js`, `src/rankcard.js`, `src/textdraw.js` |
| What members can switch off | `src/prefs.js` |
| What `/privacy delete` does | `src/modules/system.js` |
| The error list | `src/errors.js` |
| The short texts of `/botintro` and the home page | `src/introtext.js` |
| Checking the command list without Discord | `scripts/check-commands.js` |
| The tests, and the stand-in for Discord | `test/`, `test/lib/` |
