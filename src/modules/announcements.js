/** Message embedder (/embed, /say) and timed auto messages. */
const fairly = require('../fairly'); // one server's rows never hold up another's
const { perServer } = require('../servermem'); // so the bot can forget one server
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { early, answer } = require('../ack'); // acknowledge before the Discord work
const fmt = require('../fmt'); // shared, kept formatters
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, MessageFlags,
} = require('discord.js');
const { db, getSettings } = require('../db');
const { COLORS, embed, getTextChannel, postProblem } = require('../util');

const eph = (content) => ({ content, flags: MessageFlags.Ephemeral });
const parseColor = (s) => {
  const hex = String(s || '').trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(hex) ? parseInt(hex, 16) : COLORS.primary;
};
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

const lastActivity = perServer(new Map()); // channelId -> last member message
const rotation = perServer(new Map()); // guild:key -> index of the next text

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** "every day", "Mon-Fri", "Sat-Sun" or a list like "mon wed fri". */
function dayAllowed(days, timezone) {
  const v = String(days || '').toLowerCase().trim();
  if (!v || v === 'every day') return true;
  let wd;
  try {
    wd = fmt.dateFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(new Date()).toLowerCase().slice(0, 3);
  } catch {
    wd = DAY_NAMES[new Date().getUTCDay()];
  }
  if (v === 'mon-fri') return !['sat', 'sun'].includes(wd);
  if (v === 'sat-sun') return ['sat', 'sun'].includes(wd);
  return v.split(/[\s,;]+/).some((d) => d.slice(0, 3) === wd);
}

/** A message box can hold several texts, separated by a line with only --- */
/** One auto message as it is posted. Its own function, so the website's live preview can be checked against it. */
const post = (m, text) => (m.style === 'text'
  ? { content: text, allowedMentions: { parse: [] } }
  : { embeds: [embed(COLORS.primary).setDescription(text)] });
const splitTexts = (message) => String(message || '').split(/\n\s*-{3,}\s*\n/).map((t) => t.trim()).filter(Boolean);

function nextText(guildId, key, m) {
  const texts = splitTexts(m.message);
  if (texts.length < 2) return texts[0] || m.message;
  if (m.rotate === 'random') return texts[Math.floor(Math.random() * texts.length)];
  const k = `${guildId}:${key}`;
  const idx = (rotation.get(k) || 0) % texts.length;
  rotation.set(k, idx + 1);
  return texts[idx];
}

module.exports = {
  name: 'announcements',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('embed').setDescription('Post an embed message (a form opens to fill it in)')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addChannelOption((o) => o.setName('channel').setDescription('Where to post (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
        .addRoleOption((o) => o.setName('ping').setDescription('Role to ping with it (optional)')),
      async execute(i) {
        const ch = i.options.getChannel('channel') || i.channel;
        const cant = postProblem(i.guild, ch); // before the form opens
        if (cant) return i.reply({ ...eph(`❌ ${cant}`), allowedMentions: { parse: [] } });
        const ping = i.options.getRole('ping');
        if (ping && !ping.mentionable && !ch.permissionsFor(i.member)?.has(PermissionFlagsBits.MentionEveryone)) return i.reply({ ...eph(`❌ You can’t mention ${ping} there yourself, so I won’t do it for you.`), allowedMentions: { parse: [] } });
        // The Color Picker for New and Ask me (src/fold.js); the five fields become labels, as Discord's newer pop-ups
        // are made (empty colour: the bot's own). Simple keeps today's form.
        const fold = require('../fold');
        if (fold.pickerStyle(i.user.id) === 'new') {
          const text = (id, label, style, required, max, placeholder) => ({ type: 18, label, component: { type: 4, custom_id: id, style, required, max_length: max, placeholder } });
          return i.showModal(fold.modal(`announcements:embed:${ch.id}:${ping?.id || '0'}`, 'New embed', [
            text('title', 'Title', TextInputStyle.Short, false, 256, 'e.g. 📢 Server update'),
            text('description', 'Message', TextInputStyle.Paragraph, true, 4000, 'Markdown works: **bold**, *italic*, [links](https://…)'),
            fold.colourField({ id: 'color', label: 'Colour (optional)', required: false, description: 'Empty: the bot’s own colour' }, 'new'),
            text('image', 'Image URL (optional)', TextInputStyle.Short, false, 500, 'https://…'),
            text('footer', 'Footer (optional)', TextInputStyle.Short, false, 200, 'e.g. The staff team'),
          ]));
        }
        const input = (id, label, style, required, max, placeholder) => new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max).setPlaceholder(placeholder));
        return i.showModal(new ModalBuilder().setCustomId(`announcements:embed:${ch.id}:${ping?.id || '0'}`).setTitle('New embed').addComponents(
          input('title', 'Title', TextInputStyle.Short, false, 256, 'e.g. 📢 Server update'),
          input('description', 'Message', TextInputStyle.Paragraph, true, 4000, 'Markdown works: **bold**, *italic*, [links](https://…)'),
          input('color', 'Color (hex, optional)', TextInputStyle.Short, false, 7, '#5865F2'),
          input('image', 'Image URL (optional)', TextInputStyle.Short, false, 500, 'https://…'),
          input('footer', 'Footer (optional)', TextInputStyle.Short, false, 200, 'e.g. The staff team')));
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('say').setDescription('Let the bot post a plain message')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addStringOption((o) => o.setName('message').setDescription('What the bot should say').setRequired(true).setMaxLength(2000))
        .addChannelOption((o) => o.setName('channel').setDescription('Where to post (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
      async execute(i) {
        const ch = i.options.getChannel('channel') || i.channel;
        const cant = postProblem(i.guild, ch, { embeds: false }); // a plain message
        if (cant) return i.reply({ ...eph(`❌ ${cant}`), allowedMentions: { parse: [] } });
        await early(i, { private: true });
        await ch.send({ content: i.options.getString('message'), allowedMentions: { parse: [] } });
        return answer(i, eph(`Posted in ${ch}.`));
      },
    },
  ],
  components: {
    async embed(i, [channelId, pingId]) {
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) return i.reply(eph('🔒 You need **Manage Messages** for this.')); // asked again: the form may have been open for a while
      const ch = await getTextChannel(i.guild, channelId);
      if (!ch) return i.reply(eph('That channel no longer exists.'));
      // The colour from a Color Picker (an integer) or the hex field; none sent back: the bot's own colour
      const got = require('../fold').colourAnswer(i, 'color');
      const e = embed(got.int !== null ? got.int : parseColor(got.typed)).setDescription(i.fields.getTextInputValue('description'));
      const title = i.fields.getTextInputValue('title')?.trim();
      const image = i.fields.getTextInputValue('image')?.trim();
      const footer = i.fields.getTextInputValue('footer')?.trim();
      if (title) e.setTitle(title);
      if (isUrl(image)) e.setImage(image);
      if (footer) e.setFooter({ text: footer });
      const ping = pingId !== '0' ? pingId : null;
      await ch.send({ content: ping ? `<@&${ping}>` : undefined, embeds: [e], allowedMentions: { roles: ping ? [ping] : [] } });
      return i.reply(eph(`✅ Embed posted in ${ch}.${image && !isUrl(image) ? ' (The image link was not valid, so it was left out.)' : ''}`));
    },
  },
  events: {
    // Remember when each channel was last active (for "only when the chat is active")
    async messageCreate(message) {
      if (message.author.bot || !message.guild) return;
      lastActivity.set(message.channelId, Date.now());
    },
  },
  init(client) {
    const tick = async () => {
      const now = Date.now();
      await fairly.servers(client, 'auto messages', async (guild) => {
        const s = getSettings(guild.id).announcements;
        if (!s.enabled) return;
        const tz = getSettings(guild.id).timezones?.defaultTimezone || require('../homezone').ZONE;
        for (const m of s.messages) {
          if (!m.channel || !m.message || m.status === 'paused') continue;
          const key = `${m.channel}:${m.message.slice(0, 50)}`;
          const state = db.prepare('SELECT last_at FROM automessage_state WHERE guild_id = ? AND idx_key = ?').get(guild.id, key);
          if (!state) { // first time: start the timer now instead of posting immediately
            db.prepare('INSERT INTO automessage_state (guild_id, idx_key, last_at) VALUES (?, ?, ?)').run(guild.id, key, now);
            continue;
          }
          if (now - state.last_at < Math.max(10, m.every || 60) * 60e3) continue;
          if (!dayAllowed(m.days, tz)) continue;
          if (m.onlyIfActive > 0 && now - (lastActivity.get(m.channel) || 0) > m.onlyIfActive * 60e3) continue; // chat is quiet: skip this round
          db.prepare('UPDATE automessage_state SET last_at = ? WHERE guild_id = ? AND idx_key = ?').run(now, guild.id, key);
          const ch = await getTextChannel(guild, m.channel);
          if (!ch) continue;
          const text = nextText(guild.id, key, m);
          await ch.send(post(m, text)).catch(() => {});
          lastActivity.delete(m.channel); // our own post doesn't count as activity
        }
      }, { posts: true });
    };
    timers.every('auto messages', tick, 60e3).unref();
  },
  _internal: { dayAllowed, splitTexts, post },
};
