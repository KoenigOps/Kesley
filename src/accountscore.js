/**
 * Account score: how suspicious a member looks when they join, from 0 (fine) to 100 (very likely an alt, spam bot or
 * scammer). Our own rules; ideas taken from how anti-raid bots generally work, no code copied. Only uses what Discord
 * already gives every bot; nothing is sent anywhere.
 *
 * score(member, ctx) → { score, level: 'low'|'medium'|'high', reasons: [{ points, text }] } staffCopy(names, staff,
 * selfId) is also used on its own when a member changes their name after joining (autoban.js).
 */
const { PermissionFlagsBits, UserFlags } = require('discord.js');
const { db } = require('./db');
const { plainLetters } = require('./textfx');

const DAY = 86400e3;
const SCAM_WORDS = ['nitro', 'gift', 'free', 'airdrop', 'giveaway', 'support', 'official', 'admin', 'moderator', 'steam', 'crypto', 'reward', 'claim'];

/** Lower-case letters and digits only, with fancy letters made plain (𝓜𝓸𝓭 → mod). */
function norm(name) {
  return plainLetters(String(name || '')).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '')
    .replace(/0/g, 'o').replace(/1/g, 'l').replace(/3/g, 'e').replace(/5/g, 's').replace(/\$/g, 's');
}

/** Edit distance, stopped early above 2 (only "almost the same" matters). */
function close(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || a.length < 4) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let x = 1; x <= a.length; x++) {
    const cur = [x];
    for (let y = 1; y <= b.length; y++) cur[y] = Math.min(prev[y] + 1, cur[y - 1] + 1, prev[y - 1] + (a[x - 1] === b[y - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] <= 1;
}

/** A name that looks generated: long digit tail, or almost no vowels. */
function looksRandom(username) {
  const u = String(username || '').toLowerCase();
  if (/\d{4,}$/.test(u)) return true;
  const letters = u.replace(/[^a-z]/g, '');
  return letters.length >= 8 && (letters.match(/[aeiouy]/g) || []).length / letters.length < 0.2;
}

/**
 * Does this name copy a staff name? Almost the same (one letter off), or it starts with the staff name ("Max |
 * Support", "Max (Staff)"). Staff names shorter than 4 letters are never compared (see staffNames).
 */
const copies = (name, staffName) => close(name, staffName) || (staffName.length >= 4 && name.startsWith(staffName));
/** The staff member one of these names copies, or undefined. names: raw names; selfId: the member's own id (never a copy of themselves). */
function staffCopy(names, staff, selfId) {
  const mine = names.filter(Boolean).map(norm);
  return staff.find((st) => st.id !== selfId && mine.some((n) => copies(n, st.name)));
}

/** Staff whose names someone could copy: members who can manage messages or the server. */
function staffNames(guild) {
  const out = [];
  for (const m of guild.members?.cache?.values?.() || []) {
    if (m.user?.bot) continue;
    const p = m.permissions;
    if (!(m.id === guild.ownerId || p?.has?.(PermissionFlagsBits.ManageMessages) || p?.has?.(PermissionFlagsBits.ManageGuild))) continue;
    for (const n of [m.user.username, m.user.globalName, m.nickname]) if (n && norm(n).length >= 4) out.push({ id: m.id, name: norm(n), shown: n });
  }
  return out;
}

function pastCases(guildId, userId) {
  try {
    return db.prepare("SELECT action FROM mod_cases WHERE guild_id = ? AND user_id = ? AND action IN ('ban','tempban','kick','softban','autoban','honeypot')").all(guildId, userId).length;
  } catch {
    return 0;
  }
}

function score(member, ctx = {}) {
  const user = member.user;
  const now = ctx.now || Date.now();
  const reasons = [];
  const add = (points, text) => reasons.push({ points, text });

  const age = now - user.createdTimestamp;
  if (age < DAY) add(35, 'Account is less than a day old');
  else if (age < 7 * DAY) add(25, 'Account is less than a week old');
  else if (age < 30 * DAY) add(12, 'Account is less than a month old');
  else if (age < 90 * DAY) add(5, 'Account is less than 3 months old');

  const joined = member.joinedTimestamp || now;
  if (joined - user.createdTimestamp < 15 * 60e3) add(15, 'Joined within 15 minutes of creating the account');
  if (!user.avatar) add(15, 'No profile picture');

  const flags = user.flags?.bitfield ?? 0;
  const has = (f) => (BigInt(flags) & BigInt(f)) !== 0n;
  if (has(UserFlags.Spammer)) add(40, 'Discord marked this account as a likely spammer');
  if (UserFlags.Quarantined && has(UserFlags.Quarantined)) add(40, 'Discord has limited this account');

  if (looksRandom(user.username)) add(8, 'Username looks generated');
  const names = [user.username, user.globalName, member.nickname].filter(Boolean);
  const words = SCAM_WORDS.filter((w) => names.some((n) => norm(n).includes(w)));
  if (words.length) add(10, `Name contains “${words.slice(0, 3).join('”, “')}”`);

  const staff = ctx.staff || staffNames(member.guild);
  const copy = staffCopy(names, staff, member.id);
  if (copy) add(25, `Name looks like staff member “${copy.shown}”`);

  const cases = ctx.pastCases ?? pastCases(member.guild.id, member.id);
  if (cases) add(15, `Was banned, kicked or caught here before (${cases}×)`);
  if (ctx.duringRaid) add(15, 'Joined during a raid');

  // Things that make an account look more real
  if (String(user.avatar || '').startsWith('a_') || user.banner) add(-10, 'Has Nitro (animated avatar or banner)');
  const good = [UserFlags.HypeSquadOnlineHouse1, UserFlags.HypeSquadOnlineHouse2, UserFlags.HypeSquadOnlineHouse3, UserFlags.ActiveDeveloper,
    UserFlags.PremiumEarlySupporter, UserFlags.VerifiedDeveloper, UserFlags.BugHunterLevel1, UserFlags.BugHunterLevel2, UserFlags.Partner, UserFlags.Staff]
    .filter((f) => f && has(f));
  if (good.length) add(-10, 'Has Discord badges');
  if (age > 2 * 365 * DAY) add(-10, 'Account is older than 2 years');

  const total = Math.max(0, Math.min(100, reasons.reduce((n, r) => n + r.points, 0)));
  return { score: total, level: total >= 60 ? 'high' : total >= 30 ? 'medium' : 'low', reasons };
}

const LEVEL_ICON = { low: '🟢', medium: '🟠', high: '🔴' };

/** "🔴 72/100 (high)" plus reason lines, for embeds. */
function describe(r, max = 8) {
  const lines = r.reasons.slice().sort((a, b) => b.points - a.points).slice(0, max)
    .map((x) => `${x.points > 0 ? `+${x.points}` : x.points} · ${x.text}`);
  return { title: `${LEVEL_ICON[r.level]} ${r.score}/100 (${r.level})`, lines };
}

module.exports = { score, describe, norm, close, copies, staffCopy, looksRandom, staffNames, LEVEL_ICON };
