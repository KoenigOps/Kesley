# Kesley for many servers

Do you want other people to add your bot to their servers? This page says what changes then: what you switch on, what Discord asks of you, how big a machine you need, and what you do when something goes wrong. **It is not legal advice.**

With one server, or a few of friends, you need nothing of this. Everything here is in every Kesley, and does nothing until there are more servers.

## Before you open it
Do these in this order. The switch comes last.

1. **Your website has an address with a lock** ([website-https.md](website-https.md)). People need it for their settings, and Discord wants to be able to open your privacy page.
2. **`CONTACT` in `.env`** is an address you really read. It stands on the pages `/terms` and `/privacy`.
3. **Read those two pages** on your own website, and change what isn't true for you: `src/dashboard/views/terms.ejs` and `src/dashboard/views/privacy.ejs`. The terms are a start in plain words, not written by a lawyer. Nobody checked them for your country.
4. **Tell Discord where they are.** On https://discord.com/developers/applications, **General Information**: fill in **Terms of Service URL** (`/terms` on your website) and **Privacy Policy URL** (`/privacy`).
5. **A way to report something:** Discord asks that members can tell you about problems. `CONTACT` is that; a small Discord server for questions is nicer.
6. **Copies of the data on another machine** ([below](#copies-away-from-the-machine)), and [encryption of the disk](#encryption).
7. **Two-factor login on your own Discord account.** Who has your account, has the bot.
8. **The word file** ([install.md](install.md#4-make-the-word-file)). With strangers it matters more than among friends.
9. **`ALERT_WEBHOOK_URL`** in `.env`, a webhook in a channel of yours. Messages for you then come there too, when your DMs don't work.

## The switch
**Owner panel → Servers → Who can add the bot → Anyone.** And at Discord: your application, **Bot**, **Public Bot** on.

From then on the button **Add to a server** is on your home page for everybody, with a line below it that names your terms and privacy page. Do you close it again? Then the servers that have the bot keep it, and new ones wait for your approval.

## What Discord asks, and when
Kesley sends you a DM in time, once at each size: at 75, 95 and 2,000 servers, and at about 8,000 members. You can switch that off: **Owner panel → Settings → Security alerts**.

| At | What happens | What you do |
|---|---|---|
| **about 75 servers** | you can ask for verification | in the portal, your application, **App Verification**. The application has to belong to a team, and the owner of that team shows an identity document to Stripe, the company that does this for Discord. It takes some days, sometimes longer |
| **100 servers** | without verification nobody can add the bot any more. The servers that have it keep it | so ask at 75 |
| **10,000 people** who can see the bot | Discord wants to know why it reads messages and the list of members (“privileged intents”) | Discord sends a notice. You then have 90 days to fill in the form, and do it again every year. The bot goes on in the meantime. Without a yes, most of Kesley stops working |
| **2,500 servers** | Discord no longer lets a bot in that does everything in one connection | [stop before that](#more-than-2500-servers) |

- **How old are you?** To use Discord you are at least 13, or older where your country says so. For verification Discord can ask more than that, and it isn't the same in every country. Discord's page on it is in the list below. Read it before you let the bot grow, and ask a parent to be the owner of the team when you are too young.
- **What to answer about the messages:** Kesley reads them for auto moderation, custom commands, typed commands, levels, and the log a server can switch on. It keeps their text only in tickets and in that log, for a limited time. It trains no AI with them. **About the members:** for welcome messages, roles, the log of who joins, and to protect against raids.
- Discord's rules change. These were read in December 2026, at the source: [verification](https://support-dev.discord.com/hc/en-us/articles/23926564536471), [when you can ask](https://support-dev.discord.com/hc/en-us/articles/6275923204375), [age](https://support-dev.discord.com/hc/en-us/articles/6276106082583), [privileged intents](https://support-dev.discord.com/hc/en-us/articles/40281523410967), [Developer Terms](https://support-dev.discord.com/hc/en-us/articles/8562894815383-Discord-Developer-Terms-of-Service), [Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy).

**What the Developer Terms and Policy ask, in short:** a privacy page that is true; delete data you no longer need, and data of people who ask; keep it encrypted on your disk; tell Discord quickly about a leak. No messages to people who didn't ask for them, no advertising, no profiles of people, and no messages only to make a server look busy.

## How big a machine
Measured with a stand-in for Discord, on one core of 2.8 GHz: servers of mixed size (six in ten have 60 members, three in a hundred have 5,000), as if they used the bot for some months, on a busy evening.

| Servers | Members | Memory | Database | An answer takes | Start |
|---|---|---|---|---|---|
| 1 | 60 | 210 MB | 1.4 MB | 30 ms | half a second |
| 100 | 46,600 | 250 MB | 54 MB | 30 ms | half a second |
| 500 | 233,000 | 350 MB; 500 MB when all their members are in memory (**Sticky roles** needs that) | 265 MB | 30 ms | 1 to 2 seconds |

Add to that what the internet takes: an answer has to travel to Discord, and the start waits for its servers. And 350 MB for the seconds in which somebody edits a big moving picture.

- **Up to 100 servers:** 1 GB of memory and 8 GB of disk. **Up to 500:** 2 GB, and 20 GB of disk.
- **The disk fills with logs and tickets.** One server keeps at most 250,000 log entries, about 200 MB. The copies in `data/backups` are as big as the database each, and there are seven (`BACKUP_KEEP`).
- **Is the disk nearly full?** You get a message at 500 MB (and room for two more copies). Below 200 MB the bot stops keeping new log entries, so that the rest goes on. They are still posted in Discord.
- **The service has a limit of its own:** 800 MB in all, and 256 MB for what the bot itself remembers. 500 servers with all members in memory come to 225 MB of that. The bot tells you when it gets close. From about 200 servers on, give it more. `sudo systemctl edit kesley` opens a file. Put this at the top, between the two lines of comment that say so (what stands below the second one is thrown away), and restart with `sudo systemctl restart kesley`:
  ```ini
  [Service]
  Environment=NODE_OPTIONS=--max-old-space-size=768
  MemoryHigh=1300M
  MemoryMax=1500M
  ```
  With Docker there is no such limit.
- Your own numbers are under **Owner panel → Health**. Do you want to measure on your machine? `npm run measure -- 100`; it doesn't touch your bot or its data.

## Encryption
There are two kinds, and you want both.

**On the way.** Between the bot and Discord everything is encrypted. Between your website and its visitors it is when you followed [website-https.md](website-https.md).

**On the disk.** `data/bot.sqlite` and the copies of it are ordinary files: who takes the disk, reads them. Discord asks for encryption there too. Kesley doesn't do that itself, because the disk does it better. Choose one:

- **A rented server:** many companies encrypt their disks. Look in their documentation for “encryption at rest”. If it isn't there, take the next one.
- **Debian or Ubuntu on a machine of your own:** choose “encrypted LVM” when you install it (this is LUKS). It is the least work. On a machine that runs already it is much harder.
- **Proxmox with ZFS:** an encrypted dataset, and the disk of the container on that. These lines are from [Proxmox's own page](https://pve.proxmox.com/wiki/ZFS_on_Linux), with `rpool` as the name of the pool:
  ```bash
  zfs create -o encryption=on -o keyformat=passphrase rpool/encrypted
  pvesm add zfspool encrypted -pool rpool/encrypted
  ```
  Then move the container's disk there: click the container, **Resources**, **Root Disk**, **Volume Action**, **Move Storage**. Delete the old disk afterwards, or it still has everything. Proxmox calls this experimental, and says that copying such a dataset to another Proxmox (“replication”) has a known problem. Make a backup first.

**You pay for it at every start:** after a power cut somebody has to type the password before the bot runs again (on Proxmox: `zfs mount -l rpool/encrypted`). A key that lies on the same disk saves you that, and protects against nothing. **Lose the password, and everything is gone.** Keep it somewhere else.

**What it protects against:** a disk that is stolen, sold or thrown away. **What not:** somebody who gets into the running machine, or into your Discord account. To the running system the disk is open. Nor against you: who runs the bot can read everything. Your privacy page has to be honest about that.

The copies need it as much as the original.

## What one server can use
Servers share your machine, your keys and the bot's name. So that one can't take it all, there are limits. An ordinary server never notices them.

| What | Limit |
|---|---|
| Translation, with DeepL | 5,000 characters a month per server; you choose another number or none under **Owner panel → Settings**. Also 10,000 a day per server and 3,000 a day per person |
| A second opinion on AI texts, with Sapling | 15,000 characters a day and 40,000 a month per server |
| Weather, dictionary, animal pictures, space | 300 questions in ten minutes and 2,000 a day per server |
| Making pictures | 4 at a time per server, 9 for all together. The servers take turns |
| Copying files of tickets | one at a time, the servers take turns |
| Everything that happens at a time: reminders, giveaways, roles that end, birthdays | each server has its own row, so a server with thousands of them doesn't hold up the others |
| Commands | a person who sends many in a few seconds has to wait |
| HTTP events | 500 a day per server |
| Open events, reminders | 250 per server, 25 per person |
| Automatic messages | at most one in ten minutes each |

The first three only count when the bot is in more than one server.

## Copies away from the machine
The bot makes a copy a day, next to the original. With other people's servers that isn't enough: a broken disk would take the settings, tickets and levels of everybody.

- `BACKUP_CHANNEL_ID` puts a packed copy in a Discord channel, but only up to about 9 MB packed. With many servers it soon is bigger, and then this stops working. The bot tells you.
- So copy the folder `data/backups` to another machine each night. That machine needs [encryption](#encryption) too. On Proxmox: **Datacenter → Backup**, to a disk that is not in the same machine.
- **Try it once:** put a copy back on a second machine that has no internet, or [with the bot stopped](looking-after-it.md#putting-a-copy-back). A copy you never tried is a hope.
- Don't keep copies longer than you need. Deleted data lives on in them; the privacy page says seven days.

## A server that misbehaves
**Owner panel → Servers**, and find it by its name or ID.

1. **Pause.** The bot stays, but answers every command with your reason, posts nothing by itself, and its settings can't be changed. Moderation, the log and tickets go on, so its members stay safe. Good to look at something in peace.
2. **Leave.** The bot leaves. With **Anyone** switched on they can add it again.
3. **Block.** The bot leaves, and can't be added there any more.
4. **Delete data** throws away everything of that server. The block stays.

A person: **Owner panel → Servers → Blocked users**. Is it about something against the law, or somebody in danger? Then report it to Discord too. Write down for yourself what you did and why. The owner panel keeps the last 500 actions.

## A leak, or a stolen token
Did the token stand in a picture, a log, or a public place? Then somebody else can be your bot. Don't wait until you see something strange.

1. **A new token:** in the portal, **Bot → Reset Token**. The old one stops at once. Put the new one in `.env` and restart.
2. **A new client secret** (**OAuth2 → Reset Secret**), and an empty `SESSION_SECRET` in `.env`. Restarting ends every login on the website.
3. **Look what happened:** the owner panel (servers, people, last actions), the log of the bot, and what the bot posted.
4. **Was somebody in your machine?** Then also change the other keys in `.env`, and install the machine again. Keep a copy of the logs.
5. **Tell it.** Discord wants to hear quickly when data of its users got out: that is in the Developer Terms. In the EU you tell the data protection authority within 72 hours, unless there is no risk for anybody, and tell the people themselves when the risk is high. Be honest about what you don't know yet.

## Running it at home
It works, and it is cheap. But be clear about this: **a name for your website that points to your home shows everybody the address of your internet connection.** With it somebody can see roughly where you live and who your provider is, and send so much traffic that your internet stops. Among friends that is no problem. With a bot for strangers, one angry person who was blocked is enough. You can put something in between, like a tunnel of Cloudflare or a small rented server that passes the website on. Then your own address isn't in the name any more. The company in between can read what goes through, and has to be on your privacy page. The bot itself needs no open door: only the website does.

## More than 2,500 servers
Discord then wants a bot to split itself (“sharding”). **Kesley can't do that**, and at that size it isn't let in any more at its next start. The message at 2,000 servers gives you time to close the switch.

For who wants to build it: the bot keeps much in memory and has one SQLite file with one program that writes. With all parts in one program (discord.js can do that with `shards: 'auto'`) most of it stays true, because everything still knows every server. With a program per part, these break: everything that counts servers or asks for one by its ID (`client.guilds.cache` on the owner panel, the website, `src/serverdata.js`, `src/growth.js`), the timers (each would do the work of all), what is only in memory (`perServer()` in `src/servermem.js`, the limits above, the flood limit), and DMs, which only come in at the first part.
