# Make it your own

The first half is for everybody: no code, no restart where it doesn't say so. The second half is for people who write code.

## Without code
### Switch parts on and off
Every server chooses for itself. On the website: **Manage** at the server, then the switch on a module's card. In Discord: `/config`. A module that is off does nothing and its commands say so.

- **Single commands:** **Commands** in the menu. Switch one off, let only some roles or channels use it, give it a cooldown, or make its answers private.
- **For every server at once:** **Owner panel → Settings → Commands switched off everywhere**. Only you can do that.
- **Changed your mind?** **Change history** in the menu shows who changed what, and puts a value back.

### Name and picture
| What | Where |
|---|---|
| The name and picture in Discord | https://discord.com/developers/applications → your application → **Bot** |
| Another name on the website only | `BOT_NAME` in `.env` |
| The first sentence of the home page | `BOT_ABOUT` in `.env` |
| How people reach you | `CONTACT` in `.env`. Fill it in when others use your bot |
| What the bot is "playing" | **Owner panel → Bot status text**. Until you fill that in, it is `BOT_STATUS` in `.env` |
| Its name and picture in one server | that server's page **Bot status & privacy** (in the menu under **Bot**) → **Server settings** → **Bot personalizer** |

After a change in `.env`, [restart the bot](looking-after-it.md#restarting). The website shows the bot's own picture from Discord. While it has none, you see Kesley's.

### Commands on your profile
People can add the bot to their own Discord account and use its picture tools and small fun commands everywhere: in servers it isn't in, and in private messages. It keeps nothing of that. This is off until you switch it on:

1. https://discord.com/developers/applications → your application → **Installation** → **Installation Contexts**: tick **User Install** and save.
2. **Owner panel → Settings → Commands on your profile → Switch on.** The page then shows the address to share, and the home page gets a button. Does it say that Discord refused it? Then step 1 isn't saved.
3. Try it yourself with that address. Don't you see the commands? Press Ctrl+R in Discord once.

Does Discord say to somebody else that they can't add it? Then switch **Public Bot** on (**Bot**, at the same place). Nobody can add the bot to a server that way as long as **Who can add the bot** says "Only servers I approve": it leaves again at once. (Not tried yet on the real Discord: whether **Public Bot** may stay off.)

Without a [word file](#the-word-file) everything that repeats typed text stays off here too. `DEV_GUILD_ID` must be empty. Which commands they are stands at the top of `src/profileapp.js`.

### Texts
Many messages are yours to write: the welcome message, level-ups, tickets, and more. They are on the page of their module, with a line that says which `{placeholders}` you can use, like `{user}`. **Custom Commands** makes whole commands of your own (`!rules`) and automatic answers, without code.

The built-in lists (trivia questions, 8-ball answers, fish, and more) are under **Edit this list** on their module's page. Switch single lines off, add your own, or load a file.

### Colours
- **For yourself:** the small figure at the top of the website: light, dark, 34 themes, text size.
- **For a server's messages:** the same **Bot personalizer** as above, "Theme of the bot's messages". Beside it, under **Themes**, a server makes themes with colours of its own.

### The word file
[install.md](install.md#4-make-the-word-file) says what it is. It is one list for the whole bot. A server can add up to 500 words of its own and take words out for itself: **Auto Moderation → Words the bot never repeats**.

## Extra services
All of them are optional, and most are free. Put the key in `.env` and [restart](looking-after-it.md#restarting).

| Setting | What it gives |
|---|---|
| `DEEPL_API_KEY` | Translation, with a key from [DeepL](https://www.deepl.com/pro-api) |
| `LIBRETRANSLATE_URL`, `LIBRETRANSLATE_KEY` | Translation with a LibreTranslate server of your own. With a DeepL key too, this one is asked first; DeepL does what it can't, and the button **Better translation** |
| `SAPLING_API_KEY` | a second opinion for `/aicheck`, from [Sapling](https://sapling.ai) |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | a check against robots on the verification page, from [Cloudflare](https://dash.cloudflare.com) |
| `CAT_API_KEY`, `NASA_API_KEY` | more cat and space pictures a day. Both work without a key |
| `SELF_HOST_URL` | a page "Host it yourself" on your website, with links to the guides: the address of the code, like `https://github.com/KoenigOps/kesley`. Empty = no such page |
| `ERROR_WEBHOOK_URL`, `ALERT_WEBHOOK_URL` | the bot's errors, or its security alerts, also in a Discord channel |

Each of these services sees what the bot sends it. [privacy.md](privacy.md) says what that is.

---

## With code
Kesley is JavaScript for Node.js, without a build step: change a file, restart, done. [architecture.md](architecture.md) says where everything is. Working with an AI helper? `AGENTS.md` is written for it.

**Set up a copy to work in,** not the one your bot runs from:
```bash
git clone https://github.com/KoenigOps/kesley.git kesley-dev
cd kesley-dev
npm install
npm test
```
**It worked when** the last lines say `0 failed`. It takes about two minutes, and needs no token and no Discord: the tests bring a stand-in for it. More in `test/README.md`.

To try it in the real Discord too, make a second application (step 1 of [install.md](install.md)) and a server to try things in. Give this copy a `.env` of its own, with the four values of that second application, [another port](looking-after-it.md#another-port) than your real bot, and the ID of the new server in `DEV_GUILD_ID`: then your commands are only there. Start it with `npm start`.

### Your first command
We make `/high-five`: a member gives another member a high five. It belongs to the module Fun. Follow it to the letter once, then change it into what you want.

**1.** Open `src/modules/fun.js`. Near the top, find this line:
```js
const slurs = require('../slurs');
```
Put this right below it:
```js
const mentions = require('../mentions');
```

**2.** In the same file, find this line:
```js
    // Three more /random sub-commands. They only exist as /random number, /random user and /random color
```
Put this right above it:
```js
    {
      data: new SlashCommandBuilder().setName('high-five').setDescription('Give a member a high five')
        .addUserOption((o) => o.setName('member').setDescription('Who gets it').setRequired(true)),
      async execute(i) {
        const who = i.options.getUser('member');
        if (who.id === i.user.id) return i.reply({ content: 'A high five needs two people.', flags: MessageFlags.Ephemeral });
        return i.reply({
          content: `🙌 <@${i.user.id}> gives <@${who.id}> a high five!`,
          allowedMentions: mentions.forMembers(who.id, null, {}, i.guildId),
        });
      },
    },
```
What it says:
- `data` is what Discord shows: the name, the description, and one option that has to be a member.
- `execute` is what happens. `i` is the use of the command: who, where, with what.
- `flags: MessageFlags.Ephemeral` makes an answer that only this member sees.
- `allowedMentions` says who gets a ping. Always give it when you name somebody. `mentions.forMembers` leaves out people who switched pings off.

The bot gives every answer its own look: a coloured card, and the ping on a line above it. You only give the text.

You don't have to add the command anywhere else. The bot finds it, sends it to Discord, and shows it in `/help` and on the website.

**3.** Make a new file `test/high-five.test.js`:
```js
'use strict';
const { useBot, it, assert } = require('./lib');
const bot = useBot({ modules: { fun: {} } });

it('names both, and pings only the one who gets it', async () => {
  const a = await bot.command('anna', 'high-five', { member: 'ben' });
  assert.match(a.text, /gives .* a high five/);
  assert.deepEqual(a.message._pings.users, [bot.id('ben')]);
});

it('needs two people, and says so to that member alone', async () => {
  const a = await bot.command('anna', 'high-five', { member: 'anna' });
  assert.match(a.text, /two people/);
  assert.ok(a.private);
});
```
Anna and Ben are two of the made-up members every test has.

**4.** Look whether Discord would accept the command, and run your test:
```bash
node scripts/check-commands.js
npm run test:one -- high-five
```
**It worked when** the first says `78 commands` (77 and yours: 68 slash commands were there, and 9 in the right-click menu) and no problems, and the second says `2 passed`. Want to be sure that the test tests something? Take the command out again, and see it fail.

**5.** Run `npm test` once more, for everything else. How it gets into your real bot is below, under [Your own changes and updates](#your-own-changes-and-updates).

### A setting for it
Each server may choose the hand. All settings of all modules are in `src/schema.js`. (Look there first when you want a new one: with more than 700 settings, it may exist already.)

**1.** In `src/schema.js`, find this line:
```js
      againButton: true, showFacts: false, disabledAnimals: [], customAnimals: [],
```
Put this right below it. It is the value for a server that never chose:
```js
      highFiveHand: '🙌',
```

**2.** In the same file, find this line:
```js
      { key: 'editor', label: 'Single commands', type: 'link', href: 'commands', text: '📋 Switch commands on/off, cooldowns' },
```
Put this right below it. It is the field on the website and in `/config`:
```js
      { key: 'highFiveHand', label: 'The hand of /high-five', type: 'select', options: ['🙌', '✋', '🐾'] },
```

**3.** In `src/modules/fun.js`, find this line:
```js
          content: `🙌 <@${i.user.id}> gives <@${who.id}> a high five!`,
```
Put this in its place:
```js
          content: `${getSettings(i.guildId).fun.highFiveHand} <@${i.user.id}> gives <@${who.id}> a high five!`,
```

**4.** At the end of `test/high-five.test.js`, add:
```js

it('uses the hand the server chose', async () => {
  bot.settings('fun', { highFiveHand: '🐾' });
  const a = await bot.command('anna', 'high-five', { member: 'ben' });
  assert.match(a.text, /🐾/);
});
```
```bash
npm run test:one -- high-five
```
**It worked when** it says `3 passed`. On the website the setting is on the page of Fun, under **More settings**. Do you want it somewhere else on that page? Put its key in the `fields` of one of the `sections`, a few lines higher in `src/schema.js`. The text behind the small "?" comes from `src/helptext.js`.

### Good to know when you go on
- **Repeating what a member typed?** Then check it first, or somebody makes your bot say something ugly. `/text` in `src/modules/fun.js` shows all three parts: `slurs.ready()` (off while there is no word file, with a line in `PARTS` in `src/slurs.js`), `badText()` (blocked words and links), and `allowedMentions: { parse: [] }` in the answer, or somebody makes your bot ping everyone. A refused text is never shown back.
- **Keeping something about a member?** A new table goes in `src/db.js`. `npm test` then fails until `/privacy delete` empties it. That is on purpose: see `test/privacy.test.js`.
- **A whole new module** is four things: a file in `src/modules/` with a `name`, an entry with that name in `src/schema.js`, a line in `src/introtext.js` (what `/botintro` and the home page say about it), and a recipe in `src/simplesetup.js`. Look at a small one, like `src/modules/sticky.js`.
- **Discord allows 100 slash commands.** Kesley uses 68, so there is room, but prefer a sub-command of something that exists.
- **Every answer has three seconds.** Does it take longer? Then `await i.deferReply()` first, and `i.editReply()` later.

### Your own changes and updates
**From your copy to the bot.** In `kesley-dev`, keep your work as a commit. The first time, `git` asks who you are, and says itself which two lines to type.
```bash
git add -A
git commit -m "My own changes"
```
Then fetch it in the folder of the bot that runs, and restart that one. This is for two folders next to each other on one machine:
```bash
cd ../kesley
git pull --no-rebase --no-edit ../kesley-dev
npm install --omit=dev
sudo systemctl restart kesley
```
With Docker, `docker compose up -d --build` instead of the last two lines. `.env` and `data` are never part of a commit. Then press Ctrl+R in Discord.

This needs a `kesley` that was made with `git clone`, not from a zip.

**A new version of Kesley** goes in the same way, now from the project. Do it in `kesley-dev` first, run `npm test`, and bring it over with the lines above:
```bash
git pull --no-rebase --no-edit
```
Don't use `update.sh` any more once the bot has commits of your own: it stops with `Not possible to fast-forward`.

Does `git` speak of a `CONFLICT`? Then you and the update changed the same lines. Git marked them in the file with `<<<<<<<` and `>>>>>>>`. Choose what stays, take the marks out, and type `git add -A && git commit --no-edit`.

---
**Tried:** the example command and the setting, by a test that takes the lines out of this page and carries them out (`test/docs.test.js`). Bringing own changes over and updating with them, with a copy of the repository on one machine.
