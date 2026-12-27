/**
 * Verification gate.
 *  - button:  one click gives the Verified role
 *  - code:    the bot shows a code (only to that member) that they type into a pop-up form
 *  - website: the member logs in on the dashboard website and passes a check there
 *             (with a Cloudflare Turnstile captcha if TURNSTILE_SITE_KEY / TURNSTILE_SECRET are set)
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('../forget'); // per-member times are not kept forever
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const crypto = require('node:crypto');
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType,
} = require('discord.js');
const config = require('../config');
const { db, getSettings } = require('../db');
const { COLORS, embed, getTextChannel, canManageRole } = require('../util');
const { reportError } = require('../errors');
const { fill, parseEmoji } = require('../util');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const codes = perServer(new Map()); // guild:user -> { code, expires, tries }
const lockouts = perServer(new Map()); // guild:user -> until

const DIGIT_EMOJI = ['0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];
/** Shows a code as emoji so it is easy for people and a little harder for simple bots. */
const showCode = (code) => [...code].map((ch) => (/\d/.test(ch)
  ? DIGIT_EMOJI[Number(ch)]
  : String.fromCodePoint(0x1f1e6 + ch.charCodeAt(0) - 65))).join(' ');

const makeCode = () => Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');

async function log(guild, text) {
  const chId = getSettings(guild.id).verify.logChannel;
  if (!chId) return;
  const actionlog = require('../actionlog');
  const clean = String(text || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');
  await actionlog.sendDirectCard(guild, chId, 'verify', {
    key: 'verify', guild, short: true,
    head: clean.slice(0, 350),
    footer: { extra: [['Server', guild.id]] },
  }, null, { category: 'members' });
}

/**
 * Gives the Verified role. Used by the buttons and by the website.
 * @returns {Promise<{ok: boolean, message: string}>}
 */
async function verifyMember(guild, userId, method, { joined = false } = {}) {
  const s = getSettings(guild.id).verify;
  if (!s.enabled) return { ok: false, message: 'Verification is switched off in this server.' };
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return { ok: false, message: `You’re not a member of ${guild.name}. Join the server first.` };
  const role = s.verifiedRole && guild.roles.cache.get(s.verifiedRole);
  if (!role) return { ok: false, message: 'No Verified role is set up yet. Please tell a staff member.' };
  if (!canManageRole(guild, role)) {
    reportError('verify › give role', new Error(`Can’t give @${role.name}: move the bot’s role above it and give it Manage Roles`), guild);
    return { ok: false, message: 'The bot can’t give the Verified role. Please tell a staff member.' };
  }
  if (member.roles.cache.has(role.id)) return { ok: true, message: 'You’re already verified. 👍' };
  await member.roles.add(role, `Verified (${method})`);
  const unverified = s.unverifiedRole && guild.roles.cache.get(s.unverifiedRole);
  if (unverified && member.roles.cache.has(unverified.id) && canManageRole(guild, unverified)) {
    await member.roles.remove(unverified, 'Verified').catch(() => {});
  }
  const waited = db.prepare('DELETE FROM verify_pending WHERE guild_id = ? AND user_id = ?').run(guild.id, userId).changes > 0;
  // "member joins" rules waited for this. Only for somebody who joined with Verification on and hadn't got in yet
  // (verifying again later, after the role was taken away, is no new join)
  if (waited || joined) require('../triggers').onVerified(member);
  const age = Math.floor((Date.now() - member.user.createdTimestamp) / 86400e3);
  log(guild, `✅ ${member} verified (${method}) · account ${age} day${age === 1 ? '' : 's'} old`);
  require('../httpevents').emit(guild, 'verification', 'verification.passed', { user: { id: member.id, username: member.user.username }, method, accountAgeDays: age });
  if (s.welcomeAfterVerify) await guild.client.modules?.get('welcome')?.welcome(member).catch((e) => reportError('verify › welcome', e, guild));
  return { ok: true, message: fill(s.successMessage || '✅ You’re verified! Welcome to **{server}**.', { server: guild.name, user: `${member}`, username: member.user.username }) };
}

function panel(guild) {
  const s = getSettings(guild.id).verify;
  const e = embed(COLORS.success).setTitle(s.panelTitle || 'Verify').setDescription(s.panelMessage || 'Click the button below to verify.');
  const row = new ActionRowBuilder();
  if (s.method === 'website') {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel((s.buttonLabel && s.buttonLabel !== 'Verify' ? s.buttonLabel : 'Verify on the website').slice(0, 80)).setEmoji('🌐').setURL(`${config.dashboard.url}/verify/${guild.id}`));
  } else {
    const b = new ButtonBuilder().setCustomId('verify:start').setStyle(ButtonStyle.Success).setLabel((s.buttonLabel || 'Verify').slice(0, 80));
    const emoji = parseEmoji(s.buttonEmoji);
    if (emoji) b.setEmoji(emoji);
    row.addComponents(b);
  }
  return { embeds: [e], components: [row] };
}

module.exports = {
  name: 'verify',
  verifyMember,
  commands: [
    {
      data: new SlashCommandBuilder().setName('verify').setDescription('Verification')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((s) => s.setName('panel').setDescription('Post the verify panel')
          .addChannelOption((o) => o.setName('channel').setDescription('Where (default: here)').addChannelTypes(ChannelType.GuildText)))
        .addSubcommand((s) => s.setName('member').setDescription('Verify a member by hand')
          .addUserOption((o) => o.setName('member').setDescription('The member to verify').setRequired(true))),
      async execute(i) {
        const s = getSettings(i.guildId).verify;
        if (i.options.getSubcommand() === 'member') {
          const user = i.options.getUser('member');
          await early(i, { private: true }); // giving and taking the roles come first
          const r = await verifyMember(i.guild, user.id, `by ${i.user.username}`);
          return answer(i, { content: r.ok ? `✅ ${user} is verified.` : `❌ ${r.message}`, flags: MessageFlags.Ephemeral });
        }
        if (!s.verifiedRole) return i.reply({ content: '❌ First choose the Verified role on the dashboard (Verification card).', flags: MessageFlags.Ephemeral });
        if (s.method === 'website' && !config.dashboard.url.startsWith('https')) {
          return i.reply({ content: '❌ The website method needs the dashboard on https.', flags: MessageFlags.Ephemeral });
        }
        const ch = i.options.getChannel('channel') || i.channel;
        await early(i, { private: true });
        await ch.send(panel(i.guild));
        return answer(i, { content: `✅ Verify panel posted in ${ch}.`, flags: MessageFlags.Ephemeral });
      },
    },
  ],
  components: {
    async start(i) {
      const s = getSettings(i.guildId).verify;
      const key = `${i.guildId}:${i.user.id}`;
      if (s.method === 'website') {
        return i.reply({ content: `🌐 Verify here: ${config.dashboard.url}/verify/${i.guildId}`, flags: MessageFlags.Ephemeral });
      }
      if (s.method === 'button') {
        const r = await verifyMember(i.guild, i.user.id, 'button');
        return i.reply({ content: r.message, flags: MessageFlags.Ephemeral });
      }
      // code
      const until = lockouts.get(key) || 0;
      if (until > Date.now()) return i.reply({ content: `⏳ Too many wrong tries. Try again <t:${Math.ceil(until / 1000)}:R>.`, flags: MessageFlags.Ephemeral });
      const code = makeCode();
      codes.set(key, { code, expires: Date.now() + 5 * 60e3, tries: 0 });
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('verify:enter').setStyle(ButtonStyle.Primary).setLabel('Type the code'),
      );
      return i.reply({
        content: `Your code is:\n# ${showCode(code)}\nClick the button and type these 5 characters (letters and numbers). The code works for 5 minutes.`,
        components: [row],
        flags: MessageFlags.Ephemeral,
      });
    },
    async enter(i) {
      const modal = new ModalBuilder().setCustomId('verify:check').setTitle('Verification').addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('code').setLabel('Code').setStyle(TextInputStyle.Short)
          .setMinLength(5).setMaxLength(12).setRequired(true)),
      );
      return i.showModal(modal);
    },
    async check(i) {
      const key = `${i.guildId}:${i.user.id}`;
      const entry = codes.get(key);
      if (!entry || entry.expires < Date.now()) {
        codes.delete(key);
        return i.reply({ content: '⌛ That code expired. Click **Verify** again for a new one.', flags: MessageFlags.Ephemeral });
      }
      const typed = i.fields.getTextInputValue('code').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (typed !== entry.code) {
        const s = getSettings(i.guildId).verify;
        const max = s.codeAttempts || 3;
        const wait = s.lockoutMinutes || 5;
        entry.tries += 1;
        if (entry.tries >= max) {
          codes.delete(key);
          lockouts.set(key, Date.now() + wait * 60e3);
          forgetOld(lockouts, 0); // a lockout whose end has passed means nothing any more
          log(i.guild, `❌ ${i.user} typed a wrong code ${max} time${max === 1 ? '' : 's'}`, COLORS.warning);
          require('../httpevents').emit(i.guild, 'verification', 'verification.failed', { user: { id: i.user.id, username: i.user.username }, reason: `Wrong code ${max} times` });
          return i.reply({ content: `❌ Wrong ${max} time${max === 1 ? '' : 's'}. Wait ${wait} minute${wait === 1 ? '' : 's'} and try again.`, flags: MessageFlags.Ephemeral });
        }
        const left = max - entry.tries;
        return i.reply({ content: `❌ That’s not right. ${left} tr${left === 1 ? 'y' : 'ies'} left. Click **Type the code** again.`, flags: MessageFlags.Ephemeral });
      }
      codes.delete(key);
      const r = await verifyMember(i.guild, i.user.id, 'code');
      return i.reply({ content: r.message, flags: MessageFlags.Ephemeral });
    },
  },
  events: {
    async guildMemberAdd(member) {
      if (member.user.bot) return;
      const s = getSettings(member.guild.id).verify;
      // Only new accounts have to verify: older accounts are let in at once.
      if (s.onlyNewAccountsDays > 0 && Date.now() - member.user.createdTimestamp >= s.onlyNewAccountsDays * 86400e3) {
        await verifyMember(member.guild, member.id, `automatic: account older than ${s.onlyNewAccountsDays} days`, { joined: true }).catch((e) => reportError('verify › auto', e, member.guild));
        return;
      }
      const unverified = s.unverifiedRole && member.guild.roles.cache.get(s.unverifiedRole);
      // Written down before the role is given: who verifies while Discord is still busy with it is waited for too
      db.prepare('INSERT OR REPLACE INTO verify_pending (guild_id, user_id, joined_at) VALUES (?, ?, ?)').run(member.guild.id, member.id, Date.now());
      if (unverified && canManageRole(member.guild, unverified)) await member.roles.add(unverified, 'Not verified yet').catch(() => {});
    },
    async guildMemberRemove(member) {
      db.prepare('DELETE FROM verify_pending WHERE guild_id = ? AND user_id = ?').run(member.guild.id, member.id);
    },
  },
  init(client) {
    // Kick members who didn't verify in time
    timers.every('verification: kick unverified', async () => {
      const rows = db.prepare('SELECT * FROM verify_pending').all();
      await fairly.rows(client, 'kick unverified', rows, async (row, guild) => {
        const s = getSettings(guild.id).verify;
        if (!s.enabled || !s.kickAfterHours || Date.now() - row.joined_at < s.kickAfterHours * 3600e3) return;
        db.prepare('DELETE FROM verify_pending WHERE guild_id = ? AND user_id = ?').run(row.guild_id, row.user_id);
        const member = await guild.members.fetch(row.user_id).catch(() => null);
        if (!member || (s.verifiedRole && member.roles.cache.has(s.verifiedRole)) || !member.kickable) return;
        await member.user.send(`You were removed from **${guild.name}** because you didn’t verify within ${s.kickAfterHours} hours. You’re welcome to join again.`).catch(() => {});
        await member.kick('Did not verify in time').catch((e) => reportError('verify › kick', e, guild));
        require('../httpevents').emit(guild, 'verification', 'verification.failed', { user: { id: member.id, username: member.user.username }, reason: 'Did not verify in time' });
        log(guild, `👢 ${member.user.tag} was kicked: didn’t verify within ${s.kickAfterHours}h`, COLORS.warning);
      });
    }, 10 * 60e3).unref();
  },
  _internal: { showCode, makeCode, panel, codes, lockouts },
};
