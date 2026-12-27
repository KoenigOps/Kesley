/** The hidden achievements. No requires here: schema.js reads this list too. */
/** key: [emoji, name, how it was found, default coins, group?]. Order = order in /achievements. */
// Eight of Dungeon Diver's (/quest dive), group 'dive': they are part of a server's list, and so of Completionist, only
// while Dungeon Diver is switched on there (src/achievements.js active()).
const LIST = {
  hands_off: ['🙅', 'Hands off!', 'Pressed a button that wasn’t yours', 25],
  nice_try: ['🛡️', 'Nice try', 'Tried a moderator command without being a moderator', 0],
  untouchable: ['🧱', 'Untouchable', 'Tried to troll someone who can’t be targeted', 0],
  not_your_call: ['✋', 'Not your call', 'Pressed Stop on someone else’s perk', 0],
  self_love: ['💅', 'Self-love', 'Shipped yourself', 25],
  beep_boop: ['🤖', 'Beep boop', 'Tried to ship a bot', 0],
  self_own: ['🔨', 'Self-own', 'Fake-banned yourself', 25],
  indecisive: ['🔁', 'Indecisive', 'Opted out and back in three times', 0],
  big_catch: ['🐋', 'Big catch', 'Caught a legendary fish', 100],
  ruined_it: ['💥', 'Ruined it', 'Broke the counting at 100 or higher', 0],
  stalemate: ['🤝', 'Stalemate', 'Played a draw against the bot', 50],
  hot_hands: ['🥔', 'Hot hands', 'Was the last one standing in hot potato', 50],
  extra_crispy: ['🍟', 'Extra crispy', 'Deep-fried a picture at full strength', 25],
  chonky: ['🐘', 'Chonky', 'Gave the bot a picture that was too big', 0],
  hunter: ['🔍', 'Achievement hunter', 'Looked for achievements before finding any', 0],
  dive_kingslayer: ['👑', 'Kingslayer', 'Beat the boss of a dungeon', 100, 'dive'],
  dive_rock_bottom: ['🕳️', 'Rock bottom', 'Reached room 10 of a dungeon', 50, 'dive'],
  dive_by_a_thread: ['🩹', 'By a thread', 'Left a dungeon alive with 1 Hit Point', 50, 'dive'],
  dive_daily: ['📅', 'Dungeon of the day', 'Cleared today’s dungeon', 100, 'dive'],
  dive_natural: ['🎲', 'Natural', 'Rolled a natural 20 against a boss', 25, 'dive'],
  dive_too_greedy: ['💸', 'Too greedy', 'Went deeper with 100 coins of loot or more and lost it', 0, 'dive'],
  dive_no_blade: ['🕊️', 'No blade drawn', 'Reached room 10 without choosing Fight once', 50, 'dive'],
  dive_bounty_hunter: ['📜', 'Bounty hunter', 'Finished all three daily bounties in one day', 50, 'dive'],
  completionist: ['🏆', 'Completionist', 'Found every other achievement', 500],
};
module.exports = { LIST };
