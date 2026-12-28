const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const busy = require('../busy'); // one press after the other for "max members per role"
const {
  SlashCommandBuilder, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags,
  StringSelectMenuBuilder,
} = require('discord.js');
const { db, getSettings, setModuleSettings } = require('../db');
const { COLORS, embed, canManageRole, isPowerfulRole, handOutProblem, powerfulText, getTextChannel, parseEmoji } = require('../util');
const rr = require('../reactionroles');
const timed = require('../timedroles'); // roles that end by themselves
const { reportError } = require('../errors');

// ---------- Role messages built on the website ----------
const configs = (guildId) => getSettings(guildId).buttonroles.messages || [];
const byPosted = (guildId, messageId) => configs(guildId).find((m) => m.postedId === messageId);
const byId = (guildId, id) => configs(guildId).find((m) => m.id === id);
const ignoreRemoval = new Set(); // reactions the bot removed itself ("keep the counter at 1")

// Who got which role through which role message (for "max members per role" and roles that expire)
db.exec(`CREATE TABLE IF NOT EXISTS rr_picks (
  guild_id   TEXT NOT NULL,
  msg_id     TEXT NOT NULL,
  role_id    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  picked_at  INTEGER NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (guild_id, msg_id, role_id, user_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS rr_picks_expiry ON rr_picks (expires_at)');

const pickCount = (guildId, msgId, roleId) => db.prepare('SELECT COUNT(*) n FROM rr_picks WHERE guild_id = ? AND msg_id = ? AND role_id = ?').get(guildId, msgId, roleId).n;

/** Counts for "max per role", after dropping members who lost the role some other way. */
async function countsFor(guild, m, roleIds) {
  const counts = {};
  for (const r of roleIds) {
    if (pickCount(guild.id, m.id, r) >= m.maxPerRole) {
      const rows = db.prepare('SELECT user_id FROM rr_picks WHERE guild_id = ? AND msg_id = ? AND role_id = ?').all(guild.id, m.id, r);
      for (const { user_id: uid } of rows) {
        const mem = guild.members.cache.get(uid) || await guild.members.fetch(uid).catch((e) => (e.code === 10007 ? null : undefined));
        if (mem === null || (mem && !mem.roles.cache.has(r))) { db.prepare('DELETE FROM rr_picks WHERE guild_id = ? AND msg_id = ? AND role_id = ? AND user_id = ?').run(guild.id, m.id, r, uid); timed.drop(guild.id, uid, r); }
      }
    }
    counts[r] = pickCount(guild.id, m.id, r);
  }
  return counts;
}

/** How long a role of this message lasts (ms; 0 = kept): the role's own "remove after", else the message's hours. */
function lastsOf(m, roleId) {
  const e = (m.entries || []).find((x) => x.role === roleId);
  return timed.msOf(e?.after) || (m.roleHours > 0 ? m.roleHours * 3600e3 : 0);
}
function recordPicks(guild, member, m, add, remove) {
  const now = Date.now();
  const exp = null; // the ends are kept in src/timedroles.js (timed_roles); rr_picks counts the picks only
  for (const r of add) {
    db.prepare(`INSERT INTO rr_picks (guild_id, msg_id, role_id, user_id, picked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET picked_at = excluded.picked_at, expires_at = excluded.expires_at`).run(guild.id, m.id, r, member.id, now, exp);
  }
  for (const r of remove) db.prepare('DELETE FROM rr_picks WHERE guild_id = ? AND msg_id = ? AND role_id = ? AND user_id = ?').run(guild.id, m.id, r, member.id);
}

/** Takes expired roles away. The shared timed roles list does it (src/timedroles.js); kept for older callers. */
async function expireRoles(client, now = Date.now()) {
  timed.moveMenuRows();
  return timed.endDue(client, now);
}

const emojiKey = (e) => (typeof e === 'string' ? e : e?.id || e?.name);
const shuffled = (arr) => arr.map((v) => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
const parseColor = (hex) => parseInt(String(hex || '#5865F2').replace('#', ''), 16) || COLORS.primary;

/** The components (buttons or a menu) of a role message. */
function roleComponents(guild, m, entries) {
  if (m.selection === 'reactions') return [];
  const roleName = (id) => guild.roles.cache.get(id)?.name || 'role';
  if (m.selection === 'dropdowns') {
    return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`buttonroles:rrsel:${m.id}`).setPlaceholder('Pick your roles…')
      .setMinValues(0).setMaxValues(m.mode === 'unique' || m.mode === 'binding' ? 1 : Math.max(1, entries.length))
      .addOptions(entries.map((e) => {
        const o = { label: (e.label || roleName(e.role)).slice(0, 100), value: e.role };
        if (e.description) o.description = e.description.slice(0, 100);
        const em = parseEmoji(e.emoji);
        if (em) o.emoji = em;
        return o;
      })))];
  }
  const rows = [];
  for (let k = 0; k < entries.length && rows.length < 5; k += 5) {
    rows.push(new ActionRowBuilder().addComponents(entries.slice(k, k + 5).map((e) => {
      const b = new ButtonBuilder().setCustomId(`buttonroles:rr:${m.id}:${e.role}`).setStyle(ButtonStyle.Secondary)
        .setLabel((e.label || roleName(e.role)).slice(0, 80));
      const em = parseEmoji(e.emoji);
      if (em) b.setEmoji(em);
      return b;
    })));
  }
  return rows;
}

/** Posts (or updates) a role message. Returns the message. */
async function publish(guild, m) {
  const ch = await getTextChannel(guild, m.channel);
  if (!ch) throw Object.assign(new Error('Pick a channel the bot can post in.'), { expose: true });
  if (!m.entries.length) throw Object.assign(new Error('Add at least one role.'), { expose: true });
  const bad = m.entries.map((e) => guild.roles.cache.get(e.role)).filter((r) => !canManageRole(guild, r));
  if (bad.length) throw Object.assign(new Error(`The bot can’t give ${bad.map((r) => `@${r?.name || 'deleted role'}`).join(', ')}. Move the bot’s role above it and give it Manage Roles.`), { expose: true });
  const entries = m.shuffle ? shuffled(m.entries) : m.entries;
  let msg;
  if (m.msgType === 'existing') {
    if (!m.existingId) throw Object.assign(new Error('Paste the link or ID of the message to use.'), { expose: true });
    msg = await ch.messages.fetch(m.existingId).catch(() => null);
    if (!msg) throw Object.assign(new Error('That message wasn’t found in the chosen channel.'), { expose: true });
    if (m.selection !== 'reactions') {
      if (msg.author?.id !== guild.client.user.id) throw Object.assign(new Error('Buttons and menus can only be added to messages the bot posted. Use reactions for someone else’s message.'), { expose: true });
      await msg.edit({ components: roleComponents(guild, m, entries) });
    }
  } else {
    const lines = m.selection === 'reactions'
      ? entries.map((e) => `${e.emoji} → <@&${e.role}>${e.description ? ` · ${e.description}` : ''}`).join('\n') : '';
    const text = [m.content, lines, rr.limitsText(m) ? `-# ${rr.limitsText(m)}` : ''].filter(Boolean).join('\n\n') || 'Pick your roles below.';
    const payload = m.msgType === 'plain'
      ? { content: text.slice(0, 2000), embeds: [], components: roleComponents(guild, m, entries), allowedMentions: { parse: [] } }
      : { content: null, embeds: [embed(parseColor(m.embedColor)).setTitle(m.embedTitle || null).setDescription(text.slice(0, 4000))], components: roleComponents(guild, m, entries), allowedMentions: { parse: [] } };
    const old = m.postedId && m.postedChannel === ch.id ? await ch.messages.fetch(m.postedId).catch(() => null) : null;
    if (old) msg = await old.edit(payload);
    else {
      if (m.postedId && m.postedChannel) {
        const prevCh = guild.channels.cache.get(m.postedChannel);
        await prevCh?.messages?.delete(m.postedId).catch(() => {});
      }
      msg = await ch.send(payload);
    }
  }
  if (m.selection === 'reactions') {
    for (const e of entries) {
      const em = parseEmoji(e.emoji);
      if (em) await msg.react(typeof em === 'string' ? em : em.id).catch(() => {});
    }
  }
  return msg;
}

async function logRoleChange(guild, member, add, remove) {
  const s = getSettings(guild.id).buttonroles;
  if (!s.logChannel || (!add.length && !remove.length)) return;
  const LC = require('../logcard');
  const actionlog = require('../actionlog');
  const lines = [...add.map((r) => `➕ ${LC.roleRef(r, guild)}`), ...remove.map((r) => `➖ ${LC.roleRef(r, guild)}`)];
  await actionlog.sendDirectCard(guild, s.logChannel, add.length ? 'memberRoleAdd' : 'memberRoleRemove', {
    key: add.length ? 'role_give' : 'role_take', guild, short: true,
    head: `${LC.B(member, guild)} updated reaction roles`,
    lines,
    footer: { account: member.user.username, user: member.id },
    avatar: member.user.displayAvatarURL?.({ size: 64 }) || null,
    authorName: LC.displayName(member, guild),
    target: { userId: member.id },
  }, null, { category: 'members', targetId: member.id });
}

/** Applies a pick/unpick to a member. Returns a short text for the member. */
async function apply(guild, member, m, roleId, on) {
  const roles = new Set(member.roles.cache.keys());
  const denied = rr.allowed(m, roles);
  if (denied) return { text: denied };
  if (m.closesAt && Date.now() >= m.closesAt) return { text: 'This role message is closed.' };
  const d = rr.decide(m, roles, roleId, on);
  if (d.error) return { text: d.error };
  const powerful = d.add.map((r) => guild.roles.cache.get(r)).find(isPowerfulRole);
  if (powerful) return { text: powerfulText(powerful) };
  const ok = (r) => canManageRole(guild, guild.roles.cache.get(r));
  const add = d.add.filter(ok);
  const remove = d.remove.filter(ok);
  // The end of each timed role is saved before the role is given (src/timedroles.js); a press while it runs takes it
  // off, as before, and a role the member has for good stays for good
  const ends = {};
  const noteEnds = () => { for (const r of add) { const ms = lastsOf(m, r); if (ms && timed.note(guild, member, r, ms, { source: 'menu', ref: m.id })) ends[r] = timed.rowOf(guild.id, member.id, r)?.ends_at; } };
  // with "max members per role", count and give one press after the other per role message, so two members at the same
  // moment can't both get the last spot (the count, the wait for Discord and the add were apart)
  if (add.length && m.maxPerRole > 0) {
    const r = await busy.queue(`rrmax:${guild.id}:${m.id}`, async () => {
      const full = rr.limited(m, add, await countsFor(guild, m, add));
      if (full) return { text: full };
      noteEnds();
      await member.roles.add(add, `Role message “${m.name}”`);
      recordPicks(guild, member, m, add, []);
      return null;
    });
    if (r) return r;
  } else if (add.length) { noteEnds(); await member.roles.add(add, `Role message “${m.name}”`); }
  if (remove.length) await member.roles.remove(remove, `Role message “${m.name}”`);
  for (const r of remove) timed.drop(guild.id, member.id, r);
  recordPicks(guild, member, m, m.maxPerRole > 0 ? [] : add, remove);
  await logRoleChange(guild, member, add, remove);
  const parts = [];
  if (add.length) parts.push(`Added ${add.map((r) => `<@&${r}>${ends[r] ? ` until <t:${Math.floor(ends[r] / 1000)}:f>` : ''}`).join(', ')}`);
  if (remove.length) parts.push(`Removed ${remove.map((r) => `<@&${r}>`).join(', ')}`);
  return { text: parts.length ? `${parts.join('. ')}.` : 'Nothing changed.', add, remove };
}

async function onReaction(reaction, user, on) {
  if (user.bot) return;
  if (reaction.partial) await reaction.fetch().catch(() => null);
  const message = reaction.message;
  const guild = message.guild;
  if (!guild) return;
  const m = byPosted(guild.id, message.id);
  if (!m || m.selection !== 'reactions') return;
  const key = `${message.id}:${user.id}:${emojiKey(reaction.emoji)}`;
  if (!on && ignoreRemoval.delete(key)) return; // we removed it ourselves
  const entry = m.entries.find((e) => {
    const em = parseEmoji(e.emoji);
    return em && (typeof em === 'string' ? em === reaction.emoji.name : em.id === reaction.emoji.id);
  });
  if (!entry) return;
  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member) return;
  const r = await apply(guild, member, m, entry.role, on).catch((e) => reportError('reaction roles', e, guild));
  if (on && (m.keepCounter || (r && !r.add?.length && !r.remove?.length && r.text !== 'Nothing changed.'))) {
    ignoreRemoval.add(key);
    await reaction.users.remove(user.id).catch(() => ignoreRemoval.delete(key));
  }
}

const builder = new SlashCommandBuilder()
  .setName('buttonroles')
  .setDescription('Post a panel where members can pick roles with buttons or a menu')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addStringOption((o) => o.setName('title').setDescription('Panel title').setRequired(true))
  .addRoleOption((o) => o.setName('role1').setDescription('A role to offer').setRequired(true));
for (let n = 2; n <= 10; n++) builder.addRoleOption((o) => o.setName(`role${n}`).setDescription('A role to offer'));
builder
  .addStringOption((o) => o.setName('description').setDescription('Panel text'))
  .addStringOption((o) => o.setName('style').setDescription('Buttons or a drop-down menu').addChoices({ name: 'Buttons', value: 'buttons' }, { name: 'Drop-down menu', value: 'menu' }))
  .addIntegerOption((o) => o.setName('max').setDescription('How many of these roles one member may have (default: all)').setMinValue(1).setMaxValue(10))
  .addRoleOption((o) => o.setName('required_role').setDescription('Only members with this role may use the panel'))
  .addBooleanOption((o) => o.setName('remove_all_button').setDescription('Add a button that removes all roles of this panel'))
  .addChannelOption((o) => o.setName('channel').setDescription('Where to post (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement));

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });

/** Reads the panel's settings back from the message itself, so old panels keep working. */
function panelInfo(message) {
  const roles = [];
  let max = 0;
  let required = '';
  for (const row of message?.components || []) {
    for (const c of row.components || []) {
      const id = c.customId || '';
      const [mod, action, ...args] = id.split(':');
      if (mod !== 'buttonroles') continue;
      if (action === 'toggle') { roles.push(args[0]); max = Number(args[1]) || max; required = args[2] || required; }
      if (action === 'select') { max = Number(args[0]) || max; required = args[1] || required; for (const o of c.options || []) roles.push(o.value); }
      if (action === 'clear') required = args[0] || required;
    }
  }
  return { roles: [...new Set(roles)], max, required };
}

async function logPick(guild, member, added, removed) {
  return logRoleChange(guild, member, added, removed);
}

function checkRequired(i, required) {
  if (required && !i.member.roles.cache.has(required)) return eph(`🔒 You need the <@&${required}> role to use this panel.`);
  return null;
}

module.exports = {
  name: 'buttonroles',
  commands: [
    {
      data: builder,
      async execute(i) {
        const roles = [];
        for (let n = 1; n <= 10; n++) {
          const r = i.options.getRole(`role${n}`);
          if (r && !roles.some((x) => x.id === r.id)) roles.push(r);
        }
        const bad = roles.filter((r) => !canManageRole(i.guild, r));
        if (bad.length) return i.reply(eph(`I can’t assign: ${bad.join(', ')}. Move my role above them and give me Manage Roles.`));
        // The rights in the whole server: Manage Permissions in one channel is the same bit as Manage Roles, and enough for
        // Discord to show this command there
        if (!i.member.permissions.has(PermissionFlagsBits.ManageRoles) && !i.member.permissions.has(PermissionFlagsBits.ManageGuild)) return i.reply(eph('🔒 Only staff with **Manage Roles** can post role buttons.'));
        const why = roles.map((r) => handOutProblem(i.member, i.guild.roles.cache.get(r.id) || r)).find(Boolean);
        if (why) return i.reply({ ...eph(`❌ ${why}`), allowedMentions: { parse: [] } });

        const style = i.options.getString('style') || 'buttons';
        const max = Math.min(i.options.getInteger('max') || 0, roles.length) || 0;
        const required = i.options.getRole('required_role')?.id || '';
        const rows = [];
        if (style === 'menu') {
          rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
            .setCustomId(`buttonroles:select:${max}:${required}`)
            .setPlaceholder('Pick your roles…')
            .setMinValues(0)
            .setMaxValues(max || roles.length)
            .addOptions(roles.map((r) => ({ label: r.name.slice(0, 100), value: r.id })))));
        } else {
          for (let k = 0; k < roles.length; k += 5) {
            rows.push(new ActionRowBuilder().addComponents(roles.slice(k, k + 5).map((r) =>
              new ButtonBuilder().setCustomId(`buttonroles:toggle:${r.id}:${max}:${required}`).setLabel(r.name.slice(0, 80)).setStyle(ButtonStyle.Secondary))));
          }
        }
        if (i.options.getBoolean('remove_all_button')) {
          rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`buttonroles:clear:${required}`).setLabel('Remove all').setEmoji('🧹').setStyle(ButtonStyle.Danger)));
        }
        const notes = [];
        if (max) notes.push(`You can pick up to **${max}**.`);
        if (required) notes.push(`Only for <@&${required}>.`);
        const channel = i.options.getChannel('channel') || i.channel;
        await early(i, { private: true });
        await channel.send({
          embeds: [embed(COLORS.primary).setTitle(i.options.getString('title'))
            .setDescription([i.options.getString('description') || (style === 'menu' ? 'Pick your roles in the menu.' : 'Click a button to add or remove a role.'), notes.join(' ')].filter(Boolean).join('\n\n'))],
          components: rows,
          allowedMentions: { parse: [] },
        });
        await answer(i, eph(`Panel posted in ${channel}.`));
      },
    },
  ],
  publish,
  init(client) {
    // The expiry timer is the shared one of timed roles (src/timedroles.js: "timed roles: end")
    require('../timedroles').init(client);
  },
  events: {
    messageReactionAdd: (reaction, user) => onReaction(reaction, user, true),
    messageReactionRemove: (reaction, user) => onReaction(reaction, user, false),
  },
  dashboard: {
    info(guild) {
      return { list: configs(guild.id).map((m) => `${m.name} · ${m.selection} · #${guild.channels.cache.get(m.channel)?.name || '?'} · ${m.entries.length} role(s)${m.postedId ? '' : ' · not posted yet'}`) };
    },
  },
  components: {
    async rr(i, [id, roleId]) {
      const m = byId(i.guildId, id);
      if (!m) return i.reply(eph('This role message was deleted on the dashboard.'));
      // The role may have been taken off the message since this button was posted
      if (!m.entries.some((e) => e.role === roleId)) return i.reply(eph('This button is out of date.'));
      const has = i.member.roles.cache.has(roleId);
      // Buttons toggle: "on" means picking a role you don't have (or, reversed, one you do have)
      const on = m.mode === 'reversed' ? has : m.mode === 'drop' ? true : !has;
      const r = await apply(i.guild, i.member, m, roleId, on);
      return i.reply(eph(r.text));
    },
    async rrsel(i, [id]) {
      const m = byId(i.guildId, id);
      if (!m) return i.reply(eph('This role message was deleted on the dashboard.'));
      const denied = rr.allowed(m, new Set(i.member.roles.cache.keys()));
      if (denied) return i.reply(eph(denied));
      if (m.closesAt && Date.now() >= m.closesAt) return i.reply(eph('This role message is closed.'));
      const wanted = new Set(i.values);
      const results = [];
      for (const e of m.entries) {
        const has = i.member.roles.cache.has(e.role);
        if (wanted.has(e.role) && !has) results.push(await apply(i.guild, i.member, m, e.role, m.mode !== 'reversed' && m.mode !== 'drop'));
        else if (!wanted.has(e.role) && has && !['verify', 'binding'].includes(m.mode)) results.push(await apply(i.guild, i.member, m, e.role, m.mode === 'reversed' || m.mode === 'drop'));
      }
      const text = results.map((r) => r.text).filter((t) => t && t !== 'Nothing changed.').join('\n') || 'Nothing changed.';
      return i.reply(eph(text));
    },
    async toggle(i, [roleId]) {
      const info = panelInfo(i.message);
      const denied = checkRequired(i, info.required);
      if (denied) return i.reply(denied);
      const role = i.guild.roles.cache.get(roleId);
      if (!canManageRole(i.guild, role)) return i.reply(eph('That role can’t be assigned right now.'));
      const has = i.member.roles.cache.has(roleId);
      if (!has && isPowerfulRole(role)) return i.reply(eph(powerfulText(role)));
      if (!has && info.max) {
        const count = info.roles.filter((r) => i.member.roles.cache.has(r)).length;
        if (count >= info.max) return i.reply(eph(`You can have at most **${info.max}** role${info.max === 1 ? '' : 's'} from this panel. Remove one first.`));
      }
      if (has) await i.member.roles.remove(roleId, 'Button role');
      else await i.member.roles.add(roleId, 'Button role');
      await logPick(i.guild, i.member, has ? [] : [roleId], has ? [roleId] : []);
      await i.reply(eph(has ? `Removed ${role}.` : `Added ${role}.`));
    },
    async select(i) {
      const info = panelInfo(i.message);
      const denied = checkRequired(i, info.required);
      if (denied) return i.reply(denied);
      const wanted = new Set(i.values);
      const powerful = info.roles.filter((r) => wanted.has(r) && !i.member.roles.cache.has(r)).map((r) => i.guild.roles.cache.get(r)).find(isPowerfulRole);
      if (powerful) return i.reply(eph(powerfulText(powerful)));
      const add = info.roles.filter((r) => wanted.has(r) && !i.member.roles.cache.has(r) && canManageRole(i.guild, i.guild.roles.cache.get(r)));
      const remove = info.roles.filter((r) => !wanted.has(r) && i.member.roles.cache.has(r) && canManageRole(i.guild, i.guild.roles.cache.get(r)));
      if (add.length) await i.member.roles.add(add, 'Role menu');
      if (remove.length) await i.member.roles.remove(remove, 'Role menu');
      await logPick(i.guild, i.member, add, remove);
      const parts = [];
      if (add.length) parts.push(`Added ${add.map((r) => `<@&${r}>`).join(', ')}`);
      if (remove.length) parts.push(`Removed ${remove.map((r) => `<@&${r}>`).join(', ')}`);
      await i.reply(eph(parts.length ? `${parts.join('. ')}.` : 'Nothing changed.'));
    },
    async clear(i) {
      const info = panelInfo(i.message);
      const denied = checkRequired(i, info.required);
      if (denied) return i.reply(denied);
      const remove = info.roles.filter((r) => i.member.roles.cache.has(r) && canManageRole(i.guild, i.guild.roles.cache.get(r)));
      if (remove.length) await i.member.roles.remove(remove, 'Button roles: remove all');
      await logPick(i.guild, i.member, [], remove);
      await i.reply(eph(remove.length ? `Removed ${remove.length} role${remove.length === 1 ? '' : 's'}.` : 'You had none of these roles.'));
    },
  },
  _internal: { panelInfo, apply, roleComponents, onReaction, ignoreRemoval, expireRoles, countsFor, recordPicks },
};
