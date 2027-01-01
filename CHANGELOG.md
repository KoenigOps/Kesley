# What's new

## 1.1.0 · Who is who · 1 Jan 2027

- **A staff list that keeps itself up to date** (Role tools → Staff list). One message shows who has which staff role and changes when a role does. It pings nobody. Admins can add usernames, a note or a heading by hand, also for somebody without a staff role.
- **New looks for `/image`:** the filters **Bloom** and **Posterize**, **Zoom blur**, **Radial blur** and **Spread** under `/image distort`, and **Hop** and **Ghost trail** under `/image effect`. Can't choose? **Surprise me** picks one for you.
- **More for GIFs:** `/image speed` can shuffle the frames and has **loops**, how many times a GIF plays. `/image convert` can give **all frames as a zip**, or only show a picture's info.
- **QR codes:** `/image qr` makes one of a text or link, or reads the one in a picture. Only you see what it says, with a warning when it is a known scam or a Discord login code.
- **`/random joke`, `/random roast` and `/random compliment`.** Nobody gets a notification. Did you opt out of troll commands with `/preferences`? Then nobody can roast you. Admins can switch single lines off or add their own on the Fun page.
- **Names without the long number.** Messages now say “@Ana (ana_123)”. Logs, cases and staff commands keep the ID; admins can switch it back on for everything.
- **The message you get when your ticket closes tells more:** who helped you, who closed it and why, with a button to the transcript.
- **For admins: pick names while you type on the website.** In a text box type `@`, `#`, `{` or `:` and a list opens. The line under the box says which role, member or channel a code is.
- **For admins: higher prices for rich members** in the store and the perk shop (Economy → Store, off until you switch it on). You always see your own price before you buy.
- **For admins: Discord's own signals in the Action Log,** when Discord marks a member for unusual activity. Off until you switch it on. A signal is a suspicion, not proof, and the bot does nothing with it.
- **`/perk buy` sells up to 100 at once.**
- **For whoever runs the bot:** with both a LibreTranslate server and a DeepL key, LibreTranslate is asked first. A button **Better translation** asks DeepL. A LibreTranslate that gets stuck on one word is no longer shown.

## 1.0.3 · Loose ends · 28 Dec 2026

Another security check found no way in, and some smaller things to close.

- **A settings file never brings a web address along.** Importing somebody's settings file could switch on HTTP events to the address in that file, with your server's key. The address is now only ever typed on the HTTP events page, and a downloaded settings file leaves it out.
- **No keys in error messages:** what is kept in the bot errors list, posted in an error channel or sent to the owner has its keys taken out, more kinds than before.
- **Error texts on the website** no longer show what went wrong inside the bot; the reason stands in the bot errors list. What Discord answers is still shown.
- **The website listens on its own machine only** when `DASHBOARD_HOST` is empty, whatever the address of the website is.
- **Smaller:** a ticket's transcript is never kept by the browser, an upload that takes longer than two minutes is cut off, and a failed theme preview can't stop the bot.

## 1.0.2 · Never stuck · 28 Dec 2026

- **A gigantic text can't hold the bot up.** Somebody who may change settings on this website could paste a text of thousands of spaces or digits into a server description or a duration, and everything of the bot stood still while it was read. Such runs are cut now, in every form.
- **Smaller:** the description of a Discord event is read quickly, whatever stands in it; a server with a percent sign in its name can't make an error in the log unreadable.

## 1.0.1 · Room for four · 28 Dec 2026

- **The home page on a laptop:** with "Add to your profile" switched on, the last button no longer slides under the example beside it.

## 1.0.0 · Hello, I'm Kesley · 26 Dec 2026

- **The first public version.** Moderation, tickets, applications, roles, events, levels, coins, games, picture tools and more, each switched on or off per server on the bot's own website or with `/config` in Discord.
- **Most features start switched off.** On for a new server: Moderation, Reaction Roles, Giveaways, Utility, Time & time zones, Fun, and Weather, words & space.
- **Your server's data is yours.** An administrator can delete everything the bot keeps of a server (Server settings → Delete data). When a server removes the bot, its data goes by itself after 30 days.
- **Ready for many servers.** One busy server no longer makes others wait, and what they share is shared fairly. There are real terms of use, next to the privacy page.
- **For whoever runs the bot:** servers you add yourself need no approval, a paused server really is quiet, and the bot tells you in time what Discord asks when it grows.
- **Also without a server.** The bot's owner can let people add its picture tools and small fun commands to their own Discord account, to use everywhere. Off until switched on.
- **A word file first.** The bot comes without a list of slurs. Until its owner adds one (`never-repeat.txt` in the data folder), everything that repeats what members type stays off, and the website says so.
