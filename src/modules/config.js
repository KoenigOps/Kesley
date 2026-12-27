/**
 * /config and /owner: the website settings, inside Discord (Components V2). The engine is src/discordconfig.js (built
 * from schema.js), the owner panel is src/ownerpanel.js.
 *
 * customIds are "config:action:args". The same actions work for buttons, menus and forms.
 */
const {
  SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder,
} = require('discord.js');
const E = require('../discordconfig');
const O = require('../ownerpanel');
const guard = require('../guard');
const { MODULES } = require('../schema');
const { getSettings } = require('../db');
const X = require('../expressions'); // /config emoji and /config sticker, with rights of their own

const fail = (msg) => Object.assign(new Error(msg), { expose: true });

/** Sets the "new message" flags (private) on a view that was built for editing a message. */
const asNew = (v) => ({ ...v, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });

/** Every handler starts here: only people who may manage the server get through. */
function allow(i) {
  if (!E.canManage(i.member)) { require('../achievements').unlock(i, 'nice_try'); }
  if (!E.canManage(i.member)) throw fail('You need the **Manage Server** permission to change settings.');
}
const target = (args) => {
  const t = E.dec(args);
  if (!MODULES[t.module] || E.HIDDEN.includes(t.module)) throw fail('That module doesn’t exist.');
  const f = E.resolve(t);
  if (!f || (t.row === undefined && !E.EDITABLE.has(f.type))) throw fail('That setting can’t be changed here. Use the website.');
  return { t, f };
};
/** Answer by replacing the message that holds the button; a form answers the same way. */
const show = (i, view) => ((i.isMessageComponent?.() || i.isFromMessage?.()) ? i.update(view) : i.reply(asNew(view)));

const components = {
  // ----- navigation -----
  async home(i) { allow(i); return show(i, E.homeView(i.guild)); },
  async help(i) { allow(i); return show(i, E.helpView()); },
  async grp(i, args) {
    allow(i);
    const key = i.isAnySelectMenu() ? i.values[0] : args[0];
    return show(i, E.groupView(i.guild, key));
  },
  async open(i) {
    allow(i);
    const name = i.values[0];
    if (!MODULES[name] || E.HIDDEN.includes(name)) throw fail('That module doesn’t exist.');
    return show(i, E.pageView(i.guild, name, 0));
  },
  async sec(i, args) {
    allow(i);
    const name = args[0];
    if (!MODULES[name] || E.HIDDEN.includes(name)) throw fail('That module doesn’t exist.');
    return show(i, E.pageView(i.guild, name, i.isAnySelectMenu() ? Number(i.values[0]) : Number(args[1])));
  },
  async on(i, args) {
    allow(i);
    const [name, sec] = args;
    if (!MODULES[name] || MODULES[name].alwaysOn || E.HIDDEN.includes(name)) throw fail('That module can’t be switched off.');
    const now = !getSettings(i.guildId)[name].enabled;
    E.commit(i.guild, i.user, name, { enabled: now });
    return show(i, E.pageView(i.guild, name, Number(sec), `${MODULES[name].label} is now **${now ? 'on' : 'off'}**.`));
  },
  async go(i) { // from a search result: module:sec:key
    allow(i);
    const { t } = target(i.values[0].split(':'));
    return show(i, E.openSetting(i.guild, t));
  },

  // ----- one setting -----
  async pick(i, args) {
    allow(i);
    const t = { module: args[0], sec: Number(args[1]) || 0, key: i.values[0] };
    target(E.enc(t).split(':'));
    return show(i, E.openSetting(i.guild, t));
  },
  async tg(i, args) {
    allow(i);
    const { t, f } = target(args);
    if (f.type !== 'boolean') throw fail('That isn’t an on/off setting.');
    const next = !E.currentValue(i.guild, t);
    E.setTarget(i.guild, i.user, t, next);
    return show(i, E.editorView(i.guild, t, `Saved: **${next ? 'on' : 'off'}**.`));
  },
  async ed(i, args) {
    allow(i);
    const { t, f } = target(args);
    if (!['number', 'text', 'textarea', 'list', 'color'].includes(f.type)) throw fail('That setting doesn’t use a form.');
    return i.showModal(E.valueModal(i.guild, t, require('../fold').pickerStyle(i.user.id))); // the Color Picker
  },
  async mv(i, args) {
    allow(i);
    const { t, f } = target(args);
    const cur = E.currentValue(i.guild, t);
    let value;
    try {
      // A colour setting may come back from a Color Picker (an integer); sent back without it, nothing changes
      let typed;
      if (E.isColour(t, f)) {
        const fold = require('../fold');
        const got = fold.colourAnswer(i, 'v');
        if (!got.present) return show(i, E.editorView(i.guild, t, fold.WORDS.noColour));
        typed = got.picker ? String(got.hex || '') : String(got.typed ?? '');
      } else typed = i.fields.getTextInputValue('v');
      value = E.readTyped(f, typed, cur);
    } catch (err) {
      return show(i, E.editorView(i.guild, t, `⚠️ ${err.message}`));
    }
    E.setTarget(i.guild, i.user, t, value);
    return show(i, E.editorView(i.guild, t, 'Saved.'));
  },
  async set(i, args) {
    allow(i);
    const { t, f } = target(args);
    let value;
    if (f.type === 'select') {
      value = i.values[0];
      if (!f.options.includes(value)) throw fail('That isn’t one of the choices.');
    } else if (f.type === 'channels' || f.type === 'roles') value = [...i.values];
    else value = i.values[0] ?? null;
    E.setTarget(i.guild, i.user, t, value);
    return show(i, afterCellSave(i, t, 'Saved.'));
  },
  async clr(i, args) {
    allow(i);
    const { t, f } = target(args);
    const empty = ['channels', 'roles', 'list'].includes(f.type) ? [] : f.type === 'text' || f.type === 'textarea' ? '' : null;
    E.setTarget(i.guild, i.user, t, empty);
    return show(i, afterCellSave(i, t, 'Cleared.'));
  },
  async def(i, args) {
    allow(i);
    const { t } = target(args);
    E.setTarget(i.guild, i.user, t, structuredClone(MODULES[t.module].defaults[t.key]));
    return show(i, E.editorView(i.guild, t, 'Back to the default.'));
  },

  // ----- tables -----
  async rows(i, args) {
    allow(i);
    const { t } = target(args);
    return show(i, E.rowsView(i.guild, t, Number(args[3]) || 0));
  },
  async rowopen(i, args) {
    allow(i);
    const { t } = target(args);
    return show(i, E.rowView(i.guild, { ...t, row: Number(i.values[0]) }));
  },
  async row(i, args) {
    allow(i);
    const { t } = target(args.slice(0, 3));
    return show(i, E.rowView(i.guild, { ...t, row: Number(args[3]) }));
  },
  async col(i, args) {
    allow(i);
    const { t } = target(args.slice(0, 3));
    const cell = { ...t, row: Number(args[3]), col: i.values[0] };
    if (!E.resolve(cell)) throw fail('That column doesn’t exist.');
    return show(i, E.editorView(i.guild, cell));
  },
  async rowadd(i, args) {
    allow(i);
    const { t } = target(args);
    const f = E.asRows(E.fieldOf(t.module, t.key));
    const first = f.columns.find((c) => c.required);
    return first.type === 'text' ? i.showModal(E.addModal(t)) : show(i, E.pickNewView(i.guild, t));
  },
  async rowaddm(i, args) {
    allow(i);
    const { t } = target(args);
    const idx = E.addRow(i.guild, i.user, t, i.fields.getTextInputValue('v'));
    return show(i, E.rowView(i.guild, { ...t, row: idx }, 'Added. Fill in the rest below.'));
  },
  async rowpick(i, args) {
    allow(i);
    const { t } = target(args);
    const idx = E.addRow(i.guild, i.user, t, i.values[0]);
    return show(i, E.rowView(i.guild, { ...t, row: idx }, 'Added. Fill in the rest below.'));
  },
  async rowdel(i, args) {
    allow(i);
    const { t } = target(args.slice(0, 3));
    const rows = structuredClone(getSettings(i.guildId)[t.module][t.key] || []);
    rows.splice(Number(args[3]), 1);
    E.commit(i.guild, i.user, t.module, { [t.key]: rows });
    return show(i, E.rowsView(i.guild, t, 0, 'Deleted.'));
  },

  // ----- the Action Log -----
  async lgroup(i, args) { allow(i); const { t } = target(args); return show(i, E.logView(i.guild, t, Number(i.values[0]))); },
  async lgo(i, args) { allow(i); const { t } = target(args.slice(0, 3)); return show(i, E.logView(i.guild, t, Number(args[3]) || 0)); },
  async levent(i, args) { allow(i); const { t } = target(args.slice(0, 3)); return show(i, E.logEventView(i.guild, t, Number(args[3]) || 0, i.values[0])); },
  async lch(i, args) {
    allow(i);
    const { t } = target(args.slice(0, 3));
    E.setLogEvent(i.guild, i.user, t, args[3], i.values[0]);
    return show(i, E.logView(i.guild, t, Number(args[4]) || 0, 'Saved.'));
  },
  async lset(i, args) {
    allow(i);
    const { t } = target(args.slice(0, 3));
    E.setLogEvent(i.guild, i.user, t, args[3], args[5] === 'main' ? 'main' : '');
    return show(i, E.logView(i.guild, t, Number(args[4]) || 0, 'Saved.'));
  },

  // ----- commands -----
  async cmds(i, args) { allow(i); return show(i, E.commandsView(i.guild, Number(args[0]) || 0)); },
  async cmd(i) { allow(i); return show(i, E.commandView(i.guild, i.values[0])); },
  async cmdtg(i, args) {
    allow(i);
    const [name, what] = args;
    const c = getSettings(i.guildId).commands;
    const state = what === 'on' ? { on: c.disabled.includes(name) } : { private: !c.private.includes(name) };
    E.saveCommand(i.guild, i.user, name, { state });
    return show(i, E.commandView(i.guild, name, 'Saved.'));
  },
  async cmdcd(i, args) {
    allow(i);
    const cur = getSettings(i.guildId).commands.cooldowns[args[0]] || '';
    const input = new TextInputBuilder().setCustomId('v').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(6).setPlaceholder('0 = no cooldown');
    if (cur) input.setValue(String(cur));
    return i.showModal(new ModalBuilder().setCustomId(`config:cmdcdm:${args[0]}`).setTitle(`/${args[0]}`.slice(0, 45))
      .addLabelComponents(new LabelBuilder().setLabel('Cooldown in seconds (per member)').setTextInputComponent(input)));
  },
  async cmdcdm(i, args) {
    allow(i);
    const raw = i.fields.getTextInputValue('v').trim();
    const n = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(n) || n < 0) return show(i, E.commandView(i.guild, args[0], '⚠️ That isn’t a number of seconds.'));
    E.saveCommand(i.guild, i.user, args[0], { state: { cooldown: Math.min(86400, Math.round(n)) } });
    return show(i, E.commandView(i.guild, args[0], 'Saved.'));
  },
  async cmdrule(i, args) {
    allow(i);
    const [name, kind] = args;
    if (!['allow', 'deny', 'channels'].includes(kind)) throw fail('Unknown rule.');
    const rule = { ...(getSettings(i.guildId).permissions.commands?.[name] || {}), [kind]: [...i.values] };
    E.saveCommand(i.guild, i.user, name, { rule, rulesOnly: true });
    return show(i, E.commandView(i.guild, name, 'Saved.'));
  },
  async cmdreset(i, args) {
    allow(i);
    const name = args[0];
    E.saveCommand(i.guild, i.user, name, { state: { on: true, private: false, cooldown: 0 }, rule: null });
    return show(i, E.commandView(i.guild, name, 'Back to normal.'));
  },

  // ----- copying emojis and stickers (each checks its own right, src/expressions.js) -----
  xadd: X.presses.xadd,
  xname: X.presses.xname,
  xnamed: X.presses.xnamed,
  xno: X.presses.xno,

  // ----- owner panel -----
  async o(i, args) { return O.handle(i, args); },
};

/** After saving a table cell go back to the row (or the list for level rewards, which re-sort). */
function afterCellSave(i, t, note) {
  if (t.row === undefined) return E.editorView(i.guild, t, note);
  const f = E.fieldOf(t.module, t.key);
  if (f.type === 'levelroles') return E.rowsView(i.guild, t, 0, note);
  return E.rowView(i.guild, t, note);
}

const ownerOnly = (i) => {
  if (guard.isOwner(i.user.id)) return false;
  i.reply({ content: 'This command is only for the bot owner.', flags: MessageFlags.Ephemeral }).catch(() => {});
  return true;
};

module.exports = {
  name: 'config',
  commands: [
    {
      data: new SlashCommandBuilder()
        .setName('config')
        .setDescription('The bot’s settings (as on the website), and this server’s emojis and stickers')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('open').setDescription('Open the settings, or jump straight to one module')
          .addStringOption((o) => o.setName('module').setDescription('The module to open').setAutocomplete(true)))
        .addSubcommand((s) => s.setName('search').setDescription('Find a setting by name')
          .addStringOption((o) => o.setName('text').setDescription('For example “welcome”, “xp” or “log channel”').setRequired(true).setMaxLength(60)))
        .addSubcommand((s) => s.setName('commands').setDescription('Switch commands on or off, set cooldowns and choose who can use them'))
        // This server's emojis and stickers
        .addSubcommandGroup((g) => g.setName('emoji').setDescription('This server’s own emojis')
          .addSubcommand((s) => s.setName('add').setDescription('Add an emoji from a picture')
            .addStringOption((o) => o.setName('name').setDescription('2 to 32 letters, digits and _').setRequired(true).setMinLength(2).setMaxLength(34))
            .addAttachmentOption((o) => o.setName('image').setDescription('PNG, JPG, GIF, WebP or AVIF; a big one is made smaller'))
            .addStringOption((o) => o.setName('link').setDescription('Or the address of a picture (https://…)').setMaxLength(500)))
          .addSubcommand((s) => s.setName('copy').setDescription('Copy up to 10 emojis, also from another server')
            .addStringOption((o) => o.setName('from').setDescription('Paste the emojis, or the link of a message with emojis or stickers').setRequired(true).setMaxLength(2000)))
          .addSubcommand((s) => s.setName('rename').setDescription('Give an emoji another name')
            .addStringOption((o) => o.setName('emoji').setDescription('Which one').setRequired(true).setAutocomplete(true).setMaxLength(100))
            .addStringOption((o) => o.setName('name').setDescription('The new name: 2 to 32 letters, digits and _').setRequired(true).setMinLength(2).setMaxLength(34)))
          .addSubcommand((s) => s.setName('delete').setDescription('Delete an emoji (asks first)')
            .addStringOption((o) => o.setName('emoji').setDescription('Which one').setRequired(true).setAutocomplete(true).setMaxLength(100))))
        .addSubcommandGroup((g) => g.setName('sticker').setDescription('This server’s own stickers')
          .addSubcommand((s) => s.setName('add').setDescription('Add a sticker from a picture')
            .addStringOption((o) => o.setName('name').setDescription('2 to 30 characters').setRequired(true).setMinLength(2).setMaxLength(30))
            .addAttachmentOption((o) => o.setName('image').setDescription('PNG, JPG, GIF, WebP or AVIF; made 320 × 320').setRequired(true))
            .addStringOption((o) => o.setName('emoji').setDescription('One normal emoji that fits it, like 😀').setRequired(true).setMaxLength(40))
            .addStringOption((o) => o.setName('description').setDescription('What it shows, 2 to 100 characters').setMaxLength(100)))
          .addSubcommand((s) => s.setName('edit').setDescription('Change a sticker’s name, emoji or description')
            .addStringOption((o) => o.setName('sticker').setDescription('Which one').setRequired(true).setAutocomplete(true).setMaxLength(100))
            .addStringOption((o) => o.setName('name').setDescription('The new name, 2 to 30 characters').setMinLength(2).setMaxLength(30))
            .addStringOption((o) => o.setName('emoji').setDescription('Another normal emoji').setMaxLength(40))
            .addStringOption((o) => o.setName('description').setDescription('Another description, or “none”').setMaxLength(100)))
          .addSubcommand((s) => s.setName('delete').setDescription('Delete a sticker (asks first)')
            .addStringOption((o) => o.setName('sticker').setDescription('Which one').setRequired(true).setAutocomplete(true).setMaxLength(100)))),
      async execute(i) {
        const group = i.options.getSubcommandGroup?.(false);
        if (X.GROUPS.includes(group)) return X.run(i, group, i.options.getSubcommand()); // Create or Manage Expressions, not Manage Server
        allow(i);
        const sub = i.options.getSubcommand();
        if (sub === 'search') return i.reply(asNew(E.searchView(i.guild, i.options.getString('text', true))));
        if (sub === 'commands') return i.reply(asNew(E.commandsView(i.guild, 0)));
        const name = i.options.getString('module');
        if (name) {
          if (!MODULES[name] || E.HIDDEN.includes(name)) throw fail('I don’t know that module. Start typing and pick one from the list.');
          return i.reply(asNew(E.pageView(i.guild, name, 0)));
        }
        return i.reply(asNew(E.homeView(i.guild)));
      },
      async autocomplete(i) {
        const group = i.options.getSubcommandGroup?.(false);
        if (X.GROUPS.includes(group)) return i.respond(X.choices(i, group));
        if (!E.canManage(i.member)) return i.respond([]); // /config can be opened to emoji staff; the settings stay for managers
        const q = String(i.options.getFocused() || '').toLowerCase();
        const out = E.visibleModules().filter((m) => `${m} ${MODULES[m].label}`.toLowerCase().includes(q)).slice(0, 25)
          .map((m) => ({ name: MODULES[m].label, value: m }));
        return i.respond(out);
      },
    },
    {
      data: new SlashCommandBuilder()
        .setName('owner')
        .setDescription('Bot owner controls (only the owner can use this)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false),
      async execute(i) {
        if (ownerOnly(i)) return undefined;
        return i.reply(asNew(O.view(i.client, 'overview')));
      },
    },
  ],
  components,
  _internal: { components, asNew, allow, target },
};
