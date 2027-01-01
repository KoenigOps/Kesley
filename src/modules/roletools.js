/**
 * Role tools: role commands (/role get, /role remove, /role list) with groups, and giving or taking a role from many
 * members at once (bulk roles, started on the dashboard). /role create, edit and delete for staff are in
 * src/rolecommands.js.
 */
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const timed = require('../timedroles'); // roles that end by themselves
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const { getSettings } = require('../db');
const { COLORS, embed, canManageRole, getTextChannel, isPowerfulRole, handOutProblem, powerfulText } = require('../util');
const { reportError } = require('../errors');
const roles = require('../rolecommands');
const stafflist = require('../stafflist');

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const settingsOf = (guildId) => getSettings(guildId).roletools;
const findCmd = (s, name) => (s.roleCommands || []).find((c) => c.name === String(name || '').toLowerCase());
const findGroup = (s, name) => (s.groups || []).find((g) => g.name && name && g.name.toLowerCase() === String(name).toLowerCase());

/** Can this member use this role command? Returns null or a reason. */
function check(member, cmd, group) {
  const has = (r) => r && member.roles.cache.has(r);
  if (cmd.requiredRole && !has(cmd.requiredRole)) return `You need the <@&${cmd.requiredRole}> role for this.`;
  if (has(cmd.ignoredRole)) return 'You can’t use this role command.';
  if (group?.requiredRole && !has(group.requiredRole)) return `You need the <@&${group.requiredRole}> role for this.`;
  if (has(group?.ignoredRole)) return 'You can’t use this role command.';
  return null;
}

// ---------- bulk roles ----------
const running = new Map(); // guildId -> progress
const FILTERS = ['everyone', 'humans only', 'bots only', 'members with role', 'members without role'];

async function bulk(guild, { role, operation, filter, filterRole, channel }, byName, who = null) {
  if (running.has(guild.id)) throw Object.assign(new Error('A bulk role job is already running on this server. Wait until it is done.'), { expose: true });
  const target = guild.roles.cache.get(role);
  if (!target) throw Object.assign(new Error('Pick the role to give or take.'), { expose: true });
  if (!canManageRole(guild, target)) throw Object.assign(new Error(`The bot can’t manage @${target.name}: move the bot’s role above it.`), { expose: true });
  // Somebody without Manage Server: nothing powerful, and the rest as util.handOutProblem() says
  if (who && !who.access?.manager && guild.ownerId !== who.member?.id) {
    const why = who.member ? handOutProblem(who.member, target) : 'Your membership could not be read. Try again in a moment.';
    if (isPowerfulRole(target)) throw Object.assign(new Error(`Only members with Manage Server can give or take @${target.name} in bulk: that role has Administrator, Manage Server or Manage Roles.`), { expose: true });
    if (why) throw Object.assign(new Error(why), { expose: true });
  }
  if (filter?.startsWith('members with') && !guild.roles.cache.get(filterRole)) throw Object.assign(new Error('Pick the role for the filter.'), { expose: true });
  const members = await guild.members.fetch();
  const add = operation !== 'remove';
  const list = [...members.values()].filter((m) => {
    if (filter === 'humans only' && m.user.bot) return false;
    if (filter === 'bots only' && !m.user.bot) return false;
    if (filter === 'members with role' && !m.roles.cache.has(filterRole)) return false;
    if (filter === 'members without role' && m.roles.cache.has(filterRole)) return false;
    return add ? !m.roles.cache.has(target.id) : m.roles.cache.has(target.id);
  });
  const progress = { total: list.length, done: 0, failed: 0, started: Date.now() };
  running.set(guild.id, progress);
  (async () => {
    for (const m of list) {
      try {
        if (add) await m.roles.add(target, `Bulk role by ${byName}`);
        else await m.roles.remove(target, `Bulk role by ${byName}`);
        progress.done++;
      } catch {
        progress.failed++;
      }
    }
    running.delete(guild.id);
    const ch = await getTextChannel(guild, channel);
    if (ch) {
      await ch.send({ embeds: [embed(COLORS.success).setTitle('✅ Bulk role done')
        .setDescription(`${add ? 'Gave' : 'Took'} ${target} ${add ? 'to' : 'from'} **${progress.done}** member(s)${progress.failed ? `, ${progress.failed} failed` : ''}. Started by ${byName}.`)], allowedMentions: { parse: [] } }).catch(() => {});
    }
  })().catch((e) => { running.delete(guild.id); reportError('roletools › bulk', e, guild); });
  return { count: list.length, add, role: target };
}

/**
 * /role give member role duration, for staff. Who may: Manage Roles (or Manage Server, Administrator), and only a role
 * below their own highest one (the server owner: any role the bot can give). Never a powerful role, never one the bot
 * can't manage (timedroles.refusal()). With a duration the end is kept in src/timedroles.js (the later end wins; a
 * member who has the role for good keeps it); without one it is a plain give.
 */
async function giveCommand(i) {
  // The rights in the whole server. The interaction's own (i.memberPermissions) are those of the channel, where "Manage
  // Permissions" of one channel is the same bit: enough to give roles there in older versions
  const perms = i.member?.permissions;
  if (!perms?.has?.(PermissionFlagsBits.ManageRoles) && !perms?.has?.(PermissionFlagsBits.ManageGuild)) {
    return i.reply(eph('🔒 Only staff with **Manage Roles** can give roles with /role give.'));
  }
  const user = i.options.getUser('member');
  const role = i.options.getRole('role');
  const typed = i.options.getString('duration') || '';
  const d = timed.parse(typed);
  if (d.error) return i.reply(eph(d.error));
  const real = role && i.guild.roles.cache.get(role.id);
  const why = timed.refusal(i.guild, real);
  if (why) return i.reply(eph(why));
  if (i.guild.ownerId !== i.user.id && i.member?.roles?.highest && real.position >= i.member.roles.highest.position) {
    return i.reply(eph(`You can only give roles below your own highest role, and ${real} isn’t.`));
  }
  await early(i, { private: true });
  const member = await i.guild.members.fetch(user.id).catch(() => null);
  if (!member) return answer(i, eph(`<@${user.id}> isn’t in this server.`));
  if (!d.ms) {
    if (member.roles.cache.has(real.id)) return answer(i, eph(`${member} already has ${real}${timed.rowOf(i.guildId, member.id, real.id) ? ' (it ends by itself; give it again with a duration to change that)' : ''}.`));
    try { await member.roles.add(real, `/role give by ${i.user.username}`); } catch (e) { return answer(i, eph(`Discord refused it: ${String(e?.message || e).slice(0, 150)}`)); }
    return answer(i, eph(`Gave ${member} ${real}, for good.`));
  }
  const r = await timed.give(i.guild, member, real, d.ms, { source: 'give', by: i.user.id, reason: `/role give by ${i.user.username} (${typed.trim()})` });
  if (r.kind === 'refused') return answer(i, eph(r.error));
  if (r.kind === 'kept') return answer(i, eph(`${member} already has ${real} for good, so nothing changed (a timed give never takes away a role someone has for good).`));
  const t = Math.floor(r.endsAt / 1000);
  return answer(i, eph(r.kind === 'longer' ? `${member} already had ${real} for a while; it now ends <t:${t}:f> (<t:${t}:R>).` : `Gave ${member} ${real} until <t:${t}:f> (<t:${t}:R>).`));
}

/** The options that say how a role looks, the same for /role create and /role edit. */
const looks = (s, none = '') => s
  .addStringOption((o) => o.setName('color').setDescription(`A code like #ff8800, or a name like orange${none}`).setMaxLength(30).setAutocomplete(true))
  .addStringOption((o) => o.setName('color2').setDescription(`A second color, for a gradient (needs a boost perk)${none}`).setMaxLength(30).setAutocomplete(true))
  .addBooleanOption((o) => o.setName('separate').setDescription('Show its members separately in the member list'))
  .addBooleanOption((o) => o.setName('mentionable').setDescription('Let everyone mention it'))
  .addAttachmentOption((o) => o.setName('icon').setDescription('A picture beside the name (needs boost level 2)'))
  .addStringOption((o) => o.setName('icon_emoji').setDescription(`Or an emoji as the icon (needs boost level 2)${none}`).setMaxLength(100));

module.exports = {
  name: 'roletools',
  commands: [
    {
      data: new SlashCommandBuilder().setName('role').setDescription('Give yourself a role, or remove one')
        .addSubcommand((s) => s.setName('get').setDescription('Get a role').addStringOption((o) => o.setName('name').setDescription('Which one').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('remove').setDescription('Remove a role').addStringOption((o) => o.setName('name').setDescription('Which one').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('list').setDescription('All roles you can give yourself, and your timed roles'))
        // Staff give a member a role, for a while or for good (a sub-command: still 77)
        .addSubcommand((s) => s.setName('give').setDescription('Staff: give a member a role, for a while or for good')
          .addUserOption((o) => o.setName('member').setDescription('Who gets it').setRequired(true))
          .addRoleOption((o) => o.setName('role').setDescription('Which role').setRequired(true))
          .addStringOption((o) => o.setName('duration').setDescription('Taken away again after (10m, 2h, 7d; 1 minute to 365 days). Empty: for good')))
        // The server's roles themselves, for staff with Manage Roles (src/rolecommands.js)
        .addSubcommand((s) => looks(s.setName('create').setDescription('Staff: make a new role (it starts without permissions)')
          .addStringOption((o) => o.setName('name').setDescription('The role’s name').setRequired(true).setMaxLength(100))))
        .addSubcommand((s) => looks(s.setName('edit').setDescription('Staff: change a role’s name, colors, icon or place')
          .addRoleOption((o) => o.setName('role').setDescription('Which role').setRequired(true))
          .addStringOption((o) => o.setName('name').setDescription('The new name').setMaxLength(100)), '; “none” takes it away')
          .addRoleOption((o) => o.setName('above').setDescription('Put it directly above this role')))
        .addSubcommand((s) => s.setName('delete').setDescription('Staff: delete a role (asks first, and says where the bot uses it)')
          .addRoleOption((o) => o.setName('role').setDescription('Which role').setRequired(true))),
      async autocomplete(i) {
        const at = i.options.getFocused(true);
        if (at.name === 'color' || at.name === 'color2') return i.respond(roles.colorChoices(at.value));
        if (at.name !== 'name' || !['get', 'remove'].includes(i.options.getSubcommand(false))) return i.respond([]);
        const q = String(i.options.getFocused()).toLowerCase();
        const s = settingsOf(i.guildId);
        await i.respond((s.roleCommands || []).filter((c) => c.name.includes(q)).slice(0, 25)
          .map((c) => ({ name: `${c.name}${c.group ? ` (${c.group})` : ''}`.slice(0, 100), value: c.name })));
      },
      async execute(i) {
        const s = settingsOf(i.guildId);
        const sub = i.options.getSubcommand();
        if (sub === 'give') return giveCommand(i);
        if (roles.handles(sub)) return roles.run(i, sub);
        if (sub === 'list') {
          const cmds = s.roleCommands || [];
          const mine = i.member ? timed.linesFor(i.guild, i.member) : []; // the member's own timed roles
          if (!cmds.length && mine.length) return i.reply({ embeds: [embed(COLORS.primary).setTitle('⏳ Your timed roles').setDescription(mine.join('\n').slice(0, 4000))], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
          if (!cmds.length) return i.reply(eph('There are no role commands yet. Admins can add them on the dashboard (Role tools).'));
          const groups = new Map();
          for (const c of cmds) {
            const g = c.group || 'Other';
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g).push(`\`${c.name}\` → <@&${c.role}>${c.after ? ` (lasts ${c.after})` : ''}`);
          }
          const e = embed(COLORS.primary).setTitle('🎭 Roles you can give yourself').setFooter({ text: 'Use /role get or /role remove' });
          for (const [g, lines] of groups) {
            const mode = findGroup(s, g)?.mode;
            e.addFields({ name: `${g}${mode === 'only one' ? ' (pick one)' : ''}`, value: lines.join('\n').slice(0, 1024) });
          }
          if (mine.length) e.addFields({ name: '⏳ Your timed roles', value: mine.join('\n').slice(0, 1024) });
          return i.reply({ embeds: [e], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        const cmd = findCmd(s, i.options.getString('name'));
        if (!cmd) return i.reply(eph('There’s no role command with that name. See /role list.'));
        const group = findGroup(s, cmd.group);
        const no = check(i.member, cmd, group);
        if (no) return i.reply(eph(`🔒 ${no}`));
        const role = i.guild.roles.cache.get(cmd.role);
        if (!canManageRole(i.guild, role)) return i.reply(eph('The bot can’t give that role right now. Please tell a staff member.'));
        const has = i.member.roles.cache.has(role.id);
        // A role that can change the server is never handed out to a member who asks for it
        if (sub !== 'remove' && !has && isPowerfulRole(role)) return i.reply(eph(powerfulText(role)));
        if (sub === 'remove') {
          if (group?.mode === 'add only') return i.reply(eph('Roles from this group can’t be removed.'));
          if (!has) return i.reply(eph(`You don’t have ${role}.`));
          await early(i, { private: true });
          await i.member.roles.remove(role, `/role remove ${cmd.name}`);
          return answer(i, eph(`Removed ${role}.`));
        }
        if (has) return i.reply(eph(`You already have ${role}.`));
        const removed = [];
        await early(i, { private: true }); // taking the other roles of the group and giving this one come first
        if (group?.mode === 'only one') {
          for (const other of (s.roleCommands || []).filter((c) => c.group && c.group.toLowerCase() === group.name.toLowerCase() && c.role !== role.id)) {
            if (i.member.roles.cache.has(other.role) && canManageRole(i.guild, i.guild.roles.cache.get(other.role))) {
              await i.member.roles.remove(other.role, `/role get ${cmd.name} (only one per group)`).catch(() => {});
              removed.push(`<@&${other.role}>`);
            }
          }
        }
        // A role command with "Remove after" saves the end first (src/timedroles.js)
        const ms = timed.msOf(cmd.after);
        const timedOk = ms > 0 && !timed.refusal(i.guild, role) && timed.note(i.guild, i.member, role.id, ms, { source: 'role', ref: cmd.name });
        await i.member.roles.add(role, `/role get ${cmd.name}`);
        const ends = timedOk ? timed.rowOf(i.guildId, i.user.id, role.id)?.ends_at : null;
        return answer(i, eph(`Added ${role}${ends ? ` until <t:${Math.floor(ends / 1000)}:f> (<t:${Math.floor(ends / 1000)}:R>)` : ''}.${removed.length ? ` Removed ${removed.join(', ')} (only one per group).` : ''}`));
      },
    },
  ],
  dashboard: {
    info(guild) {
      const p = running.get(guild.id);
      return { bulkStatus: p ? [`Running: ${p.done + p.failed}/${p.total} done${p.failed ? ` (${p.failed} failed)` : ''}. Reload to update.`] : [], staffInfo: stafflist.info(guild) };
    },
    actions: {
      async bulk(guild, user, body, who) {
        const r = await bulk(guild, {
          role: body.bulkRole, operation: body.bulkOperation, filter: body.bulkFilter, filterRole: body.bulkFilterRole, channel: body.bulkChannel,
        }, user?.username || 'dashboard', who || {});
        return `Started: ${r.add ? 'giving' : 'taking'} @${r.role.name} ${r.add ? 'to' : 'from'} ${r.count} member(s). This takes about ${Math.max(1, Math.ceil(r.count / 40))} minute(s).`;
      },
    },
  },
  // The staff list (src/stafflist.js)
  init: (client) => stafflist.init(client),
  onSave(guild) {
    stafflist.schedule(guild, 1500);
  },
  events: stafflist.events,
  _internal: { check, bulk, running, FILTERS },
};
