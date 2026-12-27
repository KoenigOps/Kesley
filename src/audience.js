/**
 * Who can see a channel, asked before something from it is shown anywhere else: an event or a giveaway on the website, a
 * message on the starboard.
 *
 *  - memberSees():     this member can see the channel in Discord.
 *  - everybodySees():  the ordinary members can. That is @everyone; in a server where newcomers first have to verify, it is
 *                      the verified role, or a role that at least half of the members have.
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
  const verified = guild.roles.cache.get(getSettings(guild.id).verify?.verifiedRole || '');
  if (verified && sees(channel, verified)) return true;
  const people = guild.members.cache.filter((m) => !m.user.bot).size;
  if (people < 6) return false; // too few to say what most of them have
  return guild.roles.cache.some((r) => r.id !== guild.id && !r.managed && sees(channel, r) && r.members.filter((m) => !m.user.bot).size * 2 >= people);
}

function sameOrFewer(guild, from, to) {
  if (!guild || !from || !to || privateThread(from)) return false;
  return !guild.roles.cache.some((r) => !r.managed && sees(to, r) && !sees(from, r));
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
