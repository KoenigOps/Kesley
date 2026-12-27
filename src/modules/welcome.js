/**
 * Welcome & goodbye messages (Invite Tracker style) and autoroles.
 * A message can depend on how someone joined: a normal invite, the vanity link, an unknown invite,
 * or an invite with a label (set under Invite tracking → Labels).
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { db, getSettings } = require('../db');
const { COLORS, embed, fill, getTextChannel, addRoles, canManageRole, parseEmoji } = require('../util');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)

db.exec(`CREATE TABLE IF NOT EXISTS delayed_roles (
  guild_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  due_at   INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
)`);

const baseVars = (member) => ({
  user: `${member}`,
  username: member.user.username,
  server: member.guild.name,
  memberCount: member.guild.memberCount,
});

const parseColor = (hex, fallback) => (/^#?[0-9a-f]{6}$/i.test(String(hex || '').trim()) ? parseInt(String(hex).trim().replace('#', ''), 16) : fallback);
const isUrl = (u) => /^https:\/\/\S+$/i.test(String(u || '').trim());

/** Join info + inviter placeholders (empty values when invite tracking is off). */
async function inviteInfo(member, leaving = false) {
  const invites = member.client?.modules?.get('invites');
  if (!invites || !getSettings(member.guild.id).invites?.enabled) return { info: null, vars: invites ? invites.inviteVars(member.guild, null) : {} };
  let info = null;
  if (leaving) {
    const r = db.prepare('SELECT * FROM invite_joins WHERE guild_id = ? AND user_id = ?').get(member.guild.id, member.id);
    if (r) info = { type: r.join_type || (r.inviter_id ? 'invite' : r.code ? 'vanity' : 'unknown'), code: r.code, inviterId: r.inviter_id, label: r.label };
  } else {
    info = await Promise.race([invites.resolveJoin(member), new Promise((r) => setTimeout(() => r(null), 4000))]);
  }
  return { info, vars: invites.inviteVars(member.guild, info) };
}

/** Which text to use: per label, then per join type, then the normal message. */
function pickText(s, info, goodbye) {
  const labelRows = goodbye ? s.goodbyeLabelMessages : s.labelMessages;
  const byLabel = info?.label && (labelRows || []).find((r) => r.label && r.label.toLowerCase() === info.label.toLowerCase() && r.message);
  if (byLabel) return byLabel.message;
  const normal = goodbye ? s.goodbyeMessage : s.message;
  if (info?.type === 'vanity') return (goodbye ? s.goodbyeVanityMessage : s.vanityMessage) || normal;
  if (info && (info.type === 'unknown' || info.type === 'hidden')) return (goodbye ? s.goodbyeUnknownMessage : s.unknownMessage) || normal;
  return normal;
}

/** Builds a welcome or goodbye message in the chosen style. */
function build(s, text, member, { goodbye = false, test = false } = {}) {
  const banner = !goodbye && s.bannerEnabled && isUrl(s.bannerUrl) ? s.bannerUrl.trim() : null;
  const mention = goodbye ? [] : [member.id];
  if (s.style === 'text') {
    return { content: `${test ? '🧪 **Test message**\n' : ''}${text}${banner ? `\n${banner}` : ''}`.slice(0, 2000), allowedMentions: mentions.forMembers(test ? [] : mention, s, {}, member.guild?.id) }; // s.notifyMember
  }
  const e = embed(parseColor(s.embedColor, goodbye ? COLORS.neutral : COLORS.primary)).setDescription(text.slice(0, 4000));
  if (!goodbye && s.embedTitle) e.setTitle(fill(s.embedTitle, baseVars(member)).slice(0, 256));
  if (s.showAvatar) e.setThumbnail(member.user.displayAvatarURL({ size: 256 }));
  if (banner) e.setImage(banner);
  if (test) e.setFooter({ text: '🧪 Test message from the dashboard' });
  return { content: goodbye ? undefined : `${member}`, embeds: [e], allowedMentions: mentions.forMembers(test ? [] : mention, s, {}, member.guild?.id) };
}

async function giveAutoRoles(member) {
  const s = getSettings(member.guild.id).welcome;
  const roles = s.autoRoles.map((id) => member.guild.roles.cache.get(id)).filter((r) => canManageRole(member.guild, r));
  // A role with a "Remove after" gets its end saved first (src/timedroles.js)
  const timed = require('../timedroles');
  for (const e of s.autoRoleEnds || []) {
    const role = roles.find((r) => r.id === e.role);
    if (role && !timed.refusal(member.guild, role)) timed.note(member.guild, member, role.id, timed.msOf(e.after), { source: 'join' });
  }
  if (roles.length) await addRoles(member, roles, 'Autorole').catch(() => {}); // one by one
}

async function sendWelcome(member, { test = false } = {}) {
  const s = getSettings(member.guild.id).welcome;
  const ch = await getTextChannel(member.guild, s.channel);
  if (!ch) return null;
  const { info, vars } = test ? { info: null, vars: { ...member.client?.modules?.get('invites')?.inviteVars(member.guild, null), inviter: 'Max', inviterMention: '@inviter', invites: 7, inviteCode: 'abc123' } } : await inviteInfo(member);
  const text = fill(pickText(s, info, false), { ...baseVars(member), ...vars });
  const msg = await ch.send(build(s, text, member, { test })).catch(() => null);
  const emoji = parseEmoji(s.reactEmoji);
  if (msg && emoji) await msg.react(typeof emoji === 'string' ? emoji : emoji.id).catch(() => {});
  return msg;
}

async function sendGoodbye(member, { test = false } = {}) {
  const s = getSettings(member.guild.id).welcome;
  const ch = await getTextChannel(member.guild, s.goodbyeChannel || s.channel);
  if (!ch) return null;
  const { info, vars } = test ? { info: null, vars: { inviter: 'Max', inviterMention: '@inviter', invites: 7, inviteCode: 'abc123', inviteLabel: '', joinType: 'an invite' } } : await inviteInfo(member, true);
  const text = fill(pickText(s, info, true), { ...baseVars(member), ...vars });
  return ch.send(build(s, text, member, { goodbye: true, test })).catch(() => null);
}

/** Sends the welcome message and gives (or schedules) the autoroles. Called on join, or after verifying. */
async function welcome(member) {
  const s = getSettings(member.guild.id).welcome;
  if (!s.enabled) return;
  if (s.autoRoleDelayMinutes > 0) {
    db.prepare('INSERT OR REPLACE INTO delayed_roles (guild_id, user_id, due_at) VALUES (?, ?, ?)')
      .run(member.guild.id, member.id, Date.now() + s.autoRoleDelayMinutes * 60e3);
  } else {
    await giveAutoRoles(member);
  }
  if (s.welcomeEnabled !== false) await sendWelcome(member);
}

/** True when the Verification module should trigger the welcome instead of the join. */
function waitsForVerify(guildId) {
  const v = getSettings(guildId).verify;
  return Boolean(v?.enabled && v.welcomeAfterVerify && v.verifiedRole);
}

async function testMember(guild, user) {
  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member) throw Object.assign(new Error('You need to be in the server to get a test message.'), { expose: true });
  return member;
}

module.exports = {
  name: 'welcome',
  commands: [],
  welcome,
  events: {
    async guildMemberAdd(member) {
      if (waitsForVerify(member.guild.id)) return; // sent by the Verification module later
      await welcome(member);
    },
    async guildMemberRemove(member) {
      db.prepare('DELETE FROM delayed_roles WHERE guild_id = ? AND user_id = ?').run(member.guild.id, member.id);
      if (getSettings(member.guild.id).welcome.goodbyeEnabled) await sendGoodbye(member);
    },
  },
  init(client) {
    timers.every('welcome: delayed roles', async () => {
      const due = db.prepare('SELECT * FROM delayed_roles WHERE due_at <= ?').all(Date.now());
      await fairly.rows(client, 'delayed roles', due, async (row, guild) => {
        db.prepare('DELETE FROM delayed_roles WHERE guild_id = ? AND user_id = ?').run(row.guild_id, row.user_id);
        const member = await guild.members.fetch(row.user_id).catch(() => null);
        if (member) await giveAutoRoles(member);
      });
    }, 30e3).unref();
  },
  dashboard: {
    actions: {
      async testWelcome(guild, user) {
        const msg = await sendWelcome(await testMember(guild, user), { test: true });
        if (!msg) throw Object.assign(new Error('Pick a welcome channel (and save) first.'), { expose: true });
        return 'Test welcome message sent. Check the channel in Discord.';
      },
      async testGoodbye(guild, user) {
        const msg = await sendGoodbye(await testMember(guild, user), { test: true });
        if (!msg) throw Object.assign(new Error('Pick a goodbye or welcome channel (and save) first.'), { expose: true });
        return 'Test goodbye message sent. Check the channel in Discord.';
      },
    },
  },
  _internal: { build, waitsForVerify, parseColor, pickText },
};
