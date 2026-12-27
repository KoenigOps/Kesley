/**
 * Shared autocomplete. Options with these names get suggestions in every module:
 *   duration / in / length / time  -> lengths of time ("2h · 2 hours"), with a preview of what was typed
 *   when                           -> a date and time, shown in the member's own time zone
 *   reason (moderation commands)   -> the saved reasons from the dashboard (Moderation → Saved reasons)
 *
 * The member can always ignore the suggestions and send what they typed.
 */
const { getSettings, db } = require('./db');
const { parseDuration, formatDuration } = require('./util');
const { parseWhen, formatIn, isValidTimezone } = require('./timeparse');

const DURATION_OPTIONS = new Set(['duration', 'in', 'length', 'time']);
const PRESETS = ['10m', '30m', '1h', '2h', '6h', '12h', '1d', '3d', '7d', '14d', '28d'];

// Per command: the longest time allowed and extra suggestions
const LIMITS = {
  timeout: { max: 28 * 86400e3, extra: ['0'] },
  mute: { max: 28 * 86400e3 },
  poll: { max: 30 * 86400e3 },
  giveaway: { max: 60 * 86400e3 },
  slowmode: { max: 6 * 3600e3, presets: ['off', '5s', '10s', '30s', '1m', '5m', '15m', '1h'] },
  lockdown: { max: 7 * 86400e3, presets: ['15m', '30m', '1h', '2h', '6h', '12h', '1d'] },
  uwulock: { max: 7 * 86400e3, presets: ['10m', '30m', '1h', '3h', '12h', '1d', '3d', '1w'] },
  forcenick: { max: 7 * 86400e3, presets: ['10m', '30m', '1h', '3h', '12h', '1d', '3d', '1w'] },
  prank: { max: 86400e3, presets: ['5m', '10m', '15m', '30m', '1h', '2h'] },
  perk: { max: 7 * 86400e3, presets: ['5m', '10m', '15m', '30m', '1h', '2h'] },
  event: { max: 7 * 86400e3, presets: ['30m', '1h', '1h30m', '2h', '3h', '4h'] },
};

const clip = (s, n = 100) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

function durationChoices(commandName, typed) {
  const lim = LIMITS[commandName] || {};
  const q = String(typed || '').trim();
  const out = [];
  if (q) {
    if (/^(0|off|none)$/i.test(q) && (lim.extra?.includes('0') || commandName === 'slowmode')) {
      out.push({ name: commandName === 'timeout' ? '0 · remove the timeout' : 'off · switch it off', value: q });
    } else {
      const ms = parseDuration(q);
      if (ms && (!lim.max || ms <= lim.max)) out.push({ name: clip(`${q} · ${formatDuration(ms)}`), value: clip(q) });
      else if (ms) out.push({ name: clip(`${q} · too long (max ${formatDuration(lim.max)})`), value: clip(q) });
      else if (/^(\d+(\.\d+)?\s*[a-z]+\s*)*\d+(\.\d+)?$/i.test(q)) {
        // Ends with a number without a unit ("2", "1d12"): offer it with each unit
        const last = (q.match(/([a-z]+)\s*\d+(\.\d+)?$/i) || [])[1];
        const smaller = { w: ['d', 'h'], d: ['h', 'm'], h: ['m'], m: ['s'] }[last ? last[0].toLowerCase() : ''];
        for (const u of last ? smaller || [] : ['m', 'h', 'd']) {
          const v = `${q}${u}`;
          const n = parseDuration(v);
          if (n && (!lim.max || n <= lim.max)) out.push({ name: `${v} · ${formatDuration(n)}`, value: v });
        }
      } else {
        out.push({ name: clip(`“${q}” isn’t a time yet. Try 10m, 2h, 1d12h`), value: clip(q) });
      }
    }
  }
  const presets = (lim.presets || PRESETS).filter((p) => !lim.max || !parseDuration(p) || parseDuration(p) <= lim.max);
  for (const p of presets) {
    if (out.length >= 25) break;
    if (q && !p.startsWith(q.toLowerCase()) && out.length) continue;
    if (out.some((o) => o.value === p)) continue;
    const ms = parseDuration(p);
    out.push({ name: ms ? `${p} · ${formatDuration(ms)}` : `${p} · switch it off`, value: p });
  }
  return out.slice(0, 25);
}

/** The zone used for "when" options: the member's saved zone, else the server default, else UTC. */
function zoneFor(guildId, userId) {
  let tz = null;
  try {
    tz = db.prepare('SELECT tz FROM user_timezones WHERE user_id = ?').get(userId)?.tz || null;
  } catch { /* table made by the timezones module */ }
  tz = tz || getSettings(guildId).timezones?.defaultTimezone || 'UTC';
  return isValidTimezone(tz) ? tz : 'UTC';
}

function whenChoices(guildId, userId, typed, zoneInput) {
  const tz = (zoneInput && isValidTimezone(zoneInput) && zoneInput) || zoneFor(guildId, userId);
  const q = String(typed || '').trim();
  const examples = ['in 2h', 'today 20:00', 'tomorrow 19:30', 'friday 20:00'];
  const out = [];
  if (q) {
    const at = parseWhen(q, tz);
    if (at) out.push({ name: clip(`${q} → ${formatIn(at, tz)} (${tz})`), value: clip(q) });
    else out.push({ name: clip(`“${q}”: not a time yet. Try “friday 20:00” or “in 2h”`), value: clip(q) });
  }
  for (const ex of examples) {
    if (out.length >= 25) break;
    if (q && (!ex.startsWith(q.toLowerCase()) || ex === q.toLowerCase())) continue;
    const at = parseWhen(ex, tz);
    if (at) out.push({ name: clip(`${ex} → ${formatIn(at, tz)}`), value: ex });
  }
  return out.slice(0, 25);
}

// ---------- the time picker's suggestion and previews ("Fri 5 Dec 20:00 (your time)") ----------
/** "📅 Pick a time…" first when nothing is typed; after the typed text's own preview when something is (Discord picks the
 * first suggestion on Enter, so a typed time must stay first). */
const withPick = (out, q) => (q ? [out[0], require('./timepicker').PICK_CHOICE, ...out.slice(1)].filter(Boolean) : [require('./timepicker').PICK_CHOICE, ...out]).slice(0, 25);

/** /event create when: read in the zone /event create uses (the creator's own unless the server switched that off). */
function eventWhenChoices(guildId, userId, typed) {
  const TP = require('./timepicker');
  const z = TP.zoneFor(guildId, userId, { useOwn: getSettings(guildId).events?.useCreatorZone !== false });
  const q = String(typed || '').trim();
  const out = [];
  if (q && !TP.wantsPicker(q)) {
    const at = parseWhen(q, z.tz);
    out.push(at ? { name: clip(`${TP.previewText(at, z)} · “${q}”`), value: clip(q) } : { name: clip(`“${q}”: not a time yet. Try fri 20:00, 5 dec 20:00, tomorrow 9pm`), value: clip(q) });
  }
  for (const ex of ['today 20:00', 'tomorrow 19:30', 'friday 20:00', 'in 2h']) {
    if (out.length >= 24) break;
    if (q && (!ex.startsWith(q.toLowerCase()) || ex === q.toLowerCase())) continue;
    const at = parseWhen(ex, z.tz);
    if (at) out.push({ name: clip(`${ex} → ${TP.previewText(at, z)}`), value: ex });
  }
  return withPick(out, q && !TP.wantsPicker(q) ? q : '');
}

/** /remind in: a length (10m, 2h) as before, or an exact time ("fri 20:00"), and the picker. */
function remindChoices(guildId, userId, typed) {
  const TP = require('./timepicker');
  const q = String(typed || '').trim();
  if (!q || TP.wantsPicker(q)) return withPick(durationChoices('remind', ''), '');
  if (parseDuration(q)) return withPick(durationChoices('remind', q), q);
  const z = TP.zoneFor(guildId, userId);
  const at = parseWhen(q, z.tz);
  if (at) return withPick([{ name: clip(`${TP.previewText(at, z)} · “${q}”`), value: clip(q, 30) }], q);
  const out = durationChoices('remind', q);
  if (out[0] && /isn’t a time yet/.test(out[0].name)) out[0] = { name: clip(`“${q}” isn’t a time yet. Try 10m, 2h, 1d or fri 20:00`), value: clip(q, 30) };
  return withPick(out, q);
}

/** /event notify when: relative to the start ("2h" = 2 hours before), so the preview says that (it showed an absolute
 * time before, which a notification never is). */
function notifyWhenChoices(typed) {
  const N = require('./eventnotify');
  const q = String(typed || '').trim();
  const out = [];
  if (q) {
    const min = N.readWhen(q);
    out.push(typeof min === 'number' ? { name: clip(`${q} → ${N.whenText(min)}`), value: clip(q, 30) } : { name: clip(`“${q}”: try 2h, 1d, at start or 30m after`), value: clip(q, 30) });
  }
  for (const ex of ['15m', '1h', '2h', '1d', 'at start', '30m after']) {
    if (q && (!ex.startsWith(q.toLowerCase()) || ex === q.toLowerCase())) continue;
    out.push({ name: `${ex} → ${N.whenText(N.readWhen(ex))}`, value: ex });
  }
  return out.slice(0, 25);
}

/** Saved moderation reasons (one per line on the dashboard). */
function savedReasons(guildId) {
  const list = getSettings(guildId).moderation?.reasons;
  return (Array.isArray(list) ? list : String(list || '').split('\n')).map((r) => String(r).trim()).filter(Boolean).slice(0, 50);
}

function reasonChoices(guildId, typed) {
  const q = String(typed || '').trim();
  const out = [];
  if (q) out.push({ name: clip(q), value: clip(q) });
  const lower = q.toLowerCase();
  for (const r of savedReasons(guildId)) {
    if (out.length >= 25) break;
    if (lower && !r.toLowerCase().includes(lower)) continue;
    if (r.toLowerCase() === lower) continue;
    out.push({ name: clip(r), value: clip(r) });
  }
  return out;
}

/**
 * Handles the shared options. Returns true when it answered.
 * @param {string} moduleName the module the command belongs to
 */
async function handleShared(interaction, moduleName) {
  const focused = interaction.options.getFocused(true);
  if (focused.type !== 3) return false; // strings only
  let choices = null;
  const sub = (() => { try { return interaction.options.getSubcommand(false); } catch { return null; } })();
  // The picker's suggestion and previews in the zone the command reads times in
  if (interaction.commandName === 'remind' && focused.name === 'in') choices = remindChoices(interaction.guildId, interaction.user.id, focused.value);
  else if (interaction.commandName === 'event' && sub === 'create' && focused.name === 'when') choices = eventWhenChoices(interaction.guildId, interaction.user.id, focused.value);
  else if (interaction.commandName === 'event' && sub === 'notify' && focused.name === 'when') choices = notifyWhenChoices(focused.value);
  else if (DURATION_OPTIONS.has(focused.name)) choices = durationChoices(interaction.commandName, focused.value);
  else if (focused.name === 'when') choices = whenChoices(interaction.guildId, interaction.user.id, focused.value, interaction.options.getString('zone'));
  else if (focused.name === 'reason' && moduleName === 'moderation') choices = reasonChoices(interaction.guildId, focused.value);
  if (!choices) return false;
  await interaction.respond(choices).catch(() => {});
  return true;
}

/** Marks the shared options of a command as "autocomplete", so modules don't have to. */
function markShared(data, moduleName) {
  const walk = (opts) => {
    for (const o of opts || []) {
      if (o.options) walk(o.options);
      const isString = o.type === 3 || o.constructor?.name === 'SlashCommandStringOption';
      if (!isString || o.choices?.length || typeof o.setAutocomplete !== 'function') continue;
      if (DURATION_OPTIONS.has(o.name) || o.name === 'when' || (o.name === 'reason' && moduleName === 'moderation')) o.setAutocomplete(true);
    }
  };
  walk(data.options);
}

module.exports = {
  handleShared, markShared, durationChoices, whenChoices, reasonChoices, savedReasons, zoneFor, LIMITS,
  eventWhenChoices, remindChoices, notifyWhenChoices,
};
