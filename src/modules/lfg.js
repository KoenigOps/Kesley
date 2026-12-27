/** Squad finder (LFG): "looking for group" posts with Join/Leave buttons. */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const { forgetOld, DAY } = require('../forget'); // per-member times are not kept forever
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
} = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed, getTextChannel, postProblem } = require('../util');
const { reportError } = require('../errors');

const getPost = (messageId) => {
  const p = db.prepare('SELECT * FROM lfg_posts WHERE message_id = ?').get(messageId);
  if (p) p.players = JSON.parse(p.players);
  return p;
};
/** "Ranked | 5" -> { name: 'Ranked', slots: 5 } (the number is the usual squad size). */
function parseMode(line) {
  const m = String(line || '').match(/^(.*?)\s*[|(]\s*(\d{1,2})\s*\)?\s*$/);
  return m ? { name: m[1].trim(), slots: Number(m[2]) } : { name: String(line || '').trim(), slots: null };
}
const lastPost = perServer(new Map()); // guild:user -> time of the last /lfg

const savePlayers = (p) => db.prepare('UPDATE lfg_posts SET players = ? WHERE message_id = ?').run(JSON.stringify(p.players), p.message_id);

function render(p, state = 'open') {
  const full = p.players.length >= p.slots;
  const color = state !== 'open' ? COLORS.neutral : full ? COLORS.success : COLORS.primary;
  const status = state === 'closed' ? '🔒 Closed' : state === 'expired' ? '⌛ Expired' : full ? '✅ Squad full' : `🟢 ${p.slots - p.players.length} spot${p.slots - p.players.length === 1 ? '' : 's'} left`;
  const e = embed(color)
    .setTitle(`🎮 Looking for squad${p.mode ? ` · ${p.mode}` : ''}`)
    .setDescription(p.note || null)
    .addFields(
      { name: 'Players', value: `${p.players.length}/${p.slots}`, inline: true },
      ...(p.br ? [{ name: 'Level or rank', value: p.br, inline: true }] : []),
      { name: 'Status', value: status, inline: true },
      { name: 'Squad', value: p.players.map((id, n) => `${n === 0 ? '👑' : '•'} ${id === '0' ? 'a former member' : `<@${id}>`}`).join('\n') }, // '0': /privacy delete
    );
  if (state === 'open') e.setFooter({ text: 'Expires' }).setTimestamp(p.expires_at);
  const components = state === 'open' ? [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('lfg:join').setLabel('Join').setStyle(ButtonStyle.Success).setDisabled(full),
    new ButtonBuilder().setCustomId('lfg:leave').setLabel('Leave').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('lfg:close').setLabel('Close').setStyle(ButtonStyle.Danger),
  )] : [];
  return { embeds: [e], components, allowedMentions: { parse: [] } };
}

async function finish(client, p, state) {
  db.prepare('UPDATE lfg_posts SET closed = 1 WHERE message_id = ?').run(p.message_id);
  const ch = await client.channels.fetch(p.channel_id).catch(() => null);
  const msg = ch && (await ch.messages.fetch(p.message_id).catch(() => null));
  if (msg) await msg.edit(render(p, state)).catch(() => {});
}

module.exports = {
  name: 'lfg',
  commands: [
    {
      data: new SlashCommandBuilder().setName('lfg').setDescription('Post a “looking for squad” message')
        .addStringOption((o) => o.setName('mode').setDescription('Game mode').setAutocomplete(true).setMaxLength(100))
        .addIntegerOption((o) => o.setName('players').setDescription('Squad size, including you (default: the usual size for the mode)').setMinValue(2).setMaxValue(50))
        .addStringOption((o) => o.setName('level').setDescription('Your level or rank, e.g. Gold 2').setMaxLength(40))
        .addStringOption((o) => o.setName('note').setDescription('Anything else, e.g. “need a pilot, voice required”').setMaxLength(300)),
      async autocomplete(i) {
        const q = i.options.getFocused().toLowerCase();
        const modes = getSettings(i.guildId).lfg.modes.map(parseMode).filter((m) => m.name && m.name.toLowerCase().includes(q)).slice(0, 25);
        await i.respond(modes.map((m) => ({ name: m.slots ? `${m.name} (${m.slots} players)` : m.name, value: m.name.slice(0, 100) })));
      },
      async execute(i) {
        const s = getSettings(i.guildId).lfg;
        const key = `${i.guildId}:${i.user.id}`;
        const isStaff = i.member.permissions.has(PermissionFlagsBits.ManageMessages);
        if (s.cooldownMinutes > 0 && !isStaff && Date.now() - (lastPost.get(key) || 0) < s.cooldownMinutes * 60e3) {
          return i.reply({ content: `⏳ You can post again <t:${Math.ceil(((lastPost.get(key) || 0) + s.cooldownMinutes * 60e3) / 1000)}:R>.`, flags: MessageFlags.Ephemeral });
        }
        const preset = s.modes.map(parseMode).find((m) => m.name.toLowerCase() === String(i.options.getString('mode') || '').toLowerCase());
        const wanted = i.options.getInteger('players') || preset?.slots;
        if (!wanted) return i.reply({ content: 'How many players do you need? Fill in **players** (or pick a mode that has a usual squad size).', flags: MessageFlags.Ephemeral });
        const slots = Math.min(wanted, s.maxSlots);
        // The post is mine, so its text is checked like a chat message would be (blocked words, link guards)
        const automod = require('./automod');
        const problem = automod.textProblem(i.guildId, i.channel, i.options.getString('mode'), i.options.getString('level'), i.options.getString('note'));
        if (problem) return i.reply({ content: automod.textRefusal('text', problem), flags: MessageFlags.Ephemeral });
        // The cooldown is taken before the first wait (two posts at once) and given back when the post can't be made; the old
        // post is closed only after the new one is up
        const before = lastPost.get(key);
        lastPost.set(key, Date.now());
        forgetOld(lastPost, DAY); // the longest wait is 1440 minutes
        const giveBack = () => { if (before) lastPost.set(key, before); else lastPost.delete(key); };
        const ch = (await getTextChannel(i.guild, s.channel)) || i.channel;
        const cant = postProblem(i.guild, ch);
        if (cant) { giveBack(); return i.reply({ content: `❌ ${cant}`, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }); }
        await early(i, { private: true }); // the new post and closing the old one come before the answer
        const old = db.prepare('SELECT * FROM lfg_posts WHERE guild_id = ? AND owner_id = ? AND closed = 0').all(i.guildId, i.user.id);

        const p = {
          guild_id: i.guildId, channel_id: ch.id, owner_id: i.user.id, mode: i.options.getString('mode'), br: i.options.getString('level'),
          slots, note: i.options.getString('note'), players: [i.user.id], expires_at: Date.now() + s.expireHours * 3600e3,
        };
        const payload = render(p);
        if (s.pingRole) {
          payload.content = `<@&${s.pingRole}>`;
          payload.allowedMentions = { roles: [s.pingRole] };
        }
        let msg;
        try { msg = await ch.send(payload); } catch (err) { giveBack(); throw err; }
        // One open post per member: the old one is closed now that the new one is up
        for (const o of old) await finish(i.client, { ...o, players: JSON.parse(o.players) }, 'closed').catch(() => {});
        db.prepare(`INSERT INTO lfg_posts (message_id, guild_id, channel_id, owner_id, mode, br, slots, note, players, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(msg.id, p.guild_id, p.channel_id, p.owner_id, p.mode, p.br, p.slots, p.note, JSON.stringify(p.players), p.expires_at);
        await answer(i, { content: `✅ Posted: ${msg.url}${slots < wanted ? ` (squad size limited to ${slots})` : ''}`, flags: MessageFlags.Ephemeral });
      },
    },
  ],
  components: {
    async join(i) {
      const p = getPost(i.message.id);
      if (!p || p.closed) return i.reply({ content: 'This post is closed.', flags: MessageFlags.Ephemeral });
      if (p.players.includes(i.user.id)) return i.reply({ content: 'You’re already in this squad.', flags: MessageFlags.Ephemeral });
      if (p.players.length >= p.slots) return i.reply({ content: 'Sorry, the squad is full.', flags: MessageFlags.Ephemeral });
      p.players.push(i.user.id);
      savePlayers(p);
      await i.update(render(p));
      if (p.players.length >= p.slots && getSettings(i.guildId).lfg.pingOnFull !== false) {
        await i.followUp({ content: `✅ Squad full! ${p.players.map((id) => `<@${id}>`).join(' ')}, have fun!`, allowedMentions: { users: p.players } });
      }
    },
    async leave(i) {
      const p = getPost(i.message.id);
      if (!p || p.closed) return i.reply({ content: 'This post is closed.', flags: MessageFlags.Ephemeral });
      if (!p.players.includes(i.user.id)) return i.reply({ content: 'You’re not in this squad.', flags: MessageFlags.Ephemeral });
      if (i.user.id === p.owner_id) return i.reply({ content: 'You made this post. Use **Close** instead.', flags: MessageFlags.Ephemeral });
      p.players = p.players.filter((id) => id !== i.user.id);
      savePlayers(p);
      await i.update(render(p));
    },
    async close(i) {
      const p = getPost(i.message.id);
      if (!p) return i.reply({ content: 'This post is closed.', flags: MessageFlags.Ephemeral });
      if (i.user.id !== p.owner_id && !i.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
        require('../achievements').unlock(i, 'hands_off');
        return i.reply({ content: 'Only the person who made the post (or staff) can close it.', flags: MessageFlags.Ephemeral });
      }
      db.prepare('UPDATE lfg_posts SET closed = 1 WHERE message_id = ?').run(p.message_id);
      await i.update(render(p, 'closed'));
    },
  },
  init(client) {
    timers.every('lfg: expire posts', async () => {
      const due = db.prepare('SELECT * FROM lfg_posts WHERE closed = 0 AND expires_at <= ?').all(Date.now());
      await fairly.rows(client, 'squads that close', due, (row) => finish(client, { ...row, players: JSON.parse(row.players) }, 'expired').catch((e) => reportError('lfg › expire', e)));
      db.prepare('DELETE FROM lfg_posts WHERE closed = 1 AND expires_at < ?').run(Date.now() - 7 * 86400e3);
    }, 60e3).unref();
  },
  _internal: { render, parseMode },
};
