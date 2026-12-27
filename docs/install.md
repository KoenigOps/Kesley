# Install Kesley

This guide takes you from nothing to a bot that works in your server. Count on 30 minutes the first time.

This page is the way from start to end. Steps 2 and 5 depend on your machine: for those you go to one of these guides, and come back here.

| Your machine | Guide for steps 2 and 5 |
|---|---|
| Anything with Docker | [install-docker.md](install-docker.md) |
| A Debian or Ubuntu server | [install-linux.md](install-linux.md) |
| A Proxmox server at home | First do all of [install-proxmox.md](install-proxmox.md): it makes a small Debian machine. In there, use [install-linux.md](install-linux.md) |

**What you need**
- A Discord account, and a server that is yours, or where you are an administrator.
- A machine that stays on, with 1 GB of memory and 3 GB of free disk (5 GB with Docker). The bot uses 200 to 300 MB of memory.
- A little practice with a terminal: you type or paste commands, and read what comes back.
- No open ports and no domain name. Those are only for a website that others can reach: [website-https.md](website-https.md), later.

## 1. Make a Discord application
An application is Discord's word for the account of a bot. You do this in a web browser, on any computer. Keep a text file open: you copy four things.

1. Open https://discord.com/developers/applications and log in with your own Discord account.
2. Press **New Application**, give it the name your bot should have, and create it.
3. On the page **General Information** you see the **Application ID**. Copy it. This is your `CLIENT_ID`.
4. Open **Bot** in the menu on the left.
   - Press **Reset Token** and copy the token. This is your `DISCORD_TOKEN`. Discord shows it once. Whoever has it controls your bot, so never post it anywhere.
   - Further down, under **Privileged Gateway Intents**, switch on **Server Members Intent** and **Message Content Intent**. Leave Presence Intent off. Save.
   - The picture of the bot is here too: `assets/kesley/avatar.png` from this project, or your own.
5. Open **OAuth2**.
   - Under **Client Secret**, press **Reset Secret** and copy it. This is your `CLIENT_SECRET`.
   - Under **Redirects**, press **Add Redirect**, fill in exactly this, and press **Save Changes** at the bottom: `http://localhost:3000/callback`. This is easy to skip. Without it, logging in on the website ends with `Invalid OAuth2 redirect_uri`.
6. Only you should be able to add this bot to a server. Open **Installation**, set **Install Link** to **None** and save. Then open **Bot**, switch **Public Bot** off and save. In this order, or Discord refuses it.

The fourth thing is your own Discord ID, your `OWNER_ID`. In Discord itself: **User Settings → Advanced → Developer Mode** on. Then right-click your own name anywhere and choose **Copy User ID**.

**Now you have** an application ID and a user ID (both 17 to 20 digits), a token and a secret (both long and unreadable).

Discord changes this page now and then. When a button has moved, look in [Discord's own guide](https://docs.discord.com/developers/quick-start/getting-started).

## 2. Put Kesley on your machine
Follow **step 2** in the guide of your machine (the table on top). Then you have a folder `kesley`, and you are in it.

## 3. Fill in the settings
In the folder `kesley`, on the machine where the bot will run:
```bash
cp .env.example .env
nano .env
```
The second line opens the file with your settings.

Fill in these, behind the `=`, without spaces or quotes. Is there something already, like `your-bot-token`? Replace it:

| Setting | What goes in |
|---|---|
| `DISCORD_TOKEN` | the token from step 1 |
| `CLIENT_ID` | the application ID |
| `CLIENT_SECRET` | the client secret |
| `OWNER_ID` | your own user ID. It opens the owner panel for you |
| `DEFAULT_TIMEZONE` | the time zone new servers start with, like `Europe/Paris`. Empty is UTC |

Leave `DASHBOARD_URL` at `http://localhost:3000` for now. Save and close: in nano that is Ctrl+O, Enter, Ctrl+X.

Only you should be able to read this file:
```bash
chmod 600 .env
```
The other settings are optional, and the file itself explains each of them. You can come back to them later.

## 4. Make the word file
Kesley comes **without a list of slurs**, and asks you for one: words that the bot must never say, whatever a member types. Until there is a list, everything that repeats what members type stays off. The rest works, so you may skip this step and do it later.

```bash
mkdir -p data
nano data/never-repeat.txt
```
The file looks like this, with your own words in place of these two:
```
# one word on a line; a line like this is a comment
someword
=otherword
```
- Put slurs in it, not ordinary swearing. One word a line, 2 to 30 letters. Plurals and simple tricks like `w0rd` are found by themselves.
- `=` in front means: this is also an everyday word. It then only counts when it is the whole text.
- The bot sees a change within half a minute. You don't have to restart it.

**Off until there is a file,** among others: `/text`, fun locks, joke nicknames, quote cards and typed text on pictures, `/snipe`, Starboard, Translation, the word chain, and `{args}` in custom commands. The owner panel has the whole list.

## 5. Start it
Follow **step 5** in the guide of your machine. When it works, the log shows lines like these:
```
Logged in as Kesley#1234 in 0 server(s) — bot version 1.0.0
Registered 77 global commands (server-only copies removed)
Word file: 120 words the bot never repeats.
Dashboard running at http://localhost:3000 (listening on 127.0.0.1:3000)
```
- **`Logged in as` is the line that counts.** It can take half a minute.
- Did you skip step 4? Then the third line starts with `⚠️ Word file` and says what is off. That is fine.
- With Docker the last line says `0.0.0.0:3000`. That is inside the container, and fine too.
- As a service or with Docker there is a warning about `MemoryStore` too. It means nothing here.
- In the first two minutes a line about "app emojis" comes: the bot uploads its own small icons to Discord, once.

Does it say `❌ The bot could not log in`? The lines under it say what to do. More in [looking-after-it.md](looking-after-it.md#when-something-is-wrong).

## 6. Open the website
Kesley has a website for its settings. For now it can only be opened on the machine it runs on. That is safe, but you have to get there:

- **Kesley runs on the computer you are using:** open http://localhost:3000 in your browser.
- **Kesley runs on a server:** make a tunnel, a safe line from your own computer to the server. Open a second terminal on your own computer (on Windows: PowerShell) and type this, with your own values:
  ```bash
  ssh -L 3000:localhost:3000 you@your-server
  ```
  `you` is the name you normally log in with on that server, and that doesn't have to be the user the bot runs as. As long as that window stays open, http://localhost:3000 on your computer is the website on the server.

**It worked when** you see a page with the name of your bot. Later you can give the website a real address with a lock on it, when Kesley runs on Debian or Ubuntu: [website-https.md](website-https.md).

## 7. Add it to your server
1. On the website, press **Log in with Discord**. You see your servers. Does Discord say `Invalid OAuth2 redirect_uri`? Then the address under **Redirects** is missing or not saved: do [step 1](#1-make-a-discord-application), number 5.
2. Press **Invite bot** at your server and say yes on Discord's page. The bot joins and stays: it sees that you added it, and you are its owner (`OWNER_ID` in `.env`).

**Does somebody else add it?** Then the bot leaves again at once, and you get a message. Open **Owner panel** at the top, press **Approve** at that server, and let them add it once more. The same happens to you when you take the right **View Audit Log** or **Manage Server** out of the invite: then the bot can't see who added it.

The invite asks for the rights the bot needs, one by one. It does not ask for Administrator, and doesn't need it.

Do you not want to approve servers? Set **Who can add the bot** to **Anyone** on the owner panel. Then switch **Public Bot** on again (step 1), or nobody else can add it. Read [for-many-servers.md](for-many-servers.md) before you do.

**It worked when** you type `/status` in your server and the bot answers. Don't you see the bot's commands in Discord? Press Ctrl+R in Discord once.

## 8. The first ten minutes in your server
1. **Drag the bot's role up.** In Discord: **Server Settings → Roles**. A bot can only give roles, and only act on members, below its own role. Put it above the roles it should hand out, and below your admins.
2. On the website, open **My servers** and press **Manage** at your server. The first time a window opens, "Let's set up" and the name of your bot. Press **Open the full guide**: seven steps, and the bot checks most of them itself. Later it is under **Setup guide** in the menu, for administrators.
3. **Simple setup** in the menu switches on single parts with good settings. Nothing changes until you confirm. For a new server these are already on: Moderation, Reaction Roles, Giveaways, Fun, Utility, Time & time zones, and Weather, words & space.
4. Type `/help` in Discord to see what members see.
5. Something doesn't do what you expect? **Why isn't this working?** in the menu checks one part for you.

![The setup guide on Kesley's website: seven steps, four of them ticked as done.](images/setup-guide.webp)

## And then
- [looking-after-it.md](looking-after-it.md): updates, copies of your data, and what to do when something is wrong.
- [website-https.md](website-https.md): the website for your staff and members, at an address of its own.
- [privacy.md](privacy.md): do other people use your bot? Then read this one.
- [customize.md](customize.md): name, texts, colours, and your own commands.

---
**Tried:** everything, on the real Discord, with Kesley on Debian and the tunnel from a Windows computer. Steps 3 to 6 on Ubuntu 24.04 too. **Not tried yet:** Kesley itself running on Windows.
