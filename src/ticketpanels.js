/**
 * Ticket panels (Tickety style). Each panel is its own kind of ticket with its own button, message, staff, location,
 * limits, form, opening hours, logging and buttons. Panels and FAQ panels are stored in settings.tickets.panels /
 * settings.tickets.faqs. Servers of an older version had "ticket types": panelsOf() turns those into panels.
 */
const fmt = require('./fmt'); // shared, kept formatters
const crypto = require('node:crypto');
const vm = require('node:vm');

const ID = /^\d{17,20}$/;
const COLORS = ['primary', 'secondary', 'success', 'danger'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const VISIBILITY = {
  full: 'Support team keeps full access to the ticket',
  read: 'Support team can only read the ticket',
  hidden: 'Only the claimer can see the ticket',
};
const NAME_MODES = {
  user: '{panel.name}-{ticket.creator.username}',
  number: '{panel.name}-{ticket.number}',
};
const MAX_PANELS = 25;
const MAX_QUESTIONS = 5;
const MAX_FIELDS = 10;
// Team status, role buttons and link buttons on the panel
const STATUSES = {
  open: 'Open: tickets open as normal',
  reduced: 'Reduced: tickets open, with a note that replies take longer',
  urgent: 'Urgent only: members confirm their issue is urgent first; the ticket gets High priority',
};
const MAX_ROLE_BUTTONS = 5;
const MAX_LINK_BUTTONS = 3;
/** The width of ticket numbers, one setting per server (Tickets → Defaults). */
const DIGITS = [0, 3, 4, 5, 6];
const digitsOf = (s) => (DIGITS.includes(Number(s?.numberDigits)) ? Number(s.numberDigits) : 4);
const padNumber = (n, digits = 4) => (n === null || n === undefined || n === '' ? '' : String(n).padStart(digits, '0'));
/** A ticket's label: "#0007", or "TT · closed-0172" for one imported from Ticket Tool (it has no number). Rows of tickets and of ticket_transcripts. */
// A ticket followed from Tickety is "Tickety · <its channel name>" (it has no number of ours either)
const labelFor = (t, digits = 4) => (t?.source === 'tickettool' ? `TT · ${String(t.source_name || t.channel || 'ticket').slice(0, 90)}`
  : t?.source === 'tickety' ? `Tickety · ${String(t.source_name || t.channel || 'ticket').slice(0, 90)}` : `#${padNumber(t?.number || 0, digits)}`);

const newId = () => crypto.randomBytes(5).toString('hex');
const str = (v, max, def = '') => (v === undefined || v === null ? def : String(v).replace(/\r\n/g, '\n').slice(0, max));
// Website forms send a hidden "off" before each checkbox, so an array means "the last one wins"
const bool = (v, def) => {
  const x = Array.isArray(v) ? v[v.length - 1] : v;
  return x === undefined ? def : x === true || x === 'on' || x === 'true' || x === '1';
};
const int = (v, min, max, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const ids = (v, max = 25) => [...new Set((Array.isArray(v) ? v : v ? [v] : []).map(String).filter((x) => ID.test(x)))].slice(0, max);
const oneId = (v) => (ID.test(String(v || '')) ? String(v) : null);
const color = (v, def) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toLowerCase() : def);
const pickOf = (v, allowed, def) => (allowed.includes(v) ? v : def);
const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);
const url = (v) => {
  const s = str(v, 500).trim();
  return /^https:\/\/\S+$/i.test(s) ? s : '';
};

function cleanEmbed(e, def = {}) {
  e = e && typeof e === 'object' ? e : {};
  return {
    author: str(e.author ?? def.author, 256),
    authorIcon: url(e.authorIcon ?? def.authorIcon),
    title: str(e.title ?? def.title, 256),
    description: str(e.description ?? def.description, 4000),
    color: color(e.color ?? def.color, '#5865f2'),
    thumbnail: url(e.thumbnail ?? def.thumbnail),
    image: url(e.image ?? def.image),
    footer: str(e.footer ?? def.footer, 2048),
    footerIcon: url(e.footerIcon ?? def.footerIcon),
    fields: list(e.fields ?? def.fields).slice(0, MAX_FIELDS).map((f) => ({
      name: str(f?.name, 256).trim(), value: str(f?.value, 1024).trim(), inline: bool(f?.inline, false),
    })).filter((f) => f.name && f.value),
  };
}
const embedIsEmpty = (e) => !e || !(e.author || e.title || e.description || e.image || e.thumbnail || e.footer || e.fields?.length);

function cleanButton(b, def) {
  b = b && typeof b === 'object' ? b : {};
  return {
    enabled: bool(b.enabled, def.enabled ?? true),
    emoji: str(b.emoji ?? def.emoji, 64).trim(),
    label: str(b.label ?? def.label, 80).trim() || def.label,
    color: pickOf(b.color, COLORS, def.color),
    ...(def.unclaimLabel !== undefined ? { unclaimLabel: str(b.unclaimLabel ?? def.unclaimLabel, 80).trim() || def.unclaimLabel } : {}),
  };
}

/** The hold button on a ticket's welcome message: its label swaps like Claim / Unclaim. */
function cleanHoldButton(b) {
  b = b && typeof b === 'object' ? b : {};
  return {
    ...cleanButton(b, { emoji: '⏸️', label: 'On hold', color: 'secondary' }),
    offEmoji: str(b.offEmoji ?? '▶️', 64).trim(),
    offLabel: str(b.offLabel ?? 'Off hold', 80).trim() || 'Off hold',
  };
}

/**
 * A question is a line of text, a paragraph, a dropdown (up to 25 choices, one or several picks) or a number (lowest
 * and highest value, whole or with decimals).
 */
// Date, time, datetime and timezone: a real date or time (src/whenanswer.js). A date or a time is one typed field in
// the pop-up, read by the bot; a time zone is a menu (the member's saved zone first).
const QUESTION_TYPES = ['short', 'paragraph', 'dropdown', 'number', 'date', 'time', 'datetime', 'timezone'];
const QUESTION_TYPE_NAMES = { short: 'Single Line', paragraph: 'Multi Line', dropdown: 'Dropdown', number: 'Number', date: 'Date', time: 'Time', datetime: 'Date and time', timezone: 'Time zone' };
const MAX_CHOICES = 25;
/** "Label | description" lines (the editor's box) or a list of { label, description }. */
function cleanChoices(v) {
  const rows = typeof v === 'string' ? v.split('\n').map((line) => { const [label, ...rest] = line.split('|'); return { label, description: rest.join('|') }; }) : list(v);
  const seen = new Set();
  return rows.map((c) => ({ label: str(c?.label, 100).trim(), description: str(c?.description, 100).trim() }))
    .filter((c) => c.label && !seen.has(c.label.toLowerCase()) && seen.add(c.label.toLowerCase())).slice(0, MAX_CHOICES);
}
/** A number the admin typed ("1,5" or "1.5"), or null for an empty box. */
const numOrNull = (v) => {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && Math.abs(n) < 1e12 ? n : null;
};
function cleanQuestion(q) {
  q = q && typeof q === 'object' ? q : {};
  const label = str(q.label, 45).trim();
  if (!label) return null;
  const type = pickOf(q.type, QUESTION_TYPES, 'short');
  let min = int(q.min, 0, 4000, 0);
  let max = int(q.max, 1, 4000, type === 'paragraph' ? 1000 : 200);
  if (min > max) [min, max] = [max, min];
  const out = {
    label,
    description: str(q.description, 100).trim(),
    type,
    required: bool(q.required, false),
    placeholder: str(q.placeholder, 100).trim(),
    min, max: Math.max(1, max),
    regex: str(q.regex, 200).trim(),
    regexError: str(q.regexError, 150).trim(),
  };
  if (type === 'dropdown') {
    out.choices = cleanChoices(q.choices);
    if (!out.choices.length) return null; // a dropdown without choices can't be shown (the editor says so on saving)
    let lo = int(q.minPick, 1, MAX_CHOICES, 1);
    let hi = int(q.maxPick, 1, MAX_CHOICES, 1);
    if (lo > hi) [lo, hi] = [hi, lo];
    out.minPick = Math.min(lo, out.choices.length);
    out.maxPick = Math.min(hi, out.choices.length);
  }
  if (type === 'number') {
    let lo = numOrNull(q.minValue);
    let hi = numOrNull(q.maxValue);
    if (lo !== null && hi !== null && lo > hi) [lo, hi] = [hi, lo];
    out.decimals = bool(q.decimals, false);
    if (!out.decimals) { lo = lo === null ? null : Math.ceil(lo); hi = hi === null ? null : Math.floor(hi); }
    out.minValue = lo;
    out.maxValue = hi;
  }
  return out;
}

/**
 * Checks a typed number against the question's rules. Returns { value } (the number as the member's answer: "12" or
 * "1.5") or { error } (a private sentence for the member).
 */
function checkNumber(q, text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { value: '' };
  const s = raw.replace(/\s+/g, '').replace(',', '.');
  if (!/^[-+]?\d+(\.\d+)?$/.test(s) || !Number.isFinite(Number(s))) return { error: `Your answer to “${q.label}” must be a number${q.decimals ? '' : ' (a whole number)'}.` };
  const n = Number(s);
  if (!q.decimals && !Number.isInteger(n)) return { error: `Your answer to “${q.label}” must be a whole number.` };
  const range = q.minValue !== null && q.maxValue !== null ? `between ${q.minValue} and ${q.maxValue}` : q.minValue !== null ? `${q.minValue} or more` : `${q.maxValue} or less`;
  if ((q.minValue !== null && n < q.minValue) || (q.maxValue !== null && n > q.maxValue)) return { error: `Your answer to “${q.label}” must be ${range}.` };
  return { value: String(n) };
}
/** What a number question's box shows when the admin wrote no placeholder ("A number from 1 to 10"). */
function numberHint(q) {
  const kind = q.decimals ? 'A number' : 'A whole number';
  if (q.minValue !== null && q.maxValue !== null) return `${kind} from ${q.minValue} to ${q.maxValue}`;
  if (q.minValue !== null) return `${kind}, ${q.minValue} or more`;
  if (q.maxValue !== null) return `${kind}, ${q.maxValue} or less`;
  return kind;
}

/**
 * A Topic field as the first field of the opening pop-up (a panel switch; required by default, label and placeholder
 * editable, up to 100 characters). "Is this about an earlier ticket?": a dropdown of the member's last 25 tickets as
 * the pop-up's last field (a panel switch; shown only to members with an earlier ticket).
 */
function cleanTopicField(f) {
  f = f && typeof f === 'object' ? f : {};
  return {
    enabled: bool(f.enabled, false),
    label: str(f.label, 45).trim() || 'Topic',
    placeholder: str(f.placeholder ?? 'What is this ticket about?', 100).trim(),
    required: bool(f.required, true),
    max: int(f.max, 10, 100, 100),
  };
}
function cleanRelatedField(f) {
  f = f && typeof f === 'object' ? f : {};
  return { enabled: bool(f.enabled, false), label: str(f.label, 45).trim() || 'Is this about an earlier ticket?' };
}
/** A Discord pop-up holds 5 fields: the asked questions, the Topic field and the earlier-ticket picker share them. */
const MAX_FIELDS_POPUP = 5;
const fieldsUsed = (p) => (p.askQuestions ? p.questions.length : 0) + (p.topicField?.enabled ? 1 : 0) + (p.relatedField?.enabled ? 1 : 0);

function cleanHours(h) {
  h = h && typeof h === 'object' ? h : {};
  const time = (v, def) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : def);
  const days = list(h.days);
  return {
    enabled: bool(h.enabled, false),
    timezone: str(h.timezone, 64).trim() || require('./homezone').ZONE,
    mode: pickOf(h.mode, ['block', 'warn'], 'warn'),
    message: str(h.message, 1000) || 'Our team is away right now. We’ll reply as soon as we’re back.',
    days: DAYS.map((_, n) => ({
      on: bool(days[n]?.on, h.days ? false : n < 5),
      from: time(days[n]?.from, '09:00'),
      to: time(days[n]?.to, '22:00'),
    })),
  };
}

/**
 * Every text the bot writes in or about a ticket can be changed per panel. A panel nobody touched uses the defaults.
 */
const TEXTS = {
  closedDm: ['Your ticket **{ticket.name}** in **{server}** was closed.', 1500],
  closeRequest: ['{staff} thinks this ticket can be closed. Is your question answered?', 1500],
  claimed: ['🙌 {staff} will handle this ticket.', 500],
  staleWarning: ['There have been no messages for a while. This ticket will be closed {time} unless someone replies.', 1000],
  // the ready reply and the dropdown
  ready: ['Your ticket is ready: {channel}', 300],
  placeholder: ['Choose what you need help with…', 150],
  // closed state
  closed: ['🔒 Ticket closed by {staff}.', 500],
  closedMember: ['🔒 Closed by the member.', 500],
  closedInactive: ['🔒 Closed because nobody replied.', 500],
  closedLeft: ['🔒 Closed because the member left the server.', 500],
  closedExpired: ['🔒 Closed: nobody answered the close request.', 500],
  reopened: ['🔓 {staff} reopened this ticket.', 500],
  deleting: ['🗑️ {staff} deleted this ticket. The channel goes in {seconds} seconds…', 500],
  // close request
  closeRequestTitle: ['Can we close this ticket?', 256],
  closeRequestExpiry: ['This ticket closes {time} unless you answer.', 300],
  // refusals
  refuseLimit: ['You already have an open ticket of this kind: {tickets}', 500],
  refuseLimitAll: ['You already have {count} open tickets, the most this server allows: {tickets}', 500],
  refuseCooldown: ['⏳ You can open a new ticket {time}.', 300],
  refuseRoles: ['You need {roles} to open this ticket.', 500],
  refuseBlocked: ['You aren’t allowed to open this kind of ticket.', 300],
  refuseFull: ['There are too many open tickets of this kind right now. Please try again later.', 300],
  // Team status
  statusReduced: ['🟡 Our team is busy right now: replies may take longer than usual.', 300],
  statusUrgent: ['🔴 We only handle urgent issues right now. Is yours urgent?', 300],
  // The hold button's notes (the words /ticket hold always wrote) and the staff reminders
  held: ['⏸️ {staff} put this ticket on hold: it won’t be closed automatically.', 500],
  unheld: ['▶️ {staff} took this ticket off hold.', 500],
  remindClaimer: ['⏰ {staff}, {member} has been waiting {time} for a reply in this ticket.', 500],
  remindStaff: ['⏰ {staff}: ticket {ticket} ({channel}) has been waiting {time} and nobody has claimed it yet.', 500],
};
const OLD_TEXTS = new Set(['closedDm', 'closeRequest', 'claimed', 'staleWarning']);
function cleanTexts(t) {
  t = t && typeof t === 'object' ? t : {};
  // An emptied box means "the default" (a ticket message can't be empty) the four texts of an older version keep their
  // rule (an emptied box stays empty); the new ones fall back to the default
  return Object.fromEntries(Object.entries(TEXTS).map(([k, [def, max]]) => [k, OLD_TEXTS.has(k) ? str(t[k] ?? def, max)
    : str(t[k], max).trim() ? str(t[k], max) : def]));
}
function cleanRoleButton(b) {
  b = b && typeof b === 'object' ? b : {};
  const role = oneId(b.role);
  if (!role) return null;
  return { role, emoji: str(b.emoji, 64).trim(), label: str(b.label, 80).trim(), color: pickOf(b.color, COLORS, 'secondary') };
}
function cleanLinkButton(b) {
  b = b && typeof b === 'object' ? b : {};
  const href = url(b.url);
  const label = str(b.label, 80).trim();
  if (!href || !(label || str(b.emoji, 64).trim())) return null;
  return { url: href, emoji: str(b.emoji, 64).trim(), label };
}

const DEFAULT_WELCOME = 'Welcome {ticket.creator.mention}, thank you for reaching out to our support team!\nPlease describe your issue and we will get back to you as soon as possible.';

/** Makes a complete, safe panel object out of anything (form data, old settings, imports). */
function cleanPanel(p, old = {}) {
  p = p && typeof p === 'object' ? p : {};
  const o = (k, def) => (p[k] !== undefined ? p[k] : old[k] !== undefined ? old[k] : def);
  const name = str(o('name', ''), 60).trim() || 'Ticket';
  const welcome = o('welcome', {}) || {};
  const texts = o('texts', {}) || {};
  const log = o('logEvents', {}) || {};
  const panel = {
    id: /^[\w-]{3,20}$/.test(String(p.id || old.id || '')) ? String(p.id || old.id) : newId(),
    enabled: bool(o('enabled', true), true),
    name,
    // General
    supportRoles: ids(o('supportRoles', [])),
    category: oneId(o('category', null)),
    overflow: ids(o('overflow', []), 10),
    threads: bool(o('threads', false), false),
    threadChannel: oneId(o('threadChannel', null)),
    saveTranscripts: bool(o('saveTranscripts', true), true),
    privateTranscripts: bool(o('privateTranscripts', false), false),
    // Roles that may read this panel's transcripts on the website; the member's own view (on by default)
    transcriptRoles: ids(o('transcriptRoles', [])),
    memberTranscripts: bool(o('memberTranscripts', true), true),
    // Roles that read this panel's tickets but can't write in them (never staff)
    observerRoles: ids(o('observerRoles', [])),
    nameMode: pickOf(o('nameMode', 'number'), ['user', 'number', 'custom'], 'number'),
    nameCustom: str(o('nameCustom', '{panel.name}-{ticket.number}'), 120).trim() || '{panel.name}-{ticket.number}',
    requiredRoles: ids(o('requiredRoles', [])),
    requiredMode: pickOf(o('requiredMode', 'any'), ['any', 'all'], 'any'),
    blockedRoles: ids(o('blockedRoles', [])),
    minAccountAge: int(o('minAccountAge', 0), 0, 525600, 0),
    minServerTime: int(o('minServerTime', 0), 0, 525600, 0),
    bypassRoles: ids(o('bypassRoles', [])),
    maxPerUser: int(o('maxPerUser', 1), 1, 25, 1),
    maxTotal: int(o('maxTotal', 0), 0, 500, 0),
    cooldown: int(o('cooldown', 0), 0, 30 * 86400, 0),
    usersCanClose: bool(o('usersCanClose', true), true),
    dmOnStaffReply: bool(o('dmOnStaffReply', false), false),
    claimEnabled: bool(o('claimEnabled', true), true),
    claimVisibility: pickOf(o('claimVisibility', 'full'), Object.keys(VISIBILITY), 'full'),
    footer: str(o('footer', ''), 200).trim(),
    // Panel message
    content: str(o('content', ''), 2000),
    embed: cleanEmbed(o('embed', null), { title: name, description: 'Click the button below to open a ticket.' }),
    button: {
      style: pickOf(o('button', {})?.style, ['button', 'dropdown'], 'button'),
      ...cleanButton(o('button', {}), { emoji: '🎫', label: name, color: 'primary' }),
      description: str(o('button', {})?.description, 100).trim(),
    },
    linked: [...new Set(list(o('linked', [])).map(String).filter((x) => /^[\w-]{3,20}$/.test(x)))].slice(0, 24),
    faq: /^[\w-]{3,20}$/.test(String(o('faq', '') || '')) ? String(o('faq', '')) : null,
    // After the pop-up, matching answers of the panel's FAQ are suggested before the ticket opens
    faqSuggest: bool(o('faqSuggest', false), false),
    // Ticket messages
    welcome: {
      pingCreator: bool(welcome.pingCreator, true),
      pingSupport: bool(welcome.pingSupport, true),
      pingRoles: ids(welcome.pingRoles),
      content: str(welcome.content, 2000),
      embed: cleanEmbed(welcome.embed, { title: 'Ticket Created', description: DEFAULT_WELCOME }),
      autoPin: bool(welcome.autoPin, true),
    },
    closeButton: cleanButton(o('closeButton', {}), { emoji: '🔒', label: 'Close', color: 'secondary' }),
    claimButton: cleanButton(o('claimButton', {}), { emoji: '🙌', label: 'Claim', unclaimLabel: 'Unclaim', color: 'secondary' }),
    requestCloseButton: cleanButton(o('requestCloseButton', {}), { enabled: false, emoji: '⏳', label: 'Request Close', color: 'secondary' }),
    texts: cleanTexts(texts),
    // The buttons of a closed ticket, of the close request and of "urgent only"
    reopenButton: cleanButton(o('reopenButton', {}), { emoji: '🔓', label: 'Reopen', color: 'success' }),
    deleteButton: cleanButton(o('deleteButton', {}), { emoji: '🗑️', label: 'Delete', color: 'danger' }),
    transcriptButton: cleanButton(o('transcriptButton', {}), { emoji: '📄', label: 'Transcript', color: 'secondary' }),
    creqYesButton: cleanButton(o('creqYesButton', {}), { emoji: '✅', label: 'Yes, close it', color: 'success' }),
    creqNoButton: cleanButton(o('creqNoButton', {}), { emoji: '✋', label: 'No, keep it open', color: 'secondary' }),
    creqWithdrawButton: cleanButton(o('creqWithdrawButton', {}), { emoji: '↩️', label: 'Withdraw (staff)', color: 'secondary' }),
    urgentButton: cleanButton(o('urgentButton', {}), { emoji: '🔴', label: 'Yes, it’s urgent', color: 'danger' }),
    // Team status, role buttons and link buttons on the panel message
    status: pickOf(o('status', 'open'), Object.keys(STATUSES), 'open'),
    roleButtons: list(o('roleButtons', [])).map(cleanRoleButton).filter(Boolean).slice(0, MAX_ROLE_BUTTONS),
    linkButtons: list(o('linkButtons', [])).map(cleanLinkButton).filter(Boolean).slice(0, MAX_LINK_BUTTONS),
    // Form
    askQuestions: bool(o('askQuestions', false), false),
    questions: list(o('questions', [])).map(cleanQuestion).filter(Boolean).slice(0, MAX_QUESTIONS),
    // The Topic field and the earlier-ticket picker
    topicField: cleanTopicField(o('topicField', {})),
    relatedField: cleanRelatedField(o('relatedField', {})),
    // Roles
    openRoles: ids(o('openRoles', [])),
    removeOpenRoles: bool(o('removeOpenRoles', true), true),
    // Opening hours
    hours: cleanHours(o('hours', {})),
    // Logging
    logChannel: oneId(o('logChannel', null)),
    logEvents: {
      open: bool(log.open, true), claim: bool(log.claim, true), close: bool(log.close, true), rating: bool(log.rating, true), transcript: bool(log.transcript, true),
    },
    // Advanced
    autoCloseHours: int(o('autoCloseHours', 0), 0, 720, 0),
    graceHours: int(o('graceHours', 24), 1, 168, 24),
    closeOnLeave: bool(o('closeOnLeave', false), false),
    askRating: bool(o('askRating', true), true),
    askFeedback: bool(o('askFeedback', true), true),
    requireReason: bool(o('requireReason', false), false),
    deleteDelay: int(o('deleteDelay', 5), 3, 300, 5),
    // A closed ticket keeps its channel; it can move to its own category and is deleted after this many hours (0 = only
    // by hand); a close request without an answer closes after closeRequestHours
    closedCategory: oneId(o('closedCategory', null)),
    autoDeleteHours: int(o('autoDeleteHours', 24), 0, 720, 24),
    closeRequestHours: int(o('closeRequestHours', 24), 0, 168, 24),
    // The hold button on the welcome message (on by default, staff only), the channel topic with quick information (on by
    // default) and the staff reminder after this many hours without a staff reply (0 = off, the default)
    holdButton: cleanHoldButton(o('holdButton', {})),
    topicInfo: bool(o('topicInfo', true), true),
    remindHours: int(o('remindHours', 0), 0, 168, 0),
  };
  if (!panel.questions.length) panel.askQuestions = false;
  // Over 5 fields, the picker goes first, then the Topic field
  if (fieldsUsed(panel) > MAX_FIELDS_POPUP) panel.relatedField.enabled = false;
  if (fieldsUsed(panel) > MAX_FIELDS_POPUP) panel.topicField.enabled = false;
  return panel;
}

function cleanFaq(f, old = {}) {
  f = f && typeof f === 'object' ? f : {};
  return {
    id: /^[\w-]{3,20}$/.test(String(f.id || old.id || '')) ? String(f.id || old.id) : newId(),
    name: str(f.name ?? old.name, 60).trim() || 'FAQ',
    buttonLabel: str(f.buttonLabel ?? old.buttonLabel ?? 'FAQ', 80).trim() || 'FAQ',
    buttonEmoji: str(f.buttonEmoji ?? old.buttonEmoji ?? '❓', 64).trim(),
    entries: list(f.entries ?? old.entries).map((e) => ({ q: str(e?.q, 100).trim(), a: str(e?.a, 2000).trim() }))
      .filter((e) => e.q && e.a).slice(0, 25),
    // Shown on the server's public FAQ page (/faq/<short name or ID>); off by default
    public: (f.public ?? old.public) === true,
  };
}

/** Converts the "ticket types" of an older version into panels (only used until the panels are saved once). */
function fromLegacy(s) {
  const questionsOf = (text) => String(text || '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 5)
    .map((label) => ({ label: label.slice(0, 45), type: 'paragraph', required: true, max: 1000 }));
  const fmt = String(s.nameFormat || '{type}-{number}');
  const nameCustom = fmt.replace(/\{type\}/g, '{panel.name}').replace(/\{number\}/g, '{ticket.number}').replace(/\{username\}/g, '{ticket.creator.username}');
  const shared = {
    category: s.category, maxPerUser: s.maxOpenPerUser || 1, nameMode: nameCustom === NAME_MODES.number ? 'number' : 'custom', nameCustom,
    cooldown: (s.cooldownMinutes || 0) * 60, closeOnLeave: s.closeOnLeave, saveTranscripts: s.saveTranscripts !== false,
    privateTranscripts: s.dmTranscript === false, claimEnabled: s.claimEnabled !== false, claimVisibility: s.claimHides ? 'hidden' : 'full',
    autoCloseHours: s.autoCloseHours || 0, graceHours: s.staleGraceHours || 24, askRating: s.askRating !== false,
    welcome: {
      pingSupport: s.pingStaff !== false,
      embed: { title: 'Ticket Created', description: String(s.openMessage || DEFAULT_WELCOME).replace(/\{user\}/g, '{ticket.creator.mention}') },
    },
  };
  const types = Array.isArray(s.types) ? s.types : [];
  if (!types.length) {
    const q = questionsOf(s.defaultQuestions);
    return [cleanPanel({
      ...shared, id: 'legacy0', name: 'Support', supportRoles: s.staffRoles,
      button: { label: 'Create ticket', emoji: '🎫' }, askQuestions: q.length > 0, questions: q,
      embed: { title: '🎫 Support', description: 'Need help? Click the button below to open a private ticket with staff.' },
    })];
  }
  const all = types.slice(0, MAX_PANELS).map((t, n) => {
    const q = questionsOf(t.questions);
    return cleanPanel({
      ...shared, id: `legacy${n}`, name: t.name, category: t.category || s.category,
      supportRoles: [...(s.staffRoles || []), t.staffRole].filter(Boolean),
      requiredRoles: t.requiredRole ? [t.requiredRole] : [],
      button: { label: t.name, emoji: t.emoji || '', description: t.description || '' },
      askQuestions: q.length > 0, questions: q,
      embed: { title: '🎫 Support', description: 'Need help? Pick the type of ticket below.' },
    });
  });
  // The old panel had all types on one message: keep that by linking them to the first one
  all[0].linked = all.slice(1).map((p) => p.id);
  return all;
}

/** The panels of a server (from settings.tickets). */
function panelsOf(s) {
  if (Array.isArray(s?.panels)) return s.panels.map((p) => cleanPanel(p));
  return fromLegacy(s || {});
}
const faqsOf = (s) => (Array.isArray(s?.faqs) ? s.faqs.map((f) => cleanFaq(f)) : []);

/** Fills Tickety-style placeholders: {ticket.creator.mention}, {panel.name}, … and the short {user} style. */
function fillText(text, v = {}) {
  const map = {
    'ticket.creator.mention': v.userMention, 'ticket.creator.username': v.username, 'ticket.creator.id': v.userId,
    'ticket.number': v.number, 'ticket.name': v.channelName, 'panel.name': v.panel, server: v.server, staff: v.staff, time: v.time,
    user: v.userMention, username: v.username, number: v.number, panel: v.panel, reason: v.reason,
    // Display name, the opening date, the form's answers; and what the new texts need
    'ticket.creator.displayname': v.displayName, displayname: v.displayName, 'ticket.date': v.date, date: v.date,
    channel: v.channel, count: v.count, tickets: v.tickets, roles: v.roles, seconds: v.seconds,
    member: v.member, ticket: v.ticket, // the staff reminders
    // The topic the member gave when opening (or staff set with /ticket topic)
    'ticket.topic': v.topic, topic: v.topic,
  };
  // The whole answer in texts (up to 1,000 characters; the caller has made it safe), 20 in a channel name (answerMax)
  const most = v.answerMax || 1000;
  for (let n = 1; n <= MAX_QUESTIONS; n++) map[`answer${n}`] = v.answers ? String(v.answers[n - 1] ?? '').slice(0, most) : undefined;
  if (v.topic !== undefined && v.topic !== null) { map['ticket.topic'] = String(v.topic).slice(0, v.topicMax || 1000); map.topic = map['ticket.topic']; }
  return String(text || '').replace(/\{([\w.]+)\}/g, (m, k) => (map[k] !== undefined && map[k] !== null ? String(map[k]) : m));
}

/**
 * Letters of any language, numbers and emoji stay; a channel name is lower case with dashes for spaces, and only what
 * Discord refuses in a channel name is dropped (# @: and other punctuation); a thread keeps capitals and spaces. Other
 * scripts stay (a Cyrillic name is a name too).
 */
const KEEP_CHANNEL = /[^\p{L}\p{M}\p{N}_\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️⃣-]/gu;
const KEEP_THREAD = /[\u0000-\u001f\u007f]/g; // eslint-disable-line no-control-regex
function channelNameFor(panel, v, { thread = false } = {}) {
  const tpl = panel.nameMode === 'custom' ? panel.nameCustom : NAME_MODES[panel.nameMode];
  const filled = fillText(tpl, { ...v, answerMax: 20, topicMax: 30 }).normalize('NFC'); // 20 characters of an answer, 30 of the topic
  const fallback = `ticket-${v.number}`;
  if (thread) return [...filled.replace(KEEP_THREAD, '').replace(/\s+/g, ' ').trim()].slice(0, 90).join('').trim() || fallback;
  const name = cleanChannelName(filled);
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name) ? name : fallback;
}
/**
 * The cleaning of a channel name on its own (the lines that stood in channelNameFor()), so the name a followed Tickety
 * ticket gets (src/tickety.js) is made exactly like our own: lower case, spaces as dashes, letters of any language,
 * numbers and emoji kept, at most 90 characters.
 */
function cleanChannelName(text) {
  return [...String(text ?? '').normalize('NFC').toLowerCase().replace(/\s+/g, '-').replace(KEEP_CHANNEL, '').replace(/-{2,}/g, '-').replace(/^-|-$/g, '')]
    .slice(0, 90).join('').replace(/-$/, '');
}

/** "06-12-2026" in the panel's opening-hours time zone. */
function dateFor(panel, date = new Date()) {
  try {
    const parts = fmt.partsOf(date, 'en-GB', { timeZone: panel?.hours?.timezone || require('./homezone').ZONE, day: '2-digit', month: '2-digit', year: 'numeric' });
    return `${parts.day}-${parts.month}-${parts.year}`;
  } catch {
    const d = new Date(date);
    return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
  }
}

/**
 * The rows a panel message needs (Discord allows 5 rows of 5 buttons; a dropdown takes a row of its own). Returns {
 * rows, roles, links }: how many rows, and whether the role buttons and the link buttons get a place.
 */
function rowsOf(panel, groupSize, hasFaq) {
  let rows;
  let lastFree;
  if (panel.button.style === 'dropdown') { rows = 1; lastFree = 0; } else { rows = Math.max(1, Math.ceil(groupSize / 5)); lastFree = rows * 5 - groupSize; }
  if (hasFaq) { if (lastFree > 0) lastFree -= 1; else { rows += 1; lastFree = 4; } }
  let links = true;
  const nLinks = panel.linkButtons.length;
  if (nLinks) {
    if (lastFree >= nLinks) lastFree -= nLinks;
    else if (rows < 5) { rows += 1; lastFree = 5 - nLinks; } else links = false;
  }
  let roles = true;
  if (panel.roleButtons.length) { if (rows < 5) rows += 1; else roles = false; }
  return { rows, roles, links };
}

/** Is the panel inside its opening hours at this moment? */
function isOpenNow(hours, date = new Date()) {
  if (!hours?.enabled) return true;
  let parts;
  try {
    parts = fmt.partsOf(date, 'en-GB', {
      timeZone: hours.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
  } catch {
    return true; // unknown time zone: never block
  }
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday);
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const today = hours.days[day];
  const yesterday = hours.days[(day + 6) % 7];
  // A day like 20:00–02:00 runs past midnight
  if (yesterday?.on && toMin(yesterday.to) < toMin(yesterday.from) && mins < toMin(yesterday.to)) return true;
  if (!today?.on) return false;
  const from = toMin(today.from);
  const to = toMin(today.to);
  if (from === to) return true;
  return from < to ? mins >= from && mins < to : mins >= from;
}

function hoursText(hours) {
  return hours.days.map((d, n) => `${DAYS[n].slice(0, 3)}: ${d.on ? `${d.from}–${d.to}` : 'closed'}`).join(' · ') + ` (${hours.timezone})`;
}

/** Checks an answer against an admin-written pattern, with a time limit so a bad pattern can't freeze the bot. */
function matchesPattern(pattern, value) {
  if (!pattern) return true;
  try {
    const re = new RegExp(pattern, 'u');
    return Boolean(vm.runInNewContext('re.test(v)', { re, v: String(value) }, { timeout: 50 }));
  } catch {
    return true; // invalid pattern or too slow: don't block the member
  }
}

/** Which panel a ticket belongs to (also for tickets of an older version). */
function panelOfTicket(panels, ticket) {
  if (!ticket) return null;
  return panels.find((p) => p.id === ticket.panel_id)
    || panels.find((p) => ticket.type && p.name.toLowerCase() === String(ticket.type).toLowerCase())
    || null;
}

/** Removes channels and roles (when copying settings to another server). */
function stripPanelIds(p) {
  return cleanPanel({
    ...p, supportRoles: [], category: null, overflow: [], threadChannel: null, requiredRoles: [], blockedRoles: [], bypassRoles: [],
    openRoles: [], logChannel: null, welcome: { ...p.welcome, pingRoles: [] }, closedCategory: null, roleButtons: [],
    observerRoles: [],
    transcriptRoles: [], // the roles that may read this panel's transcripts are this server's too
  });
}

/** Ready-made panels for "Use a template". */
// The templates are the suggestions of the Ticket Panels page (src/starters.js; they were one-press buttons, and a
// second press made a second panel). Five general ones and the two worded for War Thunder, which read as before. `id`
// is the panel's id when it is added, so a suggestion that is in the list is found again. A banned member can't press a
// panel (the website's appeal page reaches them), so the "ban appeal" is "Appeal a decision". Every question label fits
// a pop-up's 45 characters.
const TEMPLATES = {
  support: {
    id: 'st-support', group: 'General', label: '🛠️ General support', panel: {
      name: 'Support', button: { emoji: '🛠️', label: 'Get support', color: 'primary' },
      embed: { title: '🛠️ Support', description: 'Need help with something on the server? Click the button below and our team will help you in a private ticket.' },
      askQuestions: true, questions: [{ label: 'What do you need help with?', type: 'paragraph', required: true, max: 1000 }],
    },
  },
  report: {
    id: 'st-report', group: 'General', label: '🚨 Report a member', panel: {
      name: 'Report', button: { emoji: '🚨', label: 'Report someone', color: 'danger' },
      embed: { title: '🚨 Report a member', description: 'Someone breaking the rules, spamming or harassing? Open a report. Screenshots help a lot!' },
      askQuestions: true, questions: [
        { label: 'Who are you reporting?', type: 'short', required: true, placeholder: 'Their Discord name or ID', max: 100 },
        { label: 'What happened?', type: 'paragraph', required: true, max: 1000 },
        { label: 'A message link, if you have one', type: 'short', required: false, placeholder: 'Right-click the message → Copy Message Link', max: 200 },
      ],
    },
  },
  appeal: {
    id: 'st-appeal', group: 'General', label: '⚖️ Appeal a decision', panel: {
      name: 'Appeal', button: { emoji: '⚖️', label: 'Appeal a decision', color: 'secondary' },
      embed: { title: '⚖️ Appeal a decision', description: 'Think a warning, a timeout or another staff decision was wrong? Tell us calmly what happened and we will look at it again.' },
      askQuestions: true, questions: [
        { label: 'Which decision is this about?', type: 'short', required: true, placeholder: 'For example: my warning of last week', max: 200 },
        { label: 'What happened, in your own words?', type: 'paragraph', required: true, max: 1000 },
        { label: 'Why should it be changed?', type: 'paragraph', required: true, max: 1000 },
      ],
    },
  },
  partnership: {
    id: 'st-partner', group: 'General', label: '🤝 Partnership', panel: {
      name: 'Partnership', button: { emoji: '🤝', label: 'Partnership', color: 'success' },
      embed: { title: '🤝 Partnership', description: 'Want to partner with us? Tell us about your community and what you have in mind.' },
      askQuestions: true, questions: [
        { label: 'Your server’s name and invite link', type: 'short', required: true, max: 200 },
        { label: 'How many members does it have?', type: 'number', required: true, minValue: 1, decimals: false },
        { label: 'What is your community about?', type: 'paragraph', required: true, max: 500 },
        { label: 'What partnership do you have in mind?', type: 'paragraph', required: true, max: 1000 },
      ],
    },
  },
  staffapp: {
    id: 'st-staffapp', group: 'General', label: '📝 Staff application', note: 'For forms with review, votes and interviews, the Applications module does more.', panel: {
      name: 'Staff application', button: { emoji: '📝', label: 'Apply for staff', color: 'primary' },
      embed: { title: '📝 Staff application', description: 'Want to help run this server? Answer a few questions and the team will get back to you in a private ticket.' },
      askQuestions: true, questions: [
        { label: 'Which role are you applying for?', type: 'short', required: true, max: 100 },
        { label: 'What experience do you have?', type: 'paragraph', required: true, max: 1000 },
        { label: 'When are you usually online?', type: 'short', required: true, placeholder: 'Days, hours and your time zone', max: 200 },
        { label: 'Why do you want to join the team?', type: 'paragraph', required: true, max: 1000 },
      ],
    },
  },
  unban: {
    id: 'st-unban', group: 'War Thunder', label: '🔓 Unban request', panel: {
      name: 'Unban Request', button: { emoji: '🔓', label: 'Unban request', color: 'secondary' },
      embed: { title: '🔓 Unban request', description: 'Banned from our squadron or in-game chat and want a second chance? Tell us what happened.' },
      askQuestions: true, questions: [
        { label: 'What is your War Thunder username?', type: 'short', required: true, max: 64 },
        { label: 'What is your current squadron?', type: 'short', required: false, max: 64 },
        { label: 'Why were you banned and why unban?', type: 'paragraph', required: true, max: 1500 },
      ],
    },
  },
  squadron: {
    id: 'st-squadron', group: 'War Thunder', label: '✈️ Squadron questions', panel: {
      name: 'Squadron', button: { emoji: '✈️', label: 'Squadron question', color: 'success' },
      embed: { title: '✈️ Squadron questions', description: 'Questions about joining the squadron, squadron battles or events? Open a ticket.' },
      askQuestions: true, questions: [{ label: 'What is your War Thunder username?', type: 'short', required: true, max: 64 }],
    },
  },
};

module.exports = {
  cleanPanel, cleanFaq, cleanEmbed, stripPanelIds, embedIsEmpty, panelsOf, faqsOf, fillText, channelNameFor, isOpenNow, hoursText, matchesPattern,
  panelOfTicket, newId, TEMPLATES, VISIBILITY, DAYS, COLORS, NAME_MODES, MAX_PANELS, MAX_QUESTIONS, MAX_FIELDS, DEFAULT_WELCOME,
  TEXTS, STATUSES, MAX_ROLE_BUTTONS, MAX_LINK_BUTTONS, DIGITS, digitsOf, padNumber, dateFor, rowsOf,
  labelFor,
  cleanChannelName,
  QUESTION_TYPES, QUESTION_TYPE_NAMES, MAX_CHOICES, MAX_FIELDS_POPUP, fieldsUsed, checkNumber, numberHint, cleanChoices,
};
