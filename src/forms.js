/**
 * Application form model.
 *
 * form = {
 *   id, name, description, enabled, cooldownDays, acceptRole, titleQuestion,
 *   sections: [{
 *     id, title, description,
 *     condition: null | { question: <questionId>, values: [<option label>, ...] },   // show section only if answer matches
 *     questions: [{
 *       id, type: 'short' | 'long' | 'choice' | 'multi' | 'scale' | 'agree'
 *             | 'date' | 'time' | 'datetime' | 'timezone',   // a real date or time (src/whenanswer.js)
 *       text, help, required,
 *       options: [{ label, role }],          // choice / multi (role = given on accept if picked)
 *       min, max, minLabel, maxLabel,        // scale
 *     }],
 *   }],
 * }
 *
 * answers = { [questionId]: string | string[] | number | true }
 *   a date, time, date-and-time or time zone answer is a string in the stored form of src/whenanswer.js
 *   ("2026-12-24", "20:30[Europe/Amsterdam]", "2026-12-24T20:30+01:00[Europe/Amsterdam]", "Europe/Amsterdam")
 */
const crypto = require('node:crypto');
const W = require('./whenanswer'); // date, time, date and time, time zone

const TYPES = ['short', 'long', 'choice', 'multi', 'scale', 'agree', ...W.TYPES];
const TYPE_LABELS = {
  short: 'Short text', long: 'Long text', choice: 'Multiple choice (pick one)', multi: 'Checkboxes (pick several)',
  scale: 'Linear scale', agree: 'Agreement checkbox',
  date: 'Date', time: 'Time', datetime: 'Date and time', timezone: 'Time zone',
};
const SNOWFLAKE = /^\d{17,20}$/;
const TIME_LIMIT_MIN = 5; // minutes, 0 = no limit
const TIME_LIMIT_MAX = 10080; // a week

const roleList = (v) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((x) => SNOWFLAKE.test(x)))].slice(0, 25);
const newId = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const int = (v, def, min, max) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

/**
 * An id from a form, section or question. Before, `/^[\w-]{3,40}$/.test(raw?.id)` passed for a MISSING id, because
 * RegExp.test(undefined) tests the text "undefined". A form made with "Blank form" (no id of its own) was then saved
 * without one: its editor link was /applications/undefined (404) and every such form's Apply button had the same
 * custom_id (COMPONENT_CUSTOM_ID_DUPLICATED on /apply panel).
 */
const goodId = (v) => typeof v === 'string' && /^[\w-]{3,40}$/.test(v) && v !== 'undefined' && v !== 'null';
/** A stable id for something stored without one (the same on every read, until the form is saved with it). */
const stableId = (prefix, seed) => `${prefix}_${crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 8)}`;

/**
 * Cleans and validates a form object coming from the dashboard (or the database). fallbackId: the id for a stored form
 * without one (getForms gives a stable one, so a form read twice keeps the same id; new forms get a random one).
 */
function normalizeForm(raw, { fallbackId = null } = {}) {
  const formId = goodId(raw?.id) ? raw.id : fallbackId || newId('f');
  const form = {
    id: formId,
    name: str(raw?.name, 60) || 'Application',
    description: str(raw?.description, 1000),
    enabled: raw?.enabled !== false,
    cooldownDays: int(raw?.cooldownDays, 7, 0, 365),
    acceptRole: SNOWFLAKE.test(raw?.acceptRole) ? raw.acceptRole : null,
    // the options Dyno's forms have too
    forumChannel: SNOWFLAKE.test(raw?.forumChannel) ? raw.forumChannel : null,
    allowedRoles: roleList(raw?.allowedRoles),
    ignoredRoles: roleList(raw?.ignoredRoles),
    minMemberDays: int(raw?.minMemberDays, 0, 0, 365),
    onlyOnce: Boolean(raw?.onlyOnce),
    anonymous: Boolean(raw?.anonymous),
    addReactions: Boolean(raw?.addReactions),
    mentionRoles: roleList(raw?.mentionRoles),
    submitAddRoles: roleList(raw?.submitAddRoles),
    submitRemoveRoles: roleList(raw?.submitRemoveRoles),
    // Interview opens a ticket of this panel (empty = no ticket, as before) and the time limit from starting to
    // sending, in minutes (0 = none, 5 to 10,080 = a week)
    interviewPanel: /^[\w-]{3,20}$/.test(String(raw?.interviewPanel || '')) ? String(raw.interviewPanel) : null,
    timeLimit: (() => { const n = int(raw?.timeLimit, 0, 0, TIME_LIMIT_MAX); return n && n < TIME_LIMIT_MIN ? TIME_LIMIT_MIN : n; })(),
    titleQuestion: null,
    sections: [],
  };

  const seen = new Set();
  // A missing id gets a stable one (from the form's id and the place), so a stored form read twice keeps it
  const uniqueId = (id, prefix, place) => {
    let out = goodId(id) && !seen.has(id) ? id : goodId(id) ? newId(prefix) : stableId(prefix, `${formId}:${place}`);
    while (seen.has(out)) out = newId(prefix);
    seen.add(out);
    return out;
  };

  let si = 0;
  for (const s of (Array.isArray(raw?.sections) ? raw.sections : []).slice(0, 20)) {
    const sPlace = `s${si++}`;
    const section = {
      id: uniqueId(s?.id, 's', sPlace),
      title: str(s?.title, 100) || 'Section',
      description: str(s?.description, 2000),
      condition: null,
      questions: [],
    };
    if (s?.condition?.question) {
      section.condition = {
        question: String(s.condition.question),
        values: (Array.isArray(s.condition.values) ? s.condition.values : []).map((v) => str(v, 100)).filter(Boolean),
      };
    }
    let qi = 0;
    for (const q of (Array.isArray(s?.questions) ? s.questions : []).slice(0, 50)) {
      const type = TYPES.includes(q?.type) ? q.type : 'long';
      const question = {
        id: uniqueId(q?.id, 'q', `${sPlace}q${qi++}`),
        type,
        text: str(q?.text, 1000) || 'Untitled question',
        help: str(q?.help, 1000),
        required: q?.required !== false,
      };
      if (type === 'choice' || type === 'multi') {
        const labels = new Set();
        question.options = (Array.isArray(q?.options) ? q.options : [])
          .map((o) => (typeof o === 'string' ? { label: o } : o))
          .map((o) => ({ label: str(o?.label, 100), role: SNOWFLAKE.test(o?.role) ? o.role : null }))
          .filter((o) => o.label && !labels.has(o.label) && labels.add(o.label))
          .slice(0, 25);
        if (!question.options.length) question.options = [{ label: 'Option 1', role: null }];
      }
      if (type === 'scale') {
        question.min = int(q?.min, 1, 0, 1);
        question.max = int(q?.max, 5, 2, 10);
        question.minLabel = str(q?.minLabel, 60);
        question.maxLabel = str(q?.maxLabel, 60);
      }
      section.questions.push(question);
    }
    form.sections.push(section);
  }
  if (!form.sections.length) form.sections.push({ id: uniqueId(null, 's', 'empty'), title: 'Questions', description: '', condition: null, questions: [] });

  // Conditions may only point at an earlier choice/multi question
  const earlier = new Map();
  for (const section of form.sections) {
    if (section.condition) {
      const target = earlier.get(section.condition.question);
      if (!target) section.condition = null;
      else {
        section.condition.values = section.condition.values.filter((v) => target.options.some((o) => o.label === v));
        if (!section.condition.values.length) section.condition = null;
      }
    }
    for (const q of section.questions) if (q.type === 'choice' || q.type === 'multi') earlier.set(q.id, q);
  }
  const all = allQuestions(form);
  form.titleQuestion = all.some((q) => q.id === raw?.titleQuestion && q.type === 'choice') ? raw.titleQuestion : null;
  return form;
}

const allQuestions = (form) => form.sections.flatMap((s) => s.questions);
const findQuestion = (form, id) => allQuestions(form).find((q) => q.id === id) || null;
/** The question text for an answer on the website. A question since removed from the form says so, instead of showing its id. */
const questionLabel = (form, qid) => findQuestion(form || { sections: [] }, qid)?.text || 'Removed question';

function sectionVisible(section, answers) {
  if (!section.condition) return true;
  const a = answers[section.condition.question];
  const picked = Array.isArray(a) ? a : a !== undefined ? [a] : [];
  return picked.some((v) => section.condition.values.includes(v));
}

/** Questions the applicant will see, in order, given the answers so far. */
function visibleQuestions(form, answers) {
  return form.sections.filter((s) => sectionVisible(s, answers)).flatMap((s) => s.questions.map((q) => ({ ...q, section: s })));
}

/** The question after `currentId` (or the first one). Null = finished. */
function nextQuestion(form, answers, currentId) {
  const list = visibleQuestions(form, answers);
  if (!currentId) return list[0] || null;
  const idx = list.findIndex((q) => q.id === currentId);
  return idx === -1 ? null : list[idx + 1] || null;
}

/** Answer as readable text. */
function formatAnswer(q, a) {
  if (a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length)) return '*(no answer)*';
  if (q.type === 'agree') return '✅ Agreed';
  if (W.isType(q.type)) return W.discord(q.type, a); // a moment is a Discord timestamp: every reader sees their own time
  if (q.type === 'multi') return a.join(', ');
  if (q.type === 'scale') {
    const ends = [q.minLabel && `${q.min} = ${q.minLabel}`, q.maxLabel && `${q.max} = ${q.maxLabel}`].filter(Boolean).join(', ');
    return `**${a}** / ${q.max}${ends ? ` (${ends})` : ''}`;
  }
  return String(a);
}

/**
 * An answer as plain words, for files and the website (no Discord markup: a timestamp tag means nothing in a file). A
 * date or time is written out with its zone.
 */
function plainAnswer(q, a) {
  if (a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length)) return '(no answer)';
  if (q && W.isType(q.type)) return W.plain(q.type, a);
  return q ? formatAnswer(q, a).replace(/\*\*/g, '') : Array.isArray(a) ? a.join(', ') : String(a);
}
/** Roles to give on accept: the form's role + roles linked to picked options. */
function rolesForAnswers(form, answers) {
  const roles = new Set(form.acceptRole ? [form.acceptRole] : []);
  for (const q of allQuestions(form)) {
    if (!q.options) continue;
    const a = answers[q.id];
    const picked = Array.isArray(a) ? a : a ? [a] : [];
    for (const o of q.options) if (o.role && picked.includes(o.label)) roles.add(o.role);
  }
  return [...roles];
}

/** Converts the simple forms of the previous version ({name, description, role, questions: "a\nb"}). */
function upgradeLegacy(f, index = 0, fallbackId = null) {
  if (Array.isArray(f?.sections)) return normalizeForm(f, { fallbackId });
  // Deterministic ids so panel buttons keep working until the form is saved in the builder
  const questions = String(f?.questions || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean)
    .map((text, n) => ({ id: `q_l${index}_${n}`, type: 'long', text, required: true }));
  return normalizeForm({
    id: `f_legacy${index}`, name: f?.name, description: f?.description, acceptRole: f?.role,
    sections: [{ id: `s_l${index}`, title: f?.name || 'Questions', questions }],
  });
}

/**
 * The server's forms, cleaned. A form stored without an id (made with "Blank form" in older versions) or with the id of
 * a form above it gets a stable id of its own (the same on every read), so its editor opens and its Apply button is
 * unique. applications.js repairForms() saves those ids at start-up.
 */
function getForms(settings) {
  const seen = new Set();
  return (settings.applications.forms || []).map((f, n) => {
    const own = goodId(f?.id) && !seen.has(f.id);
    let form = upgradeLegacy(f, n, own ? null : stableId('f', `${n}:${f?.name || ''}:${seen.size}`));
    if (seen.has(form.id)) form = { ...form, id: stableId('f', `dup:${n}:${form.id}`) }; // a legacy form's id taken by a form above it
    seen.add(form.id);
    return form;
  });
}

/** Do the stored forms miss ids (or share one)? Only forms in the builder's format; old legacy forms keep their way. */
function formsNeedRepair(settings) {
  const raw = settings.applications.forms || [];
  const fixed = getForms(settings);
  const ids = (f) => JSON.stringify([f?.id ?? null, (f?.sections || []).map((s) => [s?.id ?? null, (s?.questions || []).map((q) => q?.id ?? null)])]);
  return raw.some((f, n) => Array.isArray(f?.sections) && ids(f) !== ids(fixed[n]));
}

// ---------- Templates ----------
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const L = (text, required = true, help = '') => ({ type: 'long', text, required, help });
const S = (text, required = true, help = '') => ({ type: 'short', text, required, help });
const C = (text, options, required = true, help = '') => ({ type: 'choice', text, options, required, help });

/** A ready staff application: one question decides which parts the applicant sees (moderator, event staff). */
function staffTemplate() {
  const role = { id: 'q_role', ...C('What are you applying for?', ['Moderator', 'Event staff']) };
  const only = (value) => ({ question: 'q_role', values: [value] });
  return normalizeForm({
    id: newId('f'),
    name: 'Staff application',
    description: 'Apply to join the staff team as a moderator or as event staff.',
    cooldownDays: 14,
    titleQuestion: 'q_role',
    sections: [
      {
        title: 'About you',
        questions: [
          role,
          L('Why do you want to join the team?'),
          { type: 'multi', text: 'On which days are you usually active?', options: DAYS, required: true },
          S('What is your time zone?'),
          { type: 'scale', text: 'How much experience do you have as staff on Discord?', min: 1, max: 5, minLabel: 'None yet', maxLabel: 'A lot', required: true },
        ],
      },
      {
        title: 'Moderator', condition: only('Moderator'),
        description: 'There are no trick questions. Please also explain why you would do it that way.',
        questions: [
          L('Two members argue and it gets personal. What do you do?'),
          L('A friend of yours breaks a rule. What do you do?'),
          L('You muted the wrong person. What do you do?'),
          L('Somebody disagrees with a punishment you gave. How do you answer?'),
          C('Can you join voice channels when something happens there?', ['Yes', 'Sometimes', 'No']),
        ],
      },
      {
        title: 'Event staff', condition: only('Event staff'),
        questions: [
          L('Which events have you hosted or helped with, here or elsewhere?', false),
          L('Describe an event you would like to host here, and its rules.'),
          C('How often could you host something?', ['Weekly', 'Every two weeks', 'Monthly', 'Now and then']),
          { type: 'scale', text: 'How comfortable are you speaking to a group?', min: 1, max: 5, minLabel: 'Not at all', maxLabel: 'Very', required: true },
        ],
      },
      {
        title: 'Last questions',
        questions: [
          { type: 'agree', text: 'I understand that staff channels are private and that I keep what is said there to myself.', required: true },
          L('Is there anything you would like to add or ask?', false),
        ],
      },
    ],
  });
}

function blankTemplate() {
  return normalizeForm({
    name: 'New application',
    sections: [{ title: 'About you', questions: [S('What is your name or nickname?'), L('Why do you want to join?')] }],
  });
}

module.exports = {
  TYPES, TYPE_LABELS, normalizeForm, allQuestions, findQuestion, questionLabel, visibleQuestions, nextQuestion, formatAnswer, plainAnswer,
  rolesForAnswers, getForms, upgradeLegacy, staffTemplate, blankTemplate, newId, goodId, formsNeedRepair,
  TIME_LIMIT_MIN, TIME_LIMIT_MAX,
};
