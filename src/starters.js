/**
 * Starter suggestions for the lists an admin has to fill in themselves. Six lists, each with its own starter page on
 * the website (src/dashboard/starterpages.js, /servers/<id>/starters/<kind>):
 *
 *   store          Economy → Store: boosters, Troll shields, collectibles, two role items
 *   rewards        Leveling → Level rewards: coins and rank card backgrounds at nine levels
 *   commands       Custom Commands → Your commands
 *   autoresponder  Custom Commands → Autoresponder
 *   rolemenus      Reaction Roles → role messages (Pronouns, Region, Pings); the only place the bot makes roles
 *   panels         Tickets → Ticket panels (the templates; they were one-press buttons before)
 *
 * The rules: the admin sees every suggestion first and ticks what they want; NOTHING is added, and no role is made,
 * before the page's button is pressed; what was added is a normal item of its list, edited and deleted like any other.
 * "Added once": the bot remembers per server which suggestions were added (one row in bot_state, `starters:<server
 * id>`: { "<kind>:<key>": the time }; no member data). A suggestion that is in the list now has no tick box; one that
 * was added before and has gone since starts unticked ("Added before"); a new one starts ticked. Pressing the button
 * twice adds nothing twice: the second press finds the items in the list.
 *
 * Everything here is original text. The prices and numbers are set against the bot's own defaults (schema.js): daily
 * 100 (+10 a day of streak, 7 days), /earn work 20 to 80 an hour, /earn crime 45% for 150 to 500 against a fine of 50
 * to 250 every two hours. That is about 220 coins a day for a casual member (the daily and two works), about 550 for a
 * regular (a week's streak, five works, two crimes) and about 1,150 for a very active one (twelve works, six crimes).
 * How each price follows from that is said at the items below.
 */
const { getState, setState, getSettings } = require('./db');
const { isPowerfulRole } = require('./util');
const fmt = require('./fmt'); // numbers through the one shared formatter (never a formatter per call)
const tp = require('./ticketpanels');
const rr = require('./reactionroles');

const SNOWFLAKE = /^\d{17,20}$/;
const MAX_ROLES = 250; // Discord's limit of roles in one server
const arr = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
const lower = (s) => String(s ?? '').trim().toLowerCase();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const listOf = (names) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

// ---------------------------------------------------------------------------------------------------------------------
// Remembered per server: which suggestions were added (never who added them: the Change history has that, as for any save)
// ---------------------------------------------------------------------------------------------------------------------
const stateKey = (guildId) => `starters:${guildId}`;
function added(guildId) {
  try {
    const v = JSON.parse(getState(stateKey(guildId)) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function remember(guildId, keys, now = Date.now()) {
  if (!keys.length) return;
  const all = added(guildId);
  for (const k of keys) all[k] = now;
  setState(stateKey(guildId), JSON.stringify(all));
}

// ---------------------------------------------------------------------------------------------------------------------
// Roles: which the bot can hand out (the role-order check), and the words for one it can't
// ---------------------------------------------------------------------------------------------------------------------
const myTop = (guild) => guild.members.me?.roles?.highest?.position ?? 0;
const hasManageRoles = (guild) => {
  try { return Boolean(guild.members.me?.permissions?.has?.(require('discord.js').PermissionFlagsBits.ManageRoles)); } catch { return false; }
};
/** Why the bot won't hand this role out through a suggestion, or null when it can. */
function roleProblem(guild, role) {
  if (!role || role.id === guild.id) return 'it doesn’t exist';
  if (role.managed) return 'it belongs to an app or to Discord';
  if (isPowerfulRole(role)) return 'it can change the server (Administrator, Manage Server or Manage Roles)';
  if (!(role.position < myTop(guild))) return 'it is above the bot’s own role';
  return null;
}
/** The roles a role picker on a starter page offers: only those the bot can give, highest first. */
const giveable = (guild) => [...guild.roles.cache.values()].filter((r) => !roleProblem(guild, r)).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name }));
/** A picked role: { role } when the bot can give it, { problem } when it can't, {} when nothing was picked. */
function pickedRole(guild, value) {
  const id = String(arr(value).pop() ?? '');
  if (!SNOWFLAKE.test(id)) return {};
  const role = guild.roles.cache.get(id);
  const problem = roleProblem(guild, role);
  return problem ? { problem: `${role ? `@${role.name}` : 'That role'} can’t be used: ${problem}.` } : { role };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. The store. One strength per kind (50%), so a short and a day booster of the same kind add their time (a booster of
//    another strength is refused while one runs: src/boosts.js). The prices:
//    - XP boosters bring no coins: 150 is most of a casual day, 450 most of a regular one.
//    - A coin booster adds 50% to the daily, /earn work, crime wins, role income and chat coins. Timed with the daily, six
//      hours bring a regular member about 85 + 75 + 145 = 305 coins: the price is 300. A whole day brings a regular
//      about 355 and a very active member about 820: the price of 600 pays only for the most active.
//    - Half the waits means twice the works and crimes someone really does: about 245 coins in six hours used fully
//      (250), about 380 in a day for a regular who doubles what they do (500).
//    - The perk shop's pranks cost 75 to 250 each: a day without any of them is 300, a week 1,500 (five days' price for
//      seven).
//    - Collectibles are coin sinks at about a quarter of a casual day, about five regular days and about nine very
//      active days. The role items are what a regular saves in about three and about nine days.
//    - A Save is most of a regular day. It rescues the member's own mistake once in the counting or word chain channel
//      (at most 3 held), so it costs about a day of saving up.
// ---------------------------------------------------------------------------------------------------------------------
const STORE = [
  { id: 'stxp6h', group: 'Boosters', name: 'XP Booster', emoji: '⚡', price: 150, effect: 'xp', effectPercent: 50, effectHours: 6, what: '+50% XP for 6 hours', description: '50% more XP for 6 hours. It starts when you use it with /item use.' },
  { id: 'stxp24h', group: 'Boosters', name: 'XP Booster (day)', emoji: '🚀', price: 450, effect: 'xp', effectPercent: 50, effectHours: 24, what: '+50% XP for 24 hours', description: '50% more XP for 24 hours. It starts when you use it with /item use.' },
  { id: 'stcoin6h', group: 'Boosters', name: 'Coin Booster', emoji: '🍀', price: 300, effect: 'coins', effectPercent: 50, effectHours: 6, what: '+50% coins for 6 hours', description: '50% more coins from /earn and from chatting for 6 hours. The casino doesn’t count. It starts with /item use.' },
  { id: 'stcoin24h', group: 'Boosters', name: 'Coin Booster (day)', emoji: '💰', price: 600, effect: 'coins', effectPercent: 50, effectHours: 24, what: '+50% coins for 24 hours', description: '50% more coins from /earn and from chatting for 24 hours. The casino doesn’t count. It starts with /item use.' },
  { id: 'stwait6h', group: 'Boosters', name: 'Coffee', emoji: '☕', price: 250, effect: 'cooldown', effectPercent: 50, effectHours: 6, what: 'Half the waits for 6 hours', description: 'Half the wait for /earn work, /earn crime and /earn rob for 6 hours. It starts when you use it with /item use.' },
  { id: 'stwait24h', group: 'Boosters', name: 'Energy Drink', emoji: '🥤', price: 500, effect: 'cooldown', effectPercent: 50, effectHours: 24, what: 'Half the waits for 24 hours', description: 'Half the wait for /earn work, /earn crime and /earn rob for 24 hours. It starts when you use it with /item use.' },
  { id: 'stshield1', group: 'Shields', name: 'Troll Shield', emoji: '🛡️', price: 300, effect: 'immunity', effectPercent: 50, effectHours: 24, what: 'Nobody can troll you for 24 hours', description: 'Nobody can troll you for 24 hours: no locks, pranks or joke nicknames. It starts when you use it with /item use.' },
  { id: 'stshield7', group: 'Shields', name: 'Troll Shield (week)', emoji: '🏰', price: 1500, effect: 'immunity', effectPercent: 50, effectHours: 168, what: 'Nobody can troll you for 7 days', description: 'Nobody can troll you for 7 days: no locks, pranks or joke nicknames. It starts when you use it with /item use.' },
  { id: 'strose', group: 'Collectibles', name: 'Rose', emoji: '🌹', price: 50, what: 'Kept in the inventory, does nothing', description: 'A rose to keep. It does nothing, and that is fine.' },
  { id: 'sttrophy', group: 'Collectibles', name: 'Trophy', emoji: '🏆', price: 2500, what: 'Kept in the inventory, does nothing', description: 'Proof that you saved up. It shows in /item inventory.' },
  { id: 'stdiamond', group: 'Collectibles', name: 'Diamond', emoji: '💎', price: 10000, what: 'Kept in the inventory, does nothing', description: 'The most expensive thing in the store. It only sparkles.' },
  { id: 'stcolour', group: 'Role items', name: 'Colour role', emoji: '🎨', price: 1500, needsRole: true, what: 'Gives the role you pick here, at once', description: 'Gives you the colour role right away.' },
  { id: 'stvippass', group: 'Role items', name: 'VIP pass', emoji: '⭐', price: 5000, needsRole: true, what: 'Gives the role you pick here, at once', description: 'Gives you the VIP role right away.' },
  { id: 'stsave', group: 'Games', name: 'Save', emoji: '🛟', price: 400, effect: 'save', what: 'A save for counting and the word chain', description: 'Rescues your own mistake in the counting or word chain channel once (used by itself). You can hold 3 saves.' },
];
const STORE_MAX = 50;

// ---------------------------------------------------------------------------------------------------------------------
// 2. Level rewards. At the default XP (15 to 25 a minute of chatting, the default curve) level 5 is about an hour of
//    chatting, 10 about 4, 20 about 20, 50 about 224 and 100 about 1,580. The coins stay a bonus next to /earn: up to
//    level 50 they add up to 7,950 over those 224 hours, about 35 an hour, where an hour of /earn work alone pays 50.
//    Seven of the nine built-in backgrounds unlock by level; Midnight, Graphite and every theme stay free.
// ---------------------------------------------------------------------------------------------------------------------
const REWARDS = [
  { level: 5, coins: 150, background: 'dots' },
  { level: 10, coins: 300, background: 'grid' },
  { level: 15, coins: 500, background: '' },
  { level: 20, coins: 750, background: 'forest' },
  { level: 30, coins: 1250, background: 'ocean' },
  { level: 40, coins: 2000, background: 'sunset' },
  { level: 50, coins: 3000, background: 'ember' },
  { level: 75, coins: 5000, background: 'candy' },
  { level: 100, coins: 10000, background: '' },
];
const REWARDS_MAX = 25;

// ---------------------------------------------------------------------------------------------------------------------
// 3 and 4. Custom commands and the autoresponder. The channels and the invite link are asked once on the page:
//    a starter is added ready to use, and one whose channel is empty is left out. {user} and {server} are the bot's own
//    placeholders (modules/customcommands.js render()).
// ---------------------------------------------------------------------------------------------------------------------
const INPUTS = [
  { name: 'rules', label: 'Rules channel', type: 'channel', guess: /rules/i, word: 'the rules channel' },
  { name: 'roles', label: 'Roles channel (where members pick roles)', type: 'channel', guess: /roles/i, word: 'the roles channel' },
  { name: 'help', label: 'Help channel (where members ask the staff)', type: 'channel', guess: /help|support/i, word: 'the help channel' },
  { name: 'invite', label: 'Invite link (https://discord.gg/…)', type: 'invite', word: 'the invite link' },
];
const COMMANDS = [
  { key: 'rules', needs: ['rules'], what: 'Points at your rules channel.', text: (v) => `📜 Please read the rules in ${v.rules} and be kind to each other, {user}.` },
  {
    key: 'links', any: ['rules', 'roles', 'help', 'invite'], what: 'A list of the channels and the invite link you filled in.',
    text: (v) => ['🔗 **Useful links for {server}**', v.rules && `• Rules: ${v.rules}`, v.roles && `• Roles: ${v.roles}`, v.help && `• Help: ${v.help}`, v.invite && `• Invite: ${v.invite}`].filter(Boolean).join('\n'),
  },
  { key: 'roles', needs: ['roles'], what: 'Says where members pick their roles.', text: (v) => `🎭 You can pick your roles in ${v.roles}, {user}.` },
  { key: 'invite', needs: ['invite'], what: 'The invite link, for members who want to bring friends.', text: (v) => `📨 Invite your friends to {server}: ${v.invite}` },
  { key: 'staff', needs: ['help'], what: 'How to reach the staff without pinging them.', text: (v) => `🛟 Need the staff, {user}? Go to ${v.help} and tell us what is going on. Please don’t ping staff for things that can wait.` },
];
const AUTO = [
  {
    key: 'welcome', needs: ['rules'], uses: ['roles'], trigger: 'i\'m new here | i’m new here | im new here | i am new here | just joined', match: 'contains the word', cooldown: 60,
    what: 'A welcome hint when someone says they are new (once a minute per channel at most).',
    text: (v) => `Welcome to {server}, {user}! 👋 The rules are in ${v.rules}${v.roles ? `, and you can pick your roles in ${v.roles}` : ''}.`,
  },
  {
    key: 'rules', needs: ['rules'], trigger: 'where are the rules | where can i find the rules | what are the rules | where * rules', match: 'contains the word', cooldown: 60,
    what: 'Answers “where are the rules?” (once a minute per channel at most).', text: (v) => `The rules are in ${v.rules}, {user}.`,
  },
  {
    key: 'roles', needs: ['roles'], trigger: 'how do i get roles | how do i get a role | how can i get roles | where do i get roles | how to get roles', match: 'contains the word', cooldown: 60,
    what: 'Answers “how do I get roles?” (once a minute per channel at most).', text: (v) => `You can pick your roles in ${v.roles}, {user}.`,
  },
  { key: 'hello', trigger: 'hi | hello | hey', match: 'is exactly', reaction: '👋', cooldown: 30, what: 'Reacts with 👋 when a message is only “hi”, “hello” or “hey”. No reply.' },
  { key: 'thanks', trigger: 'thanks | thank you | ty', match: 'is exactly', reaction: '💙', cooldown: 30, what: 'Reacts with 💙 when a message is only “thanks”, “thank you” or “ty”. No reply.' },
];
const ROWS_MAX = 50;
const INVITE = /^(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,64})\/?$/;

/** What the admin filled in at the top of the page: { values: { rules: '<#id>', …, invite }, raw, problems }. */
function readInputs(guild, body, lists) {
  const values = {}; const raw = {}; const problems = [];
  for (const f of INPUTS) {
    const v = String(arr(body?.[`in_${f.name}`]).pop() ?? '').trim();
    if (!v) continue;
    if (f.type === 'channel') {
      if (lists.channels.some((c) => c.id === v)) { values[f.name] = `<#${v}>`; raw[f.name] = v; }
    } else {
      const m = INVITE.exec(v);
      if (m) { values[f.name] = `https://discord.gg/${m[1]}`; raw[f.name] = values[f.name]; } else problems.push('That invite link doesn’t look like a Discord invite (https://discord.gg/…), so the starters that use it were left out.');
    }
  }
  return { values, raw, problems };
}
/** The inputs a starter still misses (their words), or [] when it can be added. */
function missing(st, values) {
  if (st.any) return st.any.some((n) => values[n]) ? [] : ['at least one of the fields above'];
  return (st.needs || []).filter((n) => !values[n]).map((n) => INPUTS.find((f) => f.name === n).word);
}

// ---------------------------------------------------------------------------------------------------------------------
// 5. Role menus. A new role has no permissions, no colour, is not shown apart and is not mentionable by members (staff
//    and the bot can still ping it). A role of the same name is reused when the bot can give it.
// ---------------------------------------------------------------------------------------------------------------------
const MENUS = [
  {
    key: 'pronouns', id: 'rr_stpronouns', name: 'Pronouns', selection: 'buttons', mode: 'normal', embedTitle: 'Pronouns', how: 'Buttons; members can pick several.',
    content: 'Pick the pronouns people should use for you. You can pick more than one. Press a button again to take that role off.',
    roles: [{ name: 'He/Him' }, { name: 'She/Her' }, { name: 'They/Them' }, { name: 'Any pronouns' }, { name: 'Ask me' }],
  },
  {
    key: 'region', id: 'rr_stregion', name: 'Region', selection: 'dropdowns', mode: 'unique', embedTitle: 'Where in the world are you?', how: 'A drop-down menu; one at a time.',
    content: 'Pick your part of the world, so others know when you are around. One at a time: picking another one swaps it.',
    roles: [{ name: 'Europe', emoji: '🌍' }, { name: 'North America', emoji: '🌎' }, { name: 'South America', emoji: '🌎' }, { name: 'Asia', emoji: '🌏' }, { name: 'Africa', emoji: '🌍' }, { name: 'Oceania', emoji: '🌏' }],
  },
  {
    key: 'pings', id: 'rr_stpings', name: 'Pings', selection: 'buttons', mode: 'normal', embedTitle: 'Notifications', how: 'Buttons; members can pick several.',
    content: 'Pick what you want to be pinged for. Press a button again to stop those pings.',
    roles: [{ name: 'Announcement pings', emoji: '📣' }, { name: 'Event pings', emoji: '📅' }, { name: 'Giveaway pings', emoji: '🎉' }],
  },
];
const MENUS_MAX = 25;
/** The server's role of this name (capitals ignored): { role } when the bot can give it, { problem } when none of that name can be used, {} when there is none. */
function sameName(guild, name) {
  const found = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && lower(r.name) === lower(name)).sort((a, b) => b.position - a.position);
  if (!found.length) return {};
  const ok = found.find((r) => !roleProblem(guild, r));
  return ok ? { role: ok } : { problem: roleProblem(guild, found[0]), blocked: found[0] };
}

// ---------------------------------------------------------------------------------------------------------------------
// 6. Ticket panels: the templates of src/ticketpanels.js (five general ones and the two worded for War Thunder).
// ---------------------------------------------------------------------------------------------------------------------
const PANELS = Object.entries(tp.TEMPLATES).map(([key, t]) => ({ key, id: t.id, group: t.group, label: t.label, panel: t.panel, note: t.note || '' }));

// ---------------------------------------------------------------------------------------------------------------------
// The six kinds: what the page shows (rows) and what a press adds (apply)
// ---------------------------------------------------------------------------------------------------------------------
const whenText = (ms) => { try { return new Date(ms).toISOString().slice(0, 10); } catch { return ''; } };
/** The state of one suggestion: in the list now, added before (and gone since), or new. */
function stateOf(remembered, key, there) {
  if (there) return { state: 'there' };
  if (remembered[key]) return { state: 'added', when: whenText(remembered[key]) };
  return { state: 'new' };
}

/** A reply as the page shows it: the server's name and a member where the bot's placeholders stand, no bold marks. Never saved. */
const sampleText = (text, guild) => String(text).replace(/\{server\}/g, guild.name).replace(/\{user\}/g, '@member').replace(/\*\*/g, '');

const KINDS = {
  store: {
    module: 'economy', title: 'Suggested items', noun: ['item', 'items'], back: '/economy-store', listName: 'Store', area: 'Economy store',
    crumbs: [{ label: 'Economy', href: '/m/economy' }, { label: 'Store', href: '/economy-store' }],
    intro: 'A starter set for your store: boosters, Troll shields, things to collect and two items that give a role. The prices fit the default earnings (about 220 coins a day for a casual member, 550 for a regular, 1,150 for a very active one); change them if your server pays more or less.',
    rows(ctx) {
      const eco = require('./modules/economy')._internal;
      const items = eco.itemsOf(ctx.guild.id);
      const roles = giveable(ctx.guild);
      return STORE.map((s) => {
        const there = items.some((x) => x.id === s.id);
        const clash = !there && items.some((x) => lower(x.name) === lower(s.name));
        const st = stateOf(ctx.remembered, `store:${s.id}`, there);
        const row = { key: s.id, group: s.group, emoji: s.emoji, title: s.name, badge: eco.money(ctx.guild.id, s.price), lines: [s.what], ...st };
        if (clash) { row.state = 'blocked'; row.note = `You already have an item called “${s.name}”.`; }
        if (s.needsRole && row.state !== 'there' && row.state !== 'blocked') {
          row.fields = [{ type: 'role', name: `role_${s.id}`, label: `Role “${s.name}” gives`, options: roles }];
          row.requires = [`role_${s.id}`];
          row.note = roles.length ? 'Pick the role first: without one it is not added.' : 'The bot can’t give any role of this server yet (its own role must be above the role).';
        }
        row.ticked = row.state === 'new' && !s.needsRole;
        return row;
      });
    },
    notices(ctx) {
      const items = require('./modules/economy')._internal.itemsOf(ctx.guild.id);
      const out = [];
      if (items.length >= STORE_MAX) out.push('Your store is full (50 items). Delete an item to make room.');
      else if (STORE_MAX - items.length < STORE.length) out.push(`Your store has room for ${plural(STORE_MAX - items.length, 'more item', 'more items')}.`);
      if (!ctx.settings.economy.enabled) out.push('The Economy module is switched off: the items wait in the store until it is on.');
      if (!ctx.settings.troll?.enabled) out.push('Troll & locks is switched off: a Troll Shield has nothing to stop until it is on.');
      return out;
    },
    apply(ctx, body) {
      const eco = require('./modules/economy')._internal;
      const items = eco.itemsOf(ctx.guild.id);
      const picked = new Set(arr(body.pick).map(String));
      const add = []; const notes = []; const keys = [];
      for (const s of STORE) {
        if (!picked.has(s.id)) continue;
        if (items.some((x) => x.id === s.id)) continue; // in the store already: a second press adds nothing
        if ([...items, ...add].some((x) => lower(x.name) === lower(s.name))) { notes.push(`“${s.name}” was left out: you already have an item with that name.`); continue; }
        if (items.length + add.length >= STORE_MAX) { notes.push(`“${s.name}” was left out: the store is full (50 items).`); continue; }
        let role = null;
        if (s.needsRole) {
          const p = pickedRole(ctx.guild, body[`role_${s.id}`]);
          if (!p.role) { notes.push(`“${s.name}” was left out: ${p.problem || 'pick the role it gives first.'}`); continue; }
          role = p.role.id;
        }
        add.push(eco.cleanItem({
          id: s.id, name: s.name, emoji: s.emoji, price: s.price, description: s.description, category: s.group, stock: -1,
          role, inventory: !s.needsRole, usable: false, effect: s.effect || '', effectPercent: s.effectPercent || 50, effectHours: s.effectHours || 24, droppable: false,
        }));
        keys.push(`store:${s.id}`);
      }
      return { values: add.length ? { shop: [...items, ...add] } : null, keys, names: add.map((x) => x.name), notes };
    },
  },

  rewards: {
    module: 'leveling', title: 'Suggested level rewards', noun: ['reward', 'rewards'], back: '/m/leveling?tab=Level-ups%20%26%20rewards', listName: 'Level rewards', area: 'Leveling',
    crumbs: [{ label: 'Leveling', href: '/m/leveling?tab=Level-ups%20%26%20rewards' }],
    intro: 'Coins and rank card backgrounds at nine levels. The coins are a bonus next to /earn, not an income. A role is optional: pick one per level here, or add it later on the Leveling page.',
    rows(ctx) {
      const s = ctx.settings.leveling;
      const lv = require('./modules/leveling')._internal;
      const eco = require('./modules/economy')._internal;
      const BG = require('./rankcard').BACKGROUNDS;
      const rewards = s.roleRewards || [];
      const roles = giveable(ctx.guild);
      const perMinute = s.messageXp !== false && s.xpMode !== 'per word' ? ((Number(s.xpMin) + Number(s.xpMax)) / 2) / Math.max(1, Number(s.cooldownSeconds) || 60) * 60 : 0;
      return REWARDS.map((r) => {
        const there = rewards.some((x) => x.level === r.level);
        const st = stateOf(ctx.remembered, `rewards:${r.level}`, there);
        const row = { key: String(r.level), group: '', emoji: '🏅', title: `Level ${r.level}`, badge: eco.money(ctx.guild.id, r.coins), lines: [], ...st };
        row.lines.push(r.background ? `Unlocks the ${BG[r.background].label} background` : 'No background');
        if (perMinute > 0) {
          const hours = lv.totalForLevel(r.level, s) / perMinute / 60;
          row.lines.push(`About ${hours < 10 ? Math.max(1, Math.round(hours)) : fmt.num(Math.round(hours), 'en')} ${hours < 1.5 ? 'hour' : 'hours'} of chatting at your XP settings`);
        }
        if (there) row.note = `You already reward level ${r.level}: it is left as it is.`;
        else if (s.maxLevel > 0 && r.level > s.maxLevel) { row.state = 'blocked'; row.note = `Above your highest level (${s.maxLevel}).`; }
        else row.fields = [{ type: 'role', name: `role_${r.level}`, label: `Role at level ${r.level} (optional)`, options: roles, optional: true }];
        row.ticked = row.state === 'new';
        return row;
      });
    },
    notices(ctx) {
      const s = ctx.settings.leveling;
      const out = ['A background named in a reward is locked below its level, also for members who use it now: until they reach the level they get the server’s card. Midnight, Graphite and every theme stay free.'];
      if (!ctx.settings.economy.enabled) out.push('The Economy module is switched off: level coins are only paid while it is on.');
      if (s.memberCards === false) out.push('Member rank cards are switched off (Leveling → Level-ups & rewards): the backgrounds do nothing until they are on.');
      if ((s.roleRewards || []).length >= REWARDS_MAX) out.push('You have 25 level rewards, the most there can be.');
      return out;
    },
    apply(ctx, body) {
      const s = ctx.settings.leveling;
      const rewards = [...(s.roleRewards || [])];
      const picked = new Set(arr(body.pick).map(String));
      const add = []; const notes = []; const keys = [];
      for (const r of REWARDS) {
        if (!picked.has(String(r.level))) continue;
        if (rewards.some((x) => x.level === r.level)) continue;
        if (s.maxLevel > 0 && r.level > s.maxLevel) { notes.push(`Level ${r.level} was left out: it is above your highest level (${s.maxLevel}).`); continue; }
        if (rewards.length + add.length >= REWARDS_MAX) { notes.push(`Level ${r.level} was left out: there can be 25 level rewards at most.`); continue; }
        const p = pickedRole(ctx.guild, body[`role_${r.level}`]);
        if (p.problem) notes.push(`Level ${r.level} was added without a role: ${p.problem}`);
        add.push({ level: r.level, roleId: p.role ? p.role.id : '', coins: r.coins, background: r.background });
        keys.push(`rewards:${r.level}`);
      }
      return { values: add.length ? { roleRewards: [...rewards, ...add].sort((a, b) => a.level - b.level) } : null, keys, names: add.map((x) => `level ${x.level}`), notes };
    },
  },

  commands: {
    module: 'customcommands', title: 'Suggested commands', noun: ['command', 'commands'], back: '/m/customcommands?tab=Commands', listName: 'Your commands', area: 'Custom Commands', inputs: true,
    crumbs: [{ label: 'Custom Commands', href: '/m/customcommands?tab=Commands' }],
    intro: 'A few commands most servers end up writing. Fill in your channels and invite link once; each command is added ready to use, as !name and as /tag name.',
    rows(ctx) {
      const have = ctx.settings.customcommands.commands || [];
      const prefix = ctx.settings.customcommands.prefix || '!';
      return COMMANDS.map((c) => {
        const there = have.some((x) => lower(x.name) === c.key);
        const row = { key: c.key, group: '', emoji: '💬', title: `${prefix}${c.key}`, lines: [c.what], ...stateOf(ctx.remembered, `commands:${c.key}`, there) };
        if (there) row.note = `You already have ${prefix}${c.key}: it is left as it is.`;
        row.needs = c.any ? null : c.needs; row.any = c.any || null;
        row.ticked = row.state === 'new';
        if (!there) row.sample = sampleText(c.text(ctx.sample), ctx.guild);
        return row;
      });
    },
    notices(ctx) {
      const out = [];
      if (!ctx.settings.customcommands.enabled) out.push('The Custom Commands module is switched off: the commands wait until it is on.');
      return out;
    },
    apply(ctx, body) {
      const have = [...(ctx.settings.customcommands.commands || [])];
      const picked = new Set(arr(body.pick).map(String));
      const { values, problems } = readInputs(ctx.guild, body, ctx.lists);
      const add = []; const notes = [...problems]; const keys = [];
      for (const c of COMMANDS) {
        if (!picked.has(c.key)) continue;
        if (have.some((x) => lower(x.name) === c.key)) continue;
        const miss = missing(c, values);
        if (miss.length) { notes.push(`!${c.key} was left out: it needs ${listOf(miss)}.`); continue; }
        if (have.length + add.length >= ROWS_MAX) { notes.push(`!${c.key} was left out: there can be 50 commands at most.`); continue; }
        add.push({ name: c.key, style: 'text', role: null, channel: null, cooldown: 0, response: c.text(values), sendAs: 'bot', hookName: '', hookAvatar: '' });
        keys.push(`commands:${c.key}`);
      }
      return { values: add.length ? { commands: [...have, ...add] } : null, keys, names: add.map((x) => `!${x.name}`), notes };
    },
  },

  autoresponder: {
    module: 'customcommands', title: 'Suggested autoresponder rules', noun: ['rule', 'rules'], back: '/m/customcommands?tab=Autoresponder', listName: 'Autoresponder', area: 'Custom Commands', inputs: true,
    crumbs: [{ label: 'Custom Commands', href: '/m/customcommands?tab=Autoresponder' }],
    intro: 'Rules that answer the questions every server hears, and two friendly reactions. A rule with a reply answers once a minute per channel at most.',
    rows(ctx) {
      const have = ctx.settings.customcommands.autoresponses || [];
      return AUTO.map((a) => {
        const there = have.some((x) => lower(x.trigger) === lower(a.trigger));
        const row = { key: a.key, group: '', emoji: a.reaction || '💬', title: a.trigger.split('|').slice(0, 3).map((t) => `“${t.trim()}”`).join(', ') + (a.trigger.split('|').length > 3 ? ', …' : ''), lines: [a.what], ...stateOf(ctx.remembered, `autoresponder:${a.key}`, there) };
        if (there) row.note = 'You already have a rule with these keywords: it is left as it is.';
        row.needs = a.needs || null;
        row.ticked = row.state === 'new';
        if (!there && a.text) row.sample = sampleText(a.text(ctx.sample), ctx.guild);
        return row;
      });
    },
    notices(ctx) {
      const out = [];
      if (!ctx.settings.customcommands.enabled) out.push('The Custom Commands module is switched off: the rules wait until it is on.');
      return out;
    },
    apply(ctx, body) {
      const have = [...(ctx.settings.customcommands.autoresponses || [])];
      const picked = new Set(arr(body.pick).map(String));
      const { values, problems } = readInputs(ctx.guild, body, ctx.lists);
      const add = []; const notes = [...problems]; const keys = [];
      for (const a of AUTO) {
        if (!picked.has(a.key)) continue;
        if (have.some((x) => lower(x.trigger) === lower(a.trigger))) continue;
        const miss = missing(a, values);
        if (miss.length) { notes.push(`The rule for “${a.trigger.split('|')[0].trim()}” was left out: it needs ${listOf(miss)}.`); continue; }
        if (have.length + add.length >= ROWS_MAX) { notes.push(`The rule for “${a.trigger.split('|')[0].trim()}” was left out: there can be 50 rules at most.`); continue; }
        add.push({
          trigger: a.trigger, match: a.match, reaction: a.reaction || '', response: a.text ? a.text(values) : '', replyAs: 'reply', hookName: '', hookAvatar: '',
          cooldown: a.cooldown, role: null, ignoreRole: null, channel: null, ignoreChannel: null,
        });
        keys.push(`autoresponder:${a.key}`);
      }
      return { values: add.length ? { autoresponses: [...have, ...add] } : null, keys, names: add.map((x) => `“${x.trigger.split('|')[0].trim()}”`), notes };
    },
  },

  rolemenus: {
    module: 'buttonroles', title: 'Suggested role menus', noun: ['role menu', 'role menus'], back: '/reaction-roles', listName: 'Role messages', area: 'Reaction Roles', makesRoles: true,
    crumbs: [{ label: 'Reaction Roles', href: '/m/buttonroles' }, { label: 'Messages', href: '/reaction-roles' }],
    intro: 'Three role menus members pick from. Tick the menus and the roles you want. A role you already have is used; the others are made when you press the button, not before. A menu is saved, not posted: afterwards pick its channel and press Save & post.',
    rows(ctx) {
      const have = ctx.settings.buttonroles.messages || [];
      return MENUS.map((m) => {
        const there = have.some((x) => x.id === m.id);
        const row = { key: m.key, group: '', emoji: '🎭', title: m.name, lines: [m.how, `“${m.content}”`], ...stateOf(ctx.remembered, `rolemenus:${m.key}`, there) };
        if (there) row.note = 'You have this role menu: it is left as it is.';
        row.ticked = row.state === 'new';
        row.subs = m.roles.map((r, n) => {
          const same = sameName(ctx.guild, r.name);
          const sub = { name: `r_${m.key}`, value: String(n), label: `${r.emoji ? `${r.emoji} ` : ''}${r.name}`, ticked: !same.problem, disabled: Boolean(same.problem) };
          sub.note = same.role ? `uses your @${same.role.name}` : same.problem ? `can’t use your @${same.blocked.name}: ${same.problem}` : 'a new role';
          sub.kind = same.role ? 'reuse' : same.problem ? 'blocked' : 'make';
          return sub;
        });
        return row;
      });
    },
    notices(ctx) {
      const out = [];
      const have = ctx.settings.buttonroles.messages || [];
      if (!hasManageRoles(ctx.guild)) out.push({ block: true, text: 'The bot needs the Manage Roles permission to make roles and to give them. Give its role that permission in Discord (Server Settings → Roles), then open this page again.' });
      out.push('A new role gets no permissions and no colour, and members can’t mention it (staff and the bot still can). It is made at the bottom of your role list, under the bot’s own role, so the bot can give it.');
      if (have.length >= MENUS_MAX) out.push('You have 25 role messages, the most there can be.');
      if (!ctx.settings.buttonroles.enabled) out.push('The Reaction Roles module is switched off: the menus wait until it is on.');
      return out;
    },
    /** What a press would do, without doing it: per menu the roles to reuse and to make. */
    plan(ctx, body) {
      const have = ctx.settings.buttonroles.messages || [];
      const picked = new Set(arr(body.pick).map(String));
      const menus = []; const notes = [];
      for (const m of MENUS) {
        if (!picked.has(m.key) || have.some((x) => x.id === m.id)) continue;
        if (have.length + menus.length >= MENUS_MAX) { notes.push(`“${m.name}” was left out: there can be 25 role messages at most.`); continue; }
        const ticks = new Set(arr(body[`r_${m.key}`]).map(String));
        const entries = [];
        m.roles.forEach((r, n) => {
          if (!ticks.has(String(n))) return;
          const same = sameName(ctx.guild, r.name);
          if (same.problem) { notes.push(`@${r.name} was left out of “${m.name}”: your @${same.blocked.name} can’t be used (${same.problem}).`); return; }
          entries.push({ ...r, role: same.role || null });
        });
        if (!entries.length) { notes.push(`“${m.name}” was left out: no role was ticked for it.`); continue; }
        menus.push({ menu: m, entries });
      }
      return { menus, notes, toMake: menus.reduce((n, x) => n + x.entries.filter((e) => !e.role).length, 0) };
    },
    async apply(ctx, body) {
      const plan = this.plan(ctx, body);
      const notes = [...plan.notes];
      if (!plan.menus.length) return { values: null, keys: [], names: [], notes };
      if (!hasManageRoles(ctx.guild)) return { values: null, keys: [], names: [], notes: ['Nothing was added: the bot needs the Manage Roles permission to make roles and to give them.'] };
      if (ctx.guild.roles.cache.size + plan.toMake > MAX_ROLES) {
        return { values: null, keys: [], names: [], notes: [`Nothing was added: this would make ${plural(plan.toMake, 'role', 'roles')}, and a server can have ${MAX_ROLES} (you have ${ctx.guild.roles.cache.size}). Untick some roles, or delete roles you don’t use.`] };
      }
      const add = []; const keys = []; const made = [];
      let stop = false;
      for (const { menu, entries } of plan.menus) {
        const done = [];
        for (const e of entries) {
          let role = e.role;
          if (!role && !stop) {
            try {
              role = await ctx.guild.roles.create({ name: e.name, permissions: [], hoist: false, mentionable: false, reason: `Suggested role menu “${menu.name}”, added on the website by ${ctx.who}` });
              made.push(role.name);
            } catch (err) {
              stop = true; // one refusal (a permission taken away, the role limit) will repeat: no more roles are tried
              notes.push(`Discord refused to make @${e.name} (${String(err?.message || err).slice(0, 120)}), so no more roles were made.`);
              role = null;
            }
          }
          if (!role) { if (stop && !notes.some((x) => x.includes(`@${e.name}`))) notes.push(`@${e.name} was not made.`); continue; }
          // The role-order check. A role of the server is checked again as it is now (the page may be minutes old). A role
          // the bot made a moment ago is not: Discord makes a new role at the bottom of the list, under every role the bot
          // has, and the bot's copy of the other roles' places only follows a moment later. Posting the menu checks every
          // role again (modules/buttonroles.js publish()).
          const problem = e.role ? roleProblem(ctx.guild, ctx.guild.roles.cache.get(role.id)) : null;
          if (problem) { notes.push(`@${role.name} was left out of “${menu.name}”: ${problem}.`); continue; }
          done.push({ role: role.id, emoji: e.emoji || '', label: e.name, description: '' });
        }
        if (!done.length) { notes.push(`“${menu.name}” was not saved: none of its roles could be used.`); continue; }
        add.push(rr.cleanRoleMessage({ id: menu.id, name: menu.name, channel: null, msgType: 'embed', embedTitle: menu.embedTitle, content: menu.content, selection: menu.selection, mode: menu.mode, entries: done }));
        keys.push(`rolemenus:${menu.key}`);
      }
      const have = getSettings(ctx.guild.id).buttonroles.messages || []; // read again: the roles took a moment
      const fresh = add.filter((m) => !have.some((x) => x.id === m.id));
      return { values: fresh.length ? { messages: [...have, ...fresh].slice(0, MENUS_MAX) } : null, keys: fresh.map((m) => keys[add.indexOf(m)]), names: fresh.map((m) => m.name), notes, made };
    },
  },

  panels: {
    module: 'tickets', title: 'Suggested ticket panels', noun: ['panel', 'panels'], back: '/ticket-panels', listName: 'Ticket panels', area: 'Tickets',
    crumbs: [{ label: 'Tickets', href: '/m/tickets' }, { label: 'Ticket Panels', href: '/ticket-panels' }],
    intro: 'Panels with their button, text and questions written for you. No roles or categories are filled in: after adding, open each panel, pick its support roles and category, and post it.',
    rows(ctx) {
      const panels = tp.panelsOf(ctx.settings.tickets);
      return PANELS.map((t) => {
        const there = panels.some((p) => p.id === t.id);
        const named = !there && panels.some((p) => lower(p.name) === lower(t.panel.name));
        const row = { key: t.key, group: t.group, emoji: t.panel.button.emoji, title: t.panel.name, lines: [t.panel.embed.description], ...stateOf(ctx.remembered, `panels:${t.key}`, there) };
        row.list = (t.panel.questions || []).map((q) => `${q.label}${q.required ? '' : ' (optional)'}`);
        row.listLabel = 'It asks';
        if (t.note) row.lines.push(t.note);
        if (there) row.note = 'You have this panel: it is left as it is.';
        else if (named) row.note = `You already have a panel called “${t.panel.name}”. Tick this only if you want a second one.`;
        row.ticked = row.state === 'new' && !named;
        return row;
      });
    },
    notices(ctx) {
      const out = [];
      const n = tp.panelsOf(ctx.settings.tickets).length;
      if (n >= tp.MAX_PANELS) out.push(`You have ${tp.MAX_PANELS} panels, the most there can be.`);
      out.push('Someone who is banned from this server can’t press a panel. For them there is the website’s appeal page (Moderation → Appeals); “Appeal a decision” is for warnings, timeouts and other decisions.');
      if (!ctx.settings.tickets.enabled) out.push('The Tickets module is switched off: the panels wait until it is on.');
      return out;
    },
    apply(ctx, body) {
      const panels = tp.panelsOf(ctx.settings.tickets);
      const picked = new Set(arr(body.pick).map(String));
      const add = []; const notes = []; const keys = [];
      for (const t of PANELS) {
        if (!picked.has(t.key)) continue;
        if (panels.some((p) => p.id === t.id)) continue;
        if (panels.length + add.length >= tp.MAX_PANELS) { notes.push(`“${t.panel.name}” was left out: there can be ${tp.MAX_PANELS} panels at most.`); continue; }
        add.push(tp.cleanPanel({ ...structuredClone(t.panel), id: t.id }));
        keys.push(`panels:${t.key}`);
      }
      return { values: add.length ? { panels: [...panels, ...add].map((p) => tp.cleanPanel(p)) } : null, keys, names: add.map((p) => p.name), notes };
    },
  },
};

/** Everything the page of one kind shows. `lists` are the server's channels (dashboard/server.js listsFor()). */
function view(kind, guild, lists) {
  const k = KINDS[kind];
  const settings = getSettings(guild.id);
  const remembered = added(guild.id);
  const guessed = {};
  // only the fields this list's starters use (the autoresponder's need no help channel and no invite link)
  const used = new Set((kind === 'commands' ? COMMANDS : kind === 'autoresponder' ? AUTO : []).flatMap((x) => [...(x.needs || []), ...(x.any || []), ...(x.uses || [])]));
  const inputs = k.inputs ? INPUTS.filter((f) => used.has(f.name)).map((f) => {
    const guess = f.type === 'channel' ? (lists.channels.find((c) => f.guess.test(c.name)) || null) : null;
    if (guess) guessed[f.name] = guess.id;
    return { name: `in_${f.name}`, key: f.name, label: f.label, type: f.type, options: f.type === 'channel' ? lists.channels : null, value: guess ? guess.id : '' };
  }) : [];
  // what a reply would look like with the guessed (or example) channels: shown under each starter, never saved
  const sample = Object.fromEntries(INPUTS.map((f) => [f.name, f.type === 'channel' ? `#${lists.channels.find((c) => c.id === guessed[f.name])?.name || f.name}` : 'https://discord.gg/…']));
  const ctx = { guild, settings, remembered, lists, sample };
  const rows = k.rows(ctx);
  const notices = k.notices(ctx).map((n) => (typeof n === 'string' ? { text: n, block: false } : n));
  const groups = [];
  for (const r of rows) {
    let g = groups.find((x) => x.name === r.group);
    if (!g) { g = { name: r.group, rows: [] }; groups.push(g); }
    g.rows.push(r);
  }
  const open = rows.filter((r) => r.state === 'new' || r.state === 'added').length;
  return { kind, k, groups, inputs, notices, blocked: notices.some((n) => n.block), open, total: rows.length, there: rows.filter((r) => r.state === 'there').length };
}

const busy = new Set(); // servers where a press is being worked on (role menus make roles: a double press must not make them twice)
/**
 * A press of the page's button. Returns { module, values, keys, names, notes, made } without saving: the website saves
 * (so the Change history and the module's own save hook see it) and then calls remember().
 */
async function apply(kind, guild, body, lists, who = 'an admin') {
  const k = KINDS[kind];
  const lock = `${guild.id}:${kind}`;
  if (busy.has(lock)) return { module: k.module, values: null, keys: [], names: [], notes: ['That is already being added. Give it a moment.'], made: [] };
  busy.add(lock);
  try {
    const ctx = { guild, settings: getSettings(guild.id), remembered: added(guild.id), lists, who: String(who).slice(0, 60) };
    const out = await k.apply(ctx, body || {});
    return { module: k.module, made: [], ...out };
  } finally { busy.delete(lock); }
}

module.exports = {
  KINDS, view, apply, added, remember, roleProblem, giveable,
  STORE, REWARDS, COMMANDS, AUTO, MENUS, PANELS, INPUTS, INVITE,
  _internal: { readInputs, missing, sameName, stateKey, busy },
};
