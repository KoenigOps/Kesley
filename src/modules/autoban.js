/** Autoban & anti-raid: rules applied when members join (like Dyno's Autoban), with an optional server lockdown. */
const { perServer } = require('../servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('../forget'); // per-member times are not kept forever
const { getSettings } = require('../db');
const { startLockdown, runQuick } = require('../lockdown');
const { COLORS, embed, getTextChannel } = require('../util');
const { createCase } = require('../cases');
const accountScore = require('../accountscore');

const { PermissionFlagsBits } = require('discord.js');

const joins = perServer(new Map()); // guildId -> join timestamps
const raidUntil = perServer(new Map()); // guildId -> raid mode end time

async function alert(guild, text, title = '🚨 Raid alert') {
  const s = getSettings(guild.id);
  const chId = s.autoban.alertChannel || s.moderation.logChannel;
  if (!chId) return;
  const actionlog = require('../actionlog');
  const head = String(title || 'Raid alert').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');
  const role = s.autoban.alertRole;
  const lines = [String(text || '').slice(0, 3000)];
  if (role) lines.unshift(`<@&${role}>`);
  await actionlog.sendDirectCard(guild, chId, 'autoban', {
    key: 'autoban', guild, short: false,
    head: `**${head}**`,
    lines,
    footer: { extra: [['Server', guild.id]] },
  }, null, { category: 'moderation', pingRoles: role ? [role] : null }); // the alert role is really pinged, as before
}

async function act(member, action, reason, hours) {
  const me = member.client.user;
  if (action === 'timeout' && member.moderatable) {
    await member.timeout(hours * 3600e3, reason);
    return createCase(member.guild, { action: 'timeout', user: member.user, moderator: me, reason, duration: hours * 3600e3 });
  }
  if (action === 'kick' && member.kickable) {
    await member.user.send(`You were removed from **${member.guild.name}**: ${reason}`).catch(() => {});
    await member.kick(reason);
    return createCase(member.guild, { action: 'kick', user: member.user, moderator: me, reason });
  }
  if (action === 'ban' && member.bannable) {
    await member.ban({ reason });
    return createCase(member.guild, { action: 'ban', user: member.user, moderator: me, reason });
  }
  return createCase(member.guild, { action: 'autoban', user: member.user, moderator: me, reason: `${reason} (logged only)` });
}

const renameTold = perServer(new Map()); // "guild:user:staff" → when staff were last told about this look-alike
/**
 * A member changed their username, display name or nickname after joining. When the new name copies a staff member,
 * staff get an alert. Nothing is done to the member. Follows "Alert at score": 0 switches it off. changed: the names
 * that are new. Returns true when an alert was sent.
 */
async function renameCheck(member, changed) {
  const names = changed.filter(Boolean);
  if (!names.length || !member?.guild || member.user?.bot) return false;
  const s = getSettings(member.guild.id).autoban;
  if (!s.enabled || !(s.scoreAlert > 0)) return false;
  const p = member.permissions;
  if (member.id === member.guild.ownerId || p?.has?.(PermissionFlagsBits.ManageMessages) || p?.has?.(PermissionFlagsBits.ManageGuild)) return false; // staff renaming themselves
  const copy = accountScore.staffCopy(names, accountScore.staffNames(member.guild), member.id);
  if (!copy) return false;
  const key = `${member.guild.id}:${member.id}:${copy.id}`;
  if (Date.now() - (renameTold.get(key) || 0) < 3600e3) return false; // not again within the hour for the same pair
  renameTold.set(key, Date.now());
  forgetOld(renameTold, 3600e3); // staff are told again after an hour anyway
  await alert(member.guild, `${member} \`${member.user.tag || member.user.username}\` (${member.id}) changed their name to **${names.map((n) => String(n).replace(/[*_`~|\\]/g, '\\$&').slice(0, 40)).join('** / **')}**.\nIt looks like staff member “${copy.shown}” (<@${copy.id}>).\n\nNo action taken. Check them with \`/info user\`.`, '🎭 Name looks like staff');
  return true;
}

module.exports = {
  name: 'autoban',
  commands: [],
  events: {
    // A new nickname is checked against the staff names (usernames and display names: see init)
    async guildMemberUpdate(before, after) {
      if (before?.partial) return; // the old nickname isn't known, so nothing can be called "new"
      if (after.nickname && after.nickname !== before?.nickname) await renameCheck(after, [after.nickname]);
    },
    async guildMemberAdd(member) {
      if (member.user.bot) return;
      const s = getSettings(member.guild.id).autoban;
      const now = Date.now();

      // Raid detection
      if (s.raidJoins > 0) {
        const list = (joins.get(member.guild.id) || []).filter((t) => now - t < s.raidSeconds * 1000);
        list.push(now);
        joins.set(member.guild.id, list);
        const inRaid = (raidUntil.get(member.guild.id) || 0) > now;
        if (list.length >= s.raidJoins && !inRaid) {
          raidUntil.set(member.guild.id, now + 10 * 60e3);
          await alert(member.guild, `**${list.length} members** joined in the last ${s.raidSeconds} seconds.\n` +
            `Raid mode is on for 10 minutes: **${s.raidAction}**.${s.raidLockdown ? '' : '\nConsider `/channel lockdown`.'}`);
          // A big server locks in the background (progress in the alert channel); this join's own action (timeout or
          // kick) waits at most a few seconds for it instead of the whole lockdown
          if (s.raidLockdown) await runQuick(() => startLockdown(member.guild, s.lockdownMinutes, 'raid detected')).catch(() => {});
        }
        if ((raidUntil.get(member.guild.id) || 0) > now) {
          if (s.raidAction === 'timeout new joiners') return act(member, 'timeout', 'Joined during a raid', 1).catch(() => {});
          if (s.raidAction === 'kick new joiners') return act(member, 'kick', 'Joined during a raid. Please try again later', 0).catch(() => {});
        }
      }

      // Account score: alert above one threshold, optional action above another
      if (s.scoreAlert > 0 || (s.scoreAction !== 'off' && s.scoreActionAt > 0)) {
        const r = accountScore.score(member, { duringRaid: (raidUntil.get(member.guild.id) || 0) > now });
        const d = accountScore.describe(r);
        const acts = s.scoreAction !== 'off' && s.scoreActionAt > 0 && r.score >= s.scoreActionAt;
        if (acts || (s.scoreAlert > 0 && r.score >= s.scoreAlert)) {
          await alert(member.guild, `${member} \`${member.user.tag || member.user.username}\` (${member.id})\n**Score ${d.title}**\n${d.lines.join('\n')}` +
            `${acts ? `\n\nAction: **${s.scoreAction}**` : '\n\nNo action taken. Check them with `/info user`.'}`, '🕵️ Suspicious account');
        }
        if (acts) {
          await act(member, s.scoreAction, `Account score ${r.score}/100`, s.scoreTimeoutHours).catch((e) => console.error('Autoban error', e));
          if (s.scoreAction !== 'timeout') return;
        }
      }

      // New accounts, and (optionally) accounts without a profile picture
      const ageDays = (now - member.user.createdTimestamp) / 86400e3;
      const tooNew = s.minAccountDays > 0 && ageDays < s.minAccountDays;
      const noAvatar = s.noAvatarCheck && !member.user.avatar;
      if (tooNew || noAvatar) {
        const why = [
          tooNew ? `Account is only ${ageDays < 1 ? `${Math.round(ageDays * 24)} hours` : `${Math.floor(ageDays)} days`} old (minimum ${s.minAccountDays} days)` : null,
          noAvatar ? 'No profile picture' : null,
        ].filter(Boolean).join(' · ');
        await act(member, s.newAccountAction, why, s.newAccountTimeoutHours).catch((e) => console.error('Autoban error', e));
      }
    },
  },
  init(client) {
    // A new username or display name comes in as userUpdate, which has no server: check it in every server the member is in
    client.on('userUpdate', async (before, after) => {
      if (before?.partial) return;
      const changed = [after.username !== before?.username ? after.username : null, after.globalName !== before?.globalName ? after.globalName : null];
      if (!changed.some(Boolean)) return;
      for (const guild of client.guilds.cache.values()) {
        const member = guild.members.cache.get(after.id);
        if (member) await renameCheck(member, changed).catch(() => {});
      }
    });
  },
  _internal: { raidUntil, renameCheck, renameTold },
};
