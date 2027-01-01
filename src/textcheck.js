/**
 * The check on a MESSAGE TEXT a server words on a settings page, at the moment it is saved.
 *
 * In older versions no settings page checked such a text (only the /how meters were): a member with Edit on one module
 * could put any word in a message the bot then posts in its own name. So:
 *
 *   - The texts stay where they are (their module's page, the Commands page, a ticket panel).
 *   - At the save a CHANGED text goes through the shared text check (automod.textProblem: this server's words the bot
 *     never repeats, Auto Moderation's blocked words, and links to scam, adult or blocked websites; other links pass).
 *     A refused text keeps what it had, the rest of the page is saved, and the page names the box, never the text.
 *   - A placeholder the message doesn't know ({usr}) gets a warning: the text is saved, and the bot would post the
 *     placeholder as typed. (The list editor refuses such a line; here a text saved before may hold curly brackets on
 *     purpose, so it is said and left to the admin.)
 *
 * A text that did not change is never looked at here, so a page saved for another reason says nothing about a text
 * that was there before.
 *
 * AT USE: the custom responses (src/messages.js text() and template()) and the four fake punishments (modules/troll.js)
 * are asked again every time the bot uses them, with still(): a text saved by an older version, or a word the server
 * put on a list later, is then replaced by the bot's own words. The other message boxes (welcome, level-up, tickets, …)
 * are checked at the save only.
 *
 * WHICH TEXTS: FIELDS below (a module's message boxes and what each can hold), every custom response of src/messages.js
 * (its own `vars`), and a ticket panel's texts (src/ticketpanels.js TEXTS). Every other text setting is in NOT_MESSAGES
 * with the reason; a test fails when a text field of src/schema.js is in neither list. Not checked: custom commands,
 * the autoresponder, sticky and timed messages, embeds an admin builds.
 */
const ph = require('./placeholders');

const DOTTED = /\{([\w.]+)\}/g; // {user.mention}, {ticket.creator.username}
const INVITE = ['inviter', 'inviterMention', 'invites', 'inviteCode', 'inviteLabel', 'joinType'];
const JOIN = ['user', 'username', 'server', 'memberCount', ...INVITE];
const FAKE = ['user', 'case', 'reason'];
const LEVEL = ['user.mention', 'user.name', 'user.level', 'user.xp', 'user', 'username', 'level', 'server', 'xp'];
const APPLY = ['form', 'server', 'user', 'reviewer'];

/**
 * module → { settings key → the placeholders that text can hold }. Taken from the code that fills each text (the
 * function is named beside it); a test checks every default text against its own list.
 */
const FIELDS = {
  troll: { // modules/troll.js fakeBanEmbed(), fakeActionEmbed()
    fakeBanMessage: FAKE, fakeTimeoutMessage: [...FAKE, 'length'], fakeKickMessage: [...FAKE, 'length'], fakeWarnMessage: [...FAKE, 'length'],
  },
  welcome: { // modules/welcome.js baseVars(), modules/invites.js inviteVars(); the embed title only gets baseVars()
    message: JOIN, vanityMessage: JOIN, unknownMessage: JOIN, goodbyeMessage: JOIN, goodbyeVanityMessage: JOIN, goodbyeUnknownMessage: JOIN,
    embedTitle: ['user', 'username', 'server', 'memberCount'],
  },
  leveling: { message: LEVEL }, // modules/leveling.js levelUpText(): also {earned:…} with {name} and {mention} inside
  birthdays: { message: ['user', 'server'], embedTitle: [] }, // modules/birthdays.js
  verify: { panelTitle: [], panelMessage: [], buttonLabel: [], successMessage: ['server', 'user', 'username'] }, // modules/verify.js
  honeypot: { // modules/honeypot.js
    warningText: ['action', 'server'], dmText: ['action', 'server', 'channel', 'user', 'reinvite'],
    logText: ['user', 'userId', 'username', 'action', 'channel', 'created', 'joined', 'roles', 'count'],
  },
  applications: { closedMessage: [], acceptMessage: APPLY, denyMessage: APPLY, interviewMessage: ['form', 'server', 'user', 'interviewer', 'ticket'] }, // modules/applications.js
  automod: { noticeMessage: ['user', 'username', 'reason', 'channel'] }, // modules/automod.js
  moderation: { lockdownMessage: [], appealIntro: [], appealQuestions: [] }, // src/lockdown.js; the appeal page and the staff post
  events: { goingLabel: [], maybeLabel: [], noLabel: [] }, // the three buttons under every event
  intro: { text: [] }, // the bot's introduction post
};
/**
 * The text settings that are NOT a message the bot words for a server, each with why it is not checked here.
 * (A word list is what a server blocks or counts: checking it against the blocked words would refuse the list itself.)
 */
const NOT_MESSAGES = {
  moderation: { appealInvite: 'a link' },
  welcome: { reactEmoji: 'an emoji', bannerUrl: 'a link', embedColor: 'a colour' },
  leveling: { leaderboardVanity: 'an address (letters and digits)' },
  economy: { currency: 'a symbol or one word, shown with every amount' },
  birthdays: { timezone: 'a time zone', embedColor: 'a colour', embedImage: 'a link' },
  starboard: { emoji: 'an emoji' },
  customcommands: { prefix: 'a prefix' },
  verify: { buttonEmoji: 'an emoji' },
  roletools: { staffTitle: 'the staff list’s title, shown as typed', staffIntro: 'the text above the staff list, shown as typed' },
  events: { timezone: 'a time zone' },
  swearjar: { reactionEmoji: 'an emoji' },
  timezones: { defaultTimezone: 'a time zone' },
  questboard: { forumTag: 'the name of a forum tag that exists in Discord' },
  games: { triviaCategory: 'one of the server’s own categories', wcTwistHour: 'a time', ctTwistHour: 'a time' },
  lookups: { defaultCity: 'a place name, looked up', timezone: 'a time zone' },
  system: { prefix: 'a prefix' },
};
/**
 * The text a rule posts (Custom Commands → Triggers & Actions, "Post a message"). It is no setting of the module's page
 * but part of a rule, so it is read by src/triggers.js: checkTexts() at the save (refused as a whole) and again at the
 * moment of use, filled in, because a name can be in it. {random:a|b} works too, {level} on a level-up rule. Filled by
 * modules/customcommands.js render().
 */
const RULE_POST = ['user', 'username', 'nickname', 'server', 'channel', 'memberCount', 'args', 'date', 'time'];
/** The placeholders a ticket panel's texts can hold (src/ticketpanels.js fillText()); {answer1} … {answer10} too. */
const TICKET = [
  'ticket.creator.mention', 'ticket.creator.username', 'ticket.creator.id', 'ticket.creator.displayname', 'ticket.number', 'ticket.name', 'ticket.date', 'ticket.topic',
  'panel.name', 'server', 'staff', 'time', 'user', 'username', 'number', 'panel', 'reason', 'displayname', 'date', 'channel', 'count', 'tickets', 'roles', 'seconds', 'member', 'ticket', 'topic',
];
const isTicketVar = (name) => TICKET.includes(name) || /^answer\d{1,2}$/.test(name);
/** A ticket text's box on the panel editor, in the page's own words (views/ticket-panels.ejs). */
const TICKET_LABELS = {
  closedDm: 'DM to the member when the ticket closes', closeRequest: 'Close request', claimed: 'When someone claims the ticket', staleWarning: 'Warning before auto-close',
  ready: 'The private reply when the ticket is made', placeholder: 'Text in the dropdown of the panel', held: 'When staff put it on hold', unheld: 'When staff take it off hold',
  closed: 'When staff or the member close it', closedMember: 'When the member says yes to a close request', closedInactive: 'When it closes for inactivity',
  closedLeft: 'When it closes because the member left', closedExpired: 'When nobody answered the close request', reopened: 'When staff reopen it', deleting: 'When staff press Delete',
  closeRequestTitle: 'Title of the close request', closeRequestExpiry: 'The line with the clock', refuseLimit: 'Max open tickets of this panel reached',
  refuseLimitAll: 'Max open tickets of all panels reached', refuseCooldown: 'Cooldown', refuseRoles: 'Missing a required role', refuseBlocked: 'Has a blocked role',
  refuseFull: 'Too many open tickets of this panel', statusReduced: 'Team status “Reduced”', statusUrgent: 'Team status “Urgent only”',
  remindClaimer: 'Reminder in the ticket (claimed)', remindStaff: 'Reminder for staff (unclaimed)',
};

const automod = () => require('./modules/automod');
const namesIn = (text) => [...String(text ?? '').matchAll(DOTTED)].map((m) => m[1]);
/** The text as a member reads it: every placeholder a space (a name or a number stands there later). */
const asRead = (text) => String(text ?? '').replace(DOTTED, ' ');
/** A level-up text without its {earned:…} part's brackets (what is inside is read, and can hold {name} and {mention}). */
const EARNED = /\{earned:((?:[^{}]|\{[^{}]*\})*)\}/g;

/**
 * One text for one server: { problem, unknown }.
 *   problem  what the shared text check found, as the end of "it has …", or null
 *   unknown  the placeholders in it that this text can't hold (each once)
 * known: an array of names, or a function (name) → boolean.
 */
function look(guildId, text, known = [], { earned = false } = {}) {
  let t = String(text ?? '');
  if (!t.trim()) return { problem: null, unknown: [] };
  const knows = typeof known === 'function' ? known : (n) => known.includes(n);
  let inner = [];
  if (earned) {
    inner = [...t.matchAll(EARNED)].flatMap((m) => namesIn(m[1]).filter((n) => !['name', 'mention'].includes(n) && !knows(n)));
    t = t.replace(EARNED, (m, x) => ` ${x.replace(/\{(?:name|mention)\}/g, ' ')} `);
  }
  const unknown = [...new Set([...namesIn(t).filter((n) => !knows(n)), ...inner])];
  let found = null;
  try { found = automod().textProblem(guildId, null, asRead(t), ...unknown); } catch { found = null; }
  return { problem: found ? automod().problemWords(found) : null, unknown };
}

/**
 * Is a saved text still fine to use in this server (the shared text check, on the text as a member reads it)? true
 * when it is, and whenever the check itself can't be asked (a text is never lost to an error here).
 */
function still(guildId, text, known = []) {
  if (!guildId || !String(text ?? '').trim()) return true;
  try {
    const knows = (n) => known.includes(n);
    const unknown = [...new Set(namesIn(text).filter((n) => !knows(n)))];
    return !automod().textProblem(guildId, null, asRead(text), ...unknown);
  } catch { return true; }
}

const labelOf = (moduleName, key) => {
  const { MODULES } = require('./schema');
  const mod = MODULES[moduleName];
  const f = mod?.fields?.find((x) => x.key === key);
  const section = mod?.sections?.find((s) => s.fields?.includes(key));
  const label = String(f?.label || key).replace(/\s*\(.*\)$/, '');
  return section?.title && section.title !== label ? `${section.title}: ${label}` : label;
};
const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');
const textOf = (v) => (Array.isArray(v) ? v.join('\n') : String(v ?? ''));

/**
 * A module's settings about to be saved (`values`), against what the server has now (`before`). Every message text
 * of FIELDS that CHANGED is looked at: a refused one is put back to what it was IN `values`; one with an unknown
 * placeholder stays and is named. Returns { refused: [{ key, label, why }], warned: [{ key, label, unknown, known }] }.
 */
function settings(guildId, moduleName, values, before = {}) {
  const out = { refused: [], warned: [] };
  const fields = FIELDS[moduleName];
  if (!fields || !values) return out;
  for (const [key, known] of Object.entries(fields)) {
    if (!Object.hasOwn(values, key) || same(values[key], before?.[key])) continue;
    const r = look(guildId, textOf(values[key]), known, { earned: moduleName === 'leveling' && key === 'message' });
    const label = labelOf(moduleName, key);
    if (r.problem) { values[key] = before?.[key] ?? require('./schema').MODULES[moduleName].defaults[key]; out.refused.push({ key, label, why: r.problem }); continue; }
    if (r.unknown.length) out.warned.push({ key, label, unknown: r.unknown, known });
  }
  return out;
}

/**
 * Custom responses about to be saved (`incoming`: { id: text }, as messages.cleanMessages() made it; an id that is
 * left out means "the bot's own words"), against the ones the server has now (`before`). A refused text keeps what it
 * had: its text of before, or the bot's own words. Same return as settings().
 */
function responses(guildId, incoming, before = {}) {
  const out = { refused: [], warned: [] };
  const { REGISTRY } = require('./messages');
  for (const [id, text] of Object.entries(incoming || {})) {
    const def = REGISTRY.get(id);
    if (!def || typeof text !== 'string' || same(text, before?.[id])) continue;
    const r = look(guildId, text, def.vars || []);
    const label = def.label;
    if (r.problem) {
      if (typeof before?.[id] === 'string' && before[id].trim()) incoming[id] = before[id]; else delete incoming[id];
      out.refused.push({ key: id, label, why: r.problem });
      continue;
    }
    if (r.unknown.length) out.warned.push({ key: id, label, unknown: r.unknown, known: def.vars || [] });
  }
  return out;
}

/**
 * Ticket panels about to be saved, against the server's panels of now: each panel's texts (src/ticketpanels.js TEXTS)
 * that changed. A refused text keeps what that panel had (a new panel: the bot's own words). Same return; a label is
 * "<panel name>: <text key>".
 */
function panels(guildId, list, before = []) {
  const out = { refused: [], warned: [] };
  const tp = require('./ticketpanels');
  const old = new Map((Array.isArray(before) ? before : []).map((p) => [p?.id, p]));
  for (const p of Array.isArray(list) ? list : []) {
    if (!p?.texts) continue;
    const was = old.get(p.id)?.texts || {};
    for (const key of Object.keys(tp.TEXTS)) {
      const now = p.texts[key];
      const had = Object.hasOwn(was, key) ? was[key] : tp.TEXTS[key][0];
      if (typeof now !== 'string' || same(now, had)) continue;
      const r = look(guildId, now, isTicketVar);
      const label = `${String(p.name || 'panel').slice(0, 40)}: ${TICKET_LABELS[key] || key}`;
      if (r.problem) { p.texts[key] = had; out.refused.push({ key, label, why: r.problem }); continue; }
      if (r.unknown.length) out.warned.push({ key, label, unknown: r.unknown, known: null });
    }
  }
  return out;
}

/** Two results as one. */
const both = (...rs) => ({ refused: rs.flatMap((r) => r?.refused || []), warned: rs.flatMap((r) => r?.warned || []) });

/**
 * What to tell the admin, or null when there is nothing to say: { refused: 'sentence' | null, warned: 'sentence' | null }.
 * A refused text is named by its box, never repeated. A placeholder's name is repeated: it passed the text check.
 */
function words(result) {
  const r = result || { refused: [], warned: [] };
  const refused = r.refused.length
    ? r.refused.slice(0, 4).map((x) => `“${x.label}” was left as it was: the new text has ${x.why}.`).join(' ') + (r.refused.length > 4 ? ` And ${r.refused.length - 4} more.` : '')
    : null;
  const warned = r.warned.length
    ? r.warned.slice(0, 4).map((x) => {
      const can = Array.isArray(x.known) && x.known.length ? ` This text can hold ${ph.listed(x.known.slice(0, 12))}.` : Array.isArray(x.known) ? ' This text has no placeholders.' : '';
      return `“${x.label}” has ${ph.listed(x.unknown.slice(0, 3))}, which the bot can’t fill in: it will be posted as typed.${can}`;
    }).join(' ') + (r.warned.length > 4 ? ` And ${r.warned.length - 4} more.` : '')
    : null;
  return refused || warned ? { refused, warned } : null;
}

/**
 * How many message texts a server words on each module's page (the Lists overview links to them):
 * [{ module, n }] for FIELDS, and the custom responses per module through src/messages.js.
 */
function overview() {
  const { REGISTRY } = require('./messages');
  const byModule = new Map();
  for (const [name, fields] of Object.entries(FIELDS)) byModule.set(name, { module: name, fields: Object.keys(fields).length, responses: 0 });
  for (const m of REGISTRY.values()) {
    const row = byModule.get(m.module) || { module: m.module, fields: 0, responses: 0 };
    row.responses += 1;
    byModule.set(m.module, row);
  }
  return [...byModule.values()];
}

module.exports = { FIELDS, NOT_MESSAGES, RULE_POST, TICKET, TICKET_LABELS, isTicketVar, look, still, settings, responses, panels, both, words, overview, asRead, namesIn };
