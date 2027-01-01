/**
 * The two quickstart guides on the website: /quickstart/members and /quickstart/admins.
 *
 * ┌──────────────────────────────────────────────────────────────────────────────────────┐ │ KEEP THIS UP TO DATE when
 * a command is renamed, removed or added for members/admins. │ │ a test fails when a guide mentions a command or
 * sub-command that doesn't exist.│
 * └──────────────────────────────────────────────────────────────────────────────────────┘
 *
 * Text is plain; `backticks` become code. Write commands as `/name` or `/name sub` so the test can check them.
 * module: the module a step needs. The page notes "your server may have this switched off" for modules that
 *         start switched off.
 */

const MEMBERS = {
  title: 'Quickstart for members',
  lede: 'You don’t need to set anything up. Type / in any channel and the bot’s commands show up. Here’s the short tour.',
  steps: [
    {
      title: 'Find your way around',
      text: 'Type `/help` to see every command that works in your server, or `/help command:` followed by a name for the details of one. Many servers also have an introduction channel where the bot explains what’s switched on. Simple commands also work typed, like `k!roll 2d20`, `k!rank`, `k!balance`, `k!time`, `k!remind 2h tea`, `k!poll Pizza tonight?`, `k!convert 5 km mi` or `k!how cool` (your server may use another prefix than `k!`; `/help` shows it). The casino games and anything with a menu or a pop-up stay slash commands; typed, the bot tells you which one to use.',
    },
    {
      title: 'Use the right-click menu',
      text: 'Right-click a member (on a phone: press and hold) and pick **Apps**: **Avatar** shows their avatar, with a button for their server avatar when they have one; **User info** shows their card; **Rank card** their level; **Pat-pat** makes a little GIF of their avatar being patted. Right-click a message → **Apps** for **Translate message**, **Use this image**, **Make it a quote**, **Remind me about this** (pick a time from the list, or type one like `2h` or `tomorrow 20:00`; you get a reminder with a link to the message) and **Report message to staff** (staff get the message, and only they see that it came from you; you can send 3 reports an hour). Which entries show depends on what your server switched on.',
    },
    {
      title: 'Set your preferences',
      text: '`/preferences` lets you opt in or out of romantic commands (like `/ship`), troll commands (like being locked into a funny voice) and `/snipe` (showing your deleted messages again). Its bot-voice option makes the bot answer you in a funny voice, if Troll & locks is on. Opting out of romance or trolls works both ways: you can’t use them on others either. Five more choices are there too: **Quotes** (out = nobody can turn your messages, or what a lock posted as you, into a quote picture), **Server-made meters** (out = others can’t use this server’s own `/how` meters on you), **Orientation meters** (out until you opt in; they only ever work on yourself), **Pings** (off = the bot still names you in level-ups, welcomes, giveaways and the like, but Discord doesn’t notify you; reminders and tickets still do) and the **[AFK] tag** (off = `/afk` leaves your nickname alone in this server; `/afk tag:` decides it for one time). **Message style** counts in every server: **New** (folded sections, “…” menus and the colour picker), **Simple** (the old flat layout and hex codes: pick it on an older or modded app) or **Ask me**; **Check my app now** tests your app. **Link fixer** counts in every server too: post a link to X, TikTok, Instagram, Reddit or Bluesky and the bot replies with one whose preview works, or posts your message again under your name with it (off until you pick one). Save your time zone with `/time set` and your birthday with `/birthday set`. Reminders (`/remind`, and **Remind me about this**) arrive in your DMs; pick **This channel** with the **place** option of `/remind`, or change your default with the Reminders button in `/preferences`. With closed DMs a reminder comes in the channel where you set it, so it is never lost.',
    },
    {
      title: 'Pick your roles',
      text: 'Look for a channel with role buttons or menus and pick what fits you. Some servers also let you use `/role get`.',
      module: 'buttonroles',
    },
    {
      title: 'Open your own voice channel',
      text: 'Join a voice lobby channel (like **➕ Create voice**) to get your own temporary voice room. Open the channel’s chat to rename it, set a member limit, lock or unlock it, let people in, remove someone, hand it over, or press **Claim** if the owner has been gone for a minute.',
      module: 'tempvoice',
    },
    {
      title: 'Find a squad',
      text: 'Post `/lfg` with your game mode and how many players you need. Others press Join, and the post counts the free slots for you. For server events, press a sign-up button (press it again to undo; a full option puts you on its waiting list) and the bot reminds you before it starts; press **⏰ Remind me** on the post to pick your own reminder (15 minutes, an hour or a day before, or at the start) (`/event list` shows what’s coming, with a Details page for each event). To remind others too, `/remind` with `share:True` posts your reminder with a 🔔 button: whoever presses it gets the same reminder. A **Time Finder** post asks who wants to join: click **✋ I’m in** (and save your time zone with `/time set`), then vote in its poll of the best times. Times in polls show in your own time zone. The server’s **calendar** on the website shows every event of the month; on **My events** (the link is in `/preferences`) you choose your event DMs and pings, switch on your own calendar feed and see the events you starred ⭐.',
      module: 'lfg',
    },
    {
      title: 'Get help or apply',
      text: 'Need staff? Press the button in the support channel to open a private ticket. Want to join the team? Use `/apply form` and answer the questions step by step; staff review every application.',
      module: 'tickets',
    },
    {
      title: 'Level up and earn coins',
      text: 'Chatting earns XP: see it with `/stats rank` and compare on `/stats leaderboard`, which also has boards for XP this week and this month, messages, reactions, voice time and more (pick one with `board`, or from the menu under the post: only you see the board you pick). Chat a little every day for a chatting streak: each day with 5 messages pays coins, and a week in a row pays a bonus (`/stats rank` shows your streak, `/stats rank top:Streak` the top 10). Collect coins with `/earn daily` and `/earn work`, check them with `/money balance` and spend them in `/item shop` or the casino (`/gamble blackjack`, `/gamble roulette`, `/gamble plinko`…). Go fishing with `/fish cast`, or challenge someone with `/game tictactoe`. Play a quick game for coins with `/game trivia`, `/game hangman`, `/game unscramble`, `/game speedtype`, `/game hidden-number`, `/game twenty-questions`, `/game emoji-guess` or `/game flag` (the first right answer wins; trivia and flag have a `difficulty`: Hard pays double), and send in your own trivia question with `/trivia suggest`: moderators check it first, and your name is shown with it unless you switch that off in `/preferences`.',
      module: 'economy',
    },
    {
      title: 'Have some fun',
      text: 'Edit pictures and avatars with `/image` (try `/image caption` with a font of your choice, `/image bubble`, `/image meme` or `/image effect`, where **Pat-pat** pats someone; `/image filter` and `/image distort` change the look, with Game Boy, neon, glitch, magik and more; `/image uncaption` cuts a meme caption off, `/image speed` changes the speed of a GIF, reverses or trims it, `/image resize` crops, `/image qr` makes or reads a QR code, every tool can give its result as a GIF, and **avatar** picks someone’s global or server avatar), or right-click a message with a picture → **Apps** → **Use this image**. Turn any message into a quote card: right-click it → **Apps** → **Make it a quote**, or reply to it and mention the bot with “quote this”; the button under the card changes the look of that card (layout, colours, font), and **Save as my default** keeps it for your next quotes, in every server. Words you didn’t type yourself (a lock’s voice, Evil twin, a bot) get a small line under the name that says so. Rewrite text in one of 66 voices with `/text` (type to search, or leave the style empty to pick from a list by genre), or ask `/wyr` for a would-you-rather. `/how` measures your IQ or how cool, lucky or sleepy you are today (the same all day, new tomorrow), and `/random number`, `/random user` and `/random color` pick a number, a member or a colour. `/time ago`, `/time days` and `/time day` tell you how long ago a date was, how many days until it and which weekday it is, `/time when` what a time is in another time zone, `/time month` and `/time year` how long until a month or a year starts, and `/time date` gives a time everyone sees in their own time zone. `/convert unit` turns kilometres into miles, °C into °F or GB into MB, and `/convert currency` converts money with the European Central Bank’s daily rates. There are hidden achievements too: `/stats achievements` shows the ones you found.',
    },
    {
      title: 'Prank a friend (nicely)',
      text: 'If your server has the perk shop open, `/perk shop` shows what you can buy with coins: a short uwulock on a friend, a joke nickname or a fake ban, and the pranks the server sells (a fake timeout, kick or warning, an auto-reaction, a funny title or an echo). Everything ends by itself, and the target can press Stop after a while.',
      module: 'troll',
    },
    {
      // Questboard is a module every server can switch on
      title: 'Play a tabletop adventure',
      text: 'If your server has Questboard on, a host starts a campaign with `/quest start` and it gets its own post in the Questboard forum. Press **Join the party** (or use `/quest join`) to make a hero, `/quest act` (or the **Act** button) to say what your hero does each round, and `/quest sheet` to see your character (its **Change character** button changes the name, species or backstory later). Roll dice with `/quest roll` and `/quest check`. New to this kind of game? `/quest rules` explains it in a few lines.',
      module: 'questboard',
    },
    {
      // Dungeon Diver
      title: 'Dive into a dungeon on your own',
      text: '`/quest dive` is a solo run through ten rooms, private to you, and a good first taste of this kind of game. Pick a class (or dive with your Questboard character), and in every room pick one of the buttons: each is one roll of a 20-sided die, and the chance is shown before you press. After every room you choose: **Go deeper** for better loot and harder rooms, or **Leave** with what you carry. At 0 Hit Points you keep only a quarter of the coins. A random dive asks how hard it should be: **Easy** is a good first dive, **Hard** pays more and bites harder. Some rooms ask a riddle instead of a roll (**Hint** helps), and now and then something waits between two rooms. A few dives a day, one of them **today’s dungeon** (the same for everyone in the server); when they are used, an extra dive can be bought with coins where the server sells them; the **Bounties** button shows the day’s three tasks and the week’s one, which pay extra. The **?** on every card explains the rule in one line.',
      module: 'questboard',
    },
    {
      title: 'Make the website yours',
      text: 'On the website, the **Accessibility options and themes** button (top right; in the menu on a phone) picks a colour theme (20, plus 14 **Pride** themes in the colours of the pride flags, all free), light, dark, **AMOLED** (pure black) or Follow my device, and comfortable or compact spacing. Logged in, your choice follows you to every device. The accessibility options (bigger text, dyslexia font, high contrast) always come first. Your theme is also your theme in Discord: your rank card and new quote cards use it in every server; change it there with the menu in `/preferences` (the pride themes are behind “🌈 Pride themes…”). **Make your own** (up to 3, free) right in Discord: press **🎨 Make a theme** in `/preferences` (or in a quote card’s look menu or the rank card editor), type 5 colours and see one preview of your rank card, a quote card, the website and a bot message, with **Apply fix** when a colour is too faint, **🎯 Which colour does what** to pick which colour is used for buttons, headings and the side bar of the bot’s messages, then **Save** and **Use as my theme**. The website has the full builder under **Your themes** too. Lost? Press **Ctrl+K** (or the search button at the top on a phone) and type what you need: a page, a command, your themes or the accessibility options.',
    },
    {
      title: 'Your own page',
      text: 'Log in on the website and open **My page** (in the menu, on My servers, or Ctrl+K → “My page”). Pick a server at the top to see your level, XP and place in that server, your coins, your birthday, your reminders and the events you signed up for. Change your birthday there (the same rules as `/birthday set`), delete a reminder or choose where new ones arrive, and switch your private calendar feed for that server on or off, or give it a new address. Below that, once for every server: your time zone (the same as `/time set`), your look (light or dark, spacing, theme), the filters you saved on the website’s lists, and what the bot keeps about you. Only you can open your page. On a phone, the bar at the bottom of the screen has **My page**, your servers, **Search** and the **Menu**.',
    },
    {
      title: 'Your data',
      text: '`/privacy info` shows what the bot keeps about you, and `/privacy delete` removes it. The website has the full privacy page.',
    },
  ],
};

const ADMINS = {
  title: 'Quickstart for admins and moderators',
  lede: 'From an empty server to a bot that does what you want, in about fifteen minutes. Everything can be changed on this website or with /config in Discord, and changes apply right away.',
  steps: [
    {
      title: 'Add the bot',
      text: 'This is a private bot: the owner approves each server first, so ask before you invite it. Use the invite link the owner gives you. It does not need Administrator. After it joins, drag the bot’s role above every role it should hand out or moderate (Server Settings → Roles).',
      showPermissions: true,
    },
    {
      title: 'Open your server’s settings',
      text: 'Log in on this website with Discord, go to My servers and pick your server. You need the Manage Server permission. The server’s home starts with **Needs attention**: what to fix or finish (a missing permission, a deleted log channel or role, a module that is on but not set up, tickets and applications waiting more than a day), each with a button that opens the right page. **Hide** keeps an item off your own list for 7 days or until that problem changes; with nothing left it says **Everything looks good**, and Overview in the side menu shows the count. The box under it, **Find a module or setting**, finds single settings with their current value. **Ctrl+K** (or the search button at the top on a phone) jumps to any page, tab, setting, command or server. In Discord, `/config open` shows the same settings, and `/config search` finds one by name.',
    },
    {
      // Pickers, previews, the unsaved-changes bar
      title: 'Change a setting',
      text: 'Pick a channel or role from the list: it shows the channel’s kind and category and the role’s colour, and you can type to search. A greyed-out channel is one the bot can’t see; a warning sign means the bot can’t post there, or can’t give that role because its own role is lower. Next to an emoji box, the smiley button opens your server’s emoji and the common ones. Message settings (welcome, level-up, birthdays, auto messages, the verify panel, giveaways, ticket panels) show a **Preview** of the post as Discord will show it, with a note when something is too long or missing. As soon as you change something, a bar says **You have unsaved changes**: press **Save** (or Ctrl+S), or **Discard** to put everything back.',
    },
    {
      // The Change history with Revert, copy, reset, the checker
      title: 'Undo, copy, reset and check',
      text: '**Change history** (side menu) lists every changed setting with its old and new value, who changed it and from where (the website, Simple setup, an import, a Discord command). **Revert** puts one value back, **Revert all** a whole save; you see what will change first, and a setting someone changed again since is only put back when you press **Revert anyway**. Changes are kept for 90 days. On a module page, under **More**, **Copy from another server** takes that module’s settings from another server you manage (channels and roles are matched by name, never by ID, and you see every change first), and **Reset to recommended values** puts the settings Simple setup lists back to its values; your channel and role picks stay. **Why isn’t this working?** (side menu, and under **More** on every module page) checks one feature: is it switched on, is a channel or role missing, can the bot post there, is its role high enough. Each problem comes with a button to fix it.',
    },
    {
      // The access grid, view-only, Your access, the access log
      title: 'Give someone access to part of the dashboard',
      text: 'People with Manage Server always have the whole dashboard. For everyone else there is **Access control** in the side menu (Administrators and the server owner only): a grid with a row per role or member and a column per module. Each cell is **None**, **View** (they can look, also at the Change history and the checker for that module, but not save) or **Edit** (they can change it too). Example: give your moderators View on Moderation and Edit on Ticket management. Roles add up, the highest wins; a member’s own row beats their roles, so “None” there blocks one person. It gives website pages only, never a permission in Discord, and the moderator roles and the access grid itself stay out of reach. Under each row a sentence says what it gives; **Show what this gives** shows it before you save. Members find **Your access** in their menu. Changes of the grid and refused attempts are in the Change history (kind: Access), for Administrators and the owner.',
    },
    {
      title: 'Sort, filter, export and bulk actions',
      text: 'Two pages are lists you can work with: the **Moderation log** (side menu; every case the bot made and every staff note) and **Tickets** (Ticket Management). Click a column’s name to sort by it and again to turn the order round. The boxes above the list filter it: a search, the type or status, a member, a moderator, and a date such as “Last 7 days” or “Older than 2 days”. **Saved filters** keeps the filters you use often under a name of your own; only you see them, and a date like “older than 2 days” stays relative. **Columns** hides the columns you don’t need; that is kept with your account. **Export** downloads what you see (the same filters, order and columns, at most 50,000 rows) as a CSV file; pick “CSV for Excel (semicolon)” for Excel with Dutch or other European settings. Everyone who may open a list may export it. On Tickets, people with Edit on Ticket management can tick tickets and **Close** them, **Set priority** or **Delete closed** ones in one go, or **Close all that match** the filters (up to 500): the website first shows what will happen to how many tickets, and afterwards how it went. On a phone each row is a card and “Sort by” takes the place of the column names.',
    },
    {
      title: 'On a phone',
      text: 'On a phone (and a small tablet) the dashboard has a bar at the bottom of the screen: **Home** (the server’s Overview, or your first page when you have access to part of the dashboard), **Attention** with the number of things that need attention, **Search** (the same as Ctrl+K) and **Menu** (every page and module). It only shows what you may open. With the accessibility option “Menu on the left” the Menu button comes first. Your own things (rank, birthday, reminders, sign-ups, look) are on **My page**.',
    },
    {
      title: 'Follow the setup guide',
      text: 'Administrators see a **Setup guide** in the server’s side menu, with a number that says how many steps are left. It lists seven must-do steps: the bot’s permissions and role position, moderator roles, a log channel, AutoMod and link guards, look and feel, the staff channel for message reports, and the bot’s introduction. The bot checks most of them itself and shows each one as done or missing, with a button that opens the right settings page; two steps it can’t check have a **Mark as done** button. The first time an administrator opens a new server’s dashboard the list shows once as a pop-up. After that it stays in the menu, and a banner on the overview counts the steps that are left until all are done. Its second tab, **Nice to know**, lists the extra features and whether each one is switched on. Only people with the Administrator permission in Discord (and the server owner) see the guide: Manage Server opens the rest of the dashboard, but not this.',
    },
    {
      title: 'Switch on what you need',
      text: 'Every feature is a module with its own page. A few are on from the start; the rest wait until you switch them on, so nothing surprises your members. Start with safety, then add community and fun. The quickest way is **Simple setup** in the side menu (or the Simple setup button on a module’s page while it is off): it shows the recommended settings, lets you change them, and switches the module on only when you press **Confirm**. It can also make a channel the module needs. Moving from Arcane or another level bot? **Leveling → Import levels** brings the levels over (paste its leaderboard, upload or paste a CSV file, read its level-up messages).',
      showDefaults: true,
    },
    {
      title: 'Pick the leaderboards', // the leaderboard boards and the staff's Member stats
      text: '`/stats leaderboard` shows a picture of the top 10 with a menu to switch boards: levels, XP this week and this month, messages, reactions, voice time, coins, invites, streak, swears, fish, game wins and counting. Choose which ones under Leveling → Highlights & leaderboard → **Leaderboard boards** (a board also needs its module), and switch on **Hide members who left** to leave them out; the website’s leaderboard page shows the same boards. Messages, reactions and voice time are counted for everyone (numbers only). Staff see a member’s counts, cases and tickets privately with **📊 Member stats (staff)** under `/info user`.',
      module: 'leveling',
    },
    {
      title: 'Choose who gets pinged', // the quiet-mention switches
      text: 'The level-up message, the welcome message, the birthday post, giveaway winners, custom command replies, troll perks and `/earn rob` ping the member they mention. Each of these modules has a **Notify** switch, on at first: switch it off and the message still shows the member as @name, but Discord doesn’t notify them. Members can also switch pings off for themselves in `/preferences` (in these places and typed commands); your switch wins when it is off. Reminders, events, tickets and moderation notices always ping.',
      module: 'leveling',
    },
    {
      title: 'Set up moderation',
      text: 'Under Moderation, pick your moderator roles and how mutes work (Discord timeout or a muted role). Under **Message reports**, pick a channel only staff can see: members can then right-click a message → **Apps** → **Report message to staff**, and the report lands there with the author, a link, the text and a list of the attachments (reporting stays off until a channel is picked; 3 reports an hour per member; text with a blocked word or link is left out of the report). Under Action Log, pick a log channel so staff can see edits, deletions, joins and every mod action. Then switch on Auto Moderation and Autoban & Anti-raid and choose what they catch. At the bottom of Auto Moderation, members with Manage Server can see and change **Words the bot never repeats**: the slurs the bot refuses to post for anyone in your server (folded shut, every change logged; it doesn’t remove messages).',
      module: 'moderation',
    },
    {
      title: 'Learn the moderator commands',
      text: '`/warn`, `/mute`, `/kick` and `/ban` each create a numbered case; `/case show` and `/case user` look them up, and `/note add` keeps staff-only notes. `/channel purge` cleans up messages, `/channel lock` and `/channel lockdown` close channels during trouble (the moderator roles keep talking, and everything is put back afterwards; on a server with many channels the lockdown works in the background and posts its progress in the alert channel). For someone who must stay out, admins (the Administrator permission, or the server owner) have `/forceban add`: if anyone unbans that member, the bot bans them again, until an admin uses `/forceban remove`. Every command explains itself when you type it.',
      module: 'moderation',
    },
    {
      title: 'Tune the commands',
      text: 'The Commands page lets you switch any command off, give it a cooldown, make its replies private, or limit it to certain roles and channels. Give `/image` a cooldown: picture editing is the heaviest thing the bot does. Simple commands also work typed after a prefix, like `k!roll` or `k!lock`, with the same rules and cooldowns; change the prefix with `/prefix set` or under Bot status & privacy (a command set to private replies only works as a slash command). The right-click commands (a member or a message → **Apps**) have their own rows on the Commands page, and each also follows the rules of its slash command: switch `/remind` off and **Remind me about this** is off too, and they share one cooldown. That goes for **Avatar**, **User info**, **Rank card**, **Pat-pat** (the rules of `/image`) and **Remind me about this**.',
    },
    {
      // The starter pages
      title: 'Start from suggestions',
      text: 'An empty list is the slowest part of setting up, so five places on the website have an **Add suggested …** button. The **Economy store**: boosters, Troll shields, things to collect and two role items, priced against the default earnings. **Leveling** → Level rewards: coins and rank card backgrounds at nine levels. **Custom Commands**: commands and autoresponder rules that point at your rules, roles and help channels (you pick them once on the page). **Reaction Roles**: Pronouns, Region and Pings menus; the bot uses a role of yours with the same name and makes the others, only when you press the button. **Ticket Panels**: Support, Report a member, Appeal a decision, Partnership and Staff application. You see every suggestion first and tick what you want. Nothing is added until you press the button, nothing is added twice, and everything you add is yours to change or delete afterwards.',
    },
    {
      title: 'Build your panels',
      text: 'Ticket Panels, Reaction Roles and Application forms are built on the website with a live preview, then posted with one button. `/ticket panel` and `/apply panel` also post them from Discord. A closed ticket keeps its channel: the member (and anyone added with `/ticket add`) loses access and staff get **Reopen**, **Delete** and **Transcript** buttons; it is deleted after the panel’s time (24 hours at first, Advanced tab). In a ticket, staff can use `/ticket hold` (no auto-close), `/ticket staff-thread` (a private thread the member can’t see), `/ticket closerequest` (closes by itself when nobody answers) and `/ticket transcript` (the transcript privately; with a number, of an older ticket); `/ticket status` tells members your team is busy or handles urgent issues only. Pick a **file archive channel** under Tickets (or let the website make one) so transcripts keep their pictures; transcripts can be searched, shared with a link that runs out, and read by the roles a panel names (they find them with `/ticket transcript` or the **📜 Transcripts** button in `/preferences`). When a member asks `/privacy delete`, their ticket data waits for your Confirm or Deny under Ticket Management → Privacy requests. Pick a **status board channel** (a staff channel) and the bot keeps one message there up to date: unclaimed tickets, who claimed which, on hold, today’s totals. Per panel (Advanced) staff can be **reminded** after some hours without a staff reply, and the channel topic shows when the ticket was made and who claimed it. Staff put a ticket on hold with the **⏸️ On hold** button on its first message; someone with Manage Server takes over a claimed ticket with Claim, other staff ask the claimer to hand it over. `/ticket stats member:` lists a member’s tickets. Coming from Ticket Tool? Reply to one of its log posts and mention the bot: that ticket is imported (transcript included), and a button imports the rest of the channel. Still using Tickety next to these tickets? Under Tickets, switch on **Follow Tickety’s tickets** and pick Tickety’s log channel: its tickets show on the status board and in Ticket Management (read-only), their transcripts are kept, and a new one can be named from its form; tick the categories it should leave alone (admin tickets); the bot never posts or closes anything in Tickety’s channels. A panel’s pop-up can ask for a **topic** and whether it is **about an earlier ticket**, and its questions can be dropdowns or numbers (Forms tab); `/ticket related number:` links another ticket (the same number again unlinks it). `{answer1}` and `{ticket.topic}` work in every ticket text. **Duplicate** copies a panel switched off; Tickets → All panels sets the next ticket number. A panel’s **observer roles** read its tickets but can’t write. Switch a FAQ panel to **Show on the public FAQ page** for a page anyone can read on the website (**/faq/** and your short name); a panel can **suggest FAQ answers** after its pop-up, before the ticket opens, and `/ticket faq entry:` posts an answer in a ticket. In the form builder a form can open an **interview ticket** when a reviewer presses Interview, and can have a **time limit**; applicants check their answers at the end and **✏️ Edit** any of them.',
      module: 'tickets',
    },
    {
      title: 'Check applications for AI writing',
      text: 'With **AI check** switched on (Safety), staff can run `/aicheck` with a message link to see whether an answer looks AI-written. Only they see the result. When it’s unsure, a second check by Sapling is offered, and the bot posts a note under the message before sending it. Treat it as a hint, never as proof.',
      module: 'aicheck',
    },
    {
      title: 'Keep the fun safe',
      text: 'Before you switch on Troll & locks, add your staff or VIP roles under protected roles. The server owner is not protected unless you switch on “Protect the server owner”. Members can always opt out with `/preferences`, and everything ends by itself. Moderators can lock someone into a funny voice with `/uwulock start` (voices stack; one of them is a secret voice), make the bot itself talk in a voice for up to 5 minutes with `/uwulock bot` (leave the voice empty or pick “Browse by genre” to choose from a list), give a joke nickname with `/nick set` (with `forever:True` it is real moderation instead: it stays until `/nick clear`, and opt-outs, shields and protected roles here do not stop it; `/ban`’s rules apply), send a fake punishment with `/fake ban` or `/fake warn`, or open the perk shop so members can buy pranks with coins (the six pranks of `/prank` are perks too: tick **For sale** for the ones you want).',
      module: 'troll',
    },
    {
      title: 'Ask a question every day',
      text: 'Fun → **Question of the day**: pick a channel and an hour, and the bot posts one question a day (222 of its own, plus yours). It can ping a role, make a thread for the answers and pay a few coins for a member’s first answer there. Pick a review channel and members can suggest questions with a button under the post; you approve or deny them.',
      module: 'fun',
    },
    {
      title: 'Let busy channels slow down by themselves',
      text: 'Moderation → **Auto slowmode**: pick up to 25 channels. When a chat gets very busy, the bot gives it a slowmode of 5, 10 or 15 seconds and takes it off again step by step once it is calm. A slowmode you set yourself (`/channel slowmode`) is never touched. The bot needs Manage Channels in those channels.',
      module: 'moderation',
    },
    {
      title: 'Make your own meters',
      text: '`/how` comes with IQ and twelve harmless meters. Under Fun → Meters → Edit this list you switch single built-in meters off and add your own, up to 25: type a word or two like “sweaty” and members can ask how sweaty someone is today. Change a meter in its box and delete it with its Delete box. Every meter goes through this server’s blocked words and link guards (Auto Moderation); words on the server’s list of words the bot never repeats (at the bottom of Auto Moderation) are always refused, and so are meters about a disability or someone’s orientation. Members who don’t want your meters used on them opt out with `/preferences`. The orientation meters that are built in stay off for each member until that member opts in, and only work on yourself.',
      module: 'fun',
    },
    {
      title: 'Add some community extras',
      text: 'Under Community: the **Swear jar** (off at first) counts swear words from its own word list (Words tab) into one jar; pick the channels where it may break, when it breaks (once a day at a random moment, as soon as it is full enough with **Break when the jar is this full**, or both), how many coins per swear, the most coins it holds, how long the coins wait for a Collect press and the reaction emoji (a server emoji works too). Members see the swear jar leaderboard with `/stats rank top:Swears` (it works with Leveling off too). **Spawns** (off at first) drop coins, store items and rare perk packs in the channels you pick; set how often, how much faster quiet channels get them, and the coin range and chances. Store items only drop when “Can drop from spawns” is ticked in Economy → Store. The **chatting streak** is on: change the messages per day, the daily coins, the bonus, a grace day and milestone roles under Leveling → Streak.',
      module: 'swearjar',
    },
    {
      title: 'Run events',
      text: 'Switch on **Events** and use `/event create`, or **Create event** on the website (Events → Manage events), which shows the post as it will look before it goes up: give it a length (`2h`) or the time it ends (`length:22:00`), and a cover picture if you like. Members sign up with the buttons and get a reminder and a “starts now” ping. Make your own buttons (like Tank / Air / Naval, each with a limit or a role) under **Sign-up presets** and pick one with `preset:`. **⚙️ Manage** on the post (host and event managers) closes sign-ups, edits, adds or removes members and cancels; **Manage events** on the website shows everyone per option and the waiting lists, and the post and the Discord event follow. Repeat an event with `repeat:` (every day, week, 2 weeks, month on the same date or weekday, or year; `repeat_every:3` for every 3 days or weeks) and stop it with `repeat_end:` (`4` more times, or a date like `20 dec`); `keep_signups:` keeps members signed up for the next one. Add notifications (up to 5, before, at or after the start, pinging the attendees or a role) with `/event notify`, ⚙️ Manage → Notifications or the website, and set the server’s defaults under **Notifications**. An `attendee_role:` is given to everyone with a spot and taken away when the event ends. Event managers (the Events role or Manage Events) open these website pages without an access rule. Polls get a ⚙️ Manage button too: edit, end, delete, and see who voted for what. Leave `when:` empty (or pick **📅 Pick a time…**) to choose the time with drop-downs. Not sure when? `/event find` lets members click **✋ I’m in**; when sign-ups close the bot picks the 3 best times for everyone’s time zone and posts a poll, and the winner becomes the event. Its **⚙️ Settings** button (for you and other event managers, while sign-ups are open) changes the title, when sign-ups close, the days and the length, closes sign-ups early or cancels it. A `/poll times:Time poll` asks about times; when it ends, **Make this an event** turns the winner into an event. Save a whole event as a **template** (Manage events → Save as template, or on Create event) and reuse it with `/event create template:`. `thread:True` starts a discussion thread on the post (members with a spot are added; archived a day after the end). Events stay in step with Discord’s own events both ways, and **Discord events without a post** can be imported on Manage events. The **calendar** (Events settings: members only or public) and calendar feeds put events in calendar apps.',
      module: 'events',
    },
    {
      title: 'Set up the quick games',
      text: 'Under Games → Quick games, switch each `/game` game on or off and set the coins its winner gets (trivia pays 10, the others 5), and the most coins one member can earn from them in a day (50). Trivia and flags have three levels: members pick one with `difficulty`, and you pick what they get when they don’t (Mixed at the start); Medium pays ×1.5 and Hard ×2, and each question’s and flag’s level is a menu in its list. The lists these games pick from (words, sentences, emoji puzzles, flags, trivia questions), and those of `/wyr`, `/random 8ball` and `/ship`, are on the **Lists** page of the website (or **Edit this list** on the Fun and Games pages): switch single built-in items off, add your own, or import a file. The fish of `/fish` and the rooms and bounty types of `/quest dive` are lists there too. Under Games → Trivia, pick the category `/game trivia` asks from, and pick a staff channel for `/trivia suggest`: every suggestion is posted there with Approve and Deny buttons (moderators only). The **Trivia queue** page lists waiting and approved questions, with a category choice when you approve and an edit button for your own questions. Only one game runs per channel, and a game that is running when the bot restarts is ended without paying.',
      module: 'games',
    },
    {
      // Questboard is a module every server can switch on
      title: 'Run a Questboard campaign',
      text: 'Make a forum channel in Discord (with no required tags), then switch on **Questboard** on the website (Simple setup does it in one step) and pick that forum. Members with Manage Server, or the role you pick under **Who may host**, start a campaign with `/quest start`; the host runs it with `/quest host` (narrate, ask for checks, run a fight, show a map, pause, end). The content level and the round timer you set are what a new campaign starts with. The **Questboard campaigns** page shows the running campaign and the ended ones.',
      module: 'questboard',
    },
    {
      // Dungeon Diver
      title: 'Set up Dungeon Diver',
      text: '**Dungeon Diver** (`/quest dive`, a solo run through ten rooms) is on as soon as the Questboard module is; it needs no forum and no host. On the Questboard page: how many dives a member may start per day (3), how many **extra dives** they may buy with coins after that and at what price (3, from 100 coins, each one double the one before; Economy on), whether there is a **today’s dungeon**, the **loot size** and what is kept when a hero goes down, the chance of a **perk pack** (Troll & locks with its perk shop open), and the **bounty board** with what a daily and the weekly bounty pay. The page says what a dive pays at your settings. Coins need the Economy module; without it members play for score. The **Deepest dive** board is one of the leaderboards (Leveling → Highlights & leaderboard), and the dive’s hidden achievements work when Achievements is on.',
      module: 'questboard',
    },
    {
      title: 'Give the server its own look',
      text: 'Server settings → **Bot personalizer** picks a theme for the bot’s messages and one for the public pages (event pages, the calendar, giveaways, the leaderboard); the **Pride** group has 14 themes in the colours of the pride flags. Server settings → **Themes** makes up to 10 of your own, free: pick 5 colours and see the website, the cards and a bot message change as you go. In Discord, **🎨 Make a theme** (in `/preferences`) does the same with **For: this server**. Your server’s themes also show up for events and presets, and for your members in the rank card and quote card menus in Discord. Status, moderation and log colours never change.',
    },
    {
      title: 'A public page for your server, and link previews',
      text: 'Server settings → **Public page** makes a page about your server that anyone with the link can open (off until you switch it on): your server’s name and icon, a short description, a **Join** button with an invite link of yours, and links to the pages you choose of the ones that are public: the leaderboard, the events calendar and the giveaways that are running (prize and end time only). It shows nothing about members. When someone pastes a link to the server page, the leaderboard, a public calendar, an event or a giveaway in Discord, Discord shows a preview picture in your server’s theme with what that page shows (the leaderboard’s top 3 by name and level, an event’s time and place, a giveaway’s prize and end). A members-only calendar or giveaway gets a plain preview without your server’s name. Discord keeps a preview for a while: a change shows in a newly pasted link after up to an hour.',
    },
    {
      title: 'The ? next to a setting',
      text: 'Many settings have a small **?** next to their name. Press it for one sentence about what the setting does, an example of what your members then see in Discord, and the value Simple setup recommends. Esc or a tap next to it closes it. The quick jump (Ctrl+K) also finds a setting by the words of that sentence.',
    },
    {
      title: 'Introduce the bot',
      text: 'Make a read-only channel and run `/botintro preview`, then `/botintro post`. The bot posts a friendly overview of everything that’s switched on. Run `/botintro refresh` whenever you change modules or after an update.',
    },
    {
      title: 'Keep an eye on it',
      text: 'Bot errors (in the sidebar) shows anything that went wrong in your server and usually how to fix it, often a missing permission. Change history shows who changed which setting, with the old and new value and a Revert button. What’s new (the version number at the bottom of every page, and in the side menu) lists every update, the newest one open. On a settings page every section folds: click its title, and your browser remembers what you closed; a section with an unsaved change or a mistake opens by itself. The menu button (☰) folds the side menu to a strip of icons on a computer and opens it as a drawer on a phone. `/status` shows how the bot is doing, with the memory and load of the server it runs on; the bot owner sees the details (CPU, swap, disk space, last restart) in the owner panel.',
    },
  ],
};

/** The bot role's permissions, with why it needs each one. Shown on the admin guide. */
const PERMISSIONS = [
  ['Manage Roles', '`/role create`, role menus, level rewards, verification, mutes'],
  ['Manage Channels', 'tickets, temporary voice channels, lock and lockdown'],
  ['Move Members and Connect', 'temporary voice channels'],
  ['Manage Messages', 'purge, auto-moderation, fun locks'],
  ['Kick, Ban and Timeout Members', 'moderation'],
  ['Manage Nicknames', 'joke nicknames'],
  ['Manage Threads, Create Private Threads, Send Messages in Threads', 'tickets and applications'],
  ['Manage Server', 'Discord AutoMod rules and invite tracking'],
  ['Manage Events', 'server events'],
  ['Manage Webhooks', 'fun locks and UwU-only channels'],
  ['Create Expressions and Manage Expressions', 'emojis and stickers with `/config emoji` and `/config sticker`'],
  ['View Audit Log', '“by whom” in the logs'],
  ['Create Invite', 'the honeypot rejoin link'],
  ['Change Nickname', 'the bot’s own name per server'],
  ['Embed Links and Attach Files', 'most replies, pictures, the introduction'],
];

/** Every `/command sub` mentioned in a guide, for the test. */
function mentionedCommands() {
  const out = [];
  for (const guide of [MEMBERS, ADMINS]) {
    for (const s of guide.steps) {
      for (const m of s.text.matchAll(/`\/([\w-]+)(?: ([a-z][\w-]*))?/g)) out.push({ name: m[1], sub: m[2] || null, where: `${guide.title} → ${s.title}` });
    }
  }
  return out;
}

module.exports = { MEMBERS, ADMINS, PERMISSIONS, mentionedCommands };
