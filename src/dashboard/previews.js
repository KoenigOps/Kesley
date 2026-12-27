/**
 * What the live previews of settings pages need from the server, once per page: the bot's name and picture, the
 * server's name and size, who is looking (the sample member in the preview is you) and the colours the bot's own embeds
 * get here. The drawing itself happens in the browser (public/preview.js with public/dcmock.js, the code of the Create
 * event preview): the server does nothing while someone types.
 *
 * The colours are the live bot's own: COLORS of src/util.js, and for "the house colour" what src/embedtheme.js makes of
 * it in this server (the theme of the bot's messages, Server settings → Bot personalizer).
 */
const config = require('../config');
const { COLORS } = require('../util');

const hex = (n) => `#${Number(n).toString(16).padStart(6, '0')}`;

/** The kinds public/preview.js can draw, and where each one's real message is built (a test compares them). */
const KINDS = {
  welcome: 'modules/welcome.js build()', goodbye: 'modules/welcome.js build()', levelup: 'modules/leveling.js levelUpText()', birthday: 'modules/birthdays.js post()',
  automsg: 'modules/announcements.js post()', verify: 'modules/verify.js panel()', giveaway: 'modules/giveaways.js giveawayEmbed()', ticketpanel: 'modules/tickets.js panelMessage()',
  ticketwelcome: 'modules/tickets.js buildEmbed()',
  // The starboard post, custom command replies, the autoresponder, sticky messages
  starboard: 'modules/starboard.js postOf()', ccommand: 'modules/customcommands.js render() and payload()', ccauto: 'modules/customcommands.js autoPayload()',
  sticky: 'modules/sticky.js payload()',
};

function base(guild, client, user) {
  let house = COLORS.primary;
  try { house = require('../embedtheme').colorFor(guild.id); } catch { house = COLORS.primary; }
  return {
    bot: guild.members?.me?.displayName || require('../identity').name(client),
    botId: client?.user?.id || '',
    avatar: require('../identity').icon(client),
    server: guild.name, members: guild.memberCount || 1,
    user: user?.username || 'you', userId: /^\d{15,25}$/.test(String(user?.id || '')) ? String(user.id) : '',
    userAvatar: user?.avatar && /^[\w-]+$/.test(String(user.avatar)) ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128` : '',
    house: hex(house), neutral: hex(COLORS.neutral), success: hex(COLORS.success),
    site: config.dashboard?.url || '',
  };
}

module.exports = { base, KINDS };
