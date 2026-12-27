/** Sticky roles: give people their roles back when they rejoin. */
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { db, getSettings } = require('../db');
const { addRoles, canManageRole, isPowerfulRole, getTextChannel, embed, COLORS } = require('../util');

/** Is this role one we keep? With "only these roles" set, only those; otherwise all but the ignored ones. */
const keeps = (s, id) => (s.onlyRoles?.length ? s.onlyRoles.includes(id) : !s.ignoredRoles.includes(id));

module.exports = {
  name: 'stickyroles',
  commands: [],
  events: {
    async guildMemberRemove(member) {
      if (member.user?.bot) return;
      const s = getSettings(member.guild.id).stickyroles;
      const roles = [...(member.roles?.cache?.keys() || [])]
        .filter((id) => id !== member.guild.id && keeps(s, id) && !member.guild.roles.cache.get(id)?.managed)
        .filter((id) => !require('../timedroles').rowOf(member.guild.id, member.id, id)); // a timed role is not given back
      if (!roles.length && !member.nickname) return;
      db.prepare(`INSERT INTO sticky_roles (guild_id, user_id, roles, nick, saved_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET roles = excluded.roles, nick = excluded.nick, saved_at = excluded.saved_at`)
        .run(member.guild.id, member.id, JSON.stringify(roles), member.nickname || null, Date.now());
    },
    async guildMemberAdd(member) {
      const row = db.prepare('SELECT * FROM sticky_roles WHERE guild_id = ? AND user_id = ?').get(member.guild.id, member.id);
      if (!row) return;
      db.prepare('DELETE FROM sticky_roles WHERE guild_id = ? AND user_id = ?').run(member.guild.id, member.id);
      const s = getSettings(member.guild.id).stickyroles;
      if (s.keepDays > 0 && Date.now() - row.saved_at > s.keepDays * 86400e3) return; // forgotten
      const wanted = JSON.parse(row.roles)
        .filter((id) => keeps(s, id))
        .map((id) => member.guild.roles.cache.get(id))
        .filter((r) => canManageRole(member.guild, r));
      // A role that can change the server (Administrator, Manage Server, Manage Roles) is never given back
      const roles = wanted.filter((r) => !isPowerfulRole(r));
      const refused = wanted.filter(isPowerfulRole);
      if (roles.length) await addRoles(member, roles, 'Sticky roles: rejoined'); // one by one
      const nick = s.restoreNickname && row.nick && member.manageable ? row.nick : null;
      if (nick) await member.setNickname(nick, 'Sticky roles').catch(() => {});
      if (s.logChannel && (roles.length || nick || refused.length)) {
        const LC = require('../logcard');
        const actionlog = require('../actionlog');
        const lines = [];
        if (roles.length) lines.push(`**Roles:** ${roles.map((r) => LC.roleRef(r, member.guild)).join(', ')}`);
        if (nick) lines.push(`**Nickname:** ${LC.esc(nick)}`);
        if (refused.length) lines.push(`⚠️ Not given back, because they can change the server: ${refused.map((r) => `**${LC.esc(r.name)}**`).join(', ')}. Give them by hand if that is right.`);
        await actionlog.sendDirectCard(member.guild, s.logChannel, 'memberRoleAdd', {
          key: 'role_give', guild: member.guild, short: true,
          head: `Sticky roles restored for ${LC.B(member, member.guild)}`,
          lines,
          footer: { account: member.user.username, user: member.id },
          avatar: member.user.displayAvatarURL?.({ size: 64 }) || null,
          authorName: LC.displayName(member, member.guild),
          target: { userId: member.id },
        }, null, { category: 'members', targetId: member.id });
      }
    },
  },
  /** Called by the dashboard after the settings are saved. */
  async onSave(guild, values) {
    if (values.enabled) await guild.members.fetch().catch(() => {});
  },
  _internal: { keeps },
  async init(client) {
    // Members must be cached to know their roles when they leave. Discord takes 120 of these questions a minute and
    // answers a big server in pieces, so this goes beside the rest of the start, a few at a time.
    const all = require('../fairly').servers(client, 'sticky roles: at the start', async (guild) => {
      if (getSettings(guild.id).stickyroles.enabled) await guild.members.fetch().catch(() => {});
    }, { atOnce: 3 });
    if (client.guilds.cache.size < 10) await all;
    // Forget saved roles after the chosen number of days (180 when not set)
    timers.every('sticky roles: delete old', () => {
      for (const row of db.prepare('SELECT DISTINCT guild_id FROM sticky_roles').all()) {
        const days = getSettings(row.guild_id).stickyroles.keepDays || 180;
        db.prepare('DELETE FROM sticky_roles WHERE guild_id = ? AND saved_at < ?').run(row.guild_id, Date.now() - days * 86400e3);
      }
    }, 6 * 3600e3).unref();
  },
};
