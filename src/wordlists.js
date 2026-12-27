/**
 * Starter lists for Auto Moderation's "Blocked words" box: a click on the website adds a list, and the server can change
 * it afterwards. Ordinary swearing and insults, no slurs. Whole words only. The server's own slurs belong in the bot
 * owner's word file (src/slurs.js) and in the box under it.
 */
module.exports = {
  English: [
    'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bullshit', 'bitch', 'bastard', 'asshole', 'dickhead',
    'cunt', 'twat', 'wanker', 'prick', 'slut', 'whore', 'kys', 'kill yourself',
  ],
  Dutch: [
    'kanker', 'kankerlijer', 'kankerhoer', 'tering', 'teringlijer', 'tyfus', 'tyfuslijer', 'klootzak', 'kutwijf',
    'hoer', 'slet', 'debiel', 'kut', 'lul',
    'godverdomme', 'pleur op', 'rot op',
  ],
};
