/**
 * What the bot says about itself in /botintro: one entry per module, in plain words for members.
 *
 * ┌─────────────────────────────────────────────────────────────────────────────────────────────┐
 * │ KEEP THIS UP TO DATE. With every new module, command or notable feature:                    │
 * │   1. add or change its entry below (emoji, one friendly line, and the command names),       │
 * │ 2. run the tests (a test fails when a module or command is missing here), │
 * │   3. run /botintro refresh in the intro channel after installing the update.              │
 * └─────────────────────────────────────────────────────────────────────────────────────────────┘
 *
 * Entry: { emoji, line, cmds, title? }   (title only when the module's name is too technical for members)
 *   line  one or two sentences a member understands (no settings talk). Moderator-only things say so.
 *   cmds  top-level command names shown as chips. Chips are hidden for commands an admin switched off.
 *         A module whose commands are ALL switched off is left out of the intro.
 * SKIP: modules that are about running the bot, not about what members get.
 */
const ENTRIES = {
  // ---- Safety
  moderation: { emoji: '🛡️', line: 'Moderators keep the server in order: bans, kicks, timeouts, warnings with numbered cases, and tools to clean up and lock channels. For the worst cases admins have a ban that comes back if someone lifts it (/forceban). See something bad? Right-click the message → Apps → Report message to staff; only staff see who reported it. A chat that gets very busy can slow down by itself for a while.', cmds: [] },
  automod: { emoji: '🤖', line: 'Catches spam, scam and phishing links, invite links, blocked words, mass pings and similar trouble automatically. Staff can get every catch as a card with buttons in a drama channel.', cmds: [] },
  autoban: { emoji: '🚨', line: 'Handles brand-new accounts and raids (many joins at once) before they cause trouble.', cmds: [] },
  logging: { emoji: '📜', line: 'Staff can see what happened: edited and deleted messages (even after a restart), joins and leaves, server & safety events, role changes and more, with the ID of every member, channel and role, per-category channels and website Log Search. The “…” menu on a post copies IDs, shows member stats and history, and can warn, time out, kick or ban.', cmds: [] },
  verify: { emoji: '✅', line: 'New members verify first (a button, a code or a website check) before they get in.', cmds: ['verify'] },
  aicheck: { emoji: '🔎', line: 'Staff can check whether a message looks AI-written. Only they see the result, and if a message is sent to an outside checker, a note says so under it.', cmds: [] },
  honeypot: { emoji: '🍯', line: 'A trap channel for spam bots and hacked accounts. Don’t post in it!', cmds: [] },
  autodelete: { emoji: '🧹', line: 'Some channels clean themselves up after a while, so old posts don’t pile up.', cmds: [] },

  // ---- Members & roles
  welcome: { emoji: '👋', line: 'Welcomes new members (and says goodbye), and can hand out starter roles, also ones that go again after a while.', cmds: [] },
  buttonroles: { emoji: '🎭', line: 'Pick your own roles with buttons, reactions or a drop-down menu.', cmds: ['buttonroles'] },
  roletools: { emoji: '🏷️', line: 'Give yourself the roles you’re allowed to have, and take them off again. Staff can give a role for a while with /role give, and make, change or delete roles with /role create, edit and delete. Roles from role menus, the store and level rewards can end by themselves too. A staff list shows who is who.', cmds: ['role'] },
  stickyroles: { emoji: '📌', line: 'If you leave and come back, you get your roles back.', cmds: [] },
  invites: { emoji: '✉️', line: 'See who invited whom and who brought in the most members.', cmds: ['invites'] },

  // ---- Community
  tickets: { emoji: '🎫', line: 'Need help from staff? Open a private ticket with the button in the support channel.', cmds: ['ticket'] },
  applications: { emoji: '📝', line: 'Apply for a role (like moderator) step by step in a private thread. Staff review every application.', cmds: ['apply'] },
  birthdays: { emoji: '🎂', line: 'Save your birthday and get a shout-out and a birthday role on the day.', cmds: ['birthday'] },
  starboard: { emoji: '⭐', line: 'Great messages that collect enough ⭐ reactions are saved in the “best of” channel.', cmds: [] },
  tempvoice: { emoji: '🔊', title: 'Voice channels on demand', line: 'Join a lobby voice channel to get your own temporary voice room, with buttons in its chat to rename it, set a limit, lock it, let people in, remove someone, hand it over or claim it.', cmds: [] },
  lfg: { emoji: '🎮', line: 'Looking for a squad? Post a “looking for group” message with Join buttons and a live slot counter.', cmds: ['lfg'] },
  events: { emoji: '📅', line: 'Sign-ups with options (Tank / Air / Naval), limits, waiting lists, role locks, an attendee role, notifications. Events repeat (daily to yearly, until a date or N times); posts show when it ends, a cover, a Details page, ⏰ Remind me. /event find picks the best time; times in a pop-up. Templates, threads, a calendar and feeds, synced Discord events; create events on the website with a live preview.', cmds: ['event'] }, // templates, threads, calendar and feeds, Discord events two ways; Time Finder, time picker
  suggestions: { emoji: '💡', line: 'Post an idea for the server and let everyone vote. Staff answer every suggestion.', cmds: ['suggest'] },
  swearjar: { emoji: '🫙', line: 'Every swear word goes in the swear jar (the bot reacts 🫙, nobody is fined). Once a day the jar breaks in a busy channel: the first to press Collect keeps the coins. /stats rank top:Swears shows who swore most and who collected most.', cmds: [] },
  spawns: { emoji: '✨', line: 'Coins, shop items and now and then a perk pack appear in some channels, more often when the chat is quiet. Press Grab first to get it.', cmds: [] },

  // ---- Fun & engagement
  leveling: { emoji: '📈', line: 'Earn XP by chatting and talking in voice, level up, collect rewards (roles, coins, card backgrounds) and make your own rank card (/stats rank, or right-click a member → Apps → Rank card). /stats leaderboard: the top 10 by level, XP this week, messages, reactions, voice time and more, with a menu to switch. Chat daily for a streak with coins. From Arcane? Admins import levels on the website.', cmds: ['stats', 'xp'] }, // the leaderboard boards
  economy: { emoji: '💰', line: 'Your own coins: claim a daily bonus (/earn daily), work, play the casino (/gamble: slots, blackjack, roulette with friends, plinko, scratch cards and more; bet “all” to go all in, up to the max bet), buy things in the shop with /item (some items boost your XP or coins for a while, or shield you from pranks) and see who is richest (/money top).', cmds: ['money', 'earn', 'gamble', 'item'] },
  giveaways: { emoji: '🎉', line: 'Enter giveaways with a button and win prizes.', cmds: ['giveaway'] },
  fun: { emoji: '🎲', line: 'Cute animal pictures, dice, 8-ball, a random number, member or colour, dad jokes, roasts (/random), “would you rather”, a question of the day, funny text styles (/text) and a ship-o-meter. /how measures your IQ or how cool or lucky you are today: just for fun, the same all day, new tomorrow. Most simple ones also work typed after the prefix, like k!roll 2d20 (k! unless this server picked another one).', cmds: ['animal', 'random', 'how', 'wyr', 'text', 'ship'] },
  games: { emoji: '🕹️', line: 'Tic-tac-toe and Connect 4 (coin bets possible), hot potato, quick games with coin prizes (trivia, hangman, unscramble, speed typing, hidden number, twenty questions, emoji guess and flags: /game), a counting channel and a word chain with twists now and then (count backwards, fizz buzz, a banned letter, a sprint and more). Think of a good trivia question? Send it in with /trivia suggest.', cmds: ['game', 'trivia'] },
  fishing: { emoji: '🎣', line: 'Cast a line, catch anything from junk to legendary fish, and sell your catch for coins. Some fish only bite at night or early in the morning (in your own time zone, set with /time set).', cmds: ['fish'] },
  achievements: { emoji: '🏆', line: 'Hidden achievements are waiting to be found. Poke around and see what you unlock (/stats achievements shows the ones you found).', cmds: [] },
  troll: { emoji: '😈', line: 'Harmless jokes: buy a perk to make a friend talk in a funny voice or get a silly nickname. Pick a voice the bot uses with you (/preferences bot-voice), and staff can make the bot itself talk funny for a few minutes. You can opt out any time with /preferences. A nickname a moderator set to stay (/nick set forever) is moderation, not a joke: it stays until staff clear it.', cmds: ['perk'] },
  questboard: { emoji: '🗺️', line: 'Play a tabletop adventure together in a forum thread. Make a hero (Fighter, Rogue, Wizard, Cleric, Ranger or Bard), say what you do each round, roll the dice and fight monsters; a host tells the story. On your own? /quest dive is a solo run through ten rooms: one roll per choice, coins if you get out alive, new bounties every day. /quest rules explains how to play.', cmds: ['quest'] }, // Questboard is a module every server can switch on; Dungeon Diver

  // ---- Messages & tools
  image: { emoji: '🖼️', line: 'Captions in nine fonts, uncaption, bubbles, memes, flags, pat-pat, moving GIFs, magik, filters (Game Boy, neon, gradient map…), crop, emoji and more, any of it as a GIF. Also makes and reads QR codes. Use uploads, links or avatars (global or server). Right-click a message → Apps: Use this image, or Make it a quote (or reply “quote this” and mention me; opt out: /preferences). Right-click a member → Apps → Pat-pat.', cmds: ['image'] },
  lookups: { emoji: '🌤️', line: 'Look up the weather, the meaning of a word, or a space picture from NASA, Hubble and Webb. Convert units (km to miles, °C to °F, GB to MB) and currencies with /convert.', cmds: ['lookup', 'space', 'convert'] },
  utility: { emoji: '🧰', line: 'Polls (➕ add options, typed times shown in everyone’s own time, time polls, role limits), reminders (in your DMs, or the channel with place or /preferences; share one with 🔔), an AFK status (others leave you a message or get pinged when you’re back), avatars and member and server info. Right-click a member → Apps for Avatar and User info, or a message → Apps → Remind me about this.', cmds: ['help', 'poll', 'remind', 'afk', 'info'] }, // times in polls, time polls, role limits
  timezones: { emoji: '🕒', line: 'Turn “friday 20:00” into a time everyone sees in their own time zone (/time date). Ask how long ago something was (/time ago), how many days until a date (/time days), which weekday it is (/time day), what a time is in another time zone (/time when), and how long until a month or a year starts (/time month, /time year).', cmds: ['time'] },
  translate: { emoji: '🌍', line: 'Translate a message, or react to it with a flag to get a translation.', cmds: ['translate'] },
  snipe: { emoji: '🎯', line: 'Show a message someone just deleted with /snipe. Don’t want yours shown? Opt out with /preferences.', cmds: ['snipe'] },
  customcommands: { emoji: '⌨️', line: 'Server-specific shortcuts (!name or /tag) and keyword auto-replies set up by admins, which can also run pranks or staff moderation actions, post a message and give or take coins, only for a role or level or by luck if they want. Rules can also start by themselves when someone joins or levels up.', cmds: ['tag'] },
  announcements: { emoji: '📣', line: 'Staff post announcements, and some messages repeat on a schedule.', cmds: [] },
  sticky: { emoji: '📍', line: 'Some channels keep an important message at the bottom.', cmds: [] },

  // ---- Bot
  system: { emoji: '🔐', title: 'Privacy & preferences', line: 'Your data is yours: see what the bot knows about you and delete it. In /preferences you choose what others can do to you, your theme (rank card, quote cards, website; or make your own), your Message style (folded sections or the old flat look) and the link fixer (a preview that works for links to X, TikTok and more). /status shows uptime, version, and the memory and load of the server it runs on.', cmds: ['privacy', 'preferences', 'status'] },
};

/** Modules that are about running the bot, not about what members get. */
const SKIP = ['commands', 'permissions', 'config', 'intro'];

module.exports = { ENTRIES, SKIP };
