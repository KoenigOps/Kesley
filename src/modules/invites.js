/**
 * Invite tracking (Invite Tracker style): which invite (and whose) did a new member use?
 * Counting rules (fake accounts, rejoiners), exclusions, invite logs and invite labels (a name and a
 * role per invite link). The Welcome module uses resolveJoin() to show the inviter in its messages.
 */
const {
  SlashCommandBuilder, MessageFlags, PermissionFlagsBits, AuditLogEvent,
} = require('discord.js');
const { perServer } = require('../servermem'); // so the bot can forget one server
const { db, getSettings } = require('../db');
const { COLORS, embed, getTextChannel, canManageRole } = require('../util');

for (const [col, def] of [['fake', 'INTEGER NOT NULL DEFAULT 0'], ['rejoin', 'INTEGER NOT NULL DEFAULT 0'], ['label', 'TEXT'], ['join_type', 'TEXT']]) {
  if (!db.prepare('PRAGMA table_info(invite_joins)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE invite_joins ADD COLUMN ${col} ${def}`);
}

const cache = perServer(new Map()); // guildId -> Map(code -> { uses, inviterId, maxUses })
const joins = perServer(new Map()); // guild:user -> Promise<join info> (shared by Invites and Welcome)

async function snapshot(guild) {
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageGuild)) return null;
  const invites = await guild.invites.fetch().catch(() => null);
  if (!invites) return null;
  const map = new Map(invites.map((inv) => [inv.code, { uses: inv.uses || 0, inviterId: inv.inviterId || inv.inviter?.id || null, maxUses: inv.maxUses || 0 }]));
  let vanity = null;
  if (guild.vanityURLCode) vanity = await guild.fetchVanityData().catch(() => null);
  if (vanity) map.set(`vanity:${vanity.code}`, { uses: vanity.uses || 0, inviterId: null, maxUses: 0 });
  return map;
}

/** Compares the invite counts before and after a join. */
function findUsed(before, after) {
  if (!before || !after) return null;
  for (const [code, now] of after) {
    const old = before.get(code);
    if (now.uses > (old?.uses ?? 0)) return { code, inviterId: now.inviterId };
  }
  // A one-use invite disappears after it is used
  const gone = [...before].filter(([code, v]) => !after.has(code) && v.maxUses && v.uses + 1 >= v.maxUses);
  if (gone.length === 1) return { code: gone[0][0], inviterId: gone[0][1].inviterId };
  return null;
}

const settingsOf = (guildId) => getSettings(guildId).invites;
const labelFor = (s, code) => (s.labels || []).find((l) => l.code && code && l.code.toLowerCase() === String(code).replace(/^vanity:/, '').toLowerCase());

/** Invites that count: not fake, not from blacklisted inviters. */
function inviterStats(guildId, userId) {
  const r = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN left_at IS NULL AND fake = 0 THEN 1 ELSE 0 END) AS stayed,
      SUM(CASE WHEN fake = 1 THEN 1 ELSE 0 END) AS fake,
      SUM(CASE WHEN left_at IS NOT NULL AND fake = 0 THEN 1 ELSE 0 END) AS left
    FROM invite_joins WHERE guild_id = ? AND inviter_id = ?`).get(guildId, userId);
  const s = settingsOf(guildId);
  if ((s.inviteBlacklist || []).includes(userId)) return { total: 0, stayed: 0, left: 0, fake: 0, blacklisted: true };
  return { total: r.total || 0, stayed: r.stayed || 0, left: r.left || 0, fake: r.fake || 0 };
}

/**
 * Works out how a member joined (once per join; later callers get the same answer).
 * @returns {Promise<{type: 'invite'|'vanity'|'unknown'|'hidden', code, inviterId, label, fake, rejoin}|null>}
 */
function resolveJoin(member) {
  const key = `${member.guild.id}:${member.id}`;
  if (joins.has(key)) return joins.get(key);
  const p = (async () => {
    const { guild } = member;
    const s = settingsOf(guild.id);
    if (!s.enabled) return null;
    const before = cache.get(guild.id);
    const after = await snapshot(guild);
    if (after) cache.set(guild.id, after);
    const used = findUsed(before, after);
    const previous = db.prepare('SELECT * FROM invite_joins WHERE guild_id = ? AND user_id = ?').get(guild.id, member.id);
    const rejoin = Boolean(previous);
    const ageDays = (Date.now() - member.user.createdTimestamp) / 86400e3;
    const fake = (s.fakeDays > 0 && ageDays < s.fakeDays) || (rejoin && s.dontCountRejoins);
    const type = !after ? 'hidden' : !used ? 'unknown' : used.code.startsWith('vanity:') ? 'vanity' : 'invite';
    const label = labelFor(s, used?.code) || null;
    const info = { type, code: used?.code || null, inviterId: used?.inviterId || null, label: label?.label || null, labelRole: label?.role || null, fake, rejoin };
    db.prepare(`INSERT INTO invite_joins (guild_id, user_id, inviter_id, code, joined_at, left_at, fake, rejoin, label, join_type) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET inviter_id = excluded.inviter_id, code = excluded.code, joined_at = excluded.joined_at,
        left_at = NULL, fake = excluded.fake, rejoin = excluded.rejoin, label = excluded.label, join_type = excluded.join_type`)
      .run(guild.id, member.id, info.inviterId, info.code, Date.now(), fake ? 1 : 0, rejoin ? 1 : 0, info.label, type);
    return info;
  })();
  joins.set(key, p);
  setTimeout(() => joins.delete(key), 60e3).unref?.();
  return p;
}

/** Placeholders about the inviter, for welcome and goodbye messages. */
function inviteVars(guild, info) {
  const inviterId = info?.inviterId;
  const st = inviterId ? inviterStats(guild.id, inviterId) : null;
  const inviterUser = inviterId ? guild.client.users.cache.get(inviterId) : null;
  const how = { invite: 'an invite', vanity: 'the vanity link', unknown: 'an unknown invite', hidden: 'an invite' }[info?.type] || 'an invite';
  return {
    inviter: inviterUser?.username || (info?.type === 'vanity' ? 'vanity link' : 'unknown'),
    inviterMention: inviterId ? `<@${inviterId}>` : (info?.type === 'vanity' ? 'the vanity link' : 'someone'),
    invites: st ? st.stayed : 0,
    inviteCode: info?.code ? info.code.replace(/^vanity:/, '') : 'unknown',
    inviteLabel: info?.label || '',
    joinType: how,
  };
}

async function inviteLog(guild, text, color) {
  const s = settingsOf(guild.id);
  if (!s.inviteLogChannel) return;
  const actionlog = require('../actionlog');
  const clean = String(text || '').replace(/^[^\w*<]+\s*/, '');
  const key = color === COLORS.danger ? 'invite_delete' : 'invite_make';
  await actionlog.sendDirectCard(guild, s.inviteLogChannel, 'invites', {
    key, guild, short: true, head: clean.slice(0, 350), footer: { extra: [['Server', guild.id]] },
  }, null, { category: 'members' });
}

const hidden = (s, id) => (s.hiddenUsers || []).includes(id) || (s.inviteBlacklist || []).includes(id);
/** Members with a blacklisted role never get invites. */
const roleBlocked = (guild, s, id) => (s.roleBlacklist || []).some((r) => guild.members.cache.get(id)?.roles?.cache?.has(r));

/**
 * The top inviters, as /invite top always counted them (invited members still here, not fake; hidden and blacklisted
 * inviters and blocked roles left out). One source for /invite top and the Invites leaderboard.
 */
function topInviters(guild, limit = 10) {
  const s = settingsOf(guild.id);
  return db.prepare(`SELECT inviter_id, COUNT(*) AS total, SUM(CASE WHEN left_at IS NULL AND fake = 0 THEN 1 ELSE 0 END) AS stayed
    FROM invite_joins WHERE guild_id = ? AND inviter_id IS NOT NULL GROUP BY inviter_id ORDER BY stayed DESC, total DESC, inviter_id LIMIT ?`).all(guild.id, Math.max(40, limit * 4))
    .filter((r) => !hidden(s, r.inviter_id) && !roleBlocked(guild, s, r.inviter_id) && r.stayed > 0).slice(0, limit);
}

module.exports = {
  topInviters,
  name: 'invites',
  resolveJoin,
  inviteVars,
  commands: [
    {
      data: new SlashCommandBuilder().setName('invites').setDescription('Invite tracking')
        .addSubcommand((s) => s.setName('count').setDescription('How many people someone invited')
          .addUserOption((o) => o.setName('member').setDescription('Who (default: you)')))
        .addSubcommand((s) => s.setName('who').setDescription('Who invited this member?')
          .addUserOption((o) => o.setName('member').setDescription('Member').setRequired(true)))
        .addSubcommand((s) => s.setName('top').setDescription('Invite leaderboard')),
      async execute(i) {
        const s = settingsOf(i.guildId);
        const sub = i.options.getSubcommand();
        if (sub === 'count') {
          const user = i.options.getUser('member') || i.user;
          const st = inviterStats(i.guildId, user.id);
          if (st.blacklisted || roleBlocked(i.guild, s, user.id)) return i.reply({ content: `${user}’s invites don’t count on this server.`, allowedMentions: { parse: [] } });
          return i.reply({ embeds: [embed(COLORS.primary).setDescription(`📨 ${user} has **${st.stayed}** invite${st.stayed === 1 ? '' : 's'} (${st.total} joined, ${st.left} left, ${st.fake} fake).`)] });
        }
        if (sub === 'who') {
          const user = i.options.getUser('member');
          const r = db.prepare('SELECT * FROM invite_joins WHERE guild_id = ? AND user_id = ?').get(i.guildId, user.id);
          const text = !r ? `I don’t know how ${user} joined (they joined before invite tracking was on).`
            : r.inviter_id ? `${user} joined <t:${Math.floor(r.joined_at / 1000)}:R> with invite \`${r.code}\`${r.label ? ` (“${r.label}”)` : ''} from <@${r.inviter_id}>.${r.fake ? ' *(counted as fake)*' : ''}`
              : `${user} joined <t:${Math.floor(r.joined_at / 1000)}:R> ${r.code ? `with \`${r.code.replace('vanity:', '')}\` (vanity link)` : 'with an unknown invite (e.g. Server Discovery)'}.`;
          return i.reply({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        }
        const rows = topInviters(i.guild, 10); // one source with the Invites leaderboard (src/boards.js)
        const medals = ['🥇', '🥈', '🥉'];
        const text = rows.map((r, n) => `${medals[n] || `**${n + 1}.**`} <@${r.inviter_id}>: **${r.stayed}**`).join('\n') || 'No invites tracked yet.';
        return i.reply({ embeds: [embed(COLORS.primary).setTitle('📨 Top inviters').setDescription(text)], allowedMentions: { parse: [] } });
      },
    },
  ],
  events: {
    async inviteCreate(invite) {
      const map = cache.get(invite.guild.id);
      if (map) map.set(invite.code, { uses: invite.uses || 0, inviterId: invite.inviterId || invite.inviter?.id || null, maxUses: invite.maxUses || 0 });
      const s = settingsOf(invite.guild.id);
      if (s.logCreated) {
        await inviteLog(invite.guild, `🔗 **Invite created:** \`${invite.code}\` by ${invite.inviter ?? 'unknown'} for ${invite.channel ?? 'a channel'}\n`
          + `Uses: ${invite.maxUses || '∞'} · Expires: ${invite.maxAge ? `<t:${Math.floor((Date.now() + invite.maxAge * 1000) / 1000)}:R>` : 'never'}`, COLORS.success);
      }
    },
    async inviteDelete(invite) {
      // Keep it for a moment: a one-use invite is deleted right when it is used
      const old = cache.get(invite.guild.id)?.get(invite.code);
      setTimeout(() => cache.get(invite.guild.id)?.delete(invite.code), 5000);
      const s = settingsOf(invite.guild.id);
      if (s.logDeleted) {
        const logs = await invite.guild.fetchAuditLogs({ type: AuditLogEvent.InviteDelete, limit: 3 }).catch(() => null);
        const by = logs?.entries.find((e) => e.target?.code === invite.code)?.executor;
        await inviteLog(invite.guild, `🗑️ **Invite deleted:** \`${invite.code}\` in ${invite.channel ?? 'a channel'}${by ? ` by ${by}` : ''}${old ? ` · used ${old.uses} time(s)${old.inviterId ? ` · made by <@${old.inviterId}>` : ''}` : ''}`, COLORS.danger);
      }
    },
    async guildMemberAdd(member) {
      const { guild } = member;
      const info = await resolveJoin(member);
      if (!info) return;
      const s = settingsOf(guild.id);

      // Invite label role
      if (info.labelRole) {
        const role = guild.roles.cache.get(info.labelRole);
        if (canManageRole(guild, role)) await member.roles.add(role, `Joined with invite “${info.label}”`).catch(() => {});
      }

      const ch = await getTextChannel(guild, s.logChannel);
      if (!ch) return;
      const ageDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400e3);
      const isNew = s.newAccountDays > 0 && ageDays < s.newAccountDays;
      let how = 'with an unknown invite';
      if (info.type === 'hidden') how = '(I can’t see invites: give the bot **Manage Server**)';
      else if (info.type === 'vanity') how = 'with the vanity link';
      else if (info.type === 'invite') {
        const st = info.inviterId ? inviterStats(guild.id, info.inviterId) : null;
        how = `with \`${info.code}\`${info.label ? ` (“${info.label}”)` : ''}${info.inviterId ? ` from <@${info.inviterId}> (${st.stayed} invite${st.stayed === 1 ? '' : 's'})` : ''}`;
      }
      const flags = [isNew ? '⚠️ **new account**' : null, info.fake ? '🚫 counted as fake' : null, info.rejoin ? '🔁 rejoined' : null].filter(Boolean).join(' · ');
      const LC = require('../logcard');
      const actionlog = require('../actionlog');
      const joinLines = [`Account created <t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`];
      if (flags) joinLines.push(flags);
      await actionlog.sendDirectCard(guild, s.logChannel, 'memberJoin', {
        key: 'join', guild, short: true,
        head: `${LC.B(member, guild)} joined ${how}`,
        lines: joinLines,
        footer: { account: member.user.username, user: member.id, extra: info.inviterId ? [['Inviter', info.inviterId]] : [] },
        avatar: member.user.displayAvatarURL?.({ size: 64 }) || null,
        authorName: LC.displayName(member, guild),
        target: { userId: member.id },
      }, null, { category: 'members', targetId: member.id, actorId: info.inviterId || null });
    },
    async guildMemberRemove(member) {
      db.prepare('UPDATE invite_joins SET left_at = ? WHERE guild_id = ? AND user_id = ?').run(Date.now(), member.guild.id, member.id);
    },
  },
  async onSave(guild, values) {
    if (values.enabled) {
      const snap = await snapshot(guild);
      if (snap) cache.set(guild.id, snap);
    }
  },
  async init(client) {
    // A question per server, so beside the rest of the start
    const all = require('../fairly').servers(client, 'invites: at the start', async (guild) => {
      if (!getSettings(guild.id).invites.enabled) return;
      const snap = await snapshot(guild);
      if (snap) cache.set(guild.id, snap);
    });
    if (client.guilds.cache.size < 10) await all;
  },
  dashboard: {
    info(guild) {
      const s = settingsOf(guild.id);
      const rows = db.prepare(`SELECT inviter_id, SUM(CASE WHEN left_at IS NULL AND fake = 0 THEN 1 ELSE 0 END) AS stayed FROM invite_joins
        WHERE guild_id = ? AND inviter_id IS NOT NULL GROUP BY inviter_id ORDER BY stayed DESC LIMIT 30`).all(guild.id)
        .filter((r) => !hidden(s, r.inviter_id) && !roleBlocked(guild, s, r.inviter_id) && r.stayed > 0).slice(0, 10);
      return {
        top: rows.map((r, n) => `${n + 1}. ${guild.client.users.cache.get(r.inviter_id)?.username || r.inviter_id}: ${r.stayed}`),
      };
    },
  },
  _internal: { findUsed, inviterStats, labelFor, cache, joins },
};
