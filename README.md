<p align="center"><img src="assets/kesley/banner.webp" alt="Kesley, a tangerine cat behind a small wooden counter. A free all-in-one Discord bot." width="640"></p>

# Kesley: a free all-in-one Discord bot

A Discord bot you run yourself, with its own website. Moderation, tickets, staff applications, roles, events, levels, coins, games, picture tools and more: 46 modules, and each server switches on what it needs, on the website or with `/config` in Discord. No premium parts, no ads, no tracking.

Everything runs in **one Node.js process** and keeps its data in **one SQLite file**, so there is no database server to look after. Normal use is 200 to 300 MB of memory.

![A server's page on the website: a menu on the left, and a card with a switch for each module.](docs/images/server-overview.webp)

<table><tr>
<td><img src="docs/images/ticket-transcript.webp" alt="A closed support ticket on the website, with the questions, the answers and the messages of a member and a moderator."></td>
<td width="26%"><img src="docs/images/phone-leaderboard.webp" alt="The leaderboard of a server on a phone: names, levels and XP."></td>
</tr></table>

## Start in ten minutes
For somebody who has done this before. **The first time? Follow [docs/install.md](docs/install.md)**: every step, and what you should see.

**You need** `git`, Docker or Node.js 22, and a Discord account.

1. **A Discord application** on https://discord.com/developers/applications. On the page **Bot**: copy the token, and switch on **Server Members Intent** and **Message Content Intent**. On **OAuth2**: copy the client ID and the client secret, and add the redirect `http://localhost:3000/callback`.
2. **Kesley and its settings:**
   ```bash
   git clone https://github.com/KoenigOps/kesley.git
   cd kesley
   cp .env.example .env
   chmod 600 .env
   ```
   (Do you have a `kesley.zip`? `unzip kesley.zip` instead of the first line.) Fill in the first four of `.env`. Never share this file. `OWNER_ID` is your own Discord user ID: switch on **User Settings → Advanced → Developer Mode** in Discord, right-click your name, **Copy User ID**.
3. **Start it:**
   ```bash
   docker compose up -d --build
   ```
   or without Docker:
   ```bash
   npm install --omit=dev
   npm start
   ```
   `npm start` stops when you close the window. On a server, [make it a service](docs/install-linux.md).
4. **Add it to your server.** Open http://localhost:3000 on the same machine and log in. (It runs on a server? [This](docs/install.md#6-open-the-website) is how you get there.) Press **Invite bot**. The bot stays in servers you add it to yourself; when somebody else adds it, you have to approve that server first.

**One thing to know:** Kesley comes without a list of slurs, and asks you for one. Until you make that [word file](docs/install.md#4-make-the-word-file), everything that repeats what members type is off, like `/text`, `/snipe` and Starboard. The rest works.

## The guides
| | |
|---|---|
| [Install Kesley](docs/install.md) | From nothing to a bot in your server: with [Docker](docs/install-docker.md), on a [Linux server](docs/install-linux.md), or on [Proxmox](docs/install-proxmox.md) |
| [The website at an address of its own](docs/website-https.md) | For your staff and members, with a lock in the browser |
| [Looking after it](docs/looking-after-it.md) | Updates, copies of your data and putting one back, moving, and what to do when something is wrong |
| [Make it your own](docs/customize.md) | Name, texts, colours; and your first own command, from start to finish |
| [How it is built](docs/architecture.md) | One page, for people who write code |
| [Kesley for many servers](docs/for-many-servers.md) | Before you let everybody add it: what Discord asks, how big a machine, limits, and what to do when something goes wrong |
| [Privacy](docs/privacy.md) | What it keeps, and what you have to do when others use your bot |

Working on it with an AI helper? [AGENTS.md](AGENTS.md) is for them.

## What is in it

Bold = on for a new server.

| Group | Modules |
|---|---|
| Safety | **Moderation**, Auto Moderation, Autoban & Anti-raid, Action Log, Verification, Honeypot, Auto Delete, AI check |
| Members & roles | Welcome & Goodbye, **Reaction Roles**, Role tools, Sticky roles, Invite tracking |
| Fun & engagement | Leveling, Economy, **Giveaways**, **Fun**, Achievements, Troll & locks, Questboard, Games, Fishing |
| Community | Tickets, Applications, Birthdays, Starboard, Squad finder (LFG), Events, Swear jar, Spawns, Suggestions, Temporary voice channels |
| Messages & tools | Snipe, Custom Commands, Announcements & Auto messages, Sticky messages, **Time & time zones**, Translation, Image tools, **Utility**, **Weather, words & space** |
| Bot | **Commands**, **Command permissions**, **Bot status & privacy**, **Bot introduction**, **Settings in Discord** |

There are 77 commands (68 slash commands, 9 in the right-click menu), many of them groups (`/channel lock`, `/earn daily`); `/help` and the website's Commands page list them all. About 30 also work typed after a prefix (`k!`, per server).

## Good to know
- **As it is,** with updates now and then. Bug reports are welcome, there are no promises: [CONTRIBUTING.md](CONTRIBUTING.md). Security problems: [SECURITY.md](SECURITY.md).
- **Other people use your bot?** Then you are the one who keeps their data. Read [docs/privacy.md](docs/privacy.md).
- **Not from Discord:** Kesley is not made, checked or endorsed by Discord.
- **Licence:** MIT, see [LICENSE](LICENSE). Parts, fonts and pictures from others keep their own licence: [THIRD_PARTY.md](THIRD_PARTY.md).
- Questboard includes material from the System Reference Document 5.2.1 by Wizards of the Coast LLC, licensed under CC BY 4.0.
