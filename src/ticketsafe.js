/**
 * A member's own words (form answers, the topic) used inside the bot's ticket texts. Mentions become plain names, so an
 * answer never pings anyone, whatever a message's allowed mentions are; an answer with a word the bot never repeats, a
 * word Auto Moderation blocks or a blocked link shows as "(hidden)". Staff still read the real answers in the ticket's
 * 📝 Answers embed and on the website.
 */
'use strict';

const HIDDEN = '(hidden)';

/** "<@123>" → "@Ana", "<@&5>" → "@Helpers", "<#6>" → "#rules", "@everyone" → "@​everyone". */
function plainMentions(guild, text) {
  return String(text)
    .replace(/<@!?(\d{15,25})>/g, (m, id) => `@${guild?.members?.cache?.get(id)?.displayName || guild?.client?.users?.cache?.get(id)?.username || 'someone'}`)
    .replace(/<@&(\d{15,25})>/g, (m, id) => `@${guild?.roles?.cache?.get(id)?.name || 'a role'}`)
    .replace(/<#(\d{15,25})>/g, (m, id) => `#${guild?.channels?.cache?.get(id)?.name || 'a channel'}`)
    .replace(/@(everyone|here)/g, '@​$1');
}

/** One answer or topic, safe to put into a bot text. Empty stays empty. */
function safeText(guild, text) {
  if (text === undefined || text === null) return text;
  const s = String(text);
  if (!s.trim()) return s;
  let problem = null;
  try {
    problem = guild?.id ? require('./modules/automod').textProblem(guild.id, null, s) : (require('./slurs').hasSlur(s) ? 'never' : null);
  } catch {
    problem = require('./slurs').hasSlur(s, guild?.id || null) ? 'never' : null; // the check can't be read: never weaker than the built-in list
  }
  return problem ? HIDDEN : plainMentions(guild, s);
}

const safeList = (guild, list) => (list || []).map((a) => safeText(guild, a ?? ''));

/**
 * A ticket's form answers in question order. Answers carry their question's place (`n`); older ones are matched to the
 * panel's questions by their text, else taken in order.
 */
function answersOf(t, panel) {
  const tp = require('./ticketpanels');
  let list = [];
  try { list = t?.answers ? JSON.parse(t.answers) : []; } catch { list = []; }
  if (!Array.isArray(list) || !list.length) return [];
  const qs = panel?.questions || [];
  const out = new Array(Math.max(qs.length, tp.MAX_QUESTIONS)).fill('');
  list.forEach((x, k) => {
    const byLabel = qs.findIndex((q) => q.label === x?.q);
    const at = Number.isInteger(x?.n) ? x.n : byLabel >= 0 ? byLabel : k;
    if (at >= 0 && at < out.length && !out[at]) out[at] = String(x?.a ?? '');
  });
  return out;
}

/**
 * What a text about an existing ticket can use: the {ticket.*} placeholders, {answer1}–{answer5} (whole, up to 1,000
 * characters) and {ticket.topic}, the member's words made safe first. `extra` wins (staff, time, …).
 */
function ticketVars(guild, t, panel, extra = {}) {
  if (!t || !guild) return extra;
  const tp = require('./ticketpanels');
  const digits = tp.digitsOf(require('./db').getSettings(guild.id).tickets || {});
  const user = guild.client?.users?.cache?.get(t.user_id);
  return {
    userMention: `<@${t.user_id}>`, username: t.user_tag || user?.username || '', userId: t.user_id,
    displayName: guild.members?.cache?.get(t.user_id)?.displayName || user?.globalName || t.user_tag || '',
    number: t.number != null ? tp.padNumber(t.number, digits) : '', panel: panel?.name || t.type || '', server: guild.name,
    channelName: guild.channels?.cache?.get(t.channel_id)?.name || '', date: t.created_at ? tp.dateFor(panel, new Date(t.created_at)) : '',
    answers: safeList(guild, answersOf(t, panel)), topic: safeText(guild, t.topic || ''),
    ...extra,
  };
}

module.exports = { safeText, safeList, plainMentions, answersOf, ticketVars, HIDDEN };
