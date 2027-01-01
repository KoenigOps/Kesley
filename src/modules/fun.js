const fairly = require('../fairly'); // one server's rows never hold up another's
const timers = require('../timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const fmt = require('../fmt'); // shared, kept formatters
const crypto = require('node:crypto');
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, escapeMarkdown,
} = require('discord.js');
const { COLORS, embed, pick, randInt } = require('../util');
const { db, getSettings } = require('../db');
const animals = require('../animals');
const textfx = require('../textfx');
const voicepicker = require('../voicepicker'); // genre picker for /text styles
const prefs = require('../prefs');
const { WYR, SHIP_LINES } = require('../funlists');
const listedit = require('../listedit'); // Would you rather, the ship lines and the 8-ball answers as each server set them
const listdata = require('../listdata');
const how = require('../howlogic'); // /how
const howmeters = require('../howmeters');
const slurs = require('../slurs');
const qotd = require('../qotd'); // Question of the day (its own tab)

const settingsOf = (guildId) => getSettings(guildId).fun;
const eph = (content, type) => ({ content, flags: MessageFlags.Ephemeral, ...(type ? { _type: type } : {}) });
/**
 * Text a member gives me to post (a question, options, text to restyle) is checked like a chat message would be: Auto
 * Moderation's blocked words and link guards. Returns the private refusal, or null when the text is fine.
 */
function badText(i, ...texts) {
  const automod = require('./automod');
  const problem = automod.textProblem(i.guildId, i.channel, ...texts);
  return problem ? eph(automod.textRefusal('text', problem), 'warning') : null;
}

// ---------- animal pictures ----------
function animalAllowed(guildId, animal) {
  const off = (settingsOf(guildId).disabledAnimals || []).map((a) => String(a).toLowerCase().replace(/[\s-]/g, ''));
  return !off.includes(animal);
}
function againRow(animal, userId, breed) {
  if (!userId) return [];
  const id = `fun:again:${animal}:${userId}${breed ? `:${breed.replace(/ /g, '_')}` : ''}`.slice(0, 100);
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(id).setLabel('Another one').setStyle(ButtonStyle.Secondary))];
}
/** The message for one animal picture (or a friendly problem message). */
async function animalMessage(guildId, animal, userId, { breed } = {}) {
  const s = settingsOf(guildId);
  if (!animalAllowed(guildId, animal)) return { content: `${animals.ANIMALS[animal]} pictures are switched off in this server.`, _type: 'warning', flags: MessageFlags.Ephemeral, fail: true };
  const pic = await animals.picture(animal, s.customAnimals || [], { breed });
  if (!pic) {
    const noSource = !animals.SOURCES[animal];
    return {
      content: noSource
        ? `I don’t have ${animals.ANIMALS[animal].replace(/^\S+ /, '').toLowerCase()} pictures yet. An admin can add picture links in the Fun settings (website or /config).`
        : 'The picture services didn’t answer just now. Try again in a minute.',
      _type: 'warning', flags: MessageFlags.Ephemeral, fail: true,
    };
  }
  const e = embed(COLORS.primary).setImage(pic.url).setFooter({ text: `${animals.ANIMALS[animal]}${breed ? ` · ${breed}` : ''} · ${pic.source}` });
  if (s.showFacts) {
    const f = await animals.fact(animal, guildId); // this server's list of facts (src/listedit.js)
    if (f) e.setDescription(f);
  }
  return { embeds: [e], components: s.againButton === false ? [] : againRow(animal, userId, breed) };
}
async function sendAnimal(i, animal, opts) {
  await i.deferReply();
  const msg = await animalMessage(i.guildId, animal, i.user.id, opts);
  if (msg.fail) {
    await i.deleteReply().catch(() => {});
    return i.followUp({ content: msg.content, _type: msg._type, flags: MessageFlags.Ephemeral });
  }
  return i.editReply(msg);
}

// ---------- ship ----------
function shipScore(a, b) {
  if (a === b) return 100;
  const key = [a, b].sort().join(':');
  return crypto.createHash('sha256').update(`ship:${key}`).digest().readUInt32BE(0) % 101;
}
const shipName = (a, b) => `${a.slice(0, Math.ceil(a.length / 2))}${b.slice(Math.floor(b.length / 2))}`;
function shipLine(guildId, score) {
  const band = score < 40 ? 'low' : score < 70 ? 'mid' : 'high';
  // The lines of this score group that are in use in this server (src/listedit.js); a group left with none (only
  // possible in settings from before the editor) falls back to its built-in lines
  const it = listedit.pick(guildId, 'ship', { where: (x) => x.band === band });
  return it ? it.text : pick(SHIP_LINES[band]);
}

// ---------- would you rather ----------
db.exec(`CREATE TABLE IF NOT EXISTS wyr_polls (
  message_id TEXT PRIMARY KEY,
  guild_id   TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  a          TEXT NOT NULL,
  b          TEXT NOT NULL,
  ends_at    INTEGER NOT NULL,
  closed     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS wyr_votes (
  message_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  choice     INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
)`);
/** "A | B" → [A, B] or null */
function splitQuestion(line) {
  const parts = String(line || '').split('|').map((x) => x.trim().replace(/^would you rather\s+/i, '').replace(/\?$/, '')).filter(Boolean);
  return parts.length === 2 ? parts.map((x) => x.slice(0, 200)) : null;
}
function wyrQuestion(guildId) {
  // The questions in use in this server (src/listedit.js): the built-in ones that are on and its own
  const it = listedit.pick(guildId, 'wyr');
  return it ? [it.a.slice(0, 200), it.b.slice(0, 200)] : pick(WYR.map(splitQuestion));
}
function wyrView(poll) {
  const votes = db.prepare('SELECT choice, COUNT(*) AS n FROM wyr_votes WHERE message_id = ? GROUP BY choice').all(poll.message_id || '');
  const n = (c) => votes.find((v) => v.choice === c)?.n || 0;
  const total = n(0) + n(1);
  const pct = (c) => (total ? Math.round((n(c) / total) * 100) : 0);
  const ended = Boolean(poll.closed) || poll.ends_at <= Date.now();
  const e = embed(COLORS.primary).setTitle('Would you rather…')
    .setDescription(`🅰️ **${poll.a}**${ended || total ? ` — ${pct(0)}%` : ''}\n\nor\n\n🅱️ **${poll.b}**${ended || total ? ` — ${pct(1)}%` : ''}`)
    .setFooter({ text: ended ? `Voting closed · ${total} vote${total === 1 ? '' : 's'}` : `${total} vote${total === 1 ? '' : 's'} · you can change your vote` });
  if (!ended) e.addFields({ name: 'Closes', value: `<t:${Math.floor(poll.ends_at / 1000)}:R>` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('fun:wyr:0').setLabel(`A · ${n(0)}`).setStyle(ButtonStyle.Primary).setDisabled(ended),
    new ButtonBuilder().setCustomId('fun:wyr:1').setLabel(`B · ${n(1)}`).setStyle(ButtonStyle.Success).setDisabled(ended),
  );
  return { embeds: [e], components: [row] };
}
async function closeDueWyr(client) {
  const due = db.prepare(fairly.some('wyr_polls', 'closed = 0 AND ends_at <= ?', 'ends_at', 20)).all(Date.now());
  await fairly.rows(client, 'would you rather', due, async (p) => {
    db.prepare('UPDATE wyr_polls SET closed = 1 WHERE message_id = ?').run(p.message_id);
    const ch = await client.channels.fetch(p.channel_id).catch(() => null);
    const msg = ch?.messages ? await ch.messages.fetch(p.message_id).catch(() => null) : null;
    if (msg) await msg.edit(wyrView({ ...p, closed: 1 })).catch(() => {});
  });
  db.prepare('DELETE FROM wyr_votes WHERE message_id IN (SELECT message_id FROM wyr_polls WHERE closed = 1 AND ends_at < ?)').run(Date.now() - 30 * 86400e3);
  db.prepare('DELETE FROM wyr_polls WHERE closed = 1 AND ends_at < ?').run(Date.now() - 30 * 86400e3);
}

// ---------- /how ----------
/** The day a /how number belongs to: the server's time zone (Time zones → Server time zone), so it turns at the server's midnight. */
const howDay = (guildId, now = Date.now()) => how.dayKey(now, getSettings(guildId).timezones?.defaultTimezone || 'UTC');
/**
 * The meters this member can pick: IQ and the harmless ones, the server's own meters, and the orientation meters only
 * after the member opted in with /preferences. Returns [{ key, meter }].
 */
function metersFor(guildId, userId) {
  const off = howmeters.offFor(guildId); // the built-in meters this server switched off in the list editor
  const list = how.HARMLESS.filter((key) => !off.has(key)).map((key) => ({ key, meter: how.BUILTIN[key] }));
  for (const c of howmeters.listFor(guildId)) list.push({ key: c.key, meter: how.customMeter(c.name) });
  if (prefs.isIn(guildId, userId, 'howOrientation')) for (const key of how.ORIENTATION) if (!off.has(key)) list.push({ key, meter: how.BUILTIN[key] });
  return list;
}
/** The meter someone picked or typed ("cool", "How cool", "c:sweaty"). Orientation meters are found too, so the refusal can say why. */
function findMeter(guildId, input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const all = [
    ...Object.keys(how.BUILTIN).map((key) => ({ key, meter: how.BUILTIN[key] })),
    ...howmeters.listFor(guildId).map((c) => ({ key: c.key, meter: how.customMeter(c.name) })),
  ];
  const f = how.fold(raw.replace(/^c:/i, ''));
  return all.find((m) => m.key === raw)
    || all.find((m) => how.fold(m.key.replace(/^c:/, '')) === f || how.fold(m.meter.label) === f || how.fold(m.meter.label.replace(/\s*\(.*\)$/, '')) === f)
    || null;
}
function meterChoices(guildId, userId, typed) {
  const q = how.fold(typed);
  return metersFor(guildId, userId)
    .filter((m) => !q || how.fold(m.meter.label).includes(q) || how.fold(m.key).includes(q))
    .slice(0, 25)
    .map((m) => ({ name: `${m.meter.emoji} ${m.meter.label}`.slice(0, 100), value: m.key.slice(0, 100) }));
}
/** The answer of /how: { refuse: 'text' } or the public message. */
function howAnswer(guildId, asker, target, input, displayName, now = Date.now()) {
  const found = findMeter(guildId, input);
  if (!found) return { refuse: 'Pick a meter from the list (start typing to search).' };
  const { key, meter } = found;
  // A built-in meter this server switched off (typed by hand: the list no longer offers it)
  if (meter.kind !== 'custom' && howmeters.offFor(guildId).has(key)) return { refuse: `The **${meter.label.toLowerCase()}** meter is switched off in this server. Pick another from the list.` };
  if (meter.kind === 'orientation') {
    // never about someone who didn't run the command on themselves, and off until the member opted in
    if (target.id !== asker.id) return { refuse: `The **${meter.label.toLowerCase()}** meter only works on yourself. It is never shown about someone else.` };
    if (!prefs.isIn(guildId, asker.id, 'howOrientation')) return { refuse: 'The orientation meters (gay, lesbian, twink) are off until you opt in. Use `/preferences` and switch **Orientation meters** to In.' };
  }
  if (meter.kind === 'custom' && target.id !== asker.id && !prefs.isIn(guildId, target.id, 'howCustom')) {
    return { refuse: `<@${target.id}> opted out of this server’s own meters. You can still use it on yourself.` };
  }
  const n = how.score(key, target.id, howDay(guildId, now));
  const name = escapeMarkdown(String(displayName || target.globalName || target.username || 'Someone')).slice(0, 80);
  const e = embed(COLORS.primary)
    .setDescription(`${meter.emoji} ${meter.say(name, n)}\n${how.bar(n, meter.kind === 'iq' ? 200 : 100)}`)
    .setFooter({ text: 'Just for fun · the same all day, a new number tomorrow' });
  return { message: { embeds: [e], allowedMentions: { parse: [] } }, key, n };
}

// ---------- /random number, user, color ----------
const RANDOM_LIMIT = 1_000_000_000;
/** A whole number from min to max, both included (swapped when typed the wrong way round). */
function randomNumber(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return { lo, hi, n: lo + crypto.randomInt(hi - lo + 1) };
}
/** The members a random pick can land on: no bots, and with the role when one is given. members: a Collection or array. */
function pickable(members, roleId) {
  const list = [...(members?.values?.() || members || [])];
  return list.filter((m) => !m.user?.bot && (!roleId || m.roles?.cache?.has(roleId)));
}
const hexOf = (n) => `#${n.toString(16).padStart(6, '0').toUpperCase()}`;
/** A PNG swatch of one colour with its hex code on it, or null when the picture library isn't installed. */
function swatch(n) {
  try {
    require('../imagetools'); // registers the fonts
    const lib = require('@napi-rs/canvas');
    const c = lib.createCanvas(400, 200);
    const x = c.getContext('2d');
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    x.fillStyle = hexOf(n);
    x.fillRect(0, 0, 400, 200);
    x.fillStyle = (r * 299 + g * 587 + b * 114) / 1000 > 140 ? '#111111' : '#ffffff';
    x.font = '600 44px Geist, "DejaVu Bold", sans-serif';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText(hexOf(n), 200, 100);
    return c.toBuffer('image/png');
  } catch { return null; }
}

const ANSWERS = listdata.BALL.map((x) => x[1]); // the twelve answers live in src/listdata.js, each with an id
/** An 8-ball answer from this server's list (built-in answers that are on, and its own). */
const ballAnswer = (guildId, channel) => listedit.pick(guildId, '8ball', { channel })?.text || pick(ANSWERS);

/**
 * /random roast and compliment: one line from the server's list, said to a member (default:
 * yourself). Nobody is notified. Roasting somebody else follows the troll choice in /preferences, both ways and for staff too.
 */
async function lineFor(i, list, emoji) {
  const user = i.options.getUser('member') || i.user;
  if (user.id !== i.user.id) {
    if (!i.options.getMember('member')) return i.reply(eph('That person isn’t in this server.', 'warning'));
    if (list === 'roasts') {
      if (!prefs.isIn(i.guildId, i.user.id, 'troll')) return i.reply(eph('You opted out of troll commands, so you can’t roast others either. Use `/preferences` to opt in.', 'warning'));
      if (!user.bot && !prefs.isIn(i.guildId, user.id, 'troll')) return i.reply({ ...eph(`<@${user.id}> opted out of troll commands.`, 'warning'), allowedMentions: { parse: [] } });
    }
  }
  const line = listedit.pick(i.guildId, list, { channel: i.channel });
  if (!line) return i.reply(eph('There is no line I can use here right now.', 'warning'));
  return i.reply({ content: `${emoji} <@${user.id}> ${line.text}`, allowedMentions: { parse: [] } });
}
const lineCommand = (name, description, who, list, emoji) => ({
  data: new SlashCommandBuilder().setName(name).setDescription(description)
    .addUserOption((o) => o.setName('member').setDescription(who)),
  execute: (i) => lineFor(i, list, emoji),
});

module.exports = {
  name: 'fun',
  // the "In use now" lines of the lists on this module's page (src/listedit.js)
  dashboard: { info: (guild) => require('../listedit').infoFor(guild.id, 'fun') }, // also the animal facts and the /how meters
  commands: [
    {
      data: new SlashCommandBuilder().setName('8ball').setDescription('Ask the magic 8-ball')
        .addStringOption((o) => o.setName('question').setDescription('Your question').setRequired(true)),
      async execute(i) {
        const bad = badText(i, i.options.getString('question'));
        if (bad) return i.reply(bad);
        return i.reply({ embeds: [embed(COLORS.primary).setDescription(`❓ ${i.options.getString('question')}\n🎱 **${ballAnswer(i.guildId, i.channel)}**`)] });
      },
    },
    {
      data: new SlashCommandBuilder().setName('roll').setDescription('Roll dice')
        .addIntegerOption((o) => o.setName('sides').setDescription('Sides per die (default 6)').setMinValue(2).setMaxValue(1000))
        .addIntegerOption((o) => o.setName('dice').setDescription('Number of dice (default 1)').setMinValue(1).setMaxValue(20)),
      async execute(i) {
        const sides = i.options.getInteger('sides') || 6;
        const rolls = Array.from({ length: i.options.getInteger('dice') || 1 }, () => randInt(1, sides));
        const total = rolls.length > 1 ? ` = **${rolls.reduce((a, b) => a + b, 0)}**` : '';
        await i.reply(`🎲 ${rolls.join(' + ')}${total}`);
      },
    },
    {
      data: new SlashCommandBuilder().setName('choose').setDescription('Let the bot pick for you')
        .addStringOption((o) => o.setName('options').setDescription('Options separated by |').setRequired(true)),
      async execute(i) {
        const opts = i.options.getString('options').split('|').map((s) => s.trim()).filter(Boolean);
        if (opts.length < 2) return i.reply({ content: 'Give me at least two options separated by `|`.', flags: MessageFlags.Ephemeral });
        const bad = badText(i, ...opts);
        if (bad) return i.reply(bad);
        return i.reply(`🤔 I choose: **${pick(opts)}**`);
      },
    },
    {
      data: new SlashCommandBuilder().setName('flip').setDescription('Flip a coin'),
      async execute(i) {
        await i.reply(`🪙 **${Math.random() < 0.5 ? 'Heads' : 'Tails'}**`);
      },
    },
    // Three more /random sub-commands. They only exist as /random number, /random user and /random color
    // (src/merged.js: GROUPS.random and SUB_ONLY); the names here carry their rules on the Commands page.
    {
      data: new SlashCommandBuilder().setName('randnumber').setDescription('A random whole number between a minimum and a maximum')
        .addIntegerOption((o) => o.setName('min').setDescription('The lowest number it can be (default 1)').setMinValue(-RANDOM_LIMIT).setMaxValue(RANDOM_LIMIT))
        .addIntegerOption((o) => o.setName('max').setDescription('The highest number it can be (default 100)').setMinValue(-RANDOM_LIMIT).setMaxValue(RANDOM_LIMIT)),
      async execute(i) {
        const { lo, hi, n } = randomNumber(i.options.getInteger('min') ?? 1, i.options.getInteger('max') ?? 100);
        return i.reply(`🔢 **${fmt.num(n, 'en')}**\n-# A random number from ${fmt.num(lo, 'en')} to ${fmt.num(hi, 'en')}`);
      },
    },
    {
      data: new SlashCommandBuilder().setName('randuser').setDescription('Pick a random member of this server, or one with a role')
        .addRoleOption((o) => o.setName('role').setDescription('Only pick from members with this role')),
      async execute(i) {
        const role = i.options.getRole('role');
        await i.deferReply();
        // every member is needed, not only the ones the bot happens to remember (Server Members Intent; no Presence needed).
        // When the bot already knows them all, Discord is not asked again.
        const known = i.guild.members.cache;
        const all = known.size >= (i.guild.memberCount || Infinity) ? known : await i.guild.members.fetch().catch(() => known);
        const roleId = role && role.id !== i.guildId ? role.id : null; // @everyone = everyone
        const pool = pickable(all, roleId);
        if (!pool.length) {
          await i.deleteReply().catch(() => {});
          return i.followUp(eph(roleId ? `Nobody has the role **${escapeMarkdown(role.name)}**, so there is no one to pick.` : 'There is no one to pick.', 'warning'));
        }
        const m = pool[crypto.randomInt(pool.length)];
        const from = roleId ? `the ${fmt.num(pool.length, 'en')} member${pool.length === 1 ? '' : 's'} with <@&${roleId}>` : `${fmt.num(pool.length, 'en')} members`;
        return i.editReply({ content: `🎯 I pick <@${m.id}>!\n-# A random pick from ${from} (bots don’t count)`, allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('randcolor').setDescription('A random colour: a swatch picture and its hex code'),
      async execute(i) {
        const n = crypto.randomInt(0x1000000);
        const hex = hexOf(n);
        const e = embed(n).setTitle(`🎨 ${hex}`).setDescription(`\`${hex}\` · rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`);
        const png = swatch(n);
        if (!png) return i.reply({ embeds: [e] });
        e.setImage('attachment://color.png');
        return i.reply({ embeds: [e], files: [new AttachmentBuilder(png, { name: 'color.png', description: `A swatch of the colour ${hex}` })] });
      },
    },
    // Only as /random joke, /random roast and /random compliment
    {
      data: new SlashCommandBuilder().setName('randjoke').setDescription('Hear a dad joke'),
      async execute(i) {
        const j = listedit.pick(i.guildId, 'jokes', { channel: i.channel });
        if (!j) return i.reply(eph('There is no joke I can tell here right now.', 'warning'));
        return i.reply({ content: `🥁 ${j.text}${j.answer ? `\n**${j.answer}**` : ''}`, allowedMentions: { parse: [] } });
      },
    },
    lineCommand('randroast', 'Get roasted, or roast a member (just for fun)', 'Who (default: you)', 'roasts', '🔥'),
    lineCommand('randcompliment', 'Get a compliment, or give one to a member', 'Who (default: you)', 'compliments', '💐'),
    {
      // One command with the meter picked from a list (a website-made meter can't be a fixed sub-command)
      data: new SlashCommandBuilder().setName('how').setDescription('A just-for-fun meter: IQ, how cool, how lucky and more. The same all day, new tomorrow')
        .addStringOption((o) => o.setName('meter').setDescription('Which meter (start typing to search)').setRequired(true).setAutocomplete(true).setMaxLength(60))
        .addUserOption((o) => o.setName('member').setDescription('Who to measure (default: you)')),
      async autocomplete(i) {
        return i.respond(meterChoices(i.guildId, i.user.id, i.options.getFocused())).catch(() => {});
      },
      async execute(i) {
        const target = i.options.getUser('member') || i.user;
        const shown = i.guild?.members?.cache?.get(target.id)?.displayName || target.globalName || target.username;
        const out = howAnswer(i.guildId, i.user, target, i.options.getString('meter', true), shown);
        // Typed after the prefix there is no list to pick from
        if (out.refuse && i.fromPrefix && /^Pick a meter/.test(out.refuse)) out.refuse = `I don’t know that meter. Try \`${i.prefixUsed}how iq\`, \`${i.prefixUsed}how cool\` or \`${i.prefixUsed}how lucky\`, or use **/how** for the whole list.`;
        if (out.refuse) return i.reply({ ...eph(out.refuse, 'warning'), allowedMentions: { parse: [] } });
        return i.reply(out.message);
      },
    },
    {
      data: new SlashCommandBuilder().setName('cat').setDescription('A random cat picture')
        .addIntegerOption((o) => o.setName('httpcode').setDescription('Show the cat for an HTTP status code instead, like 404').setMinValue(100).setMaxValue(599)),
      async execute(i) {
        const code = i.options.getInteger('httpcode');
        if (code) {
          if (!animalAllowed(i.guildId, 'cat')) return i.reply(eph('Cat pictures are switched off in this server.'));
          const url = animals.httpCat(code);
          if (!url) return i.reply(eph(`There’s no cat for ${code}. Try a real status code like 200, 404, 418 or 503.`));
          return i.reply({ embeds: [embed(COLORS.primary).setTitle(`HTTP ${code}`).setImage(url).setFooter({ text: 'http.cat' })] });
        }
        return sendAnimal(i, 'cat');
      },
    },
    {
      data: new SlashCommandBuilder().setName('fox').setDescription('A random fox picture'),
      async execute(i) { return sendAnimal(i, 'fox'); },
    },
    {
      data: new SlashCommandBuilder().setName('dog').setDescription('A random dog picture')
        .addStringOption((o) => o.setName('breed').setDescription('A breed, like corgi or shiba (start typing)').setAutocomplete(true).setMaxLength(60)),
      async execute(i) {
        const breed = (i.options.getString('breed') || '').toLowerCase().trim() || undefined;
        if (breed && !(await animals.dogBreeds()).includes(breed)) return i.reply(eph(`I don’t know the breed “${breed.slice(0, 40)}”. Start typing and pick one from the list.`));
        return sendAnimal(i, 'dog', { breed });
      },
      async autocomplete(i) {
        const q = String(i.options.getFocused() || '').toLowerCase();
        const list = (await animals.dogBreeds()).filter((b) => b.includes(q)).slice(0, 25);
        return i.respond(list.map((b) => ({ name: b, value: b })));
      },
    },
    {
      data: new SlashCommandBuilder().setName('animal').setDescription('Pictures and facts of other animals')
        .addSubcommand((sc) => sc.setName('picture').setDescription('A random picture of an animal')
          .addStringOption((o) => o.setName('type').setDescription('Which animal').setRequired(true)
            .addChoices(...animals.OTHER.map((a) => ({ name: animals.ANIMALS[a].replace(/^\S+ /, ''), value: a })))))
        .addSubcommand((sc) => sc.setName('fact').setDescription('A short, true fact about an animal')
          .addStringOption((o) => o.setName('type').setDescription('Which animal').setRequired(true)
            .addChoices(...Object.keys(animals.FACTS).map((a) => ({ name: animals.ANIMALS[a].replace(/^\S+ /, ''), value: a }))))),
      async execute(i) {
        const type = i.options.getString('type', true);
        if (!animals.ANIMALS[type]) return i.reply(eph('I don’t know that animal.'));
        if (i.options.getSubcommand() === 'fact') {
          if (!animalAllowed(i.guildId, type)) return i.reply(eph(`${animals.ANIMALS[type]} is switched off in this server.`));
          await i.deferReply();
          const f = await animals.fact(type, i.guildId, i.channel); // this server's list of facts (src/listedit.js)
          return i.editReply({ embeds: [embed(COLORS.primary).setTitle(`${animals.ANIMALS[type]} fact`).setDescription(f || 'I don’t have a fact for that one yet.')] });
        }
        return sendAnimal(i, type);
      },
    },
    {
      // The style is no longer required (Discord wants required options first, so text comes first now); empty or "Browse
      // by genre…" opens the genre picker
      data: new SlashCommandBuilder().setName('text').setDescription('Change text into a fun style: uwu, pirate, mock, morse and more')
        .addStringOption((o) => o.setName('text').setDescription('Your text').setRequired(true).setMaxLength(1000))
        .addStringOption((o) => o.setName('style').setDescription('The style; type to search, or leave empty to browse by genre').setAutocomplete(true).setMaxLength(40))
        .addIntegerOption((o) => o.setName('intensity').setDescription('1 = a light touch, 10 = everything (default 6)').setMinValue(1).setMaxValue(10)),
      async autocomplete(i) {
        const typed = i.options.getFocused();
        const list = textfx.choicesFor(typed, [...Object.keys(textfx.VOICES), ...Object.keys(textfx.STYLES)]);
        const browse = voicepicker.browseChoice(typed);
        if (browse) list.unshift(browse);
        return i.respond(list.slice(0, 25)).catch(() => {});
      },
      async execute(i) {
        if (!slurs.ready()) return i.reply(eph(slurs.offText('`/text`'), 'warning'));
        const style = i.options.getString('style');
        if (voicepicker.wants(style)) {
          // check the text before showing the list, so a refused text is refused at once
          const early = badText(i, textfx.plain(i.options.getString('text', true)));
          if (early) return i.reply(early);
          const self = this;
          return voicepicker.openPicker(i, { module: 'fun', what: 'style', option: 'style', names: [...Object.keys(textfx.VOICES), ...Object.keys(textfx.STYLES)], run: (view) => self.execute(view) });
        }
        if (!textfx.VOICES[style] && !textfx.STYLES[style]) return i.reply(eph('Pick a style from the list (start typing to search).'));
        const bad = badText(i, textfx.plain(i.options.getString('text', true)));
        if (bad) return i.reply(bad);
        const out = textfx.apply(style, textfx.plain(i.options.getString('text', true)), i.options.getInteger('intensity') || 6);
        return i.reply({ content: out, plain: true, allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('ship').setDescription('How well do two members match? (Just for fun)')
        .addUserOption((o) => o.setName('first').setDescription('The first member').setRequired(true))
        .addUserOption((o) => o.setName('second').setDescription('The second member (default: you)')),
      async execute(i) {
        const a = i.options.getUser('first', true);
        const b = i.options.getUser('second') || i.user;
        if (a.bot || b.bot) { require('../achievements').unlock(i, 'beep_boop'); return i.reply(eph('Bots don’t do romance. 🤖')); }
        // Members can opt out (out by default); staff can go ahead after a question
        // Only shipping yourself with yourself skips the opt-out check. The same other member twice (first:@X
        // second:@X) involves X, so X's choice counts (before, any a = b skipped it).
        const selfOnly = a.id === b.id && a.id === i.user.id;
        const check = selfOnly ? { ok: true } : await prefs.checkOthers(i, 'romance', [a.id, b.id]);
        if (check.cancelled) return undefined;
        if (!check.ok) return i.reply({ ...eph(check.message, 'warning'), allowedMentions: { parse: [] } });
        const score = shipScore(a.id, b.id);
        if (selfOnly) require('../achievements').unlock(i, 'self_love'); // only for shipping yourself
        const nameA = i.guild.members.cache.get(a.id)?.displayName || a.globalName || a.username;
        const nameB = i.guild.members.cache.get(b.id)?.displayName || b.globalName || b.username;
        const filled = Math.round(score / 10);
        const bar = `${'❤️'.repeat(filled)}${'🖤'.repeat(10 - filled)}`;
        const e = embed(score >= 70 ? COLORS.success : score >= 40 ? COLORS.primary : COLORS.neutral)
          .setTitle(a.id === b.id ? `${nameA} 💞 ${nameA}` : `${nameA} 💞 ${nameB}`)
          .setDescription(`**${score}%** ${bar}\n${a.id === b.id ? 'Self-love is the best love. 💅' : shipLine(i.guildId, score)}${a.id !== b.id ? `\n-# Ship name: **${shipName(nameA, nameB)}**` : ''}`);
        return i.reply({ embeds: [e], allowedMentions: { parse: [] } });
      },
    },
    {
      data: new SlashCommandBuilder().setName('wyr').setDescription('Would you rather… (members vote with buttons)')
        .addStringOption((o) => o.setName('option1').setDescription('Ask your own: the first choice').setMaxLength(200))
        .addStringOption((o) => o.setName('option2').setDescription('Ask your own: the second choice').setMaxLength(200)),
      async execute(i) {
        const o1 = i.options.getString('option1')?.trim();
        const o2 = i.options.getString('option2')?.trim();
        if (Boolean(o1) !== Boolean(o2)) return i.reply(eph('Fill in both choices, or leave both empty for a random question.'));
        const bad = badText(i, o1, o2);
        if (bad) return i.reply(bad);
        const q = o1 ? [o1, o2] : wyrQuestion(i.guildId);
        // From a profile there is no vote: the bot can't come back to a message in a server it isn't in
        if (require('../profileapp').isPlace(i.guildId)) return i.reply({ embeds: [embed(COLORS.primary).setTitle('Would you rather…').setDescription(`🅰️ **${q[0]}**\n\nor\n\n🅱️ **${q[1]}**`)] });
        const minutes = Math.max(1, Math.min(1440, Number(settingsOf(i.guildId).wyrMinutes) || 60));
        const poll = { message_id: '', a: q[0], b: q[1], ends_at: Date.now() + minutes * 60e3, closed: 0 };
        await i.reply({ ...wyrView(poll), allowedMentions: { parse: [] } });
        const msg = await i.fetchReply();
        db.prepare('INSERT INTO wyr_polls (message_id, guild_id, channel_id, a, b, ends_at) VALUES (?, ?, ?, ?, ?, ?)').run(msg.id, i.guildId, i.channelId, q[0], q[1], poll.ends_at);
        return undefined;
      },
    },
  ],
  components: {
    vp: (i, args) => voicepicker.press(i, args), // the genre picker for /text
    async again(i, [animal, userId, breed]) {
      if (i.user.id !== userId) { require('../achievements').unlock(i, 'hands_off'); } if (i.user.id !== userId) return i.reply(eph(`Use /${['cat', 'dog', 'fox'].includes(animal) ? animal : 'animal picture'} to get your own.`));
      const full = require('../fairshare').askOutside(i.guildId);
      if (full) return i.reply(eph(full, 'warning'));
      const msg = await animalMessage(i.guildId, animal, userId, { breed: breed ? breed.replace(/_/g, ' ') : undefined });
      if (msg.fail) return i.reply({ content: msg.content, _type: msg._type, flags: MessageFlags.Ephemeral });
      return i.update(msg);
    },
    async wyr(i, [choice]) {
      const poll = db.prepare('SELECT * FROM wyr_polls WHERE message_id = ?').get(i.message.id);
      if (!poll) return i.reply(eph('This question isn’t open anymore.'));
      if (poll.closed || poll.ends_at <= Date.now()) return i.update(wyrView({ ...poll, closed: 1 }));
      const c = choice === '1' ? 1 : 0;
      const before = db.prepare('SELECT choice FROM wyr_votes WHERE message_id = ? AND user_id = ?').get(poll.message_id, i.user.id);
      if (before?.choice === c) db.prepare('DELETE FROM wyr_votes WHERE message_id = ? AND user_id = ?').run(poll.message_id, i.user.id); // press again = take back
      else db.prepare('INSERT INTO wyr_votes (message_id, user_id, choice) VALUES (?, ?, ?) ON CONFLICT(message_id, user_id) DO UPDATE SET choice = excluded.choice').run(poll.message_id, i.user.id, c);
      return i.update(wyrView(poll));
    },
    ...qotd.components, // Suggest a question, Approve and Deny
  },
  events: { messageCreate: (message) => qotd.onMessage(message) }, // the first answer in the question's thread pays
  init(client) {
    qotd.init(client); // Question of the day
    timers.every('would you rather: close', () => closeDueWyr(client).catch(() => {}), 60e3).unref();
  },
  _internal: {
    shipScore, shipName, shipLine, splitQuestion, wyrQuestion, wyrView, animalMessage, closeDueWyr, ballAnswer, ANSWERS,
    metersFor, findMeter, meterChoices, howAnswer, howDay, randomNumber, pickable, swatch, hexOf, RANDOM_LIMIT,
  },
};
