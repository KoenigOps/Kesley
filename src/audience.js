/**
 * Who can see a channel, asked before something from it is shown anywhere else: an event or a giveaway on the website, a
 * message on the starboard.
 *
 *  - memberSees():     this member can see the channel in Discord.
 *  - everybodySees():  the ordinary members can. That is @everyone; in a server where newcomers first have to verify, it is
 *                      the verified role (while Verify is on), or a role that at least half of all its members have and that
 *                      isn't a staff role.
 *  - sameOrFewer():    everybody who can see `to` can see `from` too, so nothing leaks when a message is copied there.
 *  - eventOpen(), giveawayOpen(): may this visitor see its page? member: null for somebody who isn't in the server, or not
 *                      logged in. They only see what the server opened to everybody itself.
 */
const { PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('./db');

const VIEW = PermissionFlagsBits.ViewChannel;
const channelOf = (guild, id) => guild?.channels?.cache?.get(String(id || '')) || null;
/** A private thread is for who was added to it: nobody else, whatever its channel says. */
const privateThread = (channel) => Boolean(channel?.isThread?.() && channel.type === 12);
const sees = (channel, who) => Boolean(channel?.permissionsFor?.(who)?.has(VIEW));

const memberSees = (member, channel) => Boolean(member && channel && sees(channel, member) && (!privateThread(channel) || channel.members?.cache?.has(member.id) || channel.permissionsFor(member).has(PermissionFlagsBits.ManageThreads)));

function everybodySees(guild, channel) {
  if (!guild || !channel || privateThread(channel)) return false;
  if (sees(channel, guild.roles.everyone)) return true;
  const verify = getSettings(guild.id).verify;
  const verified = verify?.enabled && guild.roles.cache.get(verify.verifiedRole || '');
  if (verified && sees(channel, verified)) return true;
  // of everybody in the server, not of the members the bot happens to know: those are mostly the active ones and the staff
  const known = guild.members.cache.size;
  const people = Math.max(guild.memberCount || 0, known) - guild.members.cache.filter((m) => m.user.bot).size;
  if (people < 6) return false; // too few to say what most of them have
  const { isStaffRole } = require('./util');
  return guild.roles.cache.some((r) => r.id !== guild.id && !r.managed && !isStaffRole(r) && sees(channel, r) && r.members.filter((m) => !m.user.bot).size * 2 >= people);
}

function sameOrFewer(guild, from, to) {
  if (!guild || !from || !to || privateThread(from)) return false;
  if (sees(from, guild.roles.everyone)) return true; // a public channel; one that is closed for the Muted role is still public
  // Every role, also the one of the boosters; only a bot's own role is nobody's
  if (guild.roles.cache.some((r) => !r.tags?.botId && sees(to, r) && !sees(from, r))) return false;
  // And the people who were let in by name. Somebody the bot doesn't know has to be let in by name in `from` too
  const byName = (channel) => [...(channel.permissionOverwrites?.cache?.values?.() || [])].filter((o) => o.type === 1 && o.allow.has(VIEW)).map((o) => o.id);
  const alsoThere = new Set(byName(from));
  return byName(to).every((id) => { const m = guild.members.cache.get(id); return m ? m.user.bot || sees(from, m) : alsoThere.has(id); });
}

const isManager = (guild, member) => Boolean(member) && (require('./dashboard/access').isEventManager(guild, member) || member.permissions?.has?.(PermissionFlagsBits.ManageGuild));

/** ev: a row of `events`, or an entry of the calendar ({ channelId, hostId }). */
function eventOpen(guild, ev, member) {
  const s = getSettings(guild.id).events;
  const channel = channelOf(guild, ev.channel_id || ev.channelId);
  if (!member) return Boolean(s.enabled && s.calendar !== false && s.calendarPublic && everybodySees(guild, channel));
  return member.id === (ev.host_id || ev.hostId) || isManager(guild, member) || memberSees(member, channel);
}

/** Giveaways that are not for some roles only (`hidden`): those have a check of their own. */
function giveawayOpen(guild, row, member) {
  const all = getSettings(guild.id);
  const channel = channelOf(guild, row.channel_id);
  if (!member) {
    const listed = require('./dashboard/serverpage').settingOf(all.system?.publicPage);
    return Boolean(all.giveaways?.enabled && (all.giveaways.publicPages || (listed.on && listed.pages.includes('giveaways'))) && everybodySees(guild, channel));
  }
  return member.id === row.host_id || member.permissions?.has?.(PermissionFlagsBits.ManageGuild) || String(row.entrants || '').includes(`"${member.id}"`) || memberSees(member, channel);
}

module.exports = { memberSees, everybodySees, sameOrFewer, eventOpen, giveawayOpen, channelOf };
