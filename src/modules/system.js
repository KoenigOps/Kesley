/** /status and /privacy (always on). */
const fs = require('node:fs');
const path = require('node:path');
const {
  SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, StringSelectMenuBuilder,
} = require('discord.js');
const config = require('../config');
const { db, getSettings, setModuleSettings } = require('../db');
const { MODULES } = require('../schema');
const { COLORS, embed } = require('../util');
const { lastBackup } = require('../backup');
const { stats } = require('../errors');
const prefs = require('../prefs');
require('../siteprefs'); // makes the site_prefs table at start-up (the website look saved to an account)
require('../customthemes'); // makes the custom_themes and custom_theme_ids tables at start-up (the theme builder)
require('../changes'); // makes the settings_changes table at start-up and starts keeping the Changes history (it listens to db.afterSettingsWrite())
require('../attention'); // makes the attention_hidden table at start-up (the website's "needs attention" list)
require('../lists'); // makes the list_views table at start-up (a member's saved filters and column choice on the website's lists)

/** /preferences: the member's own opt-ins, with one button per choice. */
/**
 * The ticket panels whose transcripts this member may read through a reader role, in words ("the Support and Appeals
 * panels"), or null. Staff with Ticket management read them on the website already and see no line.
 */
function readerLine(guildId, member) {
  if (!member?.guild || member.guild.id !== guildId) return null;
  try {
    const ids = require('../transcriptstore').readerPanels(member.guild, member);
    if (!ids.length) return null;
    const tp = require('../ticketpanels');
    const names = tp.panelsOf(require('../db').getSettings(guildId).tickets || {}).filter((p) => ids.includes(p.id)).map((p) => `**${String(p.name || 'Tickets').replace(/[*_`~|\\]/g, '').slice(0, 40)}**`);
    if (!names.length) return null;
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `the tickets of the ${list} panel${names.length === 1 ? '' : 's'}`;
  } catch { return null; }
}

function prefsView(guildId, userId, note = '', themePage = null, member = null) { // member (for the transcripts line)
  const lines = Object.entries(prefs.KEYS).map(([k, v]) => {
    const on = prefs.isIn(guildId, userId, k);
    // A choice without a server setting says "default", not "server default"
    const [yes, no] = v.words || ['In', 'Out']; // the ping choice says On / Off
    const extra = typeof v.note === 'function' ? v.note(getSettings(guildId)) : null; // the [AFK] choice says when the server's switch is off
    return `${on ? `✅ **${yes}**` : `${v.offIcon || (v.words ? '🔕' : '🚫')} **${no}**`} · **${v.label}**${prefs.chose(guildId, userId, k) ? '' : v.fixed ? ' (default)' : ' (server default)'}\n-# ${v.what}.${extra ? ` ${extra}` : ''}`;
  });
  // The voice the bot uses with this member (only when Troll & locks is on)
  try {
    const botvoice = require('../botvoice');
    if (botvoice.trollOn(guildId)) {
      const own = botvoice.memberVoice(guildId, userId);
      const label = own ? require('../textfx').VOICES[own]?.[0] || own : null;
      lines.push(`🎙️ **Bot voice with you**: ${label ? `**${label}**` : 'normal'}\n-# Change it with \`/preferences bot-voice\` (pick “normal” to switch it off). Staff can remove it.`);
    }
  } catch { /* the bot voice is optional here */ }
  // Where this member's reminders arrive when they don't say (src/reminders.js)
  const reminders = require('../reminders');
  const place = reminders.defaultPlace(guildId, userId);
  lines.push(`📬 **Reminders arrive**: **${reminders.placeText(place)}**\n-# Change it with the button below or \`/preferences reminders\`. One reminder can go elsewhere with its **place** option. With closed DMs a reminder comes in the channel instead.`);
  // Event DMs, pings for "Pinged only" options, threads, the personal feed, favourites
  const site = String(require('../config').dashboard.url || '').replace(/\/$/, '');
  // The personal theme, one choice shared with the website look (src/siteprefs.js cardTheme())
  const themes = require('../themes');
  const mine = require('../siteprefs').get(userId)?.theme || null;
  // Your own custom themes too (up to 3: 20 + 3 options, Discord allows 25); one that fails a website check is your
  // card theme while the website shows the house look until it is fixed
  const own = require('../customthemes').listOf('user', userId).map((x) => x.theme);
  const mineT = mine ? themes.resolve(mine) : null;
  const webNote = mineT && mineT.custom && !mineT.use.includes('ui') ? ' (cards only: it fails a contrast check, so the website shows Celadon until you fix it)' : '';
  lines.push(`🎨 **Your theme**: ${mineT ? `**${mineT.name}**${webNote}` : '**Celadon** (the house look)'}\n-# Used for your own rank card and quote cards in every server, and for your look of the website (the same choice). Celadon keeps your cards as they are. All themes are free. Pick one in the menu below, or press **🎨 Make a theme** to make your own (up to 3)${/^https?:\/\//.test(site) ? `; the website has the full builder too: ${site}/themes` : ''}.`);
  // A member whose role may read a ticket panel's transcripts (the panel's "Roles that may read this panel's transcripts")
  // sees the way to their list on the website, with a link button next to the reminders button
  const readable = readerLine(guildId, member);
  if (readable && /^https?:\/\//.test(site)) lines.push(`📜 **Transcripts you can read**: ${readable}. Open them on the website with the **📜 Transcripts** button (log in with Discord).`);
  // The Message style, per member for every server (src/fold.js)
  lines.push(styleLine(userId));
  lines.push(require('../linkfix').prefsLine(userId)); // per member for every server
  if (/^https?:\/\//.test(site)) lines.push(`📅 **Events**: your event settings (event DMs, pings for options like Maybe, being added to event threads), your calendar feed and your ⭐ starred events: ${site}/calendar/${guildId}/me`);
  const e = embed(COLORS.primary).setTitle('⚙️ Your preferences in this server')
    .setDescription(`${note ? `${note}\n\n` : ''}${lines.join('\n\n')}\n\n-# Press a button to switch it. Out means others can’t use these commands on you. Staff can still go ahead after a warning, except for meters, quotes and outside services: those have no staff override.`);
  const buttons = Object.entries(prefs.KEYS).map(([k, v]) => {
    const on = prefs.isIn(guildId, userId, k);
    // The button shows where you are now, in colour and in words: green "✅ In", red "🚫 Out". Press to switch.
    const [yes, no] = v.words || ['In', 'Out'];
    return new ButtonBuilder().setCustomId(`system:pref:${k}:${on ? 0 : 1}`).setLabel(`${on ? `✅ ${yes}` : `${v.offIcon || (v.words ? '🔕' : '🚫')} ${no}`}: ${v.short || v.label}`.slice(0, 80)).setStyle(on ? ButtonStyle.Success : ButtonStyle.Danger);
  });
  // Seven choices now, and a row holds five buttons at most: four per row (eight, two full rows)
  // Nine with the [AFK] tag: 5 + 4, so the message keeps four rows and one stays free
  const rows = [];
  const perRow = buttons.length > 8 ? 5 : 4;
  for (let n = 0; n < buttons.length; n += perRow) rows.push(new ActionRowBuilder().addComponents(...buttons.slice(n, n + perRow)));
  // One more row: the reminder place. The button shows where reminders go now; press to switch.
  rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`system:remplace:${place === 'dm' ? 'channel' : 'dm'}`)
    .setLabel(place === 'dm' ? '📬 Reminders: DM' : '📬 Reminders: channel').setStyle(ButtonStyle.Secondary),
  // The theme maker in Discord, next to the reminders button
  require('../thememaker').makeButton(),
  require('../linkfix').button(userId), // opens its own private menu
  // The readers' transcripts list, for members with a reader role only
  ...(readable && /^https?:\/\//.test(site) ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('📜 Transcripts').setURL(`${site}/servers/${guildId}/transcripts`)] : [])));
  // The personal theme (a menu in this reply, no new option; row 4 of 5)
  // The 13 pride themes behind one "🌈 Pride themes…" entry that turns the menu into their list (with a way back): 20 +
  // 1 + 3 = 24 options; a pride theme already picked opens on that page
  const page = themePage || (themes.isPride(mine) ? 'pride' : 'main');
  const themeOptions = page === 'pride'
    ? [{ label: '↩️ Back to all themes', value: 'page:main', description: 'The other built-in themes and yours' },
      ...themes.prideChoices().map((t) => ({ label: t.name, description: t.desc, value: t.value, default: mine === t.value }))]
    : [...themes.themeChoices().map((t) => ({ label: t.value === themes.DEFAULT ? 'Celadon (house look: cards stay as they are)' : t.name, description: t.mood, value: t.value, default: (mine || themes.DEFAULT) === t.value })),
      { label: `🌈 Pride themes (${themes.prideChoices().length})…`, value: 'page:pride', description: 'The colours of the pride flags' },
      ...own.map((t) => ({ label: `Yours: ${t.name}`.slice(0, 100), description: t.use.includes('ui') ? 'your own theme' : 'your own theme (cards only)', value: t.slug, default: mine === t.slug }))];
  rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('system:ptheme').setPlaceholder('🎨 Your theme (cards and website)')
    .addOptions(themeOptions.slice(0, 25))));
  // Message style in the fifth row, the one that was free
  rows.push(new ActionRowBuilder().addComponents(styleMenu(userId)));
  return { embeds: [e], components: rows };
}
/** The Message style line of /preferences. */
function styleLine(userId) {
  const fold = require('../fold');
  const s = fold.styleOf(userId).style;
  return `🧩 **Message style** (every server): **${fold.STYLE_NAMES[s]}**${s === 'ask' ? ' (the start)' : ''}\n-# **New**: folded sections, “…” menus and the colour picker. **Simple**: the old flat layout, plain buttons and a hex-code box for colours. **Ask me**: the bot asks once with a small check the first time a new-style message comes. Use two apps (one of them older or modded)? Pick for the older one.`;
}
/** The Message style menu of /preferences: the three styles and "Check my app now". */
function styleMenu(userId) {
  const fold = require('../fold');
  const s = fold.styleOf(userId).style;
  return new StringSelectMenuBuilder().setCustomId('system:mstyle').setPlaceholder('🧩 Message style').addOptions(
    { label: 'New', value: 'new', description: 'Folded sections, “…” menus, the colour picker', emoji: '🧩', default: s === 'new' },
    { label: 'Simple', value: 'simple', description: 'The old flat layout, plain buttons, hex codes', emoji: '📄', default: s === 'simple' },
    { label: 'Ask me', value: 'ask', description: 'A small check the first time a new-style message comes', emoji: '❔', default: s === 'ask' },
    { label: 'Check my app now', value: 'check', description: 'Can your app show folded sections? A quick private test', emoji: '🔍' },
  );
}

const fmtUptime = (ms) => {
  const d = Math.floor(ms / 86400e3);
  const h = Math.floor((ms % 86400e3) / 3600e3);
  const m = Math.floor((ms % 3600e3) / 60e3);
  return [d && `${d}d`, (d || h) && `${h}h`, `${m}m`].filter(Boolean).join(' ');
};

/** Personal data per table: [table, where-clause]. Moderation records are kept on purpose. */
const PERSONAL = [
  ['levels', 'user_id = ?'],
  ['economy', 'user_id = ?'],
  ['birthdays', 'user_id = ?'],
  ['afk', 'user_id = ?'],
  ['reminders', 'user_id = ?'],
  ['app_sessions', 'user_id = ?'],
  ['sticky_roles', 'user_id = ?'],
  ['invite_joins', 'user_id = ?'],
  ['event_rsvps', 'user_id = ?'],
  ['user_timezones', 'user_id = ?'],
  ['verify_pending', 'user_id = ?'],
  ['economy_items', 'user_id = ?'],
  ['shop_bought', 'user_id = ?'], // store purchases counted for Max per member
  ['suggestion_votes', 'user_id = ?'],
  ['poll_votes', 'user_id = ?'],
  ['delayed_roles', 'user_id = ?'],
  ['xp_daily', 'user_id = ?'],
  ['level_paid', 'user_id = ?'],
  ['economy_income', 'user_id = ?'],
  ['troll_locks', 'user_id = ?'],
  ['troll_nicks', 'user_id = ? AND COALESCE(forever, 0) = 0'], // a forever nickname is moderation and stays, like a case
  ['wyr_votes', 'user_id = ?'],
  ['game_stats', 'user_id = ?'],
  ['counting_users', 'user_id = ?'],
  ['fish_bag', 'user_id = ?'],
  ['fish_stats', 'user_id = ?'],
  ['member_prefs', 'user_id = ?'],
  ['perk_inventory', 'user_id = ?'],
  ['achievements', 'user_id = ?'],
  ['achievement_progress', 'user_id = ?'],
  ['user_units', 'user_id = ?'],
  ['member_boosts', 'user_id = ?'],
  ['member_cards', 'user_id = ?'],
  ['troll_pranks', 'user_id = ?'],
  ['casino_rounds', 'user_id = ? AND settled = 1'], // finished rounds only: an open bet is not lost
  ['saved_names', "id = ? AND kind = 'user'"],
  ['member_bot_voice', 'user_id = ?'],
  ['swear_jar_members', 'user_id = ?'],
  ['game_rewards', 'user_id = ?'],
  ['quote_looks', 'user_id = ?'],
  // The Message style (every server) and when the first-time check was last shown
  ['message_style', 'user_id = ?'],
  ['link_fixer', 'user_id = ?'], // the link fixer's choice (every server)
  ['qotd_paid', 'user_id = ?'], // paid for the running question of the day
  // Questboard (its tables only exist once a server switched the module on; tableExists() skips them until then)
  ['quest_characters', 'user_id = ?'],
  ['quest_actions', 'user_id = ?'],
  ['quest_dive_runs', 'user_id = ?'], ['quest_dive_members', 'user_id = ?'], ['quest_dive_bounties', 'user_id = ?'], // Dungeon Diver
  // Member data that /privacy left out
  ['streaks', 'user_id = ?'],
  ['afk_notes', 'afk_user = ? OR from_user = ?'], // messages left for them while AFK, and the ones they left for others
  ['afk_watch', 'afk_user = ? OR watcher = ?'],
  ['perk_state', 'user_id = ?'],
  // Attendee roles the bot gave for events (the roles are taken away too, after the answer)
  ['event_role_grants', 'user_id = ?'],
  // ✋ I'm in on a Time Finder
  ['time_finder_signups', 'user_id = ?'],
  // Your event settings and personal feed address (the address stops working), ⭐ favourites, threads you were added to
  ['event_member_prefs', 'user_id = ?'],
  ['event_favs', 'user_id = ?'],
  ['event_thread_adds', 'user_id = ?'],
  // The website's look saved to your account (theme, light/dark/AMOLED, spacing)
  ['site_prefs', 'user_id = ?'],
  // The themes you made for yourself with the theme builder (the website look and cards that used them fall back)
  ['custom_themes', "owner_kind = 'user' AND owner_id = ?"],
  // Items you hid on a server's "needs attention" list (website)
  ['attention_hidden', 'user_id = ?'],
  ['list_views', 'user_id = ?'], // saved filters and column choices of the website's lists
  // How many messages, reactions and minutes in voice per server (counts only, never content; src/activity.js)
  ['member_activity', 'user_id = ?'],
  // How often a rule gave you coins today, and the join rules that paid you
  ['trigger_coins', 'user_id = ?'],
  // Your remembered channel name and member limit per server
  ['temp_voice_prefs', 'user_id = ?'],
];
/**
 * Texts others voted on or answered (suggestions, polls, LFG posts) and records shared with others stay, without the
 * member's ID: it becomes '0' ("a former member"). The Discord messages stay as they are. [table, column]
 */
const ANONYMISE = [
  ['quest_campaigns', 'host_id'], // a Questboard campaign you host goes on (others play in it), without your name
  ['suggestions', 'user_id'],
  ['polls', 'author_id'],
  ['lfg_posts', 'owner_id'],
  ['wordchain_used', 'user_id'],
  ['wordchain_state', 'last_user'],
  ['counting_state', 'last_user'],
  ['spawns', 'grabbed_by'],
  ['swear_jar', 'collected_by'],
  // Events you host stay (others signed up for them), the host becomes "A former member"
  ['events', 'host_id'],
  // A reminder shared with 🔔 stays for those who pressed it; the post says "a former member"
  ['reminder_shares', 'author_id'],
  // A Time Finder you started stays (others signed up for it), without your name
  ['time_finders', 'host_id'],
  // An event template you made stays (it is the server's), without your name
  ['event_templates', 'created_by'],
  // A server's theme you made stays (it is the server's), without your name
  ['custom_themes', 'created_by'],
  // Changes you made to a server's settings (the website's Change history: the values, and the older entries in words)
  // stay for that server, so it keeps its record and can still revert; your name and ID go ("A former member").
  // deletePersonal() does these two through src/changes.js, which also replaces the name.
  ['settings_changes', 'user_id'],
  ['settings_history', 'user_id'],
  // An open channel you currently own stays tracked until it closes, without your ID
  ['temp_voice_channels', 'owner_id'],
];
const ANON_LABELS = { quest_campaigns: 'Questboard campaigns you host', suggestions: 'your suggestions', polls: 'polls you made', lfg_posts: 'your squad (LFG) posts', wordchain_used: 'word chain words you played', wordchain_state: 'the last word of a word chain', counting_state: 'the last number you counted', spawns: 'coin spawns you grabbed', swear_jar: 'swear jars you collected', events: 'events you host', reminder_shares: 'reminders you shared with 🔔 (for those who pressed it)', time_finders: 'Time Finders you started', event_templates: 'event templates you made', custom_themes: 'server themes you made (they are the server’s)', settings_changes: 'changes you made to a server’s settings on the website or with /config (the Change history)', settings_history: 'entries in words of a server’s Change history', temp_voice_channels: 'temporary voice channels you currently own (the row goes when the channel closes)' };
const HISTORY_TABLES = ['settings_changes', 'settings_history'];
/** The servers whose website access grid has a row for this member: [{ guildId, rule }]. */
function accessRows(userId) {
  const id = String(userId);
  if (!/^\d{17,20}$/.test(id)) return [];
  const out = [];
  for (const { guild_id: guildId } of db.prepare('SELECT guild_id FROM guild_settings WHERE data LIKE ?').all(`%"${id}"%`)) {
    const rules = getSettings(guildId).system?.access?.rules;
    const rule = Array.isArray(rules) ? rules.find((r) => r && r.kind === 'user' && String(r.id) === id) : null;
    if (rule) out.push({ guildId, rule });
  }
  return out;
}
const accessRowsOf = (userId) => accessRows(userId).length;
/** /privacy delete: the username goes from those rows (not kept in the Change history: it is no admin's change). */
function forgetAccessName(userId) {
  let n = 0;
  for (const { guildId, rule } of accessRows(userId)) {
    if (!rule.name) continue;
    const access = getSettings(guildId).system.access;
    require('../changes').silent(() => setModuleSettings(guildId, 'system', { access: { ...access, rules: access.rules.map((r) => (r === rule ? { ...r, name: '' } : r)) } }));
    n += 1;
  }
  return n;
}
const marks = (where) => (where.match(/\?/g) || []).length;
const KEPT = ['moderation cases, warnings and staff notes', 'forever nicknames and mutes, forcebans and member slowmodes set by staff', 'appeals you sent, honeypot catches and a block on opening tickets', 'who hosted a giveaway', 'tickets and their transcripts until a server’s staff answer your privacy request', 'an open drama channel card until staff handle it (without your texts)', 'submitted applications', 'coins in a game that is still running', 'a timed role until it ends', 'role menu picks while you have the role (they count toward a role’s member limit)'];
const columnExists = (table, column) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));

const tableExists = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

/**
 * What /privacy delete leaves until it is over: when a timed role ends (else a rental would be kept for good), and
 * the picks of a role menu with a member limit while the member has the role (else the limit is wrong). /privacy info lists them.
 */
const STAYS = { timed_roles: 'roles that end by themselves and when (kept until they end)', rr_picks: 'roles you picked in a role menu (kept while you have the role; they count toward its member limit)' };
const staysOf = (userId) => Object.keys(STAYS).filter((t) => tableExists(t) && db.prepare(`SELECT 1 FROM ${t} WHERE user_id = ?`).get(userId));
/** The picks of roles the member doesn't have any more go: nothing counts them. A server that can't be asked now is left alone. */
async function dropOldPicks(client, userId) {
  if (!tableExists('rr_picks')) return 0;
  let n = 0;
  for (const { guild_id: guildId } of db.prepare('SELECT DISTINCT guild_id FROM rr_picks WHERE user_id = ?').all(userId)) {
    const guild = require('../fairly').reachable(client, guildId);
    if (!guild) continue;
    const member = await guild.members.fetch(userId).catch((e) => (e?.code === 10007 ? null : undefined));
    if (member === undefined) continue;
    for (const { role_id: role } of db.prepare('SELECT DISTINCT role_id FROM rr_picks WHERE guild_id = ? AND user_id = ?').all(guildId, userId)) {
      if (!member?.roles.cache.has(role)) n += db.prepare('DELETE FROM rr_picks WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(guildId, userId, role).changes;
    }
  }
  return n;
}

function countPersonal(userId) {
  const out = {};
  for (const [table, where] of PERSONAL) {
    if (!tableExists(table)) continue;
    const n = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...Array(marks(where)).fill(userId)).n;
    if (n) out[table] = n;
  }
  // Who counted since a counting milestone, a sprint's word counts and today's twist coins (bot_state rows)
  try { const n = require('../twists').personal(userId); if (n) out.twists = n; } catch { /* no twists */ }
  // Stored log entries (actor or target) and kept recent messages (24 h cache)
  try { Object.assign(out, require('../logstore').countPersonal(userId)); } catch { /* no logstore */ }
  // The cards about AutoMod catches
  try { const n = require('../drama').countPersonal(userId); if (n) out.drama_cards = n; } catch { /* no cards */ }
  // Giveaways they entered or won (lists in the giveaway's own row)
  { const n = require('./giveaways').countPersonal(userId); if (n) out.giveaways = n; }
  // What admins typed about them for a staff list
  { const n = require('../stafflist').countPersonal(userId); if (n) out.staff_rows = n; }
  // Questions of the day they suggested
  { const n = db.prepare('SELECT COUNT(*) AS n FROM qotd_suggestions WHERE suggested_by = ?').get(userId).n; if (n) out.qotd_suggestions = n; }
  return out;
}

/** What would lose the member's ID (texts and records others share): { table: count }. */
function countAnonymous(userId) {
  const out = {};
  for (const [table, column] of ANONYMISE) {
    if (!tableExists(table) || !columnExists(table, column)) continue;
    const n = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(userId).n;
    if (n) out[table] = n;
  }
  return out;
}

function deletePersonal(userId) {
  let total = 0;
  // Your own custom themes first, through their module (every place that used one falls back, and the built themes it
  // keeps in memory are forgotten); the PERSONAL row below then finds nothing left
  try { total += require('../customthemes').deleteForUser(userId); } catch (err) { require('../errors').reportError('privacy › custom themes', err); }
  // Questboard: their characters leave any fight that is going on first; the rows go with the PERSONAL list below
  try { require('../questboard').leaveFights(userId); } catch (err) { require('../errors').reportError('privacy › questboard', err); }
  // The member goes from the twists' rows (in memory and saved)
  try { total += require('../twists').forget(userId); } catch (err) { require('../errors').reportError('privacy › twists', err); }
  // Stored log entries and kept recent messages (also clears FTS5 and memory queues)
  try { total += require('../logstore').forget(userId); } catch (err) { require('../errors').reportError('privacy › logs', err); }
  // Closed cards go, an open one stays for staff without the texts
  try { total += require('../drama').forget(userId); } catch (err) { require('../errors').reportError('privacy › drama channel', err); }
  // Giveaways they entered or won
  try { total += require('./giveaways').forget(userId); } catch (err) { require('../errors').reportError('privacy › giveaways', err); }
  // Questions of the day they suggested (an approved one stays without their name)
  try { total += require('../qotd').forget(userId); } catch (err) { require('../errors').reportError('privacy › questions of the day', err); }
  // What admins typed about them for a staff list
  try { total += require('../stafflist').forget(userId); } catch (err) { require('../errors').reportError('privacy › staff list', err); }
  if (tableExists('economy')) require('../restarts').note(userId); // no second starting balance
  // Deleted messages that /snipe could still show
  try { total += require('./snipe').forget(userId); } catch (err) { require('../errors').reportError('privacy › snipe', err); }
  db.transaction(() => {
    for (const [table, where] of PERSONAL) if (tableExists(table)) total += db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...Array(marks(where)).fill(userId)).changes;
    // The Change history first (name and ID together: "A former member"); the list below then finds nothing left there
    total += require('../changes').anonymise(userId);
    // The member's username goes from their own row in a server's access grid (the row is the server's setting and
    // keeps working by their ID; taking the row away would also take away a block an Administrator set)
    total += forgetAccessName(userId);
    // Texts others voted on or answered stay, without the member's ID
    for (const [table, column] of ANONYMISE) if (tableExists(table) && columnExists(table, column)) total += db.prepare(`UPDATE ${table} SET ${column} = '0' WHERE ${column} = ?`).run(userId).changes;
    // the squad list of an LFG post (the host is the first player): the member's place stays, without their ID
    if (tableExists('lfg_posts')) {
      for (const row of db.prepare("SELECT message_id, players FROM lfg_posts WHERE players LIKE ?").all(`%"${userId}"%`)) {
        const players = JSON.parse(row.players || '[]').map((id) => (id === userId ? '0' : id));
        total += db.prepare('UPDATE lfg_posts SET players = ? WHERE message_id = ?').run(JSON.stringify(players), row.message_id).changes;
      }
    }
    // The list of members staff added to a ticket with /ticket add: the member's ID goes from it (the access itself is
    // Discord's; a channel ticket finds it again in the channel's permissions when it is closed)
    if (columnExists('tickets', 'added_members')) {
      for (const row of db.prepare('SELECT channel_id, added_members FROM tickets WHERE added_members LIKE ?').all(`%"${userId}"%`)) {
        let ids = [];
        try { ids = JSON.parse(row.added_members || '[]').map(String).filter((id) => id !== userId); } catch { ids = []; }
        total += db.prepare('UPDATE tickets SET added_members = ? WHERE channel_id = ?').run(ids.length ? JSON.stringify(ids) : null, row.channel_id).changes;
      }
    }
    // The setup guide remembers who closed its pop-up; the server stays "seen", the name goes
    // Timed roles this user gave as staff: the role still ends, without their ID
    if (tableExists('timed_roles')) total += db.prepare('UPDATE timed_roles SET by_id = NULL WHERE by_id = ?').run(userId).changes;
    if (tableExists('setup_guide')) total += db.prepare('UPDATE setup_guide SET seen_by = NULL WHERE seen_by = ?').run(userId).changes;
    // People this user invited stay, but the link to this user is removed
    total += db.prepare('UPDATE invite_joins SET inviter_id = NULL WHERE inviter_id = ?').run(userId).changes;
    // Trivia questions they suggested: waiting and denied ones go, approved ones stay without their name
    if (tableExists('trivia_questions')) {
      total += db.prepare("DELETE FROM trivia_questions WHERE suggested_by = ? AND status != 'approved'").run(userId).changes;
      total += db.prepare("UPDATE trivia_questions SET suggested_by = NULL, suggested_name = NULL WHERE suggested_by = ?").run(userId).changes;
    }
  })();
  require('../linkfix').reload(); // its choices are kept in memory
  try { require('../questboard').touch(); } catch { /* Questboard's copy in memory is read again after the rows went */ }
  return total;
}

const LABELS = {
  drama_cards: 'cards in a server’s drama channel about messages of yours that AutoMod caught (or that you handled as staff); closed cards go after 30 days',
  log_entries: 'stored Action Log and module log entries naming you (kept for the server’s log search, 30 days by default)', log_msg_cache: 'recent messages kept for up to 24 hours so deleted or edited messages still show their old text after the bot starts again',
  quest_characters: 'Questboard characters (name, class, numbers, backstory)', quest_actions: 'your Questboard action of the open round',
  quest_dive_runs: 'Dungeon Diver dives (the one under way and the last two weeks’ results)', quest_dive_members: 'your Dungeon Diver best dive, hero and tips seen', quest_dive_bounties: 'your Dungeon Diver bounty progress',
  staff_rows: 'what admins typed about you for a server’s staff list (usernames, a note, a heading)',
  levels: 'XP and levels', economy: 'coin balance', birthdays: 'birthday', afk: 'AFK status', reminders: 'reminders',
  app_sessions: 'unfinished applications', sticky_roles: 'saved roles', invite_joins: 'invite records', event_rsvps: 'event replies',
  event_role_grants: 'attendee roles the bot gave you for events (the roles are taken away)',
  time_finder_signups: 'Time Finders you clicked ✋ I’m in on',
  event_member_prefs: 'your event settings and your calendar feed address (the address stops working)', event_favs: 'events and templates you starred ⭐',
  event_thread_adds: 'event threads you were added to (you stay in the threads themselves; leave them in Discord)',
  site_prefs: 'the website look you saved (theme, light/dark/AMOLED, spacing; the theme is also used for your rank card and quote cards)',
  custom_themes: 'themes you made yourself with the theme builder',
  attention_hidden: 'items you hid on a server’s “needs attention” list on the website',
  list_views: 'filters you saved and columns you hid on the website’s lists (the moderation log, the tickets list)',
  streaks: 'your chatting streak', afk_notes: 'AFK messages (left for you, and the ones you left for others)', afk_watch: 'AFK “tell me when they’re back” requests', perk_state: 'when you last used a troll perk',
  swear_jar_members: 'swear jar counts', game_rewards: 'coins earned from quick games today', user_timezones: 'time zone', verify_pending: 'verification status', economy_items: 'shop items', shop_bought: 'store purchases (for “Max per member”)', suggestion_votes: 'suggestion votes',
  link_fixer: 'your link fixer choice', qotd_paid: 'coins for your answer to the running question of the day', qotd_suggestions: 'questions of the day you suggested (an approved one stays, without your name)',
  giveaways: 'giveaways you entered or won (deleting takes you out of a running one)', poll_votes: 'poll votes', delayed_roles: 'roles waiting to be given', trigger_coins: 'coins from a server’s own rules: how often a rule gave you coins today, and which “member joins” rules paid you (deleted, such a rule can pay you again when you leave and come back)', temp_voice_prefs: 'your remembered temporary voice channel name and member limit', xp_daily: 'XP per day (for highlights)', economy_income: 'role income times', troll_locks: 'fun locks', troll_nicks: 'joke nicknames', wyr_votes: 'Would you rather votes', game_stats: 'game wins and losses', counting_users: 'counting stats and saves (counting and the word chain)', twists: 'twists in the counting and word chain channels: whether you counted since the last milestone, a sprint’s word count and today’s twist coins', fish_bag: 'caught fish', fish_stats: 'fishing stats', member_prefs: 'your opt-in / opt-out choices (also whether the bot pings you when it names you)', quote_looks: 'the default look you saved for your quote pictures', message_style: 'your message style (New, Simple or Ask me) and when the bot last asked with its check', perk_inventory: 'bought troll perks', achievements: 'found achievements', achievement_progress: 'achievement progress', user_units: 'weather units', level_paid: 'which level rewards were paid', member_boosts: 'running boosters and shields', member_cards: 'your rank card style', troll_pranks: 'pranks running on you', casino_rounds: 'finished casino games', saved_names: 'your name as last seen (shown in embeds after you leave)', member_bot_voice: 'the bot voice you picked', member_activity: 'how many messages you sent, reactions you added and how long you were in voice, per server (numbers only, never what you said)',
};

const http = require('../httpevents');

/** /prefix: the prefix for prefix commands, like k!roll. Saved like a website change (same checks, change history). */
function prefixView(guildId, done) {
  const s = getSettings(guildId).system;
  const cur = require('../prefix').prefixOf(guildId);
  const lines = [
    done || null,
    s.prefixOn === false
      ? `Prefix commands are **switched off** on this server (the prefix is \`${s.prefix || require('../prefixrules').DEFAULT}\`). Switch them on in the website settings: Bot status & privacy.`
      : `Prefix: \`${cur}\`. Try \`${cur}roll 2d20\` or \`${cur}8ball will it rain?\`.`,
  ].filter(Boolean);
  return { content: lines.join('\n'), flags: MessageFlags.Ephemeral };
}
const prefixCommand = {
  data: new SlashCommandBuilder().setName('prefix').setDescription('The prefix for typed commands like k!roll (Manage Server)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) => s.setName('set').setDescription('Change the prefix (1 to 3 characters, no spaces)')
      .addStringOption((o) => o.setName('prefix').setDescription('The new prefix, like k! or ?').setRequired(true).setMaxLength(10)))
    .addSubcommand((s) => s.setName('reset').setDescription('Go back to the default prefix, k!')),
  async execute(i) {
    if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      require('../achievements').unlock(i, 'nice_try');
      return i.reply({ content: '🔒 You need **Manage Server** to change the prefix.', flags: MessageFlags.Ephemeral });
    }
    const wanted = i.options.getSubcommand() === 'reset' ? require('../prefixrules').DEFAULT : i.options.getString('prefix', true);
    const why = require('../prefixrules').problem(wanted, getSettings(i.guildId).customcommands?.prefix);
    if (why) return i.reply({ content: why, _type: 'warning', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    require('../discordconfig').commit(i.guild, i.user, 'system', { prefix: wanted });
    return i.reply(prefixView(i.guildId, `✅ The prefix is now \`${wanted}\`.`));
  },
};

/** /status as the helper's parts (its Plain text too). */
function statusParts(ctx) {
  const c = ctx.client;
  const dbFile = path.join(config.dataDir, 'bot.sqlite');
  const dbSize = fs.existsSync(dbFile) ? fs.statSync(dbFile).size : 0;
  const backup = lastBackup();
  const settings = ctx.guildId ? getSettings(ctx.guildId) : {};
  const on = Object.keys(MODULES).filter((m) => MODULES[m].alwaysOn || settings[m]?.enabled).length;
  const mem = process.memoryUsage().rss / 1048576;
  const vm = require('../vmstats').statusFields(c);
  const field = (name) => vm.find((f) => f.name === name)?.value || '—';
  const site = String(config.dashboard.url || '').replace(/\/$/, '');
  return {
    title: '🟢 Bot status',
    accent: COLORS.success,
    lines: [
      `**Version**: ${config.versionLabel || config.version}`, // with its short name
      `**Bot uptime**: ${fmtUptime(Date.now() - (c.startedAt || Date.now()))} · **Ping**: ${Math.round(c.ws?.ping ?? 0)} ms`,
      `**Response delay**: ${field('Response delay')}`,
    ],
    sections: [
      { label: 'Late first answers', description: 'Answers Discord refused as too late, or sent 2 s or more after the press', lines: [field('Late first answers')] },
      { label: 'The bot and this server', description: 'Servers, modules, memory, database, backup, errors', lines: [
        `**Servers**: ${c.guilds.cache.size} · **Modules on here**: ${on} of ${Object.keys(MODULES).length}`,
        `**Bot memory**: ${mem.toFixed(0)} MB · **Database**: ${(dbSize / 1048576).toFixed(1)} MB`,
        `**Last backup**: ${backup ? `<t:${Math.floor(backup.at / 1000)}:R>${backup.uploaded ? ' (also off-site)' : ''}` : 'not yet'}`,
        `**Errors since start**: ${stats.count}`,
      ] },
      { label: 'The machine it runs on', description: 'Uptime, memory, load, Node', lines: vm.filter((f) => !['Response delay', 'Late first answers'].includes(f.name)).map((f) => `**${f.name}**: ${f.value}`) },
    ],
    // A link to the public status page (uptime and status history, response times, 90 days)
    buttons: /^https?:\/\//.test(site) ? [{ label: 'Status page: uptime and history', url: `${site}/status`, emoji: '📈' }] : [],
    footer: `Dashboard: ${config.dashboard.url}`,
  };
}
require('../fold').define('status', { build: (ctx) => statusParts(ctx) });

module.exports = {
  name: 'system',
  commands: [
    prefixCommand,
    {
      // Plus a basic block about the machine (src/vmstats.js). The detailed numbers are in the owner panel only.
      data: new SlashCommandBuilder().setName('status').setDescription('Bot status: uptime, version, ping, memory, load and last backup'),
      // Through the helper (src/fold.js), in the member's Message style: version, uptime, ping and the response delay
      // outside the fold; the rest folded (late first answers, the server and the bot, the machine)
      async execute(i) {
        await require('../fold').reply(i, 'status', [], { private: true });
      },
    },
    {
      data: new SlashCommandBuilder().setName('preferences').setDescription('Opt in or out of /ship, locks and other commands that involve you')
        .setDMPermission(false)
        // The voice the bot uses with you (botvoice.js)
        .addStringOption((o) => o.setName('bot-voice').setDescription('The funny voice the bot uses with you, or “normal” (start typing to search)').setAutocomplete(true).setMaxLength(40))
        // Where your reminders arrive when you don't say (/remind and "Remind me about this")
        .addStringOption((o) => o.setName('reminders').setDescription('Where your reminders arrive by default: your DMs or the channel you set them in')
          .addChoices({ name: 'DM (the default)', value: 'dm' }, { name: 'The channel I set it in', value: 'channel' })),
      async autocomplete(i) {
        const focused = i.options.getFocused(true);
        if (focused.name !== 'bot-voice') return i.respond([]).catch(() => {});
        const textfx = require('../textfx');
        const voices = Object.keys(textfx.VOICES).filter((v) => require('../botvoice').voiceAllowed(i.guildId, v));
        const q = String(focused.value || '').toLowerCase().trim();
        const normal = !q || 'normal'.includes(q) ? [{ name: 'Normal (no voice)', value: 'normal' }] : [];
        return i.respond([...normal, ...textfx.choicesFor(q, voices)].slice(0, 25)).catch(() => {});
      },
      async execute(i) {
        const wanted = i.options.getString('bot-voice');
        // The reminder place (it can be set together with a bot voice; the voice part answers below)
        const wantedPlace = i.options.getString('reminders');
        let placeNote = '';
        if (wantedPlace) {
          const reminders = require('../reminders');
          placeNote = `✅ Your reminders now arrive **${reminders.placeText(reminders.setDefaultPlace(i.guildId, i.user.id, wantedPlace))}**.`;
        }
        if (!wanted) return i.reply({ ...prefsView(i.guildId, i.user.id, placeNote, null, i.member), flags: MessageFlags.Ephemeral });
        const botvoice = require('../botvoice');
        const textfx = require('../textfx');
        const v = String(wanted).toLowerCase().trim();
        if (!botvoice.trollOn(i.guildId)) return i.reply({ content: 'Bot voices are part of Troll & locks, which is switched off in this server.', _type: 'warning', flags: MessageFlags.Ephemeral });
        if (/^(normal|none|off|reset)$/.test(v)) {
          botvoice.setMemberVoice(i.guildId, i.user.id, null);
          return i.reply({ ...prefsView(i.guildId, i.user.id, '✅ I talk normally with you again.', null, i.member), flags: MessageFlags.Ephemeral });
        }
        if (!textfx.VOICES[v]) return i.reply({ content: `“${v.slice(0, 40)}” isn’t a voice. Pick one from the list (start typing to search).`, _type: 'warning', flags: MessageFlags.Ephemeral });
        if (!botvoice.voiceAllowed(i.guildId, v)) return i.reply({ content: `The ${textfx.VOICES[v][0]} voice is switched off in this server.`, _type: 'warning', flags: MessageFlags.Ephemeral });
        botvoice.setMemberVoice(i.guildId, i.user.id, v);
        return i.reply({ ...prefsView(i.guildId, i.user.id, `✅ I now talk with you in **${textfx.VOICES[v][0]}**. Only my short replies to you change; errors, moderation and tickets stay normal.`, null, i.member), flags: MessageFlags.Ephemeral });
      },
    },
    {
      data: new SlashCommandBuilder().setName('privacy').setDescription('See or delete the data this bot keeps about you')
        .addSubcommand((s) => s.setName('info').setDescription('What data does the bot keep about me?'))
        .addSubcommand((s) => s.setName('delete').setDescription('Delete my personal data from the bot (in every server)')),
      async execute(i) {
        const counts = countPersonal(i.user.id);
        const list = Object.entries(counts).map(([t]) => `• ${LABELS[t] || t}`).join('\n') || '• nothing at the moment';
        // Texts others voted on or answered stay without your name
        // The Change history is a server's own record, so it gets its own sentence
        const kept = countAnonymous(i.user.id);
        const anon = Object.keys(kept).filter((t) => !HISTORY_TABLES.includes(t)).map((t) => ANON_LABELS[t] || t);
        const historyLine = HISTORY_TABLES.some((t) => kept[t]) ? '\n\nChanges you made to a server’s settings (on the website or with `/config`) stay in that server’s Change history, without your name: it is the server’s record.' : '';
        // The access grid (a server's own setting) and its log
        const gridRows = accessRowsOf(i.user.id);
        const accessLine = `${gridRows ? `\n\n${gridRows === 1 ? 'One server’s' : `${gridRows} servers’`} website access grid has a row with your name: it says what you may open on that dashboard (see “Your access” there). \`/privacy delete\` removes your username from it; the row stays until an Administrator of that server removes it.` : ''}${kept.settings_changes ? '\n\nThat Change history also holds the access log (who changed who has website access, and refused attempts to open a page): your name goes from those entries too.' : ''}`;
        const anonLine = anon.length ? `\n\nThese stay, but without your name (others voted on or answered them): ${anon.join(', ')}.` : '';
        // The ping choice of /preferences, where it is off
        const quiet = db.prepare('SELECT guild_id FROM member_prefs WHERE user_id = ? AND ping = 0').pluck().all(i.user.id).map((g) => i.client.guilds.cache.get(g)?.name).filter(Boolean);
        const pingLine = quiet.length ? `\n\n🔕 **Pings from the bot:** off in ${quiet.slice(0, 5).map((n) => `**${n}**`).join(', ')}${quiet.length > 5 ? ` and ${quiet.length - 5} more` : ''} (you are named without a notification; switch it back with \`/preferences\` there).` : '';
        // Ticket data goes to each server's staff as a privacy request
        const privacy = require('../ticketprivacy');
        const ticketServers = privacy.guildsOf(i.user.id).filter((g) => i.client.guilds.cache.has(g)).length;
        const requests = privacy.statusLines(i.client, i.user.id);
        const ticketLine = `${ticketServers ? `\n\n**Tickets:** you have ticket data in ${ticketServers === 1 ? 'one server' : `${ticketServers} servers`} (tickets you opened with their form answers and topic, interview tickets staff opened from your application (they show its answers), transcripts you wrote in, files you posted, also tickets staff imported from Ticket Tool and tickets of Tickety the server follows; files are kept in a private archive channel until an admin deletes them). \`/privacy delete\` sends that server’s staff a request: they confirm or deny it (with a reason you are shown) within 30 days, else it is carried out by itself. Your own ticket transcripts are on My page.` : ''}${requests.length ? `\n\n**Your privacy requests:**\n${requests.join('\n')}` : ''}`;
        const stays = staysOf(i.user.id).map((t) => STAYS[t]);
        const listAll = [Object.keys(counts).length || !stays.length ? list : '', ...stays.map((t) => `• ${t}`)].filter(Boolean).join('\n');
        if (i.options.getSubcommand() === 'info') {
          return i.reply({
            embeds: [embed(COLORS.primary).setTitle('🔒 Your data').setDescription((
              `The bot currently keeps:\n${listAll}\n\nUse \`/privacy delete\` to remove it.${anonLine}${historyLine}${accessLine}${pingLine}${ticketLine} Kept for the safety of the servers: ${KEPT.join(', ')}.\n\nOn the website, **My page** (${config.dashboard.url}/me) shows these things to you and lets you change your birthday, time zone, reminders and saved filters; it only ever shows and changes your own data, and nobody else can open it.\n\nFull privacy policy: ${config.dashboard.url}/privacy`
            ).slice(0, 4096))],
            flags: MessageFlags.Ephemeral,
          });
        }
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('system:delete-confirm').setLabel('Yes, delete my data').setStyle(ButtonStyle.Danger),
        );
        return i.reply({
          // One short line here (a message holds 2000 characters; /privacy info has the long version)
          content: `⚠️ This deletes, in **every** server that uses this bot:\n${list}${anonLine}${historyLine}${gridRows ? '\n\nYour username also goes from your row in a server’s website access grid (the row itself stays).' : ''}\n\nThis can’t be undone. Your levels and coins will be gone. Moderation records and applications are kept${staysOf(i.user.id).length ? ', and when a timed role ends' : ''}.${ticketServers ? `\n\n🎫 **Tickets:** your ticket data in ${ticketServers === 1 ? 'one server' : `${ticketServers} servers`} goes to that server’s staff as a request: they confirm or deny it within 30 days (else it is carried out by itself). You get a DM with the answer.` : ''}`,
          components: [row],
          flags: MessageFlags.Ephemeral,
        });
      },
    },
  ],
  events: {
    // HTTP events → Members (see src/httpevents.js); does nothing unless switched on
    async guildMemberAdd(member) {
      http.emit(member.guild, 'members', 'member.joined', { user: http.userData(member.user), bot: member.user.bot, accountCreatedAt: new Date(member.user.createdTimestamp).toISOString() });
    },
    async guildMemberRemove(member) {
      http.emit(member.guild, 'members', 'member.left', { user: http.userData(member.user), joinedAt: member.joinedTimestamp ? new Date(member.joinedTimestamp).toISOString() : null });
    },
  },
  components: {
    /** The theme maker in Discord, every press of its flow (src/thememaker.js). */
    tm: (i, args) => require('../thememaker').press(i, args),
    /** The new components' helper: Plain text, and the first-time check's two buttons (src/fold.js). */
    fold: (i, args) => require('../fold').press(i, args),
    /** Undo and Dismiss on a drama channel card (src/drama.js): here, so they also work with Moderation or AutoMod off. */
    dr: (i, args) => require('../drama').press(i, args),
    /** The link fixer: its menu (/preferences) and Remove under what it posted (src/linkfix.js). */
    ...require('../linkfix').components,
    /** /preferences → Message style (New, Simple, Ask me, or the check now). */
    async mstyle(i) {
      const fold = require('../fold');
      const pick = String(i.values?.[0] || '');
      if (pick === 'check') {
        await i.update(prefsView(i.guildId, i.user.id, '🔍 The check is on its way, just for you: press the button you can see.', null, i.member));
        await fold.sendCheck(i);
        return undefined;
      }
      if (!['new', 'simple', 'ask'].includes(pick)) return undefined;
      const now = fold.setStyle(i.user.id, pick);
      const said = now === 'new' ? '🧩 Message style: **New**, in every server (folded sections, “…” menus and the colour picker).'
        : now === 'simple' ? '📄 Message style: **Simple**, in every server (the old flat layout, plain buttons and a hex-code box for colours).'
          : '❔ Message style: **Ask me**. The bot asks with a small check the next time a new-style message comes.';
      return i.update(prefsView(i.guildId, i.user.id, said, null, i.member));
    },
    async pref(i, [key, value]) {
      if (!prefs.KEYS[key]) return undefined;
      const before = prefs.isIn(i.guildId, i.user.id, key);
      const on = prefs.set(i.guildId, i.user.id, key, value === '1');
      if (before !== on && require('../achievements').bump(i.guildId, i.user.id, 'indecisive') >= 6) require('../achievements').unlock(i, 'indecisive');
      // The ping choice has its own words
      const said = key === 'ping'
        ? (on ? '🔔 The bot notifies you again when it names you in this server.' : '🔕 The bot still names you in this server, but Discord won’t notify you: level-ups, welcome and birthday messages, giveaway wins, custom commands, troll perks, `/earn rob` and typed commands. Reminders you set, tickets, moderation and events you joined still notify you.')
        : key === 'afkTag' // the member's own [AFK] choice, under the server's switch
          ? `${on ? '✅ `/afk` puts **[AFK]** in front of your nickname in this server again' : '⚪ `/afk` leaves your nickname alone in this server from now on; your AFK note and the replies stay. An [AFK] that is on your name now still goes when you are back'}.${getSettings(i.guildId).utility?.afkNickname === false ? ' This server has the [AFK] tag switched off, so it is never added here, whatever you choose.' : ''} For one time, \`/afk tag:\` says otherwise.`
          : `${on ? '✅ You’re **in** for' : '🚫 You’re **out** of'} ${prefs.KEYS[key].label.toLowerCase()}.`;
      return i.update(prefsView(i.guildId, i.user.id, said, null, i.member));
    },
    /** The personal theme menu (the same choice as the website look; Celadon = cards as they are). */
    async ptheme(i) {
      // The menu's two pages (the pride themes behind one entry); a page switch saves nothing
      if (/^page:(main|pride)$/.test(String(i.values?.[0]))) return i.update(prefsView(i.guildId, i.user.id, '', i.values[0].slice(5), i.member));
      // A built-in theme or one of your own (never another member's, whatever value arrives)
      const slug = require('../siteprefs').pickable(i.user.id, i.values?.[0]);
      if (!slug) return i.reply({ content: 'That theme doesn’t exist. Pick one from the menu.', _type: 'warning', flags: MessageFlags.Ephemeral });
      require('../siteprefs').save(i.user.id, { theme: slug });
      const name = require('../themes').resolve(slug).name;
      return i.update(prefsView(i.guildId, i.user.id, slug === require('../themes').DEFAULT ? '✅ Your theme is **Celadon**, the house look: your cards look as they always did.' : `✅ Your theme is now **${name}**: your rank card and new quote cards use it in every server, and so does the website${require('../siteprefs').webTheme(slug) ? '' : ' once it passes every contrast check (fix it with 🎨 Make a theme or on the website’s Themes page)'}.`, null, i.member));
    },
    /** The reminder place button. */
    async remplace(i, [place]) {
      const reminders = require('../reminders');
      const now = reminders.setDefaultPlace(i.guildId, i.user.id, place);
      return i.update(prefsView(i.guildId, i.user.id, `✅ Your reminders now arrive **${reminders.placeText(now)}**.`, null, i.member));
    },
    async 'delete-confirm'(i) {
      // What needs Discord afterwards (attendee roles to take away, shared reminders to redraw), read first
      const grants = require('../eventroles').grantsOf(i.user.id);
      const reminders = require('../reminders');
      const shares = reminders.sharesTouching(i.user.id);
      const n = deletePersonal(i.user.id) + await dropOldPicks(i.client, i.user.id);
      require('../levelimport').forgetUser(i.user.id); // a level import they were previewing (kept an hour in memory)
      // Ticket data waits for each server's staff (a privacy request)
      let requests = [];
      try { requests = await require('../ticketprivacy').raise(i.client, i.user); } catch (err) { require('../errors').reportError('privacy › ticket requests', err); }
      const reqLines = requests.map((r) => `• **${r.guildName}**: ${[r.tickets ? `${r.tickets} ticket${r.tickets === 1 ? '' : 's'} you opened${r.open ? ` (${r.open} still open: closed first)` : ''}` : null, r.wrote ? `${r.wrote} other ticket${r.wrote === 1 ? '' : 's'} you wrote in` : null, r.files ? `${r.files} file${r.files === 1 ? '' : 's'}` : null].filter(Boolean).join(', ')}${r.state === 'waiting' ? ' (your earlier request still waits)' : ''}`);
      await i.update({
        content: `✅ Done. ${n} record${n === 1 ? '' : 's'} deleted.${reqLines.length ? `\n\n🎫 **Your ticket data waits for staff**, one request per server:\n${reqLines.join('\n')}\n\nStaff confirm or deny it (a denial comes with a reason); nobody answering for 30 days carries it out. You get a DM either way, and \`/privacy info\` shows where it stands.` : ''}`.slice(0, 2000),
        components: [],
      });
      await require('../eventroles').removeGranted(i.client, grants).catch(() => {});
      await reminders.redrawShares(i.client, shares).catch(() => {});
    },
  },
  _internal: {
    accessRows, forgetAccessName, // a member's own row in a server's access grid (/privacy)
    countPersonal, countAnonymous, deletePersonal, PERSONAL, ANONYMISE, STAYS, staysOf, dropOldPicks, KEPT, LABELS, prefsView,
  },
};
