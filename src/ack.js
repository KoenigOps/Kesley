/**
 * Answering buttons in time.
 *
 * Discord wants an answer to a button press within about 3 seconds. A late answer (or a press on a message whose interaction has
 * expired) is refused with DiscordAPIError 10062 "Unknown interaction". That is expected from time to time, so it is not a bot
 * error: nothing is logged and the member gets no message (there is nothing to answer to any more).
 *
 *   if (!(await ackUpdate(i))) return;        // answer the press first (deferUpdate), then do the slow work
 *   ...
 *   await finishUpdate(i, payload);           // then edit the message the button sits on
 *   await answerPrivate(i, 'This game is over.');  // or a short private answer (a stale press)
 *
 * A stand-in without deferUpdate (older tests) is answered with update / reply as before.
 */
const { MessageFlags, BaseInteraction } = require('discord.js');

/** True for DiscordAPIError 10062 (Unknown interaction). */
const isUnknownInteraction = (err) => Boolean(err) && (err.code === 10062 || err.rawError?.code === 10062);

/** True when this error on a button press is expected and must not be logged or shown (10062 on a button). */
const isExpectedPressError = (interaction, err) => Boolean(interaction?.isButton?.()) && isUnknownInteraction(err);

/** Acknowledges the press. True = answered. False = too late (10062): do nothing more. Any other error is thrown. */
async function ackUpdate(i) {
  if (typeof i.deferUpdate !== 'function') return true;
  try {
    await i.deferUpdate();
    return true;
  } catch (err) {
    if (isUnknownInteraction(err)) return false;
    throw err;
  }
}

/** True for DiscordAPIError 10015 (Unknown Webhook: the interaction's token no longer works). */
const isUnknownWebhook = (err) => Boolean(err) && (err.code === 10015 || err.rawError?.code === 10015);
/**
 * Edits the message the button sits on (after ackUpdate: editReply; otherwise update). Other errors are thrown.
 * When the "got it" reaches Discord late, that edit finds no webhook ("Unknown Webhook", 10015): the player's move is
 * saved while the old cards stay on screen. So when the edit fails with 10015 or 10062, the message itself is edited
 * through its channel, so the player always sees the real state, and one quiet line goes to the log. A private
 * (ephemeral) message can't be edited that way (only its interaction may): its next press shows the real state.
 */
async function finishUpdate(i, payload) {
  try {
    return await (i.deferred ? i.editReply(payload) : i.update(payload));
  } catch (err) {
    if (!isUnknownInteraction(err) && !isUnknownWebhook(err)) throw err;
    return editInChannel(i, payload, isUnknownWebhook(err) ? 10015 : 10062);
  }
}
/** The fallback of finishUpdate(): the button's message edited through its channel. Never throws. */
async function editInChannel(i, payload, code) {
  const one = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const where = `${one(String(i?.customId || 'a button').split(':')[0]).slice(0, 40)} · ${i?.guildId ? `server ${i.guildId}` : 'a DM'}`;
  const say = (what) => { lateLines.push(what); if (lateLines.length > 20) lateLines.shift(); console.warn(`[late press] ${where} · ${code === 10015 ? 'Unknown Webhook (10015)' : 'Unknown interaction (10062)'} · ${what}`); };
  const msg = i?.message;
  if (!msg || typeof msg.edit !== 'function') { say('no message to edit; the next press shows the real state'); return undefined; }
  const flags = msg.flags;
  const ephemeral = Boolean(flags && (typeof flags.has === 'function' ? flags.has(MessageFlags.Ephemeral) : (Number(flags.bitfield ?? flags) & MessageFlags.Ephemeral) === MessageFlags.Ephemeral));
  if (ephemeral) { say('a private message: only its interaction may edit it; the next press shows the real state'); return undefined; }
  const { flags: _f, ephemeral: _e, fetchReply: _r, withResponse: _w, ...rest } = typeof payload === 'string' ? { content: payload } : (payload || {});
  try {
    const out = await msg.edit(rest);
    say('the message was edited through its channel instead');
    return out;
  } catch (err2) {
    say(`the message could not be edited through its channel either (${one(err2?.code || err2?.message).slice(0, 60)}); the next press shows the real state`);
    return undefined;
  }
}
const lateLines = []; // for the tests: the quiet lines written

/** A short private answer (after ackUpdate: a private follow-up; otherwise a private reply). A 10062 is ignored. */
async function answerPrivate(i, content) {
  const payload = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
  try {
    return await (i.deferred || i.replied ? i.followUp(payload) : i.reply(payload));
  } catch (err) {
    if (isUnknownInteraction(err)) return undefined;
    throw err;
  }
}

/**
 * The press guard. index.js puts it on every button, select menu and pop-up (modal) before the handler runs.
 *
 * A handler that answers within ACK_AFTER_MS of the press is not touched at all: the guard's timer is cleared at the
 * first answer and every call goes straight through, so nothing a member sees changes. A handler that is still busy at
 * that moment (a slow Discord answer, a picture service, giving roles…) gets the press acknowledged for it, silently
 * (deferUpdate: no "is thinking…" line, the buttons just wait). After that the handler's own calls are passed on the way
 * Discord wants them once a press is acknowledged:
 *   update(p)      → editReply(p)   (the same message is edited, as update would)
 *   reply(p)       → followUp(p)    (the same new message, private or not, as reply would)
 *   deferUpdate()  → nothing        (already done; never "already acknowledged")
 *   deferReply(o)  → nothing now; its later editReply becomes that follow-up (the first one) and edits it after that
 *   showModal(m)   → nothing        (a pop-up can't open after an acknowledgement; the press would fail)
 * A pop-up that was not opened from a message can't be acknowledged with deferUpdate: it gets a private deferReply, and
 * its first reply edits that (or, for a reply meant for everyone, replaces it).
 */
const ACK_AFTER_MS = 1800;
const isPrivate = (p) => Boolean(p && typeof p === 'object' && (p.ephemeral || [].concat(p.flags ?? []).some((f) => f === 'Ephemeral' || (Number(f) & MessageFlags.Ephemeral) === MessageFlags.Ephemeral)));

function guardPress(i, { after = ACK_AFTER_MS, now = Date.now(), first: ackFirst = false } = {}) {
  if (!i || i._pressGuard || typeof i.deferUpdate !== 'function' || typeof i.reply !== 'function') return null;
  const orig = {};
  for (const fn of ['reply', 'update', 'deferUpdate', 'deferReply', 'editReply', 'followUp', 'showModal', 'deleteReply']) orig[fn] = typeof i[fn] === 'function' ? i[fn].bind(i) : null;
  const state = { answered: false, auto: null, pending: null, lateReply: null, lateId: null, own: null, askedPublic: false, events: [] };
  i._pressGuard = state;
  const asReply = i.isModalSubmit?.() && !i.isFromMessage?.(); // a pop-up opened by a slash command: no message to defer on
  const since = Number(i.createdTimestamp) || now;
  const ackNow = () => {
    if (state.answered || i.deferred || i.replied) return;
    state.auto = asReply ? 'reply' : 'update';
    state.events.push(['auto', Date.now()]);
    state.pending = (asReply ? orig.deferReply({ flags: MessageFlags.Ephemeral }) : orig.deferUpdate()).catch((err) => {
      state.auto = null; // too late (10062) or refused: the handler's own calls go through as they were
      if (isUnknownInteraction(err)) { state.late = true; return; }
      if (ackFirst) { state.failed = err; return; } // index.js reports it (Discord's side: one line)
      throw err;
    }).catch(() => {});
  };
  // With `first` the press is acknowledged right now, before the handler runs (index.js awaits `state.pending`);
  // without it (a handler that opens a pop-up, which Discord only takes as the very first answer) a timer stays as the
  // safety net.
  state.first = Boolean(ackFirst);
  let timer = null;
  if (ackFirst) ackNow();
  else { timer = setTimeout(ackNow, Math.max(0, since + after - now)); timer.unref?.(); }
  const first = () => { state.answered = true; clearTimeout(timer); };
  const wait = async () => { if (state.pending) await state.pending; };

  i.reply = async (p) => {
    first(); await wait();
    if (state.auto === 'update') {
      // Remember this follow-up; a later editReply / deleteReply of the handler means it, not the message the button
      // sits on
      const msg = await orig.followUp(p);
      if (!state.own) state.own = 'reply';
      if (state.own === 'reply' && !state.lateId) state.lateId = msg?.id || null;
      return msg;
    }
    if (state.auto === 'reply') {
      state.auto = 'done';
      if (isPrivate(p)) { const { flags, ephemeral, ...rest } = p; return orig.editReply(rest); }
      await i.deleteReply?.().catch(() => {});
      return orig.followUp(p);
    }
    state.kind = 'reply';
    return orig.reply(p);
  };
  // When the edit of the message a button or menu sits on is refused with 10015 or 10062, that message is edited
  // through its channel. A private message can't be (only its interaction may edit it): one quiet line, the next press
  // shows the real state.
  const onOwnMessage = async (send, p) => {
    try { return await send(); } catch (err) {
      if (!i.message || !(isUnknownInteraction(err) || isUnknownWebhook(err))) throw err;
      return editInChannel(i, p, isUnknownWebhook(err) ? 10015 : 10062);
    }
  };
  i.update = async (p) => {
    first(); await wait();
    if (!state.own) state.own = 'update';
    if (state.auto === 'update') return onOwnMessage(() => orig.editReply(p), p);
    return onOwnMessage(() => orig.update(p), p);
  };
  i.deferUpdate = async (o) => {
    first(); await wait();
    if (state.auto) return undefined;
    state.kind = 'update';
    return orig.deferUpdate(o);
  };
  i.deferReply = async (o) => {
    first(); await wait();
    if (state.auto === 'update') { state.lateReply = { private: isPrivate(o) }; return undefined; }
    if (state.auto === 'reply') { state.askedPublic = !isPrivate(o); return undefined; } // the visibility asked for
    if (state.auto) return undefined;
    state.kind = 'reply';
    return orig.deferReply(o);
  };
  if (orig.editReply) {
    i.editReply = async (p) => {
      first(); await wait();
      if (state.lateReply) { // the handler asked for its own reply after the guard had acknowledged the press
        const payload = typeof p === 'string' ? { content: p } : { ...p };
        if (state.lateId) return orig.editReply({ ...payload, message: state.lateId });
        const msg = await orig.followUp({ ...payload, ...(state.lateReply.private ? { flags: MessageFlags.Ephemeral } : {}) });
        state.lateId = msg?.id || null;
        return msg;
      }
      // After a reply() that became a follow-up, the handler's editReply edits that follow-up
      if (state.auto === 'update' && state.own === 'reply' && state.lateId) {
        const payload = typeof p === 'string' ? { content: p } : { ...p };
        return orig.editReply({ ...payload, message: state.lateId });
      }
      // A pop-up of a slash command whose handler asked for a public reply: the private "thinking" the guard made is
      // replaced by a public message the first time; later edits go to that message
      if (state.auto === 'reply' && state.askedPublic) {
        const payload = typeof p === 'string' ? { content: p } : { ...p };
        if (state.lateId) return orig.editReply({ ...payload, message: state.lateId });
        await orig.deleteReply?.().catch(() => {});
        const msg = await orig.followUp(payload);
        state.lateId = msg?.id || null;
        return msg;
      }
      // An edit of the message the button sits on (after the guard's or the handler's own deferUpdate)
      const own = (state.auto === 'update' || (!state.auto && state.kind === 'update')) && !(p && typeof p === 'object' && p.message);
      return own ? onOwnMessage(() => orig.editReply(p), p) : orig.editReply(p);
    };
  }
  if (orig.deleteReply) {
    // After a reply() that became a follow-up (or a public pop-up reply), deleteReply removes that message, never the
    // one the button sits on
    i.deleteReply = async (m) => {
      await wait();
      if (m === undefined && state.lateId && ((state.auto === 'update' && state.own === 'reply') || state.lateReply || (state.auto === 'reply' && state.askedPublic))) return orig.deleteReply(state.lateId);
      return orig.deleteReply(m);
    };
  }
  if (orig.followUp) i.followUp = async (p) => { first(); await wait(); return orig.followUp(p); };
  if (orig.showModal) {
    i.showModal = async (m) => {
      first(); await wait();
      if (state.auto) {
        // Acknowledged before the handler ran, so the pop-up can no longer open. That is a fault of the bot (the
        // handler belongs in src/firstmodes.js as "self"): said on Bot errors, not left silent.
        if (state.first) { try { require('./errors').reportError('answer first › a pop-up after the first answer', new Error(`A pop-up after the first answer: ${String(i.customId || '').split(':').slice(0, 2).join(':')} must be "self" in src/firstmodes.js (Discord opens a pop-up only as the very first answer)`), i.guild); } catch { /* reporting must never stop the press */ } }
        return undefined;
      }
      return orig.showModal(m);
    };
  }
  return state;
}

/**
 * A slash command that calls Discord before its first answer acknowledges first. Discord wants an answer within 3
 * seconds; one call per role (a lock on a channel with many permission sets), a DM plus a ban, or a poll with ten
 * reactions can take longer, and the late answer was refused ("The application did not respond", 10062).
 *   ...checks, answered with i.reply() as before...
 *   await early(i);                 // acknowledge: "is thinking…" for everyone (early(i, { private: true }): only for them)
 *   ...the Discord work...
 *   return answer(i, payload);      // the answer: edits that line, or replaces it when the answer is private and it is not
 *                                   // (or the other way round)
 * Before early(), or when nothing was acknowledged, answer() is a plain reply. After confirm() the question already is the
 * reply: early() does nothing and answer() goes through confirm's own reply. Typed (k!) commands: early() only shows
 * "typing…", answer() sends the reply. A server with "only the user sees the reply" for the command: everything is private.
 */
async function early(i, { private: priv = false } = {}) {
  if (!i || i.deferred || i.replied || typeof i.deferReply !== 'function') return;
  await i.deferReply(priv ? { flags: MessageFlags.Ephemeral } : {});
}

async function answer(i, p) {
  const payload = typeof p === 'string' ? { content: p } : { ...p };
  if (i.afterConfirm || (!i.deferred && !i.replied)) return i.reply(payload);
  if (i.fromPrefix) return i.editReply(payload);
  const { flags, ephemeral, ...rest } = payload;
  const wantPrivate = isPrivate(payload);
  if (i.privateReplies || wantPrivate === Boolean(i.ephemeral)) return i.editReply(rest);
  // the "is thinking…" line goes first, in both directions. Discord's documentation (Create Followup Message): a
  // follow-up sent directly after a deferred response works as an edit of that response, "the ephemeral flag will be
  // ignored, and the value you provided in the initial defer response will be preserved". So a public answer followed
  // up on a private line would have stayed private (and was then deleted with it).
  await i.deleteReply().catch(() => {});
  return i.followUp(payload); // a public line and a private answer (a problem found during the work), or the other way round
}

/**
 * A slash or right-click command answers first and works after. Always "is thinking…" first; the line is public where
 * the command's normal answer is public, and a private refusal replaces it.
 *
 *   if (!(await firstCommand(i, { private }))) return;   // src/commandrun.js, after the gates, before the command
 *
 * It awaits the deferral (so it has left for Discord before the command reads the database: better-sqlite3 holds the
 * bot's one thread while it waits for the disk), then turns the command's own calls into what Discord wants after a
 * deferral, so no command had to be rewritten:
 *   reply(p)        → the first one edits the "thinking…" line when p has the line's visibility; when it has the other
 *                     one, the line is deleted and p is sent as a message of its own (delete first: see answer()).
 *                     A later reply() is a follow-up.
 *   followUp(p)     → the same while nothing was answered yet (never a raw follow-up on an open "thinking…" line)
 *   deferReply(o)   → nothing; the visibility it asked for is remembered for the editReply() that follows
 *   editReply(p)    → the answer when nothing was answered yet (with the visibility deferReply() asked for), after
 *                     that an edit of the answer, wherever it went
 *   deleteReply()   → deletes the answer, wherever it went;  fetchReply() → fetches it
 *   showModal(m)    → can't work after a deferral: reported as a bug (the command belongs in src/firstmodes.js as
 *                     "self") and the member is told
 * False = the deferral itself came too late (10062): nothing more to do. Any other error is thrown.
 * A command that ends without any answer loses its "thinking…" line after SETTLE_MS (settleFirst()).
 */
const SETTLE_MS = 10000;
const WITHOUT_ON_EDIT = ['flags', 'ephemeral', 'fetchReply', 'withResponse', 'tts', 'poll'];
/** The payload for an edit: no visibility, and only the flags an edit may set (no embeds preview, Components V2). */
function forEdit(p) {
  const payload = typeof p === 'string' ? { content: p } : { ...(p || {}) };
  const bits = [].concat(payload.flags ?? []).reduce((n, f) => n | (f === 'Ephemeral' ? MessageFlags.Ephemeral : f === 'SuppressEmbeds' ? MessageFlags.SuppressEmbeds : f === 'IsComponentsV2' ? MessageFlags.IsComponentsV2 : Number(f) || 0), 0);
  const keep = bits & (MessageFlags.SuppressEmbeds | MessageFlags.IsComponentsV2);
  for (const k of WITHOUT_ON_EDIT) delete payload[k];
  if (keep) payload.flags = keep;
  return payload;
}
/** What reply({ withResponse: true }) gives: the message under resource.message. */
const asResponse = (p, msg) => (p && typeof p === 'object' && p.withResponse ? { interaction: { responseMessageId: msg?.id ?? null }, resource: { type: 4, message: msg } } : msg);

async function firstCommand(i, { private: priv = false } = {}) {
  if (!i || i._first || i.fromPrefix || i.deferred || i.replied || typeof i.deferReply !== 'function') return true;
  // only a real interaction of discord.js (through merged.js's view too): a stand-in an older test passes to the
  // command runner is answered as before, like the stand-ins without deferUpdate above
  if (!(i instanceof BaseInteraction)) return true;
  const st = { private: Boolean(priv) || Boolean(i.privateReplies), resolved: false, own: null, asked: null, gone: false, late: false };
  i._first = st;
  try {
    await i.deferReply(st.private ? { flags: MessageFlags.Ephemeral } : {});
  } catch (err) {
    if (isUnknownInteraction(err)) { st.late = true; return false; }
    throw err;
  }
  const edit = i.editReply.bind(i);
  const follow = i.followUp.bind(i);
  const del = i.deleteReply.bind(i);
  const fetch = typeof i.fetchReply === 'function' ? i.fetchReply.bind(i) : null;
  const withVisibility = (p, wantPrivate) => {
    const payload = typeof p === 'string' ? { content: p } : { ...(p || {}) };
    const others = [].concat(payload.flags ?? []).filter((f) => !(f === 'Ephemeral' || (typeof f === 'number' && f === MessageFlags.Ephemeral)));
    const bits = others.reduce((n, f) => n | (typeof f === 'number' ? f & ~MessageFlags.Ephemeral : f === 'SuppressEmbeds' ? MessageFlags.SuppressEmbeds : f === 'IsComponentsV2' ? MessageFlags.IsComponentsV2 : f === 'SuppressNotifications' ? MessageFlags.SuppressNotifications : Number(f) & ~MessageFlags.Ephemeral || 0), 0);
    delete payload.ephemeral; delete payload.fetchReply; delete payload.withResponse;
    const flags = bits | (wantPrivate ? MessageFlags.Ephemeral : 0);
    if (flags) payload.flags = flags; else delete payload.flags;
    return payload;
  };
  /** The command's answer: an edit of the line, or (the other visibility, or the line is gone) a message of its own. */
  const answerAs = async (p, wantPrivate) => {
    st.resolved = true;
    if (!st.gone && wantPrivate === st.private) return edit(forEdit(p));
    if (!st.gone) { st.gone = true; await del().catch(() => {}); }
    const msg = await follow(withVisibility(p, wantPrivate));
    st.own = msg?.id || null;
    return msg;
  };
  st.del = del;
  i.reply = async (p) => {
    if (st.resolved) return asResponse(p, await follow(p));
    return asResponse(p, await answerAs(p, isPrivate(p) || Boolean(i.privateReplies)));
  };
  i.followUp = async (p) => (st.resolved ? follow(p) : answerAs(p, isPrivate(p) || Boolean(i.privateReplies)));
  i.deferReply = async (o) => {
    if (!st.resolved) st.asked = isPrivate(o) || Boolean(i.privateReplies);
    return o && typeof o === 'object' && (o.fetchReply || o.withResponse) && fetch ? fetch() : undefined;
  };
  i.editReply = async (p) => {
    if (!st.resolved) return answerAs(p, st.asked ?? st.private);
    if (p && typeof p === 'object' && p.message) return edit(p);
    if (st.own) return edit({ ...(typeof p === 'string' ? { content: p } : p), message: st.own });
    return edit(p);
  };
  i.deleteReply = async (m) => {
    if (m !== undefined) return del(m);
    st.resolved = true;
    if (st.own) { const id = st.own; st.own = null; return del(id); }
    if (st.gone) return undefined;
    st.gone = true;
    return del();
  };
  if (fetch) i.fetchReply = async (m) => (m === undefined && st.own ? i.webhook.fetchMessage(st.own) : fetch(m));
  if (typeof i.showModal === 'function') {
    i.showModal = async () => {
      const err = new Error(`A pop-up after the first answer: ${i.commandName ? `/${i.commandName}` : 'this command'} must be "self" in src/firstmodes.js (Discord opens a pop-up only as the very first answer)`);
      try { require('./errors').reportError('answer first › a pop-up after the first answer', err, i.guild); } catch { /* reporting must never stop the answer */ }
      return answerAs({ content: 'That form can’t open right now. Please tell an admin (the error was reported).', flags: MessageFlags.Ephemeral }, true);
    };
  }
  return true;
}
/**
 * After the command ran: a "thinking…" line nothing answered is taken away after SETTLE_MS (a command that answers
 * later than that sends its answer as a message of its own: answerAs() knows the line is gone).
 */
let settleMs = SETTLE_MS; // tests make it shorter; the bot never changes it
function settleFirst(i, ms = settleMs) {
  const st = i?._first;
  if (!st || st.resolved || st.late || st.settling) return null;
  st.settling = true;
  const t = setTimeout(() => {
    if (st.resolved || st.gone) return;
    st.gone = true;
    st.del().catch(() => {});
  }, ms);
  t.unref?.();
  return t;
}

/**
 * Discord itself down or slow at the first answer.
 *
 * When the first answer to an interaction (a command, a button, a menu, a pop-up, an autocomplete) fails because
 * Discord answered 500, 502, 503 (any 5xx) or did not answer before the REST timeout (AbortError), there is no bug to
 * find: index.js logs one line for it instead of a stack trace, a row on the Bot errors page, a post in the error
 * channel and the owner's webhook. Both really happen: "HTTPError: Service Unavailable" and AbortError on reply().
 *
 * Only the first answer counts: watchFirstAnswer() notes the error on the interaction when one of the calls that can be
 * a first answer fails that way while nothing was answered yet. The same error from a later call, or an AbortError from
 * some download inside a command, is still reported in full.
 */
const FIRST_ANSWERS = ['reply', 'deferReply', 'update', 'deferUpdate', 'showModal', 'respond'];
/** Discord's side: a 5xx from the API (discord.js HTTPError) or the request timed out (AbortError). */
const isDiscordDown = (err) => Boolean(err) && ((err.name === 'HTTPError' && Number(err.status) >= 500 && Number(err.status) <= 599) || err.name === 'AbortError');
function watchFirstAnswer(i, { answered, late } = {}) {
  if (!i || i._firstWatch) return;
  i._firstWatch = true;
  for (const fn of FIRST_ANSWERS) {
    if (typeof i[fn] !== 'function') continue;
    const original = i[fn].bind(i);
    i[fn] = async (...args) => {
      const first = !i.replied && !i.deferred && !i.responded && !i._firstSent;
      // How long after the press the first answer leaves the bot (the press's own time stamp is Discord's)
      const age = first ? Date.now() - (Number(i.createdTimestamp) || Date.now()) : 0;
      if (first) i._firstSent = true;
      try {
        const out = await original(...args);
        if (first && answered) { try { answered(age); } catch { /* counting must never stop an answer */ } }
        return out;
      } catch (err) {
        if (first) i._firstSent = false;
        if (first && isDiscordDown(err)) i._firstAnswerDown = err;
        if (first && isUnknownInteraction(err)) { i._firstAnswerLate = err; if (late) { try { late(); } catch { /* the same */ } } }
        throw err;
      }
    };
  }
}
/** True when this error is the first answer of this interaction refused as too late (10062): counted, not reported. */
const firstAnswerLate = (i, err) => Boolean(err) && Boolean(i) && i._firstAnswerLate === err;
/**
 * A handler's name for the health line: "/money balance", "/ticket (autocomplete)", "economy:bj" (the module and the
 * action of a button, menu or pop-up; never its arguments, which can hold IDs), "Report message (right-click)".
 */
function nameOf(i) {
  try {
    if (i.isAutocomplete?.() || i.isChatInputCommand?.()) {
      const group = i.options?.getSubcommandGroup?.(false);
      const sub = i.options?.getSubcommand?.(false);
      return `/${[i.commandName, group, sub].filter(Boolean).join(' ')}${i.isAutocomplete() ? ' (autocomplete)' : ''}`;
    }
    if (i.isContextMenuCommand?.()) return `${i.commandName} (right-click)`;
    const [mod, action] = String(i.customId || '').split(':');
    return `${mod || '?'}:${action || '?'}${i.isModalSubmit?.() ? ' (pop-up)' : ''}`;
  } catch { return 'unknown'; }
}
/** True when this error is the first answer of this interaction failing on Discord's side. */
const firstAnswerDown = (i, err) => Boolean(err) && Boolean(i) && i._firstAnswerDown === err;
/** The one line for the log: what was run or pressed, the server, the error in short. */
function downLine(where, i, err) {
  const one = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const server = i?.guild ? `${one(i.guild.name).slice(0, 60)} (${i.guild.id})` : i?.guildId ? `server ${i.guildId}` : 'a DM';
  const what = err?.name === 'HTTPError' ? `HTTP ${err.status} ${one(err.message).slice(0, 80)}` : `${one(err?.name)}: ${one(err?.message).slice(0, 80)} (no answer from Discord in time)`;
  return `[discord unavailable] ${one(where)} · ${server} · ${what} · the first answer was not sent; Discord's side, not reported as a bot error`;
}
/** What the member reads if a second try still reaches them. */
const DOWN_TEXT = 'Discord didn’t answer just now, so that didn’t go through. Please try again in a moment.';

module.exports = { isUnknownInteraction, isUnknownWebhook, isExpectedPressError, ackUpdate, finishUpdate, editInChannel, _lateLines: lateLines, answerPrivate, guardPress, ACK_AFTER_MS, early, answer, firstCommand, settleFirst, forEdit, SETTLE_MS, firstAnswerLate, nameOf, _setSettle: (ms) => { settleMs = ms; }, watchFirstAnswer, firstAnswerDown, isDiscordDown, downLine, DOWN_TEXT, FIRST_ANSWERS };
