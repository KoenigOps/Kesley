/**
 * /serverinfo and /userinfo: a richer card with buttons for roles, icon/avatar and banner. Buttons: utility:si:<what>
 * and utility:ui:<what>:<userId>. Their answers are private to whoever presses them.
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits, ChannelType } = require('discord.js');
const { COLORS, embed, fitEmbeds, pageLines } = require('./util');
const { getSettings } = require('./db');

const ts = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
const date = (ms) => `${ts(ms, 'D')} (${ts(ms)})`;
const eph = (p) => ({ ...p, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const btn = (id, label, emoji, disabled = false) => new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(ButtonStyle.Secondary).setDisabled(disabled);

/** Image links in every format Discord offers. */
function formats(urlOf, animated) {
  const list = ['png', 'jpg', 'webp', ...(animated ? ['gif'] : [])];
  return list.map((f) => `[${f.toUpperCase()}](${urlOf({ extension: f, size: 4096 })})`).join(' · ');
}

// The permissions worth mentioning on a member card, most powerful first
const KEY_PERMS = [
  ['Administrator', 'Administrator'], ['ManageGuild', 'Manage Server'], ['ManageRoles', 'Manage Roles'], ['ManageChannels', 'Manage Channels'],
  ['BanMembers', 'Ban Members'], ['KickMembers', 'Kick Members'], ['ModerateMembers', 'Timeout Members'], ['ManageMessages', 'Manage Messages'],
  ['ManageWebhooks', 'Manage Webhooks'], ['ManageNicknames', 'Manage Nicknames'], ['ViewAuditLog', 'View Audit Log'], ['MentionEveryone', 'Mention Everyone'],
  ['ManageGuildExpressions', 'Manage Expressions'], ['ManageEvents', 'Manage Events'], ['ManageThreads', 'Manage Threads'], ['MoveMembers', 'Move Members'],
];

function keyPermissions(member) {
  if (!member?.permissions) return [];
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return ['Administrator (all permissions)'];
  return KEY_PERMS.filter(([p]) => member.permissions.has(PermissionFlagsBits[p])).map(([, label]) => label);
}

/** "Server owner", "Moderator", "Server booster"… */
function acknowledgements(member, user, guild) {
  const out = [];
  const owner = require('./guard').ownerId();
  if (owner && user.id === owner) out.push('🤖 Bot owner');
  if (guild.ownerId === user.id) out.push('👑 Server owner');
  if (member) {
    if (member.permissions.has(PermissionFlagsBits.Administrator)) out.push('🛡️ Server admin');
    else if (member.permissions.has(PermissionFlagsBits.ManageGuild)) out.push('🛠️ Server manager');
    else {
      const mod = getSettings(guild.id).moderation || {};
      const isMod = (mod.modRoles || []).some((r) => member.roles.cache.has(r))
        || member.permissions.has(PermissionFlagsBits.BanMembers) || member.permissions.has(PermissionFlagsBits.ModerateMembers);
      if (isMod) out.push('🔨 Moderator');
    }
    if (member.premiumSinceTimestamp) out.push(`💎 Server booster since ${ts(member.premiumSinceTimestamp, 'D')}`);
  }
  if (user.bot) out.push('⚙️ Bot');
  return out;
}

// ---------- /serverinfo ----------
function serverCard(g) {
  const ch = g.channels.cache;
  const count = (t) => ch.filter((c) => c.type === t).size;
  const e = embed(COLORS.primary).setTitle(g.name).setThumbnail(g.iconURL({ size: 256 }))
    .setDescription(g.description || null)
    .addFields(
      { name: 'Owner', value: `<@${g.ownerId}>`, inline: true },
      { name: 'Created', value: date(g.createdTimestamp), inline: true },
      { name: 'Members', value: `${g.memberCount}`, inline: true },
      { name: `Channels (${ch.size})`, value: `💬 ${count(ChannelType.GuildText)} text · 🔊 ${count(ChannelType.GuildVoice)} voice · 📁 ${count(ChannelType.GuildCategory)} categories${count(ChannelType.GuildForum) ? ` · 🗂️ ${count(ChannelType.GuildForum)} forums` : ''}`, inline: false },
      { name: 'Roles', value: `${g.roles.cache.size - 1}`, inline: true },
      { name: 'Emojis & stickers', value: `${g.emojis.cache.size} · ${g.stickers?.cache?.size ?? 0}`, inline: true },
      { name: 'Boosts', value: `${g.premiumSubscriptionCount || 0} (level ${g.premiumTier})`, inline: true },
      { name: 'Verification level', value: ['None', 'Low', 'Medium', 'High', 'Highest'][g.verificationLevel] || '?', inline: true },
    )
    .setFooter({ text: `ID: ${g.id}` });
  if (g.bannerURL()) e.setImage(g.bannerURL({ size: 1024 }));
  const row = new ActionRowBuilder().addComponents(
    btn('utility:si:roles', 'Roles', '🏷️'),
    btn('utility:si:icon', 'Icon', '🖼️', !g.icon),
    btn('utility:si:banner', 'Banner', '🏳️', !g.banner && !g.splash),
  );
  return { embeds: [e], components: [row], allowedMentions: { parse: [] } };
}

const ROLE_MESSAGES = 5; // a role list is sent in at most this many private messages
/**
 * A long list of roles as embeds, one embed per message. Discord refuses a message whose embeds together hold more than
 * 6000 characters, and a server can have 250 roles, so each page is its own message of about 4000 characters. Past
 * ROLE_MESSAGES messages the list ends with "…and N more roles".
 */
function roleEmbeds(lines, title, color = COLORS.primary) {
  const { pages, hidden } = pageLines(lines, { limit: 3800, maxPages: ROLE_MESSAGES });
  if (!pages.length) pages.push('_No roles._');
  if (hidden) pages[pages.length - 1] += `\n…and ${hidden} more role${hidden === 1 ? '' : 's'}. Staff can see every role in Server Settings → Roles.`;
  return pages.map((p, n) => {
    const e = embed(color).setTitle(n ? `${title.split(' (')[0]} (continued)` : title).setDescription(p);
    if (pages.length > 1) e.setFooter({ text: `Page ${n + 1} of ${pages.length}` });
    return fitEmbeds([e])[0];
  });
}
/** Sends embeds as private messages: the first as the reply, the others as private follow-ups, in order. */
async function replyInPages(i, embeds) {
  const [first, ...rest] = embeds;
  await i.reply(eph({ embeds: [first] }));
  for (const e of rest) await i.followUp(eph({ embeds: [e] }));
}

function roleList(g) {
  const roles = [...g.roles.cache.values()].filter((r) => r.id !== g.id).sort((a, b) => b.position - a.position);
  return roleEmbeds(roles.map((r) => `${r} \`${r.name}\` · ${r.members.size}`), `Roles (${roles.length}) · members with it`);
}

async function serverButton(i, [what]) {
  const g = i.guild;
  if (what === 'roles') return replyInPages(i, roleList(g));
  if (what === 'icon') {
    if (!g.icon) return i.reply(eph({ content: 'This server has no icon.' }));
    // Server icon grab: a button that hands the icon to /image, like right-click → Use this image. Only shown when the picture
    // tools are switched on in this server.
    const imageOn = Boolean(getSettings(i.guildId).image?.enabled);
    const row = imageOn ? [new ActionRowBuilder().addComponents(btn('image:icon', 'Use in /image', '🖼️'))] : [];
    return i.reply(eph({ embeds: [embed(COLORS.primary).setTitle(`${g.name}: icon`).setImage(g.iconURL({ size: 1024 })).setDescription(formats((o) => g.iconURL(o), g.icon.startsWith('a_')))], components: row }));
  }
  if (what === 'banner') {
    const out = [];
    if (g.banner) out.push(embed(COLORS.primary).setTitle(`${g.name}: banner`).setImage(g.bannerURL({ size: 1024 })).setDescription(formats((o) => g.bannerURL(o), g.banner.startsWith('a_'))));
    if (g.splash) out.push(embed(COLORS.primary).setTitle('Invite background').setImage(g.splashURL({ size: 1024 })));
    if (g.discoverySplash) out.push(embed(COLORS.primary).setTitle('Discovery background').setImage(g.discoverySplashURL({ size: 1024 })));
    return i.reply(eph(out.length ? { embeds: out } : { content: 'This server has no banner.' }));
  }
  return undefined;
}

// ---------- /userinfo ----------
async function userCard(i, user, member) {
  const full = await i.client.users.fetch(user.id, { force: true }).catch(() => user); // banner and accent colour need a fresh fetch
  const e = embed(member?.displayColor || full.accentColor || COLORS.primary)
    .setAuthor({ name: `${full.globalName ? `${full.globalName} (@${full.username})` : `@${full.username}`}`, iconURL: full.displayAvatarURL() })
    .setThumbnail((member || full).displayAvatarURL({ size: 256 }))
    .addFields({ name: 'Account created', value: date(full.createdTimestamp), inline: true });
  if (member) {
    e.addFields({ name: 'Joined this server', value: date(member.joinedTimestamp), inline: true });
    if (member.nickname) e.addFields({ name: 'Nickname', value: member.nickname, inline: true });
    const roles = member.roles.cache.filter((r) => r.id !== i.guildId);
    e.addFields({ name: 'Top role', value: roles.size ? `${member.roles.highest}` : 'None', inline: true });
    e.addFields({ name: `Roles`, value: `${roles.size} (press **Roles** to see them)`, inline: true });
    if (member.communicationDisabledUntilTimestamp > Date.now()) e.addFields({ name: 'Timed out until', value: date(member.communicationDisabledUntilTimestamp), inline: true });
    // Roles that end by themselves, for staff (Manage Roles, Manage Server, a moderator role) and the member
    const viewer = i.member;
    const P = require('discord.js').PermissionFlagsBits;
    const staff = viewer?.permissions?.has?.(P.ManageRoles) || viewer?.permissions?.has?.(P.ManageGuild)
      || (require('./db').getSettings(i.guildId).moderation?.modRoles || []).some((r) => viewer?.roles?.cache?.has?.(r));
    const timedLines = (staff || i.user?.id === member.id) ? require('./timedroles').linesFor(i.guild, member) : [];
    if (timedLines.length) e.addFields({ name: '⏳ Timed roles', value: timedLines.join('\n').slice(0, 1024) });
    const perms = keyPermissions(member);
    if (perms.length) e.addFields({ name: 'Key permissions', value: perms.join(', ').slice(0, 1024) });
  } else {
    e.addFields({ name: 'In this server', value: 'No', inline: true });
  }
  const ack = acknowledgements(member, full, i.guild);
  if (ack.length) e.addFields({ name: 'Acknowledgements', value: ack.join('\n') });
  if (full.bannerURL()) e.setImage(full.bannerURL({ size: 1024 }));
  e.setFooter({ text: `ID: ${full.id}` });

  const id = full.id;
  const row = new ActionRowBuilder().addComponents(
    btn(`utility:ui:avatar:${id}`, 'Avatar', '🖼️'),
    btn(`utility:ui:banner:${id}`, 'Banner', '🏳️', !full.banner),
    btn(`utility:ui:savatar:${id}`, 'Server avatar', '🪪', !member?.avatar),
    btn(`utility:ui:sbanner:${id}`, 'Server banner', '🎌', !member?.banner),
    btn(`utility:ui:roles:${id}`, 'Roles', '🏷️', !member || member.roles.cache.size <= 1),
  );
  const rows = [row];
  // Staff buttons in one row: the account score (members only) and the member stats (a private button, never in the
  // public card; anyone may see the button, only staff get an answer)
  const staff = [];
  if (member && canSeeScore(i.member)) staff.push(btn(`utility:ui:score:${id}`, 'Account score (staff)', '🕵️', full.bot));
  if (require('./memberstats').canSee(i.member)) staff.push(btn(`utility:ui:stats:${id}`, 'Member stats (staff)', '📊', full.bot));
  if (staff.length) rows.push(new ActionRowBuilder().addComponents(...staff));
  return { embeds: [e], components: rows, allowedMentions: { parse: [] } };
}

const canSeeScore = (m) => Boolean(m?.permissions?.has?.(PermissionFlagsBits.ModerateMembers) || m?.permissions?.has?.(PermissionFlagsBits.ManageMessages));

async function userButton(i, [what, userId]) {
  const user = await i.client.users.fetch(userId, { force: what === 'banner' }).catch(() => null);
  if (!user) return i.reply(eph({ content: 'I can’t find that user anymore.' }));
  const member = await i.guild.members.fetch(userId).catch(() => null);
  if (what === 'stats') { // the staff block (src/memberstats.js), private to whoever pressed it
    const ms = require('./memberstats');
    if (!ms.canSee(i.member)) return i.reply(eph({ content: 'Only staff can see member stats.' }));
    if (user.bot) return i.reply(eph({ content: 'Bots have no member stats.' }));
    const { embeds } = ms.build(i.guild, user, member);
    return i.reply(eph({ embeds }));
  }
  if (what === 'score') {
    if (!canSeeScore(i.member)) return i.reply(eph({ content: 'Only staff can see account scores.' }));
    if (!member) return i.reply(eph({ content: 'They’re not in this server.' }));
    const sc = require('./accountscore');
    const d = sc.describe(sc.score(member), 12);
    return i.reply(eph({ embeds: [embed(COLORS.neutral).setTitle(`Account score: ${d.title}`)
      .setDescription(`${member} \`${user.username}\`\n\n${d.lines.join('\n') || 'Nothing suspicious found.'}\n\n-# Only you can see this. A high score is a reason to look closer, not proof.`)] }));
  }
  const pic = (title, urlOf, hash) => i.reply(eph({ embeds: [embed(COLORS.primary).setTitle(title).setImage(urlOf({ size: 1024 })).setDescription(formats(urlOf, String(hash || '').startsWith('a_')))] }));
  if (what === 'avatar') return pic(`${user.username}: avatar`, (o) => user.displayAvatarURL(o), user.avatar);
  if (what === 'banner') return user.banner ? pic(`${user.username}: banner`, (o) => user.bannerURL(o), user.banner) : i.reply(eph({ content: 'They have no profile banner.' }));
  if (what === 'savatar') return member?.avatar ? pic(`${user.username}: server avatar`, (o) => member.avatarURL(o), member.avatar) : i.reply(eph({ content: 'They have no avatar of their own for this server.' }));
  if (what === 'sbanner') return member?.banner ? pic(`${user.username}: server banner`, (o) => member.bannerURL(o), member.banner) : i.reply(eph({ content: 'They have no banner of their own for this server.' }));
  if (what === 'roles') {
    if (!member) return i.reply(eph({ content: 'They’re not in this server.' }));
    const roles = [...member.roles.cache.values()].filter((r) => r.id !== i.guildId).sort((a, b) => b.position - a.position);
    // The whole list in private messages of at most 6000 characters each, never cut in the middle of a role
    return replyInPages(i, roleEmbeds(roles.map((r) => `${r} \`${r.name}\``), `${user.username}: roles (${roles.length})`, member.displayColor || COLORS.primary));
  }
  return undefined;
}

module.exports = { serverCard, serverButton, userCard, userButton, keyPermissions, acknowledgements, roleList, roleEmbeds };
