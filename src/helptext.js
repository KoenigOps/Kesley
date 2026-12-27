/**
 * The "?" help of the settings pages. Each entry is keyed by module and setting key and holds:
 *   text one plain sentence: what the setting does (also found by the quick jump and the settings search)
 *   example  what happens in Discord with it, as a member or moderator would see it
 * "Recommended: …" is added by the page from Simple setup's recommended values (src/simplesetup.js recommended()) when
 * there is one for the setting, so it never goes stale here.
 *
 * More entries can be added here without touching a template. A test fails when an entry names a setting key that
 * doesn't exist (so a rename can't leave dead help) and when an entry has no sentence or no example. They describe what
 * the code does, not only what the labels say.
 */
const ENTRIES = {
  // ---------------- Welcome & Goodbye ----------------
  'welcome.welcomeEnabled': {
    text: 'Posts a welcome message every time someone joins the server.',
    example: 'Ana joins: the bot posts “Welcome @Ana to Cozy Corner! You are member #413.” in your welcome channel.',
  },
  'welcome.channel': {
    text: 'The channel the welcome messages go to. Goodbye messages go here too, unless they have a channel of their own.',
    example: 'Pick #welcome: every new member is greeted in #welcome, nowhere else.',
  },
  'welcome.message': {
    text: 'The text of the welcome message. Placeholders like {user} and {memberCount} are filled in for each new member.',
    example: '“Hi {user}, read #rules first!” becomes “Hi @Ana, read #rules first!”.',
  },
  'welcome.style': {
    text: 'Embed puts the welcome in a coloured box (with the member’s picture if you want); text sends it as a normal message.',
    example: 'Embed: a box with a coloured edge, a title and Ana’s avatar. Text: one plain line that pings @Ana.',
  },
  'welcome.goodbyeEnabled': {
    text: 'Posts a message when someone leaves the server (or is kicked or banned).',
    example: 'Ana leaves: “**Ana** has left the server.” appears in the goodbye channel.',
  },
  'welcome.autoRoles': {
    text: 'Roles the bot gives every new member when they join. The bot’s own role must be above these roles.',
    example: 'With @Member here, everyone who joins gets @Member and can see the member channels at once.',
  },
  'welcome.autoRoleDelayMinutes': {
    text: 'Waits this many minutes before giving the join roles. Spam bots that leave right away never get them.',
    example: 'Set to 5: Ana joins at 20:00 and gets @Member at 20:05, if she is still there.',
  },

  // ---------------- Leveling ----------------
  'leveling.messageXp': {
    text: 'Members earn XP for chatting. They level up as their XP grows.',
    example: 'Ana sends a message in #general: she gets between the Min and Max XP, at most once per cooldown.',
  },
  'leveling.cooldownSeconds': {
    text: 'How long a member waits before their next message earns XP again. Stops spam from farming XP.',
    example: 'Set to 60: Ana sends 10 messages in one minute and gets XP for the first one only.',
  },
  'leveling.voiceEnabled': {
    text: 'Members earn XP while they talk in voice channels.',
    example: 'Ana and Ben talk in Squad 1 for an hour: both earn voice XP every cooldown, not when muted or alone with Anti AFK on.',
  },
  'leveling.levelUpMode': {
    text: 'Where the level-up message goes: a channel you pick, the channel where they chatted, a DM, or nowhere.',
    example: 'Where they chatted: Ana levels up in #general and “GG @Ana, you reached level 5!” appears in #general.',
  },
  'leveling.message': {
    text: 'The text of the level-up message. {user.mention} and {user.level} are filled in for the member.',
    example: '“GG {user.mention}, level {user.level}!” becomes “GG @Ana, level 5!”.',
  },
  'leveling.stackRewards': {
    text: 'On: members keep every reward role they reached. Off: only the role of their highest reward level.',
    example: 'Rewards at 5 (@Bronze) and 10 (@Silver): at level 10 Ana has both when on, only @Silver when off.',
  },
  'leveling.roleRewards': {
    text: 'Roles the bot gives when a member reaches a level.',
    example: 'Level 10 → @Regular: Ana reaches level 10 and gets @Regular, with “You earned the Regular role!” in her level-up message.',
  },
  'leveling.publicLeaderboard': {
    text: 'Shows the server’s top 100 on a web page that anyone with the link can open, with a tab for every leaderboard this server shows.',
    example: '/stats leaderboard in Discord gets a “View leaderboard” button that opens that page on the same board.',
  },
  // The leaderboard boards (Leveling → Highlights & leaderboard → Leaderboard boards)
  'leveling.lbXpGained': {
    text: 'Two boards of the XP members gained this week (since Sunday 00:00 UTC) and this month (since the 1st), like the weekly and monthly highlights.',
    example: '/stats leaderboard board:XP this week shows “+2,455 XP · +1 level” next to Ana, the most active member since Sunday.',
  },
  'leveling.lbMessages': {
    text: 'A board of the most messages sent. The bot counts every member’s messages from this version on (only how many, never what they said; bots never count).',
    example: 'Pick “Messages” in the menu under a leaderboard post: you see “Ana: 1,204 messages · Counting since 6 Dec 2026”, only for you.',
  },
  'leveling.lbReactions': {
    text: 'A board of the most reactions added. Taking a reaction away doesn’t lower the count, and adding the same one again within 10 minutes doesn’t count twice.',
    example: 'Ben adds 👍 under 40 messages today: his count goes up by 40. Removing and adding 👍 again on one message counts once.',
  },
  'leveling.lbVoice': {
    text: 'A board of the most time in voice channels, in hours and minutes. Time in the server’s AFK channel doesn’t count.',
    example: 'Rin was in #Squad voice for 3 hours this week: “Rin: 3 h 0 min” on the Voice time board.',
  },
  'leveling.lbCoins': {
    text: 'A board of the richest members (cash and bank together), with their balances, like /coins top. Needs the Economy module.',
    example: '“Ana: 12,500 coins” at the top of the Coins board.',
  },
  'leveling.lbInvites': {
    text: 'A board of the members whose invites brought people who are still here (fake accounts not counted), like /invite top. Needs Invite tracking.',
    example: 'Ben invited 6 people and 1 left: “Ben: 5 invites”.',
  },
  'leveling.lbStreak': {
    text: 'A board of the longest chatting streaks that are still going (the same as /stats rank top:Streak). Needs the chatting streak.',
    example: '“Ana: 12 days” leads the Streak board until she misses a day.',
  },
  'leveling.lbSwears': {
    text: 'A board of who swore the most, from the swear jar (the same list as /stats rank top:Swears). Needs the Swear jar module.',
    example: '“Ben: 34 swears” on the Swears board.',
  },
  'leveling.lbFish': {
    text: 'A board of the most fish caught with /fish. Needs the Fishing module.',
    example: '“Rin: 210 fish” on the Fish caught board.',
  },
  'leveling.lbGames': {
    text: 'A board of the most wins in all /game games together. Needs the Games module.',
    example: '“Ana: 17 wins” on the Game wins board.',
  },
  'leveling.lbCounting': {
    text: 'A board of the most correct numbers in the counting game. Needs the Games module.',
    example: '“Ben: 512 counts” on the Counting board.',
  },
  // Dungeon Diver's board
  'leveling.lbDive': {
    text: 'A board of each member’s best dive ever in Dungeon Diver (/quest dive): the deepest room reached, then the score. Needs the Questboard module with Dungeon Diver on.',
    example: '“Ana: room 8 · score 212” on the Deepest dive board.',
  },
  // One switch for every board (off by default)
  'leveling.lbHideLeft': {
    text: 'Members who left the server are left out of every board (/stats leaderboard, its menu, the website and the link preview) and the places close up. Off: they stay as “Former member”. Their numbers are kept: back in the server, they show again.',
    example: 'Ben left while 2nd on Levels: with this on, Rin moves up to 2nd instead of “Former member”.',
  },

  // ---------------- Moderation ----------------
  'moderation.dmOnAction': {
    text: 'The bot sends members a DM when they are banned, kicked, muted or warned, with the reason.',
    example: 'A moderator warns Ana: she gets a DM “You were warned in Cozy Corner: spamming in #general (warning #1)”.',
  },
  'moderation.requireReason': {
    text: 'Moderators must type a reason for every ban, kick, mute and warning.',
    example: '/ban @Ana without a reason is refused: “✏️ This server asks for a reason with every action.”',
  },
  'moderation.modRoles': {
    text: 'Members with these roles can use the moderation commands without Discord’s own permissions for them, and see the Member stats button under User info.',
    example: 'With @Mods here, someone with @Mods can /warn and /timeout members, and press 📊 Member stats (staff) on /info user to see a member’s activity counts, cases and tickets, privately.',
  },
  'moderation.protectedRoles': {
    text: 'Members with these roles can’t be muted, kicked or banned with the bot.',
    example: 'With @Staff protected, /kick @Ben (who has @Staff) is refused.',
  },
  'moderation.muteMode': {
    text: 'How /mute works: with Discord’s own timeout, or by giving the Muted role you pick below.',
    example: 'Discord timeout: Ana can’t talk or react until it ends, and Discord shows a clock next to her name.',
  },
  'moderation.maxWarns': {
    text: 'After this many warnings that still count, the bot takes the automatic action by itself.',
    example: 'Set to 3 with Timeout: Ana’s third warning times her out at once.',
  },
  'moderation.warnAction': {
    text: 'What the bot does when a member reaches the number of warnings: nothing, a timeout, a kick or a ban.',
    example: 'Kick: Ana gets her third warning and is kicked, with a case in the mod log.',
  },
  'moderation.appealsEnabled': {
    text: 'Banned members can ask to be unbanned on a page of this website. Their appeal goes to your staff channel.',
    example: 'Ana is banned: her ban DM holds a link to the appeal page, and her answers appear in #appeals with Accept and Deny.',
  },

  'moderation.slowOn': {
    text: 'When a chat gets very busy, the bot switches Discord’s slowmode on for a while, and takes it off again step by step once the chat is calm. It never touches a slowmode that staff set.',
    example: 'A match starts and #general gets 25 messages in 10 seconds: members can send one message every 5 seconds until it is quieter.',
  },
  'moderation.slowChannels': {
    text: 'Only these channels are watched. The bot needs Manage Channels in each of them.',
    example: 'With #general and #memes picked, a busy #bot-commands is left alone.',
  },
  'moderation.slowLevel': {
    text: 'How many messages within 10 seconds make a channel busy. Relaxed waits longer, Strict steps in sooner.',
    example: 'Normal: 10 messages in 10 seconds give a slowmode of 5 seconds, 20 give 10 seconds and 30 give 15 seconds.',
  },
  'moderation.slowTell': {
    text: 'Each change goes into the Action Log. The bot can also say it in the channel itself, in a short message it removes when the slowmode is over.',
    example: 'In the channel: “🐢 It’s busy here: one message per 5 seconds for now. This goes away by itself.”',
  },

  // ---------------- Auto Moderation ----------------
  'automod.scamLinks': {
    text: 'Removes known scam and phishing links, also from members with an exempt role.',
    example: 'Someone posts a fake “free Nitro” link: the message disappears and the timeout below is given.',
  },
  'automod.antiInvite': {
    text: 'Removes messages with an invite to another Discord server.',
    example: 'Ben posts discord.gg/abc: the message is removed, with “@Ben, your message was removed (Posting Discord invites).”',
  },
  'automod.antiSpam': {
    text: 'Times out members who send many messages very fast.',
    example: 'Ana sends 6 messages in 5 seconds: she is timed out for the minutes you set, with a case in the mod log.',
  },
  'automod.badWords': {
    text: 'Removes messages that contain one of these words.',
    example: 'With “badword” in the list, Ana’s message “that’s badword” is removed right away.',
  },
  'automod.warnOnViolation': {
    text: 'Also gives the member a warning for each message AutoMod removes. Warnings count toward the automatic action.',
    example: 'Ana posts an invite: it is removed and she gets warning 1 of 3.',
  },
  'automod.noticeMessage': {
    text: 'What the bot says in the channel after removing a message. Empty: it removes the message without a word.',
    example: '“{user}, please don’t ({reason}).” becomes “@Ana, please don’t (Blocked word).”',
  },
  'automod.exemptRoles': {
    text: 'Members with these roles are never checked by AutoMod, except for scam links.',
    example: 'With @Staff exempt, Ben (@Staff) can post invite links. Members with Manage Messages are always exempt.',
  },
  'automod.dramaChannel': {
    text: 'A staff channel where each member AutoMod catches gets one card with buttons to warn, time out, kick, ban, undo or dismiss. Pick a channel only staff can see: where everyone can read it, the removed texts are left off the cards.',
    example: 'Ben’s invite is removed: a card about Ben appears in #drama. Ana presses Time out, and the card says who handled it.',
  },
  'automod.dramaRole': {
    text: 'The role that gets a ping when a new card appears. A card that grows never pings again. The bot needs Mention Everyone for a role that can’t be mentioned.',
    example: 'With @Moderator: Ben’s first catch pings @Moderator, his next five only change the number on the card.',
  },
  // Not a setting of the form: the folded box at the bottom of the page (its own routes; see EXTRA_KEYS)
  'automod.neverRepeat': {
    text: 'Words the bot never repeats in this server: it refuses them in text it posts for a member (translations, the starboard and the word chain too) and holds them back in /snipe and message reports, and only Manage Server can change the list.',
    example: 'A word on the list in /text or a poll is refused, a quote card of a message with it isn’t made, and a locked member’s message with it stays as typed.',
  },

  // ---------------- Fun ----------------
  'fun.qotdOn': {
    text: 'The bot asks one question a day, so members have something to talk about. A question comes back only after all the others were asked.',
    example: 'Every day at 12:00 in #chat: “💬 Question of the day: Which smell instantly puts you in a good mood?”',
  },
  'fun.qotdChannel': {
    text: 'The channel where the question is posted each day. The bot needs View Channel, Send Messages and Embed Links there.',
    example: 'With #chat picked, the question comes in #chat and nowhere else.',
  },
  'fun.qotdHour': {
    text: 'The hour the question is posted, in the server’s time zone (set under Time zones). If the bot was off at that hour, it still comes up to 3 hours late.',
    example: '18 posts it at 18:00. The bot was off until 19:30: it comes at 19:30.',
  },
  'fun.qotdRole': {
    text: 'This role gets a ping with each question. Empty: nobody is pinged. The bot needs Mention Everyone for a role that can’t be mentioned.',
    example: 'With @Daily Question: only members who have that role get a notification.',
  },
  'fun.qotdThread': {
    text: 'Makes a thread under each question, so the answers don’t fill the channel. The thread closes itself after a day without messages.',
    example: 'Ana opens the thread under today’s question and types her answer there.',
  },
  'fun.qotdCoins': {
    text: 'Coins for each member’s first answer of at least 10 characters in the question’s thread, once per question. Needs the thread and the Economy module.',
    example: 'Set to 25: Ana’s answer gets a 🪙 reaction and she has 25 coins more. Her second answer to the same question gives nothing.',
  },
  'fun.qotdOnlyOwn': {
    text: 'Leaves out the bot’s own questions, so only questions this server added are asked.',
    example: 'With 30 questions of your own, the bot asks those 30 and then starts again.',
  },
  'fun.qotdReviewChannel': {
    text: 'Members can suggest questions with a button under the post. Each suggestion comes in this staff channel with Approve and Deny. Empty: no button.',
    example: 'Ben suggests a question, a moderator presses Approve, and it is one of your own questions from then on.',
  },

  // ---------------- Events ----------------
  'events.reminderMinutes': {
    text: 'Posts a reminder this many minutes before an event starts, pinging everyone who is attending.',
    example: 'Set to 30: “⏰ Squad battles starts in 30 minutes!” with the pings, in the event’s channel.',
  },
  'events.startMessage': {
    text: 'Posts “starts now” at the start time and pings everyone attending.',
    example: 'At 20:00: “▶️ Squad battles starts now!” with @Ana @Ben in the event’s channel.',
  },
  'events.closeBeforeMinutes': {
    text: 'New events stop taking sign-ups this many minutes before they start.',
    example: 'Set to 60: at 19:00 the buttons of the 20:00 event grey out and the post says “🔒 Sign-ups closed”.',
  },
  'events.waitlist': {
    text: 'When an event or option is full, people who click it wait in line and get a spot when someone drops out.',
    example: 'Going is full (10/10): Ana clicks it, waits as #1, and gets a DM with her spot when Ben clicks Can’t.',
  },
  'events.createDiscordEvent': {
    text: 'Also makes a Discord event in the server’s Events list for every event the bot posts.',
    example: '/event create Squad battles: the post appears in #events and Squad battles shows under Events at the top of the channel list.',
  },
  'events.calendarPublic': {
    text: 'Lets anyone with the link see the website’s events calendar. Off: only members of this server, after logging in. The same goes for the page of each event.',
    example: 'On: you can share the calendar’s link in another server and everyone sees the titles and times.',
  },

  // ---------------- Verification ----------------
  'verify.method': {
    text: 'How new members prove they are human: one click, typing a code the bot shows, or logging in on this website.',
    example: 'Button: Ana clicks Verify on the panel in #verify and gets the Verified role at once.',
  },
  'verify.verifiedRole': {
    text: 'The role members get after verifying. Give this role access to your channels.',
    example: 'Ana verifies and gets @Verified, so #general appears for her.',
  },
  'verify.unverifiedRole': {
    text: 'A role new members get on joining, taken away again when they verify. Optional.',
    example: 'Ana joins with @Unverified (she only sees #verify); after verifying it is taken away.',
  },
  'verify.kickAfterHours': {
    text: 'Removes members who haven’t verified within this many hours. 0 keeps them.',
    example: 'Set to 24: Ana joins and never verifies; a day later she is kicked with a DM saying why.',
  },
  'verify.welcomeAfterVerify': {
    text: 'Holds back the welcome message and the join roles until a member has verified.',
    example: 'Ana joins at 20:00 and verifies at 20:10: the welcome for her appears at 20:10.',
  },

  // ---------------- Logging ----------------
  'logging.retentionDays': {
    text: 'How many days saved log entries stay searchable on the website Log Search page (7 to 90 days; default 30, capped at 250,000 entries per server). Older entries are cleaned up daily in small pieces.',
    example: 'With 30 days, a message deleted on 1 March can be found on the Log search page until 31 March. The post in your log channel stays in Discord.',
  },
  'logging.channel': {
    text: 'The channel where the bot logs what happens: joins, leaves, deleted and edited messages, role changes and more.',
    example: 'Ana deletes a message: “Message deleted in #general” with its text appears in #logs.',
  },
  'logging.saveFiles': {
    text: 'Keeps a copy of pictures, GIFs and videos from deleted messages in the log, up to 10 MB each.',
    example: 'Ben posts a picture and deletes it: the log entry still shows the picture.',
  },
  'logging.plainNames': {
    text: 'Writes the names of channels and roles in the small grey line under each log post, beside the ID, so old posts stay readable after one is deleted. Members are always written by name.',
    example: '“Channel general (4444…)”: after the channel is deleted the log still says which it was. Off: just the ID.',
  },
  'logging.newAccountDays': {
    text: 'Marks a joining member’s account as new when it is younger than this many days.',
    example: 'Set to 7: an account made yesterday joins, and the join log says “⚠️ New account”.',
  },

  // ---------------- Giveaways ----------------
  'giveaways.publicPages': {
    text: 'Lets anyone with the link see a giveaway’s page on the website: the prize, the time, how many entries and who won. Off: only members of this server, after logging in.',
    example: 'On: you can share the page of a giveaway outside Discord.',
  },
  'giveaways.useButtons': {
    text: 'Members enter with a button that counts the entries. Off: they react with 🎉 instead.',
    example: 'On: Ana clicks Enter and the bot says “🎉 You entered the giveaway!” only to her.',
  },
  'giveaways.dailyEntries': {
    text: 'Lets members come back every day for one extra entry, with a Daily entry button.',
    example: 'Ana enters on Monday and clicks Daily entry on Tuesday and Wednesday: she has 3 entries.',
  },
  'giveaways.minAccountDays': {
    text: 'Only accounts at least this many days old can enter. Stops fresh alt accounts.',
    example: 'Set to 30: an account made last week clicks Enter and is told “Your account must be at least 30 day(s) old to enter.”',
  },
  'giveaways.bonusRoles': {
    text: 'Members with these roles get extra entries in every giveaway.',
    example: '@Booster with 3 entries: Ana has @Booster, so her one click counts as 3 (the highest bonus counts).',
  },

  // ---------------- Economy ----------------
  'economy.startingBalance': {
    text: 'The coins a member starts with in the bank, the first time they use the economy.',
    example: 'Set to 500: Ana’s first /balance shows 500 in the bank.',
  },
  'economy.coinsPerMessage': {
    text: 'Members get this much cash for chatting, at most once in the wait you set below. 0 is off.',
    example: 'Set to 5: Ana chats in #general and her cash goes up by 5.',
  },
  'economy.dailyAmount': {
    text: 'The coins a member gets from /daily, once a day.',
    example: 'Set to 100: Ana uses /daily and gets 100 coins, plus a streak bonus if you set one.',
  },
  'economy.robEnabled': {
    text: 'Lets members try to steal cash from each other with /earn rob. They can be caught and fined.',
    example: 'Ana uses /earn rob @Ben: she takes part of Ben’s cash, or pays a fine when caught.',
  },

  // ---------------- Starboard ----------------
  'starboard.threshold': {
    text: 'How many ⭐ a message needs before the bot copies it to the starboard channel.',
    example: 'Set to 3: Ana’s joke gets its third ⭐ and appears in #starboard with a link back.',
  },
  'starboard.selfStar': {
    text: 'Counts the author’s own ⭐ on their message. Off: only other people’s stars count.',
    example: 'Off: Ana stars her own message and it still counts 0.',
  },
  'starboard.removeBelow': {
    text: 'Takes a message off the starboard when its stars drop below the count again.',
    example: 'A post at 3 ⭐ loses one: it disappears from #starboard.',
  },

  // ---------------- Suggestions ----------------
  'suggestions.voteStyle': {
    text: 'How members vote on suggestions: with 👍 and 👎 reactions, or with buttons that show live counts.',
    example: 'Buttons: Ana clicks 👍 and the button reads “👍 12”; clicking again takes her vote back.',
  },
  'suggestions.createThread': {
    text: 'Starts a discussion thread under each new suggestion.',
    example: '/suggest “Movie nights” posts the suggestion with a thread “Movie nights” under it for comments.',
  },
  'suggestions.oneVote': {
    text: 'With reactions: a member can have 👍 or 👎, not both. The other one is taken away.',
    example: 'Ana reacts 👍, then 👎: her 👍 disappears.',
  },

  // ---------------- Birthdays ----------------
  'birthdays.role': {
    text: 'A role the bot gives on a member’s birthday and takes away the next day.',
    example: 'On Ana’s birthday she has @Birthday all day, so her name stands out in the member list.',
  },
  'birthdays.announceHour': {
    text: 'The hour the birthday message is posted, in the birthday time zone below.',
    example: 'Set to 9: “🎂 Happy birthday @Ana! Have an amazing day! 🎉” appears at 9:00.',
  },
  'birthdays.showAge': {
    text: 'Says how old a member turns, only when they added their year of birth.',
    example: 'On: the birthday post adds “@Ana turns 25”. Members who left out the year get no age.',
  },

  // ---------------- Tickets ----------------
  'tickets.logChannel': {
    text: 'Where the bot logs tickets: opened, closed, ratings and the transcripts. A panel can have its own log channel.',
    example: 'Ana opens a ticket: “🎫 Ticket #12 opened” appears in #ticket-logs; when it closes, its transcript follows.',
  },
  'tickets.keepTranscriptDays': {
    text: 'How long closed tickets’ transcripts stay on this website. After that they are deleted.',
    example: 'Set to 90: a ticket closed today can be read on the website until three months from now.',
  },
  // The two settings for all panels, and the panel editor's new settings (EXTRA_KEYS: they live in a panel, not in the
  // module's form)
  'tickets.maxOpenAll': {
    text: 'The most open tickets one member can have across all panels together. Closed tickets don’t count; a panel’s bypass roles skip it. 0 = no limit.',
    example: 'Set to 2: Ana has a Support and a Report ticket open; when she presses Appeal she is told she already has 2 open tickets, with links to them.',
  },
  'tickets.numberDigits': {
    text: 'How many digits ticket numbers have, with zeros in front: in channel names, the bot’s messages and on this website.',
    example: '4 digits: ticket 7 is #0007 and its channel support-0007. No zeros: #7 and support-7.',
  },
  // The file archive and privacy requests
  'tickets.fileArchiveChannel': {
    text: 'Files posted in tickets (by the member and staff) are copied here, one private thread per ticket, so transcripts keep their pictures after Discord’s links run out. Only the bot and admins should see this channel. Files over the server’s upload limit are skipped and the transcript says so. They stay until an admin presses “Delete this ticket’s files”.',
    example: 'Ana posts a screenshot in #support-0007: it appears in #ticket-files → “#0007 · ana”, and the transcript on this website shows it months later.',
  },
  'tickets.privacyChannel': {
    text: 'When a member uses /privacy delete and has ticket data here, staff are asked first: the request is posted in this channel with Confirm and Deny (empty: the default log channel). Confirm deletes their files and replaces their name with “A former member”; Deny needs a reason they are shown. Nobody answering for 30 days carries it out.',
    example: '“🔐 Privacy request: @ana asked the bot to delete their data. Tickets they opened (2): #0007, #0012” with ✅ Confirm and ✋ Deny.',
  },
  // The status board, the hold button, staff reminders, the channel topic
  'tickets.statusBoardChannel': {
    text: 'The bot keeps one message in this channel up to date: the tickets nobody has claimed yet (oldest first, how long they wait), who claimed which, the tickets on hold, today’s totals and each panel’s status. It follows every change within half a minute. Reminders for unclaimed tickets are posted here too. Pick a staff channel; members shouldn’t see it.',
    example: '“🔴 Unclaimed (2): #0012 #support-0012 · Support · waiting 3 h …  🙌 Claimed (4): @max (3): #0007, #0009, #0011 …  📅 Today: opened 6 · closed 4”.',
  },
  'tickets.holdButton': {
    text: 'A button on a ticket’s first message that staff press to put the ticket on hold and press again to take it off hold, the same as /ticket hold: auto-close, the close request’s clock and staff reminders wait. Members can’t press it. Its label swaps between the two states.',
    example: 'Max presses ⏸️ On hold while waiting for the developers: “⏸️ @max put this ticket on hold…”, and the button now says ▶️ Off hold.',
  },
  'tickets.remindHours': {
    text: 'When the member has waited this many hours for a staff reply, staff are reminded once (0 = off). A claimed ticket: the claimer is mentioned in the ticket. An unclaimed one: the panel’s support roles in the status board’s channel (or in the ticket without a board). A staff reply ends the wait; on hold and outside opening hours count no reminder.',
    example: '12 hours: Ana wrote at 09:00 and nobody answered, so at 21:00 the board channel gets “⏰ @Support: ticket #0012 (#support-0012) has been waiting 12 hours and nobody has claimed it yet.”',
  },
  'tickets.topicInfo': {
    text: 'The ticket channel’s topic shows when the ticket was made (in the panel’s time zone), who claimed it (or Unclaimed), On hold and the priority, then the text of /ticket topic. It changes with the ticket; a closed ticket shows when and by whom it was closed. Discord lets a topic change twice per 10 minutes, so a later change can wait a little.',
    example: '“Created at December 3, 2026 16:40 | Claimed by @max | Priority: High | Refund for order 51”.',
  },
  // The Topic field, the earlier-ticket picker, the question types of a panel's pop-up, and the next ticket number
  'tickets.topicField': {
    text: 'The first field of the pop-up asks what the ticket is about (required unless you switch that off, up to 100 characters). It becomes the ticket’s topic: in the 📝 Answers, the channel topic, the status board, Ticket Management’s Topic column and {ticket.topic} in names and texts. Staff can change it with /ticket topic. A pop-up holds 5 fields, the questions included.',
    example: 'Ana types “Can’t join the event”: the channel topic ends with it and the board shows “#0012 · waiting 5 min · Can’t join the event”.',
  },
  'tickets.relatedField': {
    text: 'Members who opened a ticket before get “Is this about an earlier ticket?” as the pop-up’s last field: a list of their own last 25 tickets. The pick shows in the ticket, on Ticket Management and on the transcript. Staff link more with /ticket related number: (the same number again unlinks it) or in a ticket’s details.',
    example: 'Ana picks “#0007 · Support · 03-12-2026 · closed”: her new ticket starts with “🔗 About an earlier ticket: #0007 …”.',
  },
  'tickets.questionTypes': {
    text: 'Single Line and Multi Line are typed. Dropdown: up to 25 choices, with the least and most picks (most 1 = pick one). Number: a lowest and highest value, whole numbers unless decimals are allowed; a wrong number is refused with a sentence that says what fits. Date, Time and Date and time: one typed field (“24 Dec 2026”, “20:30”, “fri 20:00”) that the bot reads in the member’s own time zone (/time set), else the server’s, and keeps as a real date or time; in the ticket a time shows in every reader’s own time. Time zone: a menu with the member’s saved zone first. Answers work as {answer1}–{answer5} in the panel’s texts.',
    example: 'A dropdown “Which mode?” with Ground, Air, Naval; a number “Your age” from 13 to 99; a date and time “When did it happen?”.',
  },
  'tickets.counterLink': {
    text: 'Sets the number the next ticket gets (Manage Server only). It can’t go below a number already used, so a number is never given twice. Handy when you come from another ticket bot.',
    example: 'Your old bot stopped at 341: set 342 and the next ticket is #0342.',
  },
  // Observer roles, FAQ suggestions and the public FAQ page; and two form builder settings of Applications (EXTRA_KEYS:
  // none of them is a field of a module's form)
  'tickets.observerRoles': {
    text: 'Members with one of these roles can read this panel’s new tickets and their history, but can’t write, send files or start threads there, and they aren’t staff (no Claim, Close or /ticket commands). They keep reading after a claim and after the ticket closes; a change of the list reaches the tickets that are still there. In threading mode they are added to the thread and can write, because a thread can’t be read-only for one role. To read transcripts on the website, use “Roles that may read this panel’s transcripts”.',
    example: 'Add @Trial mods: they follow the Support tickets as they happen and learn how staff answer, without being able to reply.',
  },
  'tickets.faqSuggest': {
    text: 'After the pop-up (the Topic field or a question), the member’s words are matched against this panel’s FAQ and up to 3 answers are shown privately before the ticket opens: “N solved it” closes it without a ticket, “Open my ticket anyway” opens it with the answers kept. No match: the ticket opens at once. A panel without a pop-up has nothing to match. “Solved” presses are counted on Analytics → Tickets.',
    example: 'Ana types the topic “Can’t join the event”; the FAQ entry “How do I join an event?” is shown; she presses ✅ 1 solved it and no ticket is opened.',
  },
  'tickets.faqPublic': {
    text: 'Shows this FAQ on the server’s public FAQ page, which anyone can read without logging in, with a search box and an address for each question. The page’s address is /faq/ and the Leveling short address (or the server’s ID), and the public server page lists it. The FAQ button’s answers and /ticket faq link to it. Off by default; the page exists only while at least one FAQ is on it.',
    example: 'Switch it on for “Game help”: /faq/cozy shows its questions, and a member’s FAQ button gets “Read the FAQ on the website”.',
  },
  'applications.interviewPanel': {
    text: 'When a reviewer presses Interview on this form’s application, the bot opens a ticket of this panel for the applicant: the interviewer and the reviewer roles are in it (not the panel’s support roles), it is claimed by the interviewer and shows the answers and a link to the forum post; the forum post and the applicant’s DM link the ticket. Interview again with someone else adds them and the claim moves to them. An anonymous form opens no ticket. Empty: no ticket, as before.',
    example: 'Pick the panel “Interviews”: Max presses Interview → Me on Ana’s application and #interviews-ana-0042 opens with Ana, Max and @Reviewers.',
  },
  'applications.timeLimit': {
    text: 'How long an applicant has from starting this form to sending it, in minutes (5 to 10,080, a week). The private thread shows the deadline in each question and warns 5 minutes before; when time runs out the application is closed like after 24 hours without activity (the thread is deleted, the applicant gets a DM and can start again). 0 = no limit. The 24-hour rule always counts too.',
    example: 'Set 30: Ana starts at 16:10 and sees “Send it before 16:40”; at 16:35 she is reminded; at 16:40 the thread closes.',
  },
  'tickets.transcriptRoles': {
    text: 'Members with one of these roles can read this panel’s transcripts on the website after logging in, and nothing else. Staff with Ticket management access read them as before.',
    example: 'Add @Appeals team: they log in, open Transcripts and read the Appeals panel’s closed tickets, but can’t see other panels or change anything.',
  },
  'tickets.memberTranscripts': {
    text: 'The member who opened a ticket can read its transcript on the website (My page → My tickets), as they saw it: messages written while the ticket was closed are left out.',
    example: 'Ana’s ticket closes; her DM says “Read the transcript on the website any time” and My page lists #0007.',
  },
  'tickets.shareLinks': {
    text: 'A link that lets someone without a login read this transcript (read-only, with its files) until it runs out: 1 hour, 24 hours, 7 days or 30 days. Revoke it any time. Each link is noted in the Change history.',
    example: 'Make a 7-day link for an appeal reviewer from another server; they open it and see the whole conversation, “Shared by @max, works until 13-12-2026”.',
  },
  'tickets.closedState': {
    text: 'A closed ticket keeps its channel: the member loses access, and so does anyone staff added with /ticket add (Reopen gives it back); staff get Reopen, Delete and Transcript buttons. It can move to a category of its own and is deleted after the time you pick (0 = only when staff press Delete).',
    example: 'Staff close #0007: it moves to “Closed tickets”, Ana can’t see it any more, and the channel goes 24 hours later unless someone presses Reopen.',
  },
  'tickets.deleteDelay': {
    text: 'How long after someone presses Delete on a closed ticket the channel is really deleted (3 to 300 seconds).',
    example: '5 seconds: “🗑️ @Max deleted this ticket. The channel goes in 5 seconds…” and then it is gone. The transcript stays on this website.',
  },
  'tickets.closeRequestHours': {
    text: 'When staff ask the member whether a ticket can be closed and nobody answers, the ticket closes by itself after this many hours (0 = never). Any message from the member cancels the request; staff can withdraw it; on hold stops the clock.',
    example: '24 hours: “Can we close this ticket? … This ticket closes in 23 hours unless you answer.” Ana doesn’t reply, so the next day it closes.',
  },
  'tickets.status': {
    text: 'Tells members how your team is doing for this panel. Reduced: tickets open as normal with a note that replies take longer. Urgent only: members confirm their issue is urgent first, and the ticket gets High priority. Staff can also switch it with /ticket status.',
    example: 'Urgent only: Ana presses Support and sees “🔴 We only handle urgent issues right now. Is yours urgent?” with a button; her ticket opens as 🔴-support-0008.',
  },
  'tickets.roleButtons': {
    text: 'Up to 5 buttons under the panel that give a role: press once to get it, again to lose it. Roles that can change the server are never given, and the bot’s role must be above the role.',
    example: 'A “🔔 Ticket news” button: Ana presses it and gets @Ticket news, privately told “You now have @Ticket news”.',
  },
  'tickets.linkButtons': {
    text: 'Up to 3 buttons under the panel that open a web page (only https links).',
    example: 'A “📖 Rules” button opens your rules page in the browser, without opening a ticket.',
  },
  'tickets.nameCustom': {
    text: 'Your own channel name for new tickets. Letters of any language, numbers and emoji stay; a channel name is lower case with dashes. Placeholders: {panel.name} {ticket.number} {ticket.creator.username} {ticket.creator.displayname} {ticket.date} {ticket.topic} {answer1}–{answer5} {server} (an answer gives 20 characters, the topic 30).',
    example: '{panel.name}-{ticket.creator.displayname}-{ticket.number} becomes support-ana-0007; {ticket.date} adds 06-12-2026; {answer1} the first form answer (20 characters).',
  },
  'tickets.closedTexts': {
    text: 'What the bot writes and shows when a ticket is closed, reopened or deleted, and the labels of the Reopen, Delete and Transcript buttons. An empty box means the standard text.',
    example: 'Change “🔒 Ticket closed by {staff}.” into “🔒 Done! Closed by {staff}.” and the closed note in Discord says that.',
  },
  'tickets.requestTexts': {
    text: 'The title, the line with the clock and the three buttons of a close request (Yes and No for the member, Withdraw for staff).',
    example: 'A title “All sorted?” and a Yes button “👍 All good, close it” show on the next close request.',
  },
  'tickets.refusals': {
    text: 'What a member is told when they can’t open a ticket: limit reached, cooldown, missing role, too many open tickets; and the team status notes.',
    example: 'Change the cooldown text to “⏳ Slow down! Try again {time}.” and Ana sees “⏳ Slow down! Try again in 10 minutes.”',
  },
  'tickets.otherTexts': {
    text: 'The private reply when a ticket is made, the text inside the dropdown of a panel, and the notes when staff put a ticket on hold or take it off hold.',
    example: '“Your ticket is ready: {channel}” becomes “All set, head over to {channel}!”; the dropdown can say “Pick a topic…”.',
  },

  // ---------------- more settings ----------------
  'leveling.importLink': {
    text: 'Moves your members’ levels from another level bot (Arcane and others): paste its leaderboard, optionally read its level-up messages, check what would change, then apply. Nobody goes down.',
    example: 'Ana is level 12 on Arcane and level 3 here: after the import she is level 12 here, with the role rewards of level 12 and no coins for it.',
  },
  'leveling.notifyMember': {
    text: 'Pings the member in their level-up message. Off: the message still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “GG @Ana, you reached level 5! 🎉” appears as before, but Ana gets no ping or notification for it.',
  },
  'welcome.notifyMember': {
    text: 'Pings the new member in the welcome message. Off: the welcome still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “Welcome @Ana to Cozy Corner!” appears in #welcome, but Ana’s Discord doesn’t light up with a ping.',
  },
  'birthdays.notifyMember': {
    text: 'Pings the members who have their birthday in the birthday post. Off: the post still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “🎂 Happy birthday @Ana!” is posted at the usual hour, without a notification for Ana.',
  },
  'giveaways.notifyMember': {
    text: 'Pings the winners in the winner post (and after a reroll). Off: the post still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “🎉 Congratulations @Ana! You won **Nitro**!” appears under the giveaway, without a ping for Ana.',
  },
  'customcommands.triggersLink': {
    text: 'Opens the Triggers & Actions page: up to 3 actions (pranks, moderation, a post, coins) on any custom command or autoresponder rule, with conditions, cooldowns and a dry run. Rules for members who join or level up are made there too.',
    example: '!jail @Ben times Ben out for 10 minutes and gives @Muted for 10 minutes (only when staff run it).',
  },
  // The Triggers & Actions page
  'customcommands.trgConditions': {
    text: 'What must be true for the member who sets the rule off: a role they have or lack, their level, how old their Discord account is, how long they are in the server, or luck (1 in …). All of them must be true. A condition that isn’t met uses up no cooldown; a missed chance does.',
    example: '“Level is at least 10” and “1 in 5” on !bonus: Ana (level 12) uses it and wins about one time in five. Ben (level 3) never gets it.',
  },
  'customcommands.trgUnmet': {
    text: 'What the command answers when a condition isn’t met: its normal reply without the actions, or a short note with the reason. A command without a reply of its own always gives the note.',
    example: 'Short note: Ben uses !bonus and reads “🔒 You need level 10 for this (you are level 3).”',
  },
  'customcommands.trgPost': {
    text: 'The bot posts this text, filled in for the member who set the rule off. It pings nobody unless you pick a role or tick “Notify the member” (a member who switched pings off in /preferences is never pinged), and never @everyone.',
    example: '“🎉 {user} reached level {level}!” in #general becomes “🎉 @Ana reached level 10!”.',
  },
  'customcommands.trgCoins': {
    text: 'Gives coins to the member who sets the rule off, or takes them as a price (commands only). Needs the Economy module. Coins are given at most the number of times a day you set (days in UTC); until then the whole rule waits.',
    example: '100 coins, once a day on !daily-bonus: Ana gets 100 coins. A second time she reads that it works again tomorrow.',
  },
  'tempvoice.tvform': {
    text: 'Pick a voice channel as the lobby. When a member joins it, the bot makes a temporary voice channel for them and moves them in. Use {user} and {count} in the name pattern, set an optional member limit (0 = unlimited) and choose how long an empty channel waits before being removed (0 to 300 seconds).',
    example: 'Lobby: 🔊 ➕ Create voice · Pattern: {user}’s channel · Limit: 6 · Remove after: 10 seconds',
  },
  'tempvoice.logOpen': {
    text: 'Temporary voice channels are left out of normal channel create and delete logs so your Action Log stays tidy. Switch this on if you want one short line when a member opens a voice channel.',
    example: '**Mila** opened a voice channel',
  },
  'customcommands.trgEvents': {
    text: 'A rule that starts by itself when a member joins or reaches a level. It can post a message, give a role (also for a while) and give coins, and has the same conditions as other rules.',
    example: 'A rule “Level 10 club” at level 10: Ana reaches level 10, gets @Regular and 500 coins, and #general reads “🎉 @Ana reached level 10!”.',
  },
  'customcommands.notifyMember': {
    text: 'Pings the members a custom command’s reply or an autoresponder reply mentions, for example with {user}. Off: they show as @name, without a notification. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: !hug answers “@Ana gets a big hug!”, and Ana isn’t pinged for it.',
  },
  'troll.notifyMember': {
    text: 'Pings the member a perk is used on (a voice lock or a joke nickname). Off: the message still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “🔒 @Bob used a perk: @Ana now talks in Pirate” is posted, without a ping for Ana.',
  },
  'economy.notifyMember': {
    text: 'Pings the member who was robbed with /earn rob. Off: the reply still shows them as @name, but Discord doesn’t notify them. A member who switched pings off for themselves in /preferences is never pinged here, also with this on.',
    example: 'Off: “💰 You robbed @Ana and got 120 coins!” appears, without a ping for Ana.',
  },
  'moderation.lockdownChannels': {
    text: 'The channels /channel lockdown locks. On a big server the lockdown answers at once and locks the channels one by one in the background; if channels stay locked after it should have ended, the server home warns you.',
    example: '“🔒 Locking 300 channels in the background: 61 of 300 done so far. The progress and the result are posted in #alerts.”',
  },
  'autoban.raidLockdown': {
    text: 'Locks the lockdown channels by itself when many members join at once. The raid action on the joining members never waits for the lock; the lock goes on in the background.',
    example: 'Twenty new accounts join in ten seconds: they are dealt with at once, and “🔒 Lockdown” follows in the alert channel when every channel is locked.',
  },
  // ---------------- the secret voice and the pride themes ----------------
  'troll.disabledVoices': {
    text: 'Voices nobody can use in this server, one short name per line (like zalgo or pirate). There is also a secret voice: type eviltwin to switch it off.',
    example: 'With “zalgo” here, /uwulock start and the voice menus no longer offer the cursed Zalgo voice. With “eviltwin”, the secret voice is gone from the list and stops answering.',
  },
  'system.serverSettings': {
    text: 'Access to this dashboard, HTTP events and the bot’s look in this server: its name, the theme of the public pages and the theme of its messages. The themes include a Pride group with the colours of 14 pride flags.',
    example: 'Bot personalizer → Theme of the bot’s messages → Trans: giveaways, polls and level-ups in this server get the trans flag’s colours.',
  },
  'events.dmReminders': {
    text: 'Also sends the event reminder as a DM to everyone who is going. A member who wants a reminder of their own presses ⏰ Remind me on the event post.',
    example: 'On: Ana is going, so she gets “⏰ Squad battles starts in 30 minutes!” in her DMs as well. Bob picks “1 hour before” under ⏰ Remind me and gets his own.',
  },
  // ---------------- the swear jar's settings and the /afk nickname switch (1) ----------------
  'swearjar.coinsPerSwear': {
    text: 'How many coins each counted swear adds to the jar. A change counts for swears from then on; what is already in the jar stays.',
    example: 'Set to 5: Ana types “oh shit” and the jar grows by 5 coins. She gets one 🫙 and nothing is taken from her.',
  },
  'swearjar.jarCap': {
    text: 'The most coins the jar can hold. Swears after that still get the 🫙 and still count on the leaderboard, but the jar stays at this number until it breaks.',
    example: 'Set to 100 with 1 coin per swear: the 101st swear of the day adds nothing, and the break pays 100 coins.',
  },
  'swearjar.dailyBreak': {
    text: 'Breaks the jar once a day at a random moment, in one of the picked channels where someone just wrote. Off: the jar only breaks when it is full enough (the setting below), or never when that is off too.',
    example: 'On: some time today “🫙 The swear jar broke! 37 coins rolled out” appears in #general with a Collect button.',
  },
  'swearjar.breakPercent': {
    text: 'Also breaks the jar as soon as it holds this share of its maximum, in a picked channel where someone just wrote. It can happen more than once a day. 0 switches this off.',
    example: 'Set to 80 with at most 100 coins: the swear that brings the jar to 80 coins breaks it right away, if a picked channel is active.',
  },
  // ---------------- following Tickety's tickets during the move ----------------
  'tickets.followTickety': {
    text: 'For a server that still uses Tickety next to these tickets: the bot follows Tickety’s tickets, shows them on the status board and in Ticket Management (marked Tickety, read-only) and keeps their messages as a transcript, because Tickety deletes the channel when a ticket closes. The bot never posts, closes or deletes anything in Tickety’s channels.',
    example: 'Ana opens an Unban Request in Tickety: it stands under 🔴 Unclaimed on the board as “Tickety”, moves to 🙌 Claimed when Max claims it in Tickety, and its transcript is in Ticket Management after Tickety closes it.',
  },
  'tickets.ticketyLogChannel': {
    text: 'The channel where Tickety posts its log messages. From those the bot learns who opened, claimed and closed each ticket, the close reason and Tickety’s own ticket ID. The bot only reads this channel.',
    example: 'Tickety posts “Ticket Closed · Reason: Ticket has reached conclusion successfully” in #ticket-logs: the followed ticket closes with that reason and Sa’Fi as the closer.',
  },
  'tickets.ticketySkipCategories': {
    text: 'Tickety tickets in these categories are not followed at all: they are not on the status board or in Ticket Management, no message or file of them is kept and they are never renamed. When you save, what the bot had already kept of such tickets is removed.',
    example: 'Pick “Admin tickets”: a ticket Tickety opens there never shows on the board, and the two admin tickets the bot was following are gone from Ticket Management, transcripts included.',
  },
  'tickets.ticketyNames': {
    text: 'Renames a new Tickety ticket once, right after it opens, from its form: one template per Tickety panel, with {answer1} to {answer5}, {panel}, {username}, {date} and {oldname}. An answer is cut at its first @ and at 20 characters; an empty answer the template uses, or a name with a blocked word, means no rename. Later renames by staff are never put back.',
    example: 'Panel “Unban Request” with {panel}-{answer1}: Ana answers “HelloKittyF2@live” to question 1 and unban-request-ana becomes unban-request-hellokittyf2.',
  },
  'utility.afkNickname': {
    text: 'Puts [AFK] in front of the nickname of a member who uses /afk, and takes it off when they are back. Off: /afk only sets the note that others see when they mention the member, for everyone. On: each member can still switch it off for themselves in /preferences (“[AFK] in my nickname”) or for one time with /afk tag:False.',
    example: 'On: Ana uses /afk and shows as “[AFK] Ana” until her next message. Off: her name stays “Ana”; mentioning her still answers “Ana is AFK: lunch”. On, and Ben switched his own off: “Ben” stays “Ben”.',
  },
  // ---------------- Questboard ----------------
  'questboard.forum': {
    text: 'The forum channel campaigns are played in: /quest start makes one post there per campaign, with the campaign card as its first message. The forum must not ask for a tag on every post.',
    example: 'Pick #adventures: /quest start title: The Crypt of Brindle opens a post “The Crypt of Brindle” in #adventures, where the party plays.',
  },
  'questboard.hostRole': {
    text: 'Members with this role may start a campaign with /quest start and run it as its host. People with Manage Server always may. Empty: only Manage Server.',
    example: 'Pick @Game Masters: Max (who has it) starts a campaign; Ana (who doesn’t) reads “Starting a campaign needs Manage Server or the role @Game Masters”.',
  },
  'questboard.content': {
    text: 'How dark a new campaign may get, unless its host picks another level with /quest start. PG-13 is the most there is: fights and real danger, no gore, no sexual content.',
    example: 'Family: the campaign card says “Family” and the story stays gentle: foes are driven off, nothing frightening, no blood.',
  },
  'questboard.timer': {
    text: 'How long a round waits for the players at most, unless the host sets another time: from 5 minutes (a live session) to 1,440 (a day, for play by post). A player who hasn’t acted by then follows the party and defends.',
    example: '60: round 3 opens at 20:00; at 21:00 it closes even if Ana hasn’t said what she does.',
  },
  'questboard.forumTag': {
    text: 'For a forum that asks for a tag on every post (“Require people to select tags when posting”): the name of the tag a campaign’s post gets. Empty, or a tag that no longer exists: the bot uses the forum’s first tag and says which one. A forum that asks for no tag gets this tag too when it is set and exists.',
    example: 'Campaign: /quest start posts “The Sunken Keep” with the tag Campaign.',
  },
  'questboard.diveOn': {
    text: 'Dungeon Diver: /quest dive opens a private solo run through ten rooms. Each room is one choice and one roll of a d20, with the odds shown first; after every room the member goes deeper or leaves with the loot. Off: /quest dive says it is switched off; campaigns go on as before.',
    example: 'On: Ana runs /quest dive, picks a Rogue, sneaks past two goblins and leaves after room 6 with 58 coins.',
  },
  'questboard.diveRuns': {
    text: 'How many dives a member may start per day (the day ends at 00:00 UTC), before any extra dives they buy. A dive that is not finished is kept and goes on with the next /quest dive; it counts for the day it was started on.',
    example: '3: Ana’s fourth /quest dive of the day shows the menu with the start buttons greyed out, “new ones at 00:00 UTC”, and “Dive again for 100 coins” where extra dives are sold.',
  },
  // Extra dives for coins
  'questboard.diveExtra': {
    text: 'How many more dives a member may buy with coins on a day, once the day’s own dives are used. The dive menu then shows “Dive again for N coins”. Needs Economy: with Economy off nothing can be bought. The coins are spent, nobody gets them. 0: no extra dives.',
    example: '3: after her three dives Ana can buy a fourth, a fifth and a sixth today.',
  },
  'questboard.diveExtraPrice': {
    text: 'What the first extra dive of a day costs. Every next one that day costs double the one before. The line “What a dive pays” says what a dive brings in on average, so you can see whether an extra dive earns its price back.',
    example: '100: the day’s extra dives cost 100, 200 and 400 coins.',
  },
  'questboard.diveDaily': {
    text: 'Today’s dungeon: one dive a day can be the day’s own dungeon, the same ten rooms in the same order for everyone in this server (the dice still differ). Its results are the menu’s “top 5 of today”. Off: every dive is a random one.',
    example: 'On: Ana and Ben both meet the Dart Corridor in room 2 today; tomorrow the dungeon is another one.',
  },
  'questboard.diveLoot': {
    text: 'How much loot the rooms give, as a percentage of the usual size. The line above the field says what a dive pays at the saved settings. Bounties are not changed by this.',
    example: '50: a chest that holds 20 coins at 100 holds 10.',
  },
  'questboard.diveKeep': {
    text: 'What a member keeps of the dive’s coins when their hero drops to 0 Hit Points. Perk packs and potions found in that dive are always lost then.',
    example: '25: Ana goes down in room 7 with 80 coins of loot and keeps 20.',
  },
  'questboard.divePerk': {
    text: 'The chance that a beaten boss drops a perk pack: one purchase’s uses of a random perk the perk shop sells, as a spawn gives. A beaten guardian (room 5) has 40% of this chance and a perfectly opened chest 20%. Needs Troll & locks with its perk shop open; otherwise a pack only counts for the score. 0 switches packs off.',
    example: '4: about one careful dive in eighty brings a pack home on Normal (Easy halves the chance of each win, Hard doubles it).',
  },
  'questboard.diveBounties': {
    text: 'The bounty board in the dive menu: three daily tasks and one weekly that a dive can complete, the same for everyone in this server. Progress counts in every dive; a finished bounty pays once.',
    example: 'On: today’s board says “Defeat 4 goblins (2/4)”; Ana’s next dive finishes it and pays 40 coins.',
  },
  'questboard.diveBountyDaily': {
    text: 'What a medium daily bounty pays. The day’s easy bounty pays 5/8 of it and the hard one 1.5 times. Paid into the Economy wallet; with Economy off a bounty only counts as done.',
    example: '40: the day’s three bounties pay 25, 40 and 60 coins.',
  },
  'questboard.diveBountyWeekly': {
    text: 'What a medium weekly bounty pays. An easy week pays 0.8 times this and a hard one 1.2 times.',
    example: '250: this week’s bounty, a hard one, pays 300 coins.',
  },
};

/** The help of one setting, or null. */
const helpOf = (moduleName, key) => ENTRIES[`${moduleName}.${key}`] || null;

/**
 * The help as a settings page shows it: the sentence, the example and "Recommended: …" when Simple setup recommends a
 * value for this setting (a switch, number or choice it shows), worked out for this server. `memo` keeps the recommended
 * values of a module for one page.
 */
function viewFor(guild, moduleName, key, memo = new Map()) {
  const h = helpOf(moduleName, key);
  if (!h) return null;
  let rec = null;
  try {
    const SS = require('./simplesetup');
    const r = SS.RECIPES[moduleName];
    const f = require('./schema').MODULES[moduleName]?.fields?.find((x) => x.key === key);
    if (guild && r && f && [...(r.show || []), ...(r.more || [])].includes(key) && ['boolean', 'number', 'select'].includes(f.type)) {
      if (!memo.has(moduleName)) memo.set(moduleName, SS.recommended(guild, moduleName));
      const v = memo.get(moduleName)[key];
      if (f.type === 'boolean') rec = v ? 'On' : 'Off';
      else if (f.type === 'number' && Number.isFinite(Number(v))) rec = String(v);
      else if (f.type === 'select' && v != null) rec = f.labels?.[v] || String(v).charAt(0).toUpperCase() + String(v).slice(1);
    }
  } catch { rec = null; }
  return { text: h.text, example: h.example, rec };
}
/** Does a module have help on any setting? (a page loads the popover code only then) */
const MODULES_WITH_HELP = new Set(Object.keys(ENTRIES).map((k) => k.split('.')[0]));

/** Entries that belong to a box of a module page, not to a setting of its form (no field has this key). */
const EXTRA_KEYS = new Set(['automod.neverRepeat',
  // Settings of a ticket panel (the panel editor), not of the Tickets module's form
  'tickets.closedState', 'tickets.deleteDelay', 'tickets.closeRequestHours', 'tickets.status', 'tickets.roleButtons', 'tickets.linkButtons',
  'tickets.nameCustom', 'tickets.closedTexts', 'tickets.requestTexts', 'tickets.refusals', 'tickets.otherTexts',
  // A ticket panel's transcript settings and the share links box of a transcript
  'tickets.transcriptRoles', 'tickets.memberTranscripts', 'tickets.shareLinks',
  // The panel editor's hold button, staff reminders and channel topic
  'tickets.holdButton', 'tickets.remindHours', 'tickets.topicInfo',
  // The panel editor's Topic field, earlier-ticket picker and question types
  'tickets.topicField', 'tickets.relatedField', 'tickets.questionTypes',
  // Observer roles and FAQ suggestions (a panel), the public FAQ page switch (a FAQ panel), and the form builder's
  // interview panel and time limit (a form)
  'tickets.observerRoles', 'tickets.faqSuggest', 'tickets.faqPublic', 'applications.interviewPanel', 'applications.timeLimit',
  // Temporary voice channels
  'tempvoice.tvform',
  // The Triggers & Actions page
  'customcommands.trgConditions', 'customcommands.trgUnmet', 'customcommands.trgPost', 'customcommands.trgCoins', 'customcommands.trgEvents']);

module.exports = { ENTRIES, helpOf, viewFor, MODULES_WITH_HELP, EXTRA_KEYS };
