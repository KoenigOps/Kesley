/**
 * Giveaways (like Dyno): made with /giveaway start or on the website, with a start time, buttons or a 🎉 reaction,
 * prize details and a picture, DM to winners, a winners role, a role to mention, daily extra entries, bonus entries per
 * role, allowed/ignored roles and a public page.
 */
const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const { reportError } = require('../errors'); // a planned giveaway that can't be posted shows in Bot errors
const {
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags,
} = require('discord.js');
const { db, getSettings } = require('../db');
const {
  COLORS, embed, parseDuration, getTextChannel, canManageRole, formatDuration, untilText, durationHelp, postProblem,
} = require('../util');
const { defineMessages } = require('../messages');
const http = require('../httpevents');
const config = require('../config');
const mentions = require('../mentions'); // quiet mentions (the module's "Notify" switch)

const T = defineMessages('giveaways', {
  win: { command: 'giveaway', label: 'Winner announcement', default: '🎊 Congratulations {winners}! You won **{prize}**!', vars: ['winners', 'prize', 'host'] },
  none: { command: 'giveaway', label: 'When nobody entered', default: 'No one entered the giveaway for **{prize}**.', vars: ['prize'] },
  reroll: { command: 'giveaway', label: 'After a reroll', default: '🔁 New winner(s) for **{prize}**: {winners}', vars: ['winners', 'prize'] },
  entered: { command: 'giveaway', label: 'When someone enters', default: '🎉 You entered the giveaway!{bonusText}', vars: ['prize', 'entries', 'bonusText'] },
  dm: { command: 'giveaway', label: 'DM to winners (when “DM winners” is on)', default: '🎉 You won **{prize}** in **{server}**! {link}', vars: ['prize', 'server', 'link'] },
});

// columns that came later
for (const [col, def] of [
  ['description', 'TEXT'], ['starts_at', 'INTEGER'], ['use_buttons', 'INTEGER NOT NULL DEFAULT 1'], ['dm_winners', 'INTEGER NOT NULL DEFAULT 0'],
  ['ping_role', 'TEXT'], ['winner_role', 'TEXT'], ['image', 'TEXT'], ['daily_entries', 'INTEGER NOT NULL DEFAULT 0'],
  ['allowed_roles', "TEXT NOT NULL DEFAULT '[]'"], ['ignored_roles', "TEXT NOT NULL DEFAULT '[]'"], ['extra', "TEXT NOT NULL DEFAULT '{}'"],
  ['hidden', 'INTEGER NOT NULL DEFAULT 0'], ['invite_link', 'TEXT'], ['winners_list', "TEXT NOT NULL DEFAULT '[]'"], ['created_at', 'INTEGER'],
]) {
  if (!db.prepare('PRAGMA table_info(giveaways)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE giveaways ADD COLUMN ${col} ${def}`);
}

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const expose = (text) => Object.assign(new Error(text), { expose: true });
const get = (id) => db.prepare('SELECT * FROM giveaways WHERE id = ?').get(id);
const byMessage = (guildId, messageId) => db.prepare('SELECT * FROM giveaways WHERE guild_id = ? AND message_id = ?').get(guildId, messageId);
const json = (text, d) => { try { return JSON.parse(text); } catch { return d; } };
/** "g:12" (from the suggestions), a message link or a message ID -> the giveaway of this server. */
function findGiveaway(guildId, input) {
  const text = String(input || '').trim();
  const own = text.match(/^g:(\d+)$/);
  if (own) {
    const g = get(Number(own[1]));
    return g && g.guild_id === guildId ? g : null;
  }
  const ids = text.match(/\d{17,20}/g);
  return ids ? byMessage(guildId, ids[ids.length - 1]) : null;
}
const fmtIn = (ms) => formatDuration(Math.max(60e3, Math.round((ms - Date.now()) / 60e3) * 60e3)).split(' ').slice(0, 2).join(' ');
const fmtAgo = (ms) => `${fmtIn(Date.now() * 2 - ms)} ago`;
const pageUrl = (g) => `${config.dashboard.url}/giveaway/${g.id}`;
const DAY = 86400e3;

function canManage(member) {
  const role = getSettings(member.guild.id).giveaways.managerRole;
  return member.permissions.has(PermissionFlagsBits.ManageGuild) || (role && member.roles.cache.has(role));
}

function giveawayEmbed(g, winnersText) {
  const ended = Boolean(winnersText);
  const entrants = json(g.entrants, []).length;
  const lines = [];
  if (g.description) lines.push(g.description, '');
  lines.push(
    ended ? `**Winner(s):** ${winnersText}` : g.use_buttons === 0 ? 'React with 🎉 to enter!' : 'Click **🎉 Enter** to join!',
    `**Hosted by:** <@${g.host_id}>`,
    `**Winners:** ${g.winners}${g.use_buttons === 0 ? '' : ` • **Entries:** ${entrants}`}`,
    ended ? `Ended <t:${Math.floor(g.ends_at / 1000)}:R>` : `Ends <t:${Math.floor(g.ends_at / 1000)}:R> (<t:${Math.floor(g.ends_at / 1000)}:f>)`,
  );
  if (g.required_role) lines.push(`**Required role:** <@&${g.required_role}>`);
  const allowed = json(g.allowed_roles, []);
  if (allowed.length) lines.push(`**Only for:** ${allowed.map((r) => `<@&${r}>`).join(' ')}`);
  if (g.daily_entries && !ended) lines.push('🔁 Come back every day for an extra entry!');
  const e = embed(ended ? COLORS.neutral : COLORS.primary).setTitle(`🎉 ${g.prize}`.slice(0, 256)).setDescription(lines.join('\n').slice(0, 4000));
  if (g.image) e.setImage(g.image);
  return e;
}

function joinRow(g, ended = false) {
  const row = new ActionRowBuilder();
  if (g.use_buttons !== 0) {
    row.addComponents(new ButtonBuilder().setCustomId(`giveaways:join:${g.id}`).setLabel('Enter').setEmoji('🎉').setStyle(ButtonStyle.Primary).setDisabled(ended));
    if (g.daily_entries && !ended) row.addComponents(new ButtonBuilder().setCustomId(`giveaways:daily:${g.id}`).setLabel('Daily entry').setEmoji('📅').setStyle(ButtonStyle.Secondary));
  }
  if (ended) row.addComponents(new ButtonBuilder().setCustomId(`giveaways:reroll:${g.id}`).setLabel('Reroll').setEmoji('🔁').setStyle(ButtonStyle.Secondary));
  if (/^https:\/\//.test(config.dashboard.url || '')) row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(pageUrl(g)).setLabel('Details'));
  return row.components.length ? [row] : [];
}

/** How many entries a member gets from bonus roles: 1, or more (the highest bonus counts). */
function entriesFor(member, bonusRoles = []) {
  let n = 1;
  for (const b of bonusRoles) if (b.role && member?.roles?.cache?.has(b.role)) n = Math.max(n, Number(b.entries) || 1);
  return n;
}

/** Picks winners; `weights` maps userId -> number of entries. A user wins at most once. */
function drawWinners(entrants, count, weights = {}) {
  const pool = [...new Set(entrants)];
  const winners = [];
  while (pool.length && winners.length < count) {
    const total = pool.reduce((sum, id) => sum + (weights[id] || 1), 0);
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < pool.length - 1; idx++) {
      r -= weights[pool[idx]] || 1;
      if (r < 0) break;
    }
    winners.push(pool.splice(idx, 1)[0]);
  }
  return winners;
}

/** Why this member can't enter, or null. */
function cannotEnter(member, g) {
  const s = getSettings(member.guild.id).giveaways;
  const roles = member.roles.cache;
  if (g.required_role && !roles.has(g.required_role)) return `You need <@&${g.required_role}> to enter.`;
  const allowed = json(g.allowed_roles, []);
  if (allowed.length && !allowed.some((r) => roles.has(r))) return `This giveaway is only for ${allowed.map((r) => `<@&${r}>`).join(', ')}.`;
  if (json(g.ignored_roles, []).some((r) => roles.has(r))) return 'You can’t enter this giveaway.';
  if (s.minAccountDays > 0 && Date.now() - member.user.createdTimestamp < s.minAccountDays * DAY) return `Your account must be at least ${s.minAccountDays} day(s) old to enter.`;
  if (s.minMemberDays > 0 && Date.now() - (member.joinedTimestamp || 0) < s.minMemberDays * DAY) return `You must be in this server for at least ${s.minMemberDays} day(s) to enter.`;
  return null;
}

async function weightsFor(guild, g, entrants) {
  const bonus = getSettings(guild.id).giveaways.bonusRoles || [];
  const extra = json(g.extra, {});
  const weights = {};
  const members = bonus.length && entrants.length ? await guild.members.fetch({ user: entrants.slice(0, 100) }).catch(() => null) : null;
  for (const id of entrants) {
    const base = bonus.length ? entriesFor(members?.get(id) || guild.members.cache.get(id), bonus) : 1;
    weights[id] = base + (extra[id]?.n || 0);
  }
  return weights;
}

/** Posts a giveaway (now, or when its start time comes). */
async function postGiveaway(client, g) {
  const guild = client.guilds.cache.get(g.guild_id);
  const channel = guild && (await getTextChannel(guild, g.channel_id));
  if (!channel) {
    db.prepare('UPDATE giveaways SET ended = 1 WHERE id = ?').run(g.id);
    return null;
  }
  const ping = g.ping_role ? (g.ping_role === guild.id ? '@everyone' : `<@&${g.ping_role}>`) : null;
  const msg = await channel.send({
    content: ping || undefined,
    embeds: [giveawayEmbed(g)],
    components: joinRow(g),
    allowedMentions: { roles: g.ping_role && g.ping_role !== guild.id ? [g.ping_role] : [], parse: g.ping_role === guild.id ? ['everyone'] : [] },
  });
  if (g.use_buttons === 0) await msg.react('🎉').catch(() => {});
  db.prepare('UPDATE giveaways SET message_id = ? WHERE id = ?').run(msg.id, g.id);
  http.emit(guild, 'giveaways', 'giveaway.started', { id: g.id, prize: g.prize, winners: g.winners, endsAt: new Date(g.ends_at).toISOString(), hostId: g.host_id });
  return msg;
}

/**
 * Makes a giveaway. opts: { prize, description, channelId, winners, startsAt, endsAt, useButtons, dmWinners, pingRole,
 * winnerRole, image, dailyEntries, allowedRoles, ignoredRoles, requiredRole, hidden, inviteLink }
 */
async function createGiveaway(client, guild, hostId, o) {
  if (!o.prize) throw expose('Give the giveaway a title.');
  if (!(o.endsAt > Date.now() + 5e3)) throw expose('The end time must be in the future.');
  if (o.startsAt && o.startsAt >= o.endsAt) throw expose('The giveaway must end after it starts.');
  if (o.endsAt - Date.now() > 180 * DAY) throw expose('A giveaway can run for at most 180 days.');
  const channel = await getTextChannel(guild, o.channelId);
  if (!channel) throw expose('Pick a channel for the giveaway.');
  // Check the bot can post there before the giveaway is saved
  const cant = postProblem(guild, channel);
  if (cant) throw expose(cant);
  const info = db.prepare(`INSERT INTO giveaways (guild_id, channel_id, host_id, prize, winners, required_role, ends_at, description, starts_at, use_buttons,
    dm_winners, ping_role, winner_role, image, daily_entries, allowed_roles, ignored_roles, hidden, invite_link, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    guild.id, channel.id, hostId, String(o.prize).slice(0, 200), Math.min(50, Math.max(1, o.winners || 1)), o.requiredRole || null, o.endsAt,
    o.description ? String(o.description).slice(0, 2000) : null, o.startsAt && o.startsAt > Date.now() ? o.startsAt : null, o.useButtons === false ? 0 : 1,
    o.dmWinners ? 1 : 0, o.pingRole || null, o.winnerRole || null, o.image || null, o.dailyEntries ? 1 : 0,
    JSON.stringify(o.allowedRoles || []), JSON.stringify(o.ignoredRoles || []), o.hidden ? 1 : 0, o.inviteLink || null, Date.now(),
  );
  const g = get(info.lastInsertRowid);
  if (!g.starts_at) await firstPost(client, g);
  return get(g.id);
}

/**
 * The first post of a giveaway. When Discord refuses it, the row is deleted again, so no giveaway stays "running" for
 * ever without a message. The error goes on to the caller (the command's reply, or the website).
 */
async function firstPost(client, g) {
  try {
    const msg = await postGiveaway(client, g);
    if (!msg) db.prepare('DELETE FROM giveaways WHERE id = ? AND message_id IS NULL').run(g.id); // the channel is gone
    return msg;
  } catch (err) {
    db.prepare('DELETE FROM giveaways WHERE id = ? AND message_id IS NULL').run(g.id);
    throw err;
  }
}

async function endGiveaway(client, g) {
  // Ended early (/giveaway end): the end time becomes now, so the post says "Ended 2 minutes ago", not "in 9 minutes"
  const now = Date.now();
  if (g.ends_at > now) g.ends_at = now;
  db.prepare('UPDATE giveaways SET ended = 1, ends_at = MIN(ends_at, ?) WHERE id = ?').run(now, g.id);
  const guild = client.guilds.cache.get(g.guild_id);
  if (!guild) return;
  const channel = await getTextChannel(guild, g.channel_id);
  if (!channel) return;
  const msg = g.message_id ? await channel.messages.fetch(g.message_id).catch(() => null) : null;
  let entrants = json(g.entrants, []);
  if (g.use_buttons === 0 && msg) {
    // Reaction giveaways: everyone who reacted 🎉 and may enter
    const reaction = msg.reactions?.cache?.find((r) => r.emoji.name === '🎉');
    const users = new Set();
    let after;
    for (let page = 0; reaction && page < 50; page++) {
      const batch = await reaction.users.fetch({ limit: 100, after }).catch(() => null);
      if (!batch?.size) break;
      for (const u of batch.values()) if (!u.bot) users.add(u.id);
      after = batch.lastKey();
      if (batch.size < 100) break;
    }
    entrants = [];
    for (const id of users) {
      const m = await guild.members.fetch(id).catch(() => null);
      if (m && !cannotEnter(m, g)) entrants.push(id);
    }
    db.prepare('UPDATE giveaways SET entrants = ? WHERE id = ?').run(JSON.stringify(entrants), g.id);
  }
  const winners = drawWinners(entrants, g.winners, await weightsFor(guild, g, entrants));
  db.prepare('UPDATE giveaways SET winners_list = ? WHERE id = ?').run(JSON.stringify(winners), g.id);
  const text = winners.length ? winners.map((id) => `<@${id}>`).join(', ') : 'No valid entries';
  const ended = { ...g, entrants: JSON.stringify(entrants), ended: 1 };
  if (msg) await msg.edit({ embeds: [giveawayEmbed(ended, text)], components: joinRow(ended, true) }).catch(() => {});
  await channel.send(winners.length
    ? { content: T(guild.id, 'win', { winners: text, prize: g.prize, host: `<@${g.host_id}>` }), allowedMentions: mentions.forMembers(winners, getSettings(guild.id).giveaways, {}, guild.id) } // notifyMember
    : { content: T(guild.id, 'none', { prize: g.prize }), allowedMentions: { parse: [] } }).catch(() => {});
  await rewardWinners(guild, g, winners);
  http.emit(guild, 'giveaways', 'giveaway.ended', { id: g.id, prize: g.prize, winners, entries: entrants.length });
}

/** DM winners and give the winners role. */
async function rewardWinners(guild, g, winners) {
  const role = g.winner_role && guild.roles.cache.get(g.winner_role);
  for (const id of winners) {
    const member = await guild.members.fetch(id).catch(() => null);
    if (!member) continue;
    if (role && canManageRole(guild, role)) await member.roles.add(role, `Won the giveaway “${g.prize}”`).catch(() => {});
    if (g.dm_winners) {
      const link = g.message_id ? `https://discord.com/channels/${guild.id}/${g.channel_id}/${g.message_id}` : '';
      await member.send(T(guild.id, 'dm', { prize: g.prize, server: guild.name, link })).catch(() => {});
    }
  }
}

async function rerollDraw(guild, g) {
  const entrants = json(g.entrants, []);
  const previous = new Set(json(g.winners_list, []));
  // Prefer people who didn't win yet
  const pool = entrants.filter((id) => !previous.has(id));
  const winners = drawWinners(pool.length ? pool : entrants, g.winners, await weightsFor(guild, g, entrants));
  if (winners.length) db.prepare('UPDATE giveaways SET winners_list = ? WHERE id = ?').run(JSON.stringify([...previous, ...winners]), g.id);
  return winners;
}

async function reroll(i, g) {
  if (!g.ended) return i.reply(eph('That giveaway hasn’t ended yet.'));
  const winners = await rerollDraw(i.guild, g);
  if (!winners.length) return i.reply(eph('No entries to reroll.'));
  await rewardWinners(i.guild, g, winners);
  http.emit(i.guild, 'giveaways', 'giveaway.rerolled', { id: g.id, prize: g.prize, winners });
  return i.reply({ content: T(i.guildId, 'reroll', { prize: g.prize, winners: winners.map((w) => `<@${w}>`).join(', ') }), allowedMentions: mentions.forMembers(winners, getSettings(i.guildId).giveaways, {}, i.guildId) });
}

/** Reroll from the website: posts the new winners in the giveaway's channel. */
async function rerollWeb(guild, g) {
  const winners = await rerollDraw(guild, g);
  if (!winners.length) throw expose('No entries to reroll.');
  const channel = await getTextChannel(guild, g.channel_id);
  if (!channel) throw expose('The giveaway channel is gone.');
  await channel.send({ content: T(guild.id, 'reroll', { prize: g.prize, winners: winners.map((w) => `<@${w}>`).join(', ') }), allowedMentions: mentions.forMembers(winners, getSettings(guild.id).giveaways, {}, guild.id) });
  await rewardWinners(guild, g, winners);
  http.emit(guild, 'giveaways', 'giveaway.rerolled', { id: g.id, prize: g.prize, winners });
  return winners;
}

// A member's own part in giveaways: who entered, their daily extra entries, who won (/privacy; src/modules/system.js)
const withMember = (userId) => db.prepare('SELECT id, entrants, extra, winners_list FROM giveaways WHERE entrants LIKE @q OR extra LIKE @q OR winners_list LIKE @q').all({ q: `%"${userId}"%` });
/** Takes the member out of every giveaway they entered or won. Returns how many. */
function forget(userId) {
  const rows = withMember(userId);
  const without = (text) => JSON.stringify(json(text, []).filter((id) => id !== userId));
  for (const g of rows) {
    const extra = json(g.extra, {});
    delete extra[userId];
    db.prepare('UPDATE giveaways SET entrants = ?, extra = ?, winners_list = ? WHERE id = ?').run(without(g.entrants), JSON.stringify(extra), without(g.winners_list), g.id);
  }
  return rows.length;
}

/** The giveaway of a button, only when it is one of this server. */
const here = (i, id) => { const g = get(Number(id)); return g && g.guild_id === i.guildId ? g : null; };

module.exports = {
  countPersonal: (userId) => withMember(userId).length,
  forget,
  name: 'giveaways',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('giveaway')
        .setDescription('Manage giveaways (more options on the website)')
        .addSubcommand((s) => s.setName('start').setDescription('Start a giveaway')
          .addStringOption((o) => o.setName('prize').setDescription('What are you giving away?').setRequired(true).setMaxLength(200))
          .addStringOption((o) => o.setName('duration').setDescription('e.g. 30m, 2h, 1d12h').setRequired(true))
          .addIntegerOption((o) => o.setName('winners').setDescription('How many winners (default 1)').setMinValue(1).setMaxValue(20))
          .addStringOption((o) => o.setName('details').setDescription('Prize details (optional)').setMaxLength(1000))
          .addRoleOption((o) => o.setName('required_role').setDescription('Only members with this role can enter'))
          .addChannelOption((o) => o.setName('channel').setDescription('Where to post (default: the giveaway channel, or here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
        .addSubcommand((s) => s.setName('end').setDescription('End a running giveaway now')
          .addStringOption((o) => o.setName('giveaway').setDescription('Pick one (or paste its message link or ID)').setRequired(true).setAutocomplete(true)))
        .addSubcommand((s) => s.setName('reroll').setDescription('Pick new winner(s) for an ended giveaway')
          .addStringOption((o) => o.setName('giveaway').setDescription('Pick one (or paste its message link or ID)').setRequired(true).setAutocomplete(true))),
      async autocomplete(i) {
        if (!canManage(i.member)) return i.respond([]);
        const ended = i.options.getSubcommand() === 'reroll' ? 1 : 0;
        const q = `%${String(i.options.getFocused()).toLowerCase()}%`;
        const rows = db.prepare(`SELECT id, prize, channel_id, ends_at, entrants FROM giveaways
          WHERE guild_id = ? AND ended = ? AND message_id IS NOT NULL AND (LOWER(prize) LIKE ? OR message_id LIKE ? OR CAST(id AS TEXT) LIKE ?)
          ORDER BY ends_at ${ended ? 'DESC' : 'ASC'} LIMIT 25`).all(i.guildId, ended, q, q, q);
        return i.respond(rows.map((g) => {
          const n = json(g.entrants, []).length;
          const ch = i.guild.channels.cache.get(g.channel_id)?.name;
          const when = ended ? `ended ${fmtAgo(g.ends_at)}` : `ends in ${fmtIn(g.ends_at)}`;
          const name = `${g.prize} · ${when} · ${n} ${n === 1 ? 'entry' : 'entries'}${ch ? ` · #${ch}` : ''}`;
          return { name: name.length > 100 ? `${name.slice(0, 99)}…` : name, value: `g:${g.id}` };
        }));
      },
      async execute(i) {
        if (!canManage(i.member)) return i.reply(eph('You need Manage Server or the giveaway manager role.'));
        const sub = i.options.getSubcommand();

        if (sub === 'start') {
          const durText = i.options.getString('duration');
          const ms = parseDuration(durText);
          if (!ms) return i.reply(eph(durationHelp(durText, 60 * DAY)));
          if (ms < 10e3 || ms > 60 * DAY) return i.reply(eph('A giveaway can last from 10 seconds to 60 days.'));
          const s = getSettings(i.guildId).giveaways;
          const channel = i.options.getChannel('channel') || (await getTextChannel(i.guild, s.channel)) || i.channel;
          await early(i, { private: true }); // the giveaway's first post comes before the answer
          await createGiveaway(i.client, i.guild, i.user.id, {
            prize: i.options.getString('prize'), description: i.options.getString('details'), channelId: channel.id,
            winners: i.options.getInteger('winners') || 1, endsAt: Date.now() + ms, requiredRole: i.options.getRole('required_role')?.id || s.requiredRole || null,
            useButtons: s.useButtons !== false, dmWinners: s.dmWinners, pingRole: s.pingRole, winnerRole: s.winnerRole, dailyEntries: s.dailyEntries,
            allowedRoles: s.allowedRoles, ignoredRoles: s.ignoredRoles,
          });
          return answer(i, eph(`Giveaway started in ${channel}! It ends ${untilText(Date.now() + ms)}.`));
        }

        const g = findGiveaway(i.guildId, i.options.getString('giveaway'));
        if (!g) return i.reply(eph('I couldn’t find that giveaway. Pick one from the list, or paste the giveaway message’s link.'));
        if (sub === 'end') {
          if (g.ended) return i.reply(eph('That giveaway already ended.'));
          await early(i, { private: true }); // drawing the winners and the posts come before the answer
          await endGiveaway(i.client, g);
          return answer(i, eph('Giveaway ended.'));
        }
        return reroll(i, g);
      },
    },
  ],
  components: {
    async reroll(i, [id]) {
      if (!canManage(i.member)) return i.reply(eph('Only giveaway managers can reroll.'));
      const g = here(i, id);
      if (!g) return i.reply(eph('Giveaway not found.'));
      return reroll(i, g);
    },
    async join(i, [id]) {
      const g = here(i, id);
      if (!g || g.ended) return i.reply(eph('This giveaway has ended.'));
      const entrants = json(g.entrants, []);
      const idx = entrants.indexOf(i.user.id);
      if (idx === -1) {
        const problem = cannotEnter(i.member, g);
        if (problem) return i.reply({ ...eph(problem), allowedMentions: { parse: [] } });
        entrants.push(i.user.id);
      } else entrants.splice(idx, 1);
      db.prepare('UPDATE giveaways SET entrants = ? WHERE id = ?').run(JSON.stringify(entrants), g.id);
      await i.update({ embeds: [giveawayEmbed({ ...g, entrants: JSON.stringify(entrants) })] });
      if (idx === -1) http.emit(i.guild, 'giveaways', 'giveaway.joined', { id: g.id, prize: g.prize, user: http.userData(i.user) });
      const n = entriesFor(i.member, getSettings(i.guildId).giveaways.bonusRoles);
      await i.followUp(eph(idx === -1
        ? T(i.guildId, 'entered', { prize: g.prize, entries: n, bonusText: n > 1 ? ` Thanks to your role you have **${n} entries**.` : '' })
        : 'You left the giveaway.'));
    },
    /** Daily entry: one extra entry per 24 hours for people who entered. */
    async daily(i, [id]) {
      const g = here(i, id);
      if (!g || g.ended || !g.daily_entries) return i.reply(eph('Daily entries aren’t open for this giveaway.'));
      if (!json(g.entrants, []).includes(i.user.id)) return i.reply(eph('Press **Enter** first, then come back daily for extra entries.'));
      const extra = json(g.extra, {});
      const me = extra[i.user.id] || { n: 0, last: 0 };
      if (Date.now() - me.last < DAY) return i.reply(eph(`You already got today’s extra entry. Come back <t:${Math.floor((me.last + DAY) / 1000)}:R>.`));
      extra[i.user.id] = { n: me.n + 1, last: Date.now() };
      db.prepare('UPDATE giveaways SET extra = ? WHERE id = ?').run(JSON.stringify(extra), g.id);
      return i.reply(eph(`📅 Extra entry added! You now have **${1 + extra[i.user.id].n}** entries (plus any role bonus).`));
    },
  },
  _internal: { drawWinners, entriesFor, cannotEnter, giveawayEmbed, joinRow, findGiveaway, T },
  _web: { endGiveaway, rerollWeb, createGiveaway, postGiveaway, pageUrl },
  init(client) {
    const tick = async () => {
      await fairly.rows(client, 'giveaways that start', db.prepare('SELECT * FROM giveaways WHERE ended = 0 AND message_id IS NULL AND starts_at IS NOT NULL AND starts_at <= ?').all(Date.now()), (g, guild) =>
        // A planned giveaway whose first post fails is deleted (not retried for ever) and shown in Bot errors
        firstPost(client, g).catch((e) => reportError(`giveaways › start “${String(g.prize).slice(0, 60)}”`, e, guild)));
      const due = db.prepare('SELECT * FROM giveaways WHERE ended = 0 AND ends_at <= ? AND message_id IS NOT NULL').all(Date.now());
      await fairly.rows(client, 'giveaways that end', due, (g) => !get(g.id)?.ended && endGiveaway(client, g).catch((e) => console.error('Giveaway end error', e)));
    };
    tick();
    timers.every('giveaways: start and end', tick, 15e3).unref();
  },
};
