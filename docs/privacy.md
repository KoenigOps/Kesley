# Privacy: what Kesley keeps

Two things are here: what the bot keeps of people, and what you have to do when you run it for others. **This is not legal advice.** It was written by the people who made the bot, not by a lawyer. The rules differ per country; with a large bot, or when money is involved, ask somebody who knows them.

Everything is in one file on your machine, `data/bot.sqlite`, with copies of it in `data/backups`. Kesley has no tracking and no ads, and sends nothing to the people who made it.

## What it keeps
The page `/privacy` on your bot's website tells members this at length. This is the short version, for you.

| What | Of whom | How long |
|---|---|---|
| Levels, coins, items, games, achievements, birthday, time zone, choices in `/preferences` | who uses those | until they delete it |
| Counts of messages, reactions and voice time. Numbers, never what was written | everybody in the server | until they delete it |
| Reminders, AFK messages, votes, sign-ups, suggestions | who made them | reminders until they come, AFK messages 7 days, the rest until they delete it |
| Name as last seen, and the roles somebody had when they left | everybody the bot named; roles only with Sticky roles on | the name until they delete it, the roles 180 days |
| **Tickets**: all messages in them, with names and pictures | who wrote in one | 90 days after closing, or what the server chose. Copied files stay until an admin deletes them |
| **Applications** and appeals, with the answers | who sent one | stays |
| **Moderation**: warnings, bans, mutes, cases, staff notes, honeypot catches, who may not open tickets | who it is about | stays |
| **The Action Log**, when a server switches it on: deleted and edited messages, joins, roles, voice | everybody in the server | 30 days (7 to 90), and at most 250,000 entries a server |
| The last 100 messages of a channel, only with the Action Log on | who wrote them | 24 hours |
| Changes to settings on the website, and who made them | staff | 90 days |
| Who logged in on the website: name, picture, list of servers | who logs in | in memory, until they log out, 7 days pass, or the bot restarts |
| Copies of the whole database | everybody | the last 7 copies, one a day (`BACKUP_KEEP`); in a Discord channel (`BACKUP_CHANNEL_ID`) until you delete them |

**A server that removes the bot** leaves its data behind for 30 days, so nothing is lost when it comes back. Then everything of that server is deleted by itself. You choose the number of days on the owner page (**Servers → Servers that removed the bot**): 7 to 365, or never. It can go sooner:

- by you: **Owner panel → Servers → Delete data**, next to each server, also one the bot already left. It asks first and shows what goes;
- by the server: an administrator or its owner does it under **Server settings → Delete data** on the website, and types the name of the server to confirm.

What stays then: the bot's messages in Discord, the copies in `data/backups` until newer ones replaced them, what members chose for every server (time zone, message style), and that you blocked or paused that server. The file `bot.sqlite` doesn't get smaller; the room is used again.

## What goes to others
Only when somebody uses the part it belongs to. **Without a name or a Discord ID, except the first one:**

| To | What |
|---|---|
| **A web address an administrator filled in** (Bot status & privacy → Server settings → HTTP events, off at the start) | what happens in that server, **with the ID and username** of the member: tickets and applications with their answers, verification, joining and leaving, giveaways |
| DeepL, or your LibreTranslate server | the text somebody wants translated. DeepL's free plan may keep those texts, and doesn't allow personal data in them |
| Sapling | the message staff ask a second opinion about with `/aicheck`, if you gave a key |
| Open-Meteo, dictionaryapi.dev, NASA and other picture services | the place, the word, or nothing at all |
| FxEmbed | which post on X or Bluesky a picture is asked from |
| Cloudflare | the visitor of the verification page, if you gave Turnstile keys |
| Your own AI machine, if you connected one (**Owner panel → Questboard AI**: a model on a computer of yours that tells the story of Questboard, a tabletop game) | the game: characters and what they do |

And everything the bot posts is in Discord, under Discord's rules.

## How members delete it
- `/privacy info` in Discord shows somebody what the bot keeps of them. `/privacy delete` deletes it, in every server at once, after a question whether they are sure. Entries of the Action Log about them go too.
- **What others rely on stays, without their name:** events, polls, suggestions.
- **Tickets** become a request to the staff of that server. They say yes or no with a reason. After 30 days without an answer it is carried out by itself.
- **What stays with their name or ID:** moderation, applications, appeals, who hosted a giveaway, coins in a game that still runs, when a timed role ends until it does, their pick in a role menu while they have the role, and a row about them in a server's website access (with their ID; the name goes). Members have to ask the server for those, or you.
- The copies in `data/backups` still hold what was deleted, until seven newer ones were made.
- `/preferences` switches single things off: being quoted, `/snipe`, jokes, pings, and the outside services.

## If you run it for other people
As soon as there are others in your server, you are the one who keeps their data. In the EU that makes you responsible under the GDPR, together with the owners of the servers.

1. **Fill in `CONTACT`** in `.env`, with an address you really read. It is on the privacy page.
2. **Read your own `/privacy` page** once. Is it still true for how you run it? Its text is in `src/dashboard/views/privacy.ejs`. Look at the sentences on translation: they are about DeepL's free plan. Change them when you use LibreTranslate or a paid plan. If you changed the bot, change the page too.
3. **Give Discord the address of that page.** On https://discord.com/developers/applications, **General Information** has a field for the privacy policy and one for the terms (`/terms` on your website). Discord's [Developer Terms](https://support-dev.discord.com/hc/en-us/articles/8562894815383-Discord-Developer-Terms-of-Service) and [Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy) say what they ask of you. They count for you, because it is your application.
4. **Your website isn't public?** Then others can't open that page. Put the text below somewhere they can read it, like a channel.
5. **Tell members** when you switch on something that keeps what they write: the Action Log, tickets, HTTP events, or following the tickets of Tickety, another ticket bot.
6. **Keep your machine safe.** Updates on, `.env` readable by you alone, copies of the database not lying around.
7. **Answer when somebody asks** what you have of them, or wants it gone. In the EU you have a month.
8. **Is something leaked?** Make a new token and client secret at once, and restart the bot: that ends every login on the website. In the EU you may have to report it within 72 hours, and Discord wants to hear it too. [What to do after a leak](for-many-servers.md#a-leak-or-a-stolen-token) has the steps.
9. **Is the bot open to everybody,** or does it get big? Read [for-many-servers.md](for-many-servers.md).

## A text to start with
Change it to what is true for you.

> **Privacy.** [Name of the bot] is run by [who you are], for [which servers]. It keeps your Discord ID with what you do with the bot (levels, coins, reminders and so on), how many messages you sent but not what they said, tickets and applications you sent, and what moderators noted about you. [With the Action Log on: deleted and edited messages are kept for 30 days, for the moderators.] It is on [where: my own computer at home, a server at … in …], and nobody else gets it. Texts you translate go to [DeepL]. `/privacy info` shows what is kept of you, `/privacy delete` deletes it. Moderation notes and applications stay; ask [who] about those. Questions: [your contact]. Not happy with the answer? In the EU you can go to the data protection authority of your country.
