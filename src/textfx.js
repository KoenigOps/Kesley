/**
 * Text voices: used by /text, the locks (/uwulock) and UwU-only channels.
 *
 * Every voice takes (text, intensity 1–10, rng). Intensity 1 is a light touch, 10 is everything at once. Mentions,
 * emoji, links and timestamps are never changed, so pings and links keep working. Code (`like this` and ``` blocks) IS
 * voiced, but its backticks stay, so it still looks like code. Nothing here pokes fun at a real nationality or group:
 * only internet styles and characters.
 */

// Code (inline and blocks) is now voiced too: people hid text in `backticks` to dodge locks. Only things that would
// break when changed stay protected: mentions, emoji, links, timestamps, commands.
const PROTECT = /(```[\s\S]*?```|`[^`\n]*`|<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>|<\/[\w -]+:\d+>|\]\(<?https?:\/\/[^)\s]*>?\)|https?:\/\/\S+|@everyone|@here)/g;
const MAX = 2000;
const HAS_PROTECTED = new RegExp(PROTECT.source);

// ---- links that can't be real websites are voiced like text (people hid messages in fake links) ----
const LABEL = /^(?:xn--)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;
/** The address of a bare link, without wrapping <> and trailing punctuation Discord doesn't count. */
const bareUrl = (part) => part.replace(/^</, '').replace(/[>.,!?;:'")\]]+$/, '');
/** True when a link could be a real website: a valid host name with a proper ending, or an IP address. */
function realLink(part) {
  let u;
  try { u = new URL(bareUrl(part)); } catch { return false; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const host = u.hostname.replace(/\.$/, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return true;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && TLD.test(labels[labels.length - 1]);
}
/** A bare link (not the hidden address of a masked link) that can't be a real website. */
const fakeLink = (part) => /^<?https?:\/\//i.test(part) && !realLink(part);
/**
 * Sentences hidden inside real links ("site.com/my_secret_message_here", "?q=hidden+words+here").
 * The link itself must stay intact (embeds), so the words are returned to be voiced on a line of their own.
 * Only parts with 3+ words joined by - _ + . ~ or spaces count, so ids and normal links are left alone.
 */
function hiddenWords(text) {
  const found = [];
  for (const m of String(text ?? '').matchAll(/(?<!\]\()<?https?:\/\/\S+/gi)) {
    if (!realLink(m[0])) continue;
    let u;
    try { u = new URL(bareUrl(m[0])); } catch { continue; }
    const pieces = [...u.hostname.split('.'), ...u.pathname.split('/'), ...[...u.searchParams.values()], u.hash.slice(1)];
    for (const raw of pieces) {
      let piece = raw;
      try { piece = decodeURIComponent(raw); } catch { /* keep as is */ }
      const words = piece.split(/[-_+.~\s]+/).filter(Boolean);
      if (words.filter((w) => /^[a-z']{2,}$/i.test(w)).length >= 3) found.push(words.join(' '));
    }
  }
  return found.join(' ').slice(0, 300);
}

/** Splits a code piece into [open, inner, close] so only the inside is voiced. */
function codeParts(part) {
  let m = part.match(/^(```[\w+#.-]*\n?)([\s\S]*?)(```)$/);
  if (m) {
    // "```js\ncode```": keep the language tag; "```text```" (no newline) is all text
    if (!/\n/.test(m[1]) && m[1].length > 3) return ['```', m[1].slice(3) + m[2], '```'];
    return [m[1], m[2], m[3]];
  }
  m = part.match(/^(`)([^`\n]*)(`)$/);
  return m ? [m[1], m[2], m[3]] : null;
}

/** Runs fn on the plain-text parts (and the inside of code) only. */
const ctx = { first: true, last: true }; // which piece of the message is being changed (set by apply)
function onText(text, fn) {
  const parts = String(text ?? '').split(PROTECT);
  const isCode = (n) => n % 2 === 1 && !!codeParts(parts[n]);
  const isFake = (n) => n % 2 === 1 && fakeLink(parts[n]);
  const live = (n) => (n % 2 === 0 ? !!parts[n].trim() : isFake(n) || (isCode(n) && !!codeParts(parts[n])[1].trim()));
  const textIdx = parts.map((p, n) => (live(n) ? n : -1)).filter((n) => n >= 0);
  return parts.map((part, n) => {
    if (!live(n)) return part;
    ctx.first = n === textIdx[0];
    ctx.last = n === textIdx[textIdx.length - 1];
    let out;
    if (n % 2 && isFake(n)) out = fn(part);
    else if (n % 2) {
      const [open, inner, close] = codeParts(part);
      let v = fn(inner);
      // a voice must not break the code formatting: no backticks, and inline code stays on one line
      v = v.replace(/`/g, "'");
      if (open === '`') v = v.replace(/\s*\n\s*/g, ' ');
      out = open + v + close;
    } else out = fn(part);
    ctx.first = true; ctx.last = true;
    return out;
  }).join('');
}
const chance = (rng, p) => rng() < p;
const pickR = (rng, arr) => arr[Math.floor(rng() * arr.length)];
/** 1–10 → 0.1–1 */
const level = (k) => Math.min(10, Math.max(1, Math.round(Number(k) || 5))) / 10;
/** Replace whole words (case kept for the first letter). */
function swapWords(s, map, p, rng) {
  return s.replace(/\b[\w']+\b/g, (w) => {
    const to = map[w.toLowerCase()];
    if (to === undefined || !chance(rng, p)) return w;
    const v = Array.isArray(to) ? pickR(rng, to) : to;
    return w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase() ? v.charAt(0).toUpperCase() + v.slice(1) : v;
  });
}
/** Add something after sentences / at the end. */
function sprinkle(s, p, rng, items, { end = true } = {}) {
  let out = s.replace(/([.!?])(\s+)/g, (m, punct, sp) => (chance(rng, p * 0.6) ? `${punct} ${pickR(rng, items)}${sp}` : m));
  if (end && ctx.last && out.trim() && chance(rng, p)) {
    const tail = out.match(/\s*$/)[0];
    out = `${out.replace(/\s+$/, '')} ${pickR(rng, items)}${tail}`;
  }
  return out;
}

// ---------------- voices ----------------
const UWU_FACES = ['uwu', 'owo', '>w<', '^w^', 'UwU', '(◕ᴗ◕✿)', ':3', 'x3', '(・`ω´・)', 'rawr'];
function uwu(t, k, rng) {
  const p = level(k);
  let s = t.replace(/[rl]/g, (c) => (chance(rng, 0.3 + p * 0.7) ? 'w' : c)).replace(/[RL]/g, (c) => (chance(rng, 0.3 + p * 0.7) ? 'W' : c));
  if (p >= 0.3) s = s.replace(/n([aeiou])/g, (m, v) => (chance(rng, p) ? `ny${v}` : m));
  if (p >= 0.6) s = s.replace(/\bth/gi, (m) => (chance(rng, p - 0.3) ? (m[0] === 'T' ? 'D' : 'd') : m));
  s = s.replace(/\b([a-zA-Z])(\w*)/g, (m, a, b) => (b && chance(rng, p * 0.15) ? `${a}-${a}${b}` : m)); // stutter
  if (p >= 0.8) s = s.replace(/!+/g, () => pickR(rng, ['!!1', '! >w<', '!~']));
  return sprinkle(s, p * 0.8, rng, UWU_FACES);
}
function cat(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { now: 'meow', no: 'nyo', what: 'whaaat', hello: 'mrrrow', hi: 'mrrp', perfect: 'purrfect', pause: 'paws', fur: 'fur', friend: 'furriend', amazing: 'clawsome' }, p, rng);
  s = s.replace(/na/gi, (m) => (chance(rng, p * 0.6) ? (m[0] === 'N' ? 'Nya' : 'nya') : m));
  s = s.replace(/([.!?])/g, (m) => (chance(rng, p * 0.5) ? `~${m}` : m));
  return sprinkle(s, p, rng, ['nya~', 'meow', '*purrs*', 'mrrp', '=^.^=', '*knocks something off the table*', '*stretches*']);
}
function lolcat(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    the: 'teh', have: 'has', i: 'i', cat: 'kitteh', cats: 'kittehs', cheeseburger: 'cheezburger', please: 'plz', love: 'luv', you: 'u', your: 'ur', is: 'iz', am: 'iz', are: 'iz', my: 'mah', this: 'dis', that: 'dat', with: 'wif', what: 'wut', oh: 'oh hai', hello: 'oh hai', hi: 'oh hai', cool: 'kewl', yes: 'yus', and: 'an',
  }, 0.4 + p * 0.6, rng);
  s = s.replace(/\bi can\b/gi, (m) => (chance(rng, p) ? 'I can has' : m));
  if (p >= 0.6) s = s.toUpperCase();
  return sprinkle(s, p * 0.7, rng, ['KTHXBAI', 'IM IN UR CHAT', 'O RLY?', 'NOM NOM', 'DO WANT']);
}
function pirate(t, k, rng) {
  const p = level(k);
  const s = swapWords(t, {
    hello: 'ahoy', hi: 'ahoy', hey: 'avast', my: 'me', you: 'ye', your: 'yer', is: 'be', are: 'be', am: 'be', yes: 'aye', friend: 'matey', friends: 'hearties', the: "th'", of: "o'", money: 'doubloons', coins: 'doubloons', stop: 'avast', wow: 'shiver me timbers', bathroom: 'head', boss: 'cap\'n', everyone: 'all hands', food: 'grub', drink: 'grog', where: 'whar', for: 'fer', them: "'em", and: "an'", going: "goin'", nothing: 'naught',
  }, 0.4 + p * 0.6, rng).replace(/ing\b/g, (m) => (chance(rng, p * 0.6) ? "in'" : m));
  return sprinkle(s, p, rng, ['Arr!', 'Yo ho ho!', 'Arrr, matey.', 'Savvy?', '🏴‍☠️', 'Blow me down!']);
}
function mock(t, k, rng) {
  const p = level(k);
  let up = rng() < 0.5;
  return t.replace(/[a-z]/gi, (c) => {
    up = chance(rng, 0.5 + p * 0.45) ? !up : up;
    return up ? c.toUpperCase() : c.toLowerCase();
  });
}
function caps(t, k, rng) {
  const p = level(k);
  let s = t.toUpperCase();
  if (p >= 0.4) s = s.replace(/[.?]+(\s|$)/g, (m, sp) => `${'!'.repeat(1 + Math.round(p * 3))}${sp}`);
  if (p >= 0.7) s = s.replace(/!+/g, (m) => (chance(rng, 0.5) ? `${m}1!1` : m));
  if (p >= 0.9 && ctx.last && s.trim() && !/[!?]$/.test(s.trim())) s = `${s.replace(/\s+$/, '')}!!!${s.match(/\s*$/)[0]}`;
  return s;
}
function whisper(t, k, rng) {
  const p = level(k);
  let s = t.toLowerCase().replace(/[!]+/g, '.');
  if (p >= 0.3) s = s.replace(/([.?])(\s|$)/g, (m, x, sp) => (chance(rng, p) ? `...${sp}` : m));
  if (ctx.first && chance(rng, p)) s = `*whispers* ${s}`;
  if (p >= 0.7) s = `${ctx.first ? '-# ' : ''}${s.replace(/\n/g, '\n-# ')}`;
  return s;
}
const LEET = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7', g: '9', b: '8', l: '1', z: '2' };
function leet(t, k, rng) {
  const p = level(k);
  let s = t.replace(/[a-z]/gi, (c) => (LEET[c.toLowerCase()] && chance(rng, 0.2 + p * 0.8) ? LEET[c.toLowerCase()] : c));
  s = swapWords(s, { the: 't3h', you: 'j00', own: 'pwn', owned: 'pwn3d', elite: '1337', hacker: 'h4x0r', cool: 'k3wl' }, p, rng);
  return p >= 0.7 ? sprinkle(s, p * 0.5, rng, ['!!1', 'n00b', 'gg ez', 'pwn3d']) : s;
}
function txt(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    you: 'u', your: 'ur', "you're": 'ur', are: 'r', to: '2', too: '2', for: '4', be: 'b', see: 'c', great: 'gr8', later: 'l8r', tonight: '2nite', tomorrow: 'tmrw', please: 'pls', thanks: 'thx', okay: 'k', ok: 'k', because: 'bc', really: 'rly', people: 'ppl', with: 'w/', without: 'w/o', what: 'wat', laughing: 'lol', why: 'y', know: 'kno', message: 'msg', right: 'rite', before: 'b4', someone: 'some1', anyone: 'any1',
  }, 0.4 + p * 0.6, rng);
  if (p >= 0.6) s = s.replace(/\b(\w{5,})\b/g, (w) => (chance(rng, p - 0.4) ? w[0] + w.slice(1).replace(/[aeiou]/gi, '') : w));
  if (p >= 0.3) s = s.toLowerCase().replace(/[.]+(\s|$)/g, '$1');
  return sprinkle(s, p * 0.6, rng, ['lol', 'lmao', 'omg', 'tbh', 'idk', 'brb', 'ttyl']);
}
function caveman(t, k, rng) {
  const p = level(k);
  let s = t.replace(/\b(a|an|the|is|are|am|was|were|be|to|of)\b\s*/gi, (m) => (chance(rng, 0.3 + p * 0.7) ? '' : m));
  s = swapWords(s, {
    i: 'me', my: 'me', mine: 'me', myself: 'me', good: 'good good', bad: 'bad bad', fire: 'FIRE', yes: 'ugh yes', no: 'ugh no', food: 'meat', computer: 'magic rock', phone: 'talk rock', game: 'fight', friend: 'tribe friend', friends: 'tribe', hello: 'ugh', hi: 'ugh', think: 'think hard', understand: 'get',
  }, 0.3 + p * 0.7, rng).replace(/ing\b/g, (m) => (chance(rng, p) ? '' : m));
  if (p >= 0.7) s = s.toUpperCase();
  return sprinkle(s, p * 0.7, rng, ['Ugh.', 'Oog.', 'Me smash.', 'Grug agree.', 'Rock good.']);
}
function yoda(t, k, rng) {
  const p = level(k);
  const out = t.replace(/([^.!?\n]+)([.!?]*)/g, (m, sentence, punct) => {
    const words = sentence.trim().split(/\s+/);
    if (words.length < 4 || !chance(rng, 0.3 + p * 0.7)) return m;
    const pivot = words.findIndex((w, n) => n > 0 && /^(is|are|am|was|will|can|must|should|have|has|do)$/i.test(w));
    const lead = sentence.match(/^\s*/)[0];
    if (pivot > 0 && pivot < words.length - 1) {
      const front = words.slice(0, pivot + 1).join(' ');
      const back = words.slice(pivot + 1).join(' ');
      return `${lead}${back.charAt(0).toUpperCase()}${back.slice(1)}, ${front.charAt(0).toLowerCase()}${front.slice(1)}${punct || '.'}`;
    }
    const cut = Math.max(1, Math.floor(words.length / 2));
    return `${lead}${[...words.slice(cut), ...words.slice(0, cut)].join(' ')}${punct || '.'}`;
  });
  return sprinkle(out, p * 0.6, rng, ['Hmm.', 'Yes, hmmm.', 'Herh herh herh.', 'Strong with this one, the Force is.']);
}
function shakespeare(t, k, rng) {
  const p = level(k);
  const s = swapWords(t, {
    you: 'thou', your: 'thy', yours: 'thine', are: 'art', has: 'hath', have: 'hast', does: 'doth', do: 'dost', yes: 'aye', no: 'nay', hello: 'good morrow', hi: 'hail', goodbye: 'farewell', bye: 'fare thee well', before: 'ere', often: 'oft', maybe: 'perchance', perhaps: 'perchance', why: 'wherefore', here: 'hither', there: 'thither', friend: 'good fellow', friends: 'good folk', really: 'verily', truly: 'forsooth', idiot: 'knave', lol: 'ha!', bad: 'villainous', game: 'merry sport',
  }, 0.4 + p * 0.6, rng);
  return sprinkle(s, p * 0.7, rng, ['Forsooth!', 'Prithee.', 'Hark!', 'Alas!', 'Zounds!', 'Thus spake I.']);
}
function zoomer(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { very: 'lowkey', really: 'deadass', good: 'bussin', great: 'goated', amazing: 'fire', cool: 'valid', true: 'facts', lie: 'cap', lying: 'capping', friend: 'bestie', friends: 'the squad', bad: 'mid', boring: 'mid', funny: 'sending me', embarrassing: 'cringe', yes: 'bet', okay: 'bet', ok: 'bet' }, 0.3 + p * 0.7, rng);
  if (p >= 0.5) s = s.toLowerCase();
  return sprinkle(s, p, rng, ['fr', 'no cap', 'ong', 'its giving', '💀', 'real', 'slay', 'ate that', 'periodt', 'and thats on everything']);
}
function keysmash(t, k, rng) {
  const p = level(k);
  const smash = () => Array.from({ length: 6 + Math.floor(rng() * 6 * p) }, () => pickR(rng, 'asdfghjkl;'.split(''))).join('');
  let s = t.replace(/([.!?])(\s|$)/g, (m, x, sp) => (chance(rng, p * 0.7) ? `${x} ${smash()}${sp}` : m));
  if (p >= 0.5) s = s.replace(/[a-z]/gi, (c) => (chance(rng, (p - 0.4) * 0.3) ? c.toUpperCase() : c));
  return ctx.last && chance(rng, p) ? `${s.replace(/\s+$/, '')} ${smash().toUpperCase()}${s.match(/\s*$/)[0]}` : s;
}
const EMOJI = {
  love: '❤️', fire: '🔥', hot: '🔥', laugh: '😂', lol: '😂', funny: '😂', cool: '😎', money: '💰', win: '🏆', won: '🏆', game: '🎮', tank: '🪖', plane: '✈️', eyes: '👀', look: '👀', cat: '🐱', dog: '🐶', food: '🍔', eat: '🍔', party: '🎉', happy: '😊', sad: '😢', cry: '😭', dead: '💀', yes: '✅', no: '❌', good: '👍', bad: '👎', think: '🤔', music: '🎵', sleep: '😴', boom: '💥', strong: '💪', king: '👑', money2: '💸',
};
function emojipasta(t, k, rng) {
  const p = level(k);
  const s = t.replace(/\b([\w']+)\b/g, (w) => {
    const e = EMOJI[w.toLowerCase()];
    if (e && chance(rng, 0.4 + p * 0.6)) return `${w} ${e.repeat(1 + Math.floor(rng() * 3 * p))}`;
    if (chance(rng, p * 0.12)) return `${w} ${pickR(rng, ['💯', '🔥', '😂', '👌', '😳', '✨', '🙏'])}`;
    return w;
  });
  return ctx.last && chance(rng, p) ? `${s.replace(/\s+$/, '')} ${pickR(rng, ['💯💯💯', '😂👌🔥', '🙏✨', '😤💪'])}${s.match(/\s*$/)[0]}` : s;
}
const ZALGO = Array.from({ length: 0x036f - 0x0300 + 1 }, (_, n) => String.fromCharCode(0x0300 + n));
function zalgo(t, k, rng) {
  const p = level(k);
  const per = Math.max(1, Math.round(p * 6));
  // Discord's 2000-character limit: fewer marks on long text
  const budget = Math.max(0, MAX - t.length - 20);
  let used = 0;
  return t.replace(/[a-z0-9]/gi, (c) => {
    if (!chance(rng, 0.2 + p * 0.8)) return c;
    const n = Math.min(per, Math.floor((budget - used) / 2));
    if (n <= 0) return c;
    used += n;
    return c + Array.from({ length: n }, () => pickR(rng, ZALGO)).join('');
  });
}
function reverse(t, k) {
  const p = level(k);
  // low: every word backwards, high: the whole message backwards
  return p >= 0.6 ? [...t].reverse().join('') : t.replace(/[\w']+/g, (w) => [...w].reverse().join(''));
}
function robot(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { i: 'THIS UNIT', me: 'THIS UNIT', my: "THIS UNIT'S", think: 'COMPUTE', feel: 'DETECT', happy: 'OPERATING NORMALLY', sad: 'LOW BATTERY', yes: 'AFFIRMATIVE', no: 'NEGATIVE', hello: 'GREETINGS HUMAN', hi: 'GREETINGS HUMAN', friend: 'FELLOW HUMAN', friends: 'HUMANS', food: 'FUEL', sleep: 'POWER DOWN' }, 0.3 + p * 0.7, rng);
  if (p >= 0.3) s = s.toUpperCase();
  s = sprinkle(s, p * 0.7, rng, ['BEEP BOOP.', '[PROCESSING]', '*whirr*', '01000010.', 'EXECUTING JOKE.EXE'], { end: false });
  return ctx.last && chance(rng, p) ? `${s.replace(/\s+$/, '')} BEEP BOOP.${s.match(/\s*$/)[0]}` : s;
}
function corporate(t, k, rng) {
  const p = level(k);
  const s = swapWords(t, {
    use: 'leverage', talk: 'sync', meet: 'touch base', meeting: 'alignment session', idea: 'value proposition', ideas: 'learnings', problem: 'opportunity', problems: 'opportunities', help: 'support', work: 'bandwidth', later: 'offline', think: 'ideate', plan: 'roadmap', game: 'deliverable', games: 'deliverables', fun: 'engagement', team: 'stakeholders', friend: 'key partner', friends: 'key partners', good: 'impactful', bad: 'sub-optimal', change: 'pivot', ask: 'ping', yes: 'aligned', no: 'not a priority this quarter', now: 'at this point in time', soon: 'end of day',
  }, 0.3 + p * 0.7, rng);
  return sprinkle(s, p * 0.8, rng, ['Per my last email.', "Let's circle back on this.", "Let's take this offline.", 'Great synergy, team.', 'Moving the needle here.', 'Just looping you in.', 'Hope this finds you well.'], { end: true });
}
function doge(t, k, rng) {
  const p = level(k);
  const words = (t.toLowerCase().match(/[a-z']{3,}/g) || []).filter((w) => !['the', 'and', 'that', 'this', 'with', 'you', 'are', 'was', 'for', 'have'].includes(w));
  if (!words.length) return `${t} wow`;
  const lead = ['such', 'very', 'much', 'so', 'many', 'how'];
  const n = Math.min(words.length, 1 + Math.round(p * 4));
  const parts = Array.from({ length: n }, () => `${pickR(rng, lead)} ${pickR(rng, words)}`);
  return p < 0.4 ? `${t} ${parts.join('. ')}. wow` : `${parts.join('. ')}. wow${p >= 0.8 ? '. amaze.' : ''}`;
}


// ---------------- game characters and other silly voices ----------------
// Original styles "in the spirit of" each character: their rhythm and quirks, no long quotes.
/** Stretches one vowel in a word: "choose" -> "chooooose". */
const stretch = (w, rng) => w.replace(/[aeiou](?=[^aeiou]*$)/i, (v) => v.repeat(2 + Math.floor(rng() * 3)));
const wordsOf = (t) => t.toLowerCase().match(/[a-z']{3,}/g) || [];
const STOP = new Set(['the', 'and', 'that', 'this', 'with', 'you', 'are', 'was', 'for', 'have', 'but', 'not', 'just', 'its', "it's", 'they', 'what', 'from', 'where', 'when', 'who', 'why', 'how', 'really', 'very', 'everyone', 'there', 'here', 'some', 'will', 'can', 'did', 'does', 'had', 'has', 'been', 'were', 'your', 'our', 'them', 'then', 'than']);

function gman(t, k, rng) {
  const p = level(k);
  // odd pauses in the middle of sentences, and a stretched word now and then
  let s = t.replace(/(\S+)(\s+)(?=\S)/g, (m, w, sp) => (chance(rng, p * 0.28) ? `${w}...${sp}` : m));
  s = s.replace(/\b[a-z]{5,}\b/gi, (w) => (chance(rng, p * 0.15) ? stretch(w, rng) : w));
  if (p >= 0.7) s = s.replace(/!+/g, '.');
  return sprinkle(s, p * 0.7, rng, ['*straightens tie*', '*checks briefcase*', '*fades into the void*', 'Time... is of the essence.', 'Choose... wisely.', 'Until we meet... again.']);
}
function kratos(t, k, rng) {
  const p = level(k);
  let s = t.replace(/\b(just|really|very|like|maybe|kinda|basically|actually|literally|so|um|uh)\b\s*/gi, (m) => (chance(rng, 0.3 + p * 0.7) ? '' : m));
  s = swapWords(s, {
    hello: 'BOY.', hi: 'BOY.', hey: 'BOY.', friend: 'boy', friends: 'boy', buddy: 'boy', bro: 'boy', yes: 'Hm.', yeah: 'Hm.', thanks: 'Hm.', thank: 'Hm.', sorry: 'Be better.', lol: 'Hm.', lmao: 'Hm.', angry: 'ANGRY', mad: 'ANGRY', fight: 'FIGHT', win: 'CONQUER', won: 'CONQUERED', kill: 'DEFEAT', game: 'battle', games: 'battles', team: 'army', food: 'meat', sleep: 'rest',
  }, 0.4 + p * 0.6, rng);
  if (p >= 0.6) s = s.replace(/\b[a-z]{4,}\b/gi, (w) => (chance(rng, (p - 0.5) * 0.4) ? w.toUpperCase() : w));
  if (p >= 0.8) s = s.replace(/[.?]+(\s|$)/g, '!$1');
  if (ctx.last && s.trim() && chance(rng, 0.3 + p * 0.7)) s = `${s.replace(/\s+$/, '')} ${pickR(rng, ['BOY.', 'BOY.', '*grunts*', 'Hm.', 'Stay focused, boy.'])}${s.match(/\s*$/)[0]}`;
  return s;
}
function glados(t, k, rng) {
  const p = level(k);
  const s = swapWords(t, {
    good: 'adequate', great: 'almost adequate', amazing: 'statistically unlikely', awesome: 'acceptable', friend: 'test subject', friends: 'test subjects', you: 'you', people: 'test subjects', game: 'test', games: 'tests', play: 'test', win: 'complete the test', fun: 'science', cake: 'cake (allegedly)', sorry: 'noted', help: 'assistance (unlikely)', love: 'tolerate', happy: 'less disappointing', smart: 'surprisingly functional',
  }, 0.3 + p * 0.7, rng);
  return sprinkle(s, p * 0.8, rng, ['For science.', '*slow clap*', 'I’m adding that to your file.', 'That was a joke. Probably.', 'You’re doing great. Relatively.', 'There will be cake. Eventually.', 'Please remain calm.']);
}
function navi(t, k, rng) {
  const p = level(k);
  let s = sprinkle(t, p * 0.6, rng, ['Hey!', 'Listen!', 'Look!', 'Watch out!', 'Hello?'], { end: false });
  if (ctx.first && chance(rng, 0.5 + p * 0.5)) s = `${pickR(rng, ['Hey! Listen!', 'Hey!', 'Listen!', 'Hey! Look!'])} ${s.replace(/^\s+/, '')}`;
  if (p >= 0.8) s = s.replace(/[.]+(\s|$)/g, '!$1');
  return s;
}
function villager(t, k, rng) {
  const p = level(k);
  const s = t.replace(/\b[\w']+\b/g, (w) => (chance(rng, p * 0.45) ? pickR(rng, ['hrm', 'hmm', 'hrrm', 'hmmh', 'hurr']) : w));
  return sprinkle(s, p, rng, ['Hrmm.', 'Hmmh?', 'Hrrm!', '*offers an emerald trade*', '*nods slowly*']);
}
const SIM_WORDS = {
  hello: 'sul sul', hi: 'sul sul', hey: 'sul sul', bye: 'dag dag', goodbye: 'dag dag', baby: 'nooboo', thanks: 'vadish', thank: 'vadish', yes: 'yibs', no: 'nooz', food: 'chumcha', pizza: 'chumcha', friend: 'firbs', friends: 'firbs', love: 'woohoo', cool: 'geeboo', ok: 'okee', okay: 'okee',
};
const SIM_BITS = ['sul', 'fwee', 'boo', 'vish', 'flor', 'geeb', 'zib', 'lim', 'shoo', 'mib', 'zep', 'gree', 'plo', 'wib', 'fru', 'noo', 'bla', 'ree', 'teeb', 'zoo'];
/** The same English word always becomes the same Simlish word. */
function simWord(w) {
  let h = 0;
  for (const c of w.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const n = w.length > 6 ? 3 : w.length > 3 ? 2 : 1;
  let out = '';
  for (let x = 0; x < n; x++) { out += SIM_BITS[h % SIM_BITS.length]; h = Math.floor(h / SIM_BITS.length) + 7 * (x + 1); }
  return out;
}
function simlish(t, k, rng) {
  const p = level(k);
  const s = t.replace(/\b[a-z']+\b/gi, (w) => {
    const known = SIM_WORDS[w.toLowerCase()];
    if (!known && !chance(rng, 0.3 + p * 0.7)) return w;
    const v = known || simWord(w);
    return w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase() ? v.charAt(0).toUpperCase() + v.slice(1) : v;
  });
  return p >= 0.5 ? sprinkle(s, p * 0.5, rng, ['💎', 'Woohoo!', 'Sul sul!']) : s;
}
const SOULS = [(w) => `${w} ahead`, (w) => `Try ${w}`, (w) => `Be wary of ${w}`, (w) => `Could this be a ${w}?`, (w) => `Visions of ${w}...`, (w) => `Time for ${w}`, (w) => `Praise the ${w}!`, (w) => `If only I had a ${w}...`, (w) => `${w}, therefore ${w}`];
function souls(t, k, rng) {
  const p = level(k);
  const out = t.replace(/([^.!?\n]+)([.!?]*)/g, (m, sentence, punct) => {
    const w = wordsOf(sentence).filter((x) => !STOP.has(x));
    if (!w.length || !chance(rng, 0.3 + p * 0.7)) return m;
    const lead = sentence.match(/^\s*/)[0];
    const msg = pickR(rng, SOULS)(pickR(rng, w));
    return `${lead}${msg.charAt(0).toUpperCase()}${msg.slice(1)}${/[?!.]$/.test(msg) ? '' : punct || ''}`;
  });
  return sprinkle(out, p * 0.5, rng, ['Amazing chest ahead.', 'Praise the sun! \\[T]/', 'Don’t give up, skeleton!', '*bonfire lit*']);
}
function kirby(t, k, rng) {
  const p = level(k);
  let s = p >= 0.7 ? t.replace(/\b[\w']+\b/g, (w) => (chance(rng, (p - 0.6) * 1.5) ? 'poyo' : w)) : t;
  s = sprinkle(s, p, rng, ['Poyo!', 'Poyo poyo!', 'Hiii!', '(っ˘ڡ˘ς)', '*inhales*']);
  if (ctx.first && chance(rng, p * 0.5)) s = `Poyo! ${s.replace(/^\s+/, '')}`;
  return s;
}
function pikachu(t, k, rng) {
  const p = level(k);
  let n = 0;
  const s = t.replace(/\b[\w']+\b/g, (w) => {
    if (!chance(rng, 0.25 + p * 0.75)) return w;
    n += 1;
    const v = w.length <= 3 ? pickR(rng, ['pi', 'pika', 'chu']) : pickR(rng, ['pika', 'pikaaa', 'pika-pi', 'chu', 'pikachu']);
    return w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase() ? v.charAt(0).toUpperCase() + v.slice(1) : v;
  });
  return n && p >= 0.5 ? sprinkle(s, p * 0.5, rng, ['⚡', 'Pika!', 'Chuuu~']) : s;
}
function freeman(t, k, rng) {
  const p = level(k);
  if (p >= 1 && ctx.first && ctx.last) return pickR(rng, ['*stares silently*', '*nods*', '...', '*adjusts glasses*']);
  const s = t.replace(/\b[\w']+\b/g, (w) => (chance(rng, p * 0.75) ? '...' : w)).replace(/(\.\.\.)(\s+\.\.\.)+/g, '...');
  return sprinkle(s, p * 0.6, rng, ['*nods*', '*adjusts glasses*', '*picks up a crowbar*', '*says nothing*']);
}
function narrator(t, k, rng) {
  const p = level(k);
  let s = sprinkle(t, p * 0.5, rng, ['(Of course they did.)', '(A bold choice.)', '(Nobody asked, but here we are.)', '(How brave.)'], { end: false });
  if (ctx.first) s = `${pickR(rng, ['And so, they wrote:', 'Bravely, our hero typed:', 'With great confidence, they said:', 'The narrator notes that they said:'])} “${s.replace(/^\s+/, '')}`;
  if (ctx.last) {
    const tail = s.match(/\s*$/)[0];
    s = `${s.replace(/\s+$/, '')}”${chance(rng, p) ? ` ${pickR(rng, ['The narrator sighed.', 'It was, at best, a choice.', 'And everyone pretended that was normal.', 'Little did they know...'])}` : ''}${tail}`;
  }
  return s;
}
function radio(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    yes: 'affirmative', yeah: 'affirmative', no: 'negative', nope: 'negative', ok: 'roger', okay: 'roger', hello: 'radio check', hi: 'radio check', help: 'requesting support', go: 'move out', wait: 'stand by', enemy: 'hostile', enemies: 'hostiles', friend: 'friendly', friends: 'friendlies', now: 'immediately', understood: 'copy', thanks: 'much obliged', bye: 'out', tank: 'armour', tanks: 'armour', plane: 'air support', planes: 'air support',
  }, 0.3 + p * 0.7, rng);
  if (p >= 0.7) s = s.toUpperCase();
  if (ctx.first && chance(rng, p * 0.6)) s = `📻 ${pickR(rng, ['Copy,', 'Command,', 'All units,', 'Come in,'])} ${s.replace(/^\s+/, '')}`;
  s = sprinkle(s, p * 0.4, rng, ['*static*', 'Copy.', 'Roger that.'], { end: false });
  if (ctx.last && s.trim()) s = `${s.replace(/\s+$/, '')} ${p >= 0.7 ? 'OVER.' : 'Over.'}${s.match(/\s*$/)[0]}`;
  return s;
}
function tutorial(t, k, rng) {
  const p = level(k);
  const out = t.replace(/([^.!?\n]+)([.!?]*)/g, (m, sentence, punct) => {
    if (sentence.trim().split(/\s+/).length < 2 || punct.includes('?') || !chance(rng, 0.3 + p * 0.6)) return m;
    const lead = sentence.match(/^\s*/)[0];
    const body = sentence.trim();
    return `${lead}Press **[${pickR(rng, ['E', 'F', 'Q', 'X', 'Space', 'Shift', 'R'])}]** to ${body.charAt(0).toLowerCase()}${body.slice(1)}${punct || '.'}`;
  });
  return ctx.last && chance(rng, p) ? `${out.replace(/\s+$/, '')}\n-# 💡 ${pickR(rng, ['Hold [F] to skip the tutorial.', 'Tip: you can change this in Settings > Controls.', 'Tutorial complete!', 'Tip: save often.'])}` : out;
}
function achievement(t, k, rng) {
  const p = level(k);
  let s = t;
  if (ctx.first) s = `🏆 **Achievement unlocked:** ${s.replace(/^\s+/, '')}`;
  if (ctx.last && p >= 0.4) s = `${s.replace(/\s+$/, '')}\n-# ${pickR(rng, ['+10G', '+50G', '+100G', 'Rare: only 0.3% of players have this', 'Secret achievement'])}`;
  return s;
}
function announcer(t, k, rng) {
  const p = level(k);
  let s = sprinkle(t, p * 0.7, rng, ['COMBO!', 'PERFECT!', 'UNSTOPPABLE!', 'FLAWLESS!', 'NEW RECORD!', 'K.O.!', 'GREAT!'], { end: false });
  if (p >= 0.6) s = s.toUpperCase();
  if (ctx.last && s.trim() && chance(rng, 0.3 + p * 0.7)) s = `${s.replace(/\s+$/, '')} ${pickR(rng, ['DOUBLE COMBO!', 'MULTI COMBO!', 'ROUND ONE... FIGHT!', 'YOU WIN!', 'HIGH SCORE!'])}${s.match(/\s*$/)[0]}`;
  return s;
}
function nerd(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { is: 'is, technically,', was: 'was, technically,', good: 'objectively good', bad: 'objectively bad', think: 'hypothesise', fast: 'efficient', big: 'statistically large' }, p * 0.5, rng);
  if (ctx.first && chance(rng, 0.4 + p * 0.6)) s = `Um, actually ☝️🤓 ${s.replace(/^\s+/, '')}`;
  return sprinkle(s, p * 0.5, rng, ['☝️🤓', '(source: trust me)', '*pushes up glasses*', '[citation needed]']);
}


// ---------------- more voices ----------------
/** Puts a word's capital letter back after it was swapped. */
const keepCase = (w, v) => (w[0] === w[0].toUpperCase() && w[0] !== w[0].toLowerCase() ? v.charAt(0).toUpperCase() + v.slice(1) : v);
/** Maybe puts a line in front of the message (only on its first piece). */
const opener = (s, rng, lines, chanceOf = 1) => (ctx.first && s.trim() && chance(rng, chanceOf) ? `${pickR(rng, lines)} ${s.replace(/^\s+/, '')}` : s);

function warthunder(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    good: 'overpowered', great: 'completely overpowered', bad: 'underperforming', fair: 'balanced (allegedly)', broken: 'totally broken', died: 'got one-shot through the ammo rack', dead: 'ammo racked', lost: 'got spawn camped', luck: 'RNG', matchmaking: 'matchmaker', update: 'patch', weak: 'needs a buff', strong: 'needs a nerf', skill: 'skill (issue)',
  }, 0.3 + p * 0.7, rng);
  s = opener(s, rng, ['[Suggestion]', 'Bump.', '[Discussion]', 'Devs, please read:'], 0.4 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['Source: trust me.', 'Gaijin pls fix.', 'Skill issue.', 'Wait for the next patch.', 'Needs a BR change.', 'Please add a ruler to the crosshair.', 'See you in the sidegrade.', '[REDACTED] (source: trust me)']);
}
function drill(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { hello: 'ATTENTION', hi: 'ATTENTION', hey: 'ATTENTION', yes: 'SIR YES SIR', yeah: 'SIR YES SIR', no: 'NEGATIVE', friend: 'recruit', friends: 'recruits', everyone: 'all you recruits', stop: 'HALT', go: 'MOVE', wait: 'HOLD', slow: 'pathetic', fast: 'MOVE MOVE MOVE', tired: 'weak', sorry: 'NO EXCUSES' }, 0.4 + p * 0.6, rng);
  if (p >= 0.4) s = s.toUpperCase().replace(/[.?]+(\s|$)/g, '!$1');
  return sprinkle(s, p * 0.8, rng, ['DROP AND GIVE ME TEN!', 'MOVE IT, RECRUIT!', 'I CAN’T HEAR YOU!', 'DID I STUTTER?', 'EYES FRONT!', 'IS THAT CLEAR?!']);
}
function noir(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { money: 'dough', police: 'the law', cops: 'the law', coffee: 'joe', night: 'dark hours', friend: 'pal', friends: 'pals', problem: 'trouble', secret: 'dirty little secret', city: 'rotten city', yes: 'sure, sweetheart', no: 'not a chance', drink: 'a stiff one', dead: 'sleeping with the fishes', lies: 'lies', truth: 'truth (what’s left of it)' }, 0.3 + p * 0.7, rng);
  s = opener(s, rng, ['The rain was coming down like it had a grudge.', 'It was one of those nights.', 'The city never sleeps, and neither did I.'], 0.3 + p * 0.7);
  return sprinkle(s, p * 0.7, rng, ['The rain kept falling.', 'Trouble always finds me.', '*adjusts fedora*', 'Nobody in this town tells the whole story.', 'I should have stayed home.', '*stares out the blinds*']);
}
function villain(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { idea: 'masterplan', plan: 'diabolical plan', friend: 'foolish hero', friends: 'foolish heroes', win: 'conquer', won: 'conquered', lose: 'perish', hello: 'We meet at last', hi: 'We meet at last', yes: 'Indeed', no: 'Nooo', fail: 'perish', failed: 'perished', soon: 'very soon', world: 'world (soon to be mine)', team: 'minions', game: 'scheme' }, 0.3 + p * 0.7, rng);
  s = s.replace(/!+/g, () => (chance(rng, p) ? '…' : '!'));
  s = opener(s, rng, ['Ah,', 'Behold:', 'Hmm,', 'Mwahaha,', 'So,'], 0.3 + p * 0.7);
  return sprinkle(s, p * 0.8, rng, ['Mwahaha!', '*strokes cat menacingly*', 'Soon, all will be mine.', 'Just as I planned.', 'You fool!', '*thunder rumbles*']);
}
function butler(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { yes: 'very good, sir', yeah: 'very good', no: 'I regret to say no', hello: 'good day', hi: 'good day', hey: 'good day', thanks: 'much obliged', thank: 'much obliged to', sorry: 'I do beg your pardon', ok: 'quite so', okay: 'quite so', lol: '*coughs politely*', lmao: '*coughs politely*', dude: 'sir', bro: 'sir', food: 'refreshments', tea: 'tea', drink: 'refreshment', yes2: 'yes' }, 0.4 + p * 0.6, rng);
  s = opener(s, rng, ['Very good, sir.', 'If I may, sir:', 'Ahem.'], 0.3 + p * 0.7);
  return sprinkle(s, p * 0.7, rng, ['If I may say so.', '*bows*', 'Shall I fetch the tea?', 'Will that be all?', '*adjusts white gloves*', 'Most irregular.']);
}
function sports(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { good: 'a beautiful play', great: 'an absolute masterclass', win: 'take the trophy', won: 'took the trophy', lost: 'went down', lose: 'go down', fast: 'lightning quick', wow: 'unbelievable scenes', amazing: 'unbelievable', now: 'right now', team: 'the squad', friend: 'teammate', friends: 'teammates', yes: 'and it’s a YES', no: 'and it’s a NO' }, 0.3 + p * 0.7, rng);
  s = opener(s, rng, ['And here we go:', 'Ladies and gentlemen:', 'Oh, what a moment:'], 0.3 + p * 0.7);
  if (p >= 0.7) s = s.replace(/!+/g, '!!!');
  return sprinkle(s, p * 0.8, rng, ['AND HE SCORES!', 'What a play!', 'Unbelievable scenes!', 'The crowd goes wild!', 'Let’s see that again!', '*air horn*']);
}
function weather(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { happy: 'sunny', sad: 'overcast', angry: 'stormy', mad: 'thunderous', cold: 'frosty', tired: 'foggy', lol: 'clear skies', lmao: 'clear skies', yes: 'high pressure', no: 'low pressure', confused: 'cloudy', excited: 'breezy', friend: 'warm front', mess: 'storm front' }, 0.3 + p * 0.7, rng);
  s = opener(s, rng, ['Good evening, here is your forecast:', 'Your forecast for today:', 'Over to the weather desk:'], 0.3 + p * 0.7);
  return sprinkle(s, p * 0.7, rng, ['🌧️ Expect scattered showers.', '☀️ Clear skies ahead.', '⛈️ 80% chance of drama.', '🌡️ Highs of 20.', '💨 Wind from the west at 15 km/h.', '🌫️ Patchy fog in the morning.']);
}
function nature(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { i: 'the subject', me: 'the subject', my: 'the subject’s', we: 'the group', friend: 'a fellow member of the herd', friends: 'the herd', food: 'prey', home: 'its den', sleep: 'hibernate', hello: 'the call of greeting', hi: 'the call of greeting', run: 'migrate', angry: 'territorial' }, 0.3 + p * 0.7, rng);
  s = opener(s, rng, ['Here, in its natural habitat, we observe:', 'Hush. Do not disturb it:', 'In the wild, the call goes out:'], 0.4 + p * 0.6);
  return sprinkle(s, p * 0.7, rng, ['Remarkable.', 'A rare sight indeed.', 'A delicate moment.', 'Nature is truly something.', '*the herd moves on*', 'And so, the cycle continues.']);
}
function valley(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { very: 'literally so', really: 'like, literally', good: 'so cute', great: 'so cute', bad: 'such a fail', friend: 'bestie', friends: 'besties', yes: 'totally', no: 'as if', ok: 'whatever', okay: 'whatever', wow: 'oh my gosh', love: 'am obsessed with', boring: 'so lame', hello: 'hiii', hi: 'hiii' }, 0.3 + p * 0.7, rng);
  s = s.replace(/(\S+)(\s+)(?=\S)/g, (m, w, sp) => (chance(rng, p * 0.15) ? `${w} like,${sp}` : m));
  return sprinkle(s, p * 0.9, rng, ['Like, totally.', 'Oh my gosh.', 'Whatever!', 'As if!', '💅', 'I can’t even.', 'So random.']);
}
function surfer(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { friend: 'bro', friends: 'brahs', cool: 'gnarly', great: 'totally radical', good: 'tubular', very: 'super gnarly', hello: 'yo dude', hi: 'yo dude', hey: 'yo dude', yes: 'for sure, dude', no: 'nah dude', wow: 'whoa', bad: 'a wipeout', problem: 'a wipeout', relax: 'hang loose', ok: 'chill', okay: 'chill' }, 0.3 + p * 0.7, rng);
  return sprinkle(s, p * 0.9, rng, ['Dude.', 'Cowabunga!', 'Hang loose 🤙', 'Stoked!', 'Shaka, brah.', '🌊', 'Totally gnarly.']);
}
function sus(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { suspicious: 'sus', weird: 'sus', dead: 'ejected', kill: 'vent', killed: 'vented', lie: 'be sus', lying: 'being sus', liar: 'impostor', hide: 'vent', friend: 'crewmate', friends: 'crewmates', enemy: 'impostor', enemies: 'impostors', doing: 'doing tasks', who: 'who was in electrical', where: 'where (cafeteria?)', trust: 'trust (not)', vote: 'vote (skip?)' }, 0.3 + p * 0.7, rng);
  return sprinkle(s, p * 0.9, rng, ['That’s kinda sus.', 'I saw them vent.', 'Emergency meeting! 🔴', 'Red is acting sus.', 'Skip vote.', 'Trust me, I was doing tasks.', 'I was in electrical.', '🔪']);
}
function baby(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { hello: 'hewwo', hi: 'hewwo', please: 'pwease', water: 'wawa', thank: 'tank', thanks: 'tank u', you: 'u', want: 'wanna', friend: 'fwiend', dog: 'doggy', cat: 'kitty', food: 'nom nom', sleep: 'night night', bye: 'bye bye', no: 'no no', yes: 'yesh', sorry: 'sowwy', love: 'wuv', milk: 'miwk' }, 0.4 + p * 0.6, rng);
  s = s.replace(/[rl]/g, (c) => (chance(rng, 0.2 + p * 0.5) ? 'w' : c));
  return sprinkle(s, p * 0.8, rng, ['*giggles*', 'goo goo!', 'ba ba!', '*claps tiny hands*', '🍼', '*waves arms*']);
}

// ---------------- whole-message styles ----------------
function pig(t, k, rng) {
  const p = level(k);
  return t.replace(/[A-Za-z]+(?:'[A-Za-z]+)?/g, (w) => {
    if (!chance(rng, 0.4 + p * 0.6)) return w;
    const m = w.match(/^([^aeiou]*)(.*)$/i);
    const out = !m[1] ? `${w}way` : !m[2] ? `${w}ay` : `${m[2]}${m[1].toLowerCase()}ay`;
    if (w === w.toUpperCase() && w.length > 1) return out.toUpperCase();
    return /^[A-Z]/.test(w) ? out.charAt(0).toUpperCase() + out.slice(1).toLowerCase() : out.toLowerCase();
  });
}
const FLIP = Object.assign(
  Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((c, n) => [c, 'ɐqɔpǝɟƃɥᴉɾʞlɯuodbɹsʇnʌʍxʎz'[n]])),
  { 1: 'Ɩ', 2: 'ᄅ', 3: 'Ɛ', 4: 'ㄣ', 5: 'ϛ', 6: '9', 7: 'ㄥ', 8: '8', 9: '6', 0: '0', '.': '˙', ',': "'", "'": ',', '?': '¿', '!': '¡', '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', _: '‾', '&': '⅋', ';': '؛' },
);
const flipText = (t) => t.split('\n').map((line) => [...line.toLowerCase()].map((c) => FLIP[c] || c).reverse().join('')).join('\n');
/** Upside down: the order of the pieces is turned around too, so links and pings land where they would read correctly. */
function upside(t) {
  const parts = String(t).split(PROTECT);
  return parts.map((part, n) => {
    if (n % 2 === 0 || fakeLink(part)) return flipText(part);
    const c = codeParts(part);
    return c ? c[0] + flipText(c[1]) + c[2] : part;
  }).reverse().join('');
}
function bubble(t) {
  return [...t].map((c) => {
    if (c >= 'a' && c <= 'z') return String.fromCharCode(0x24d0 + c.charCodeAt(0) - 97);
    if (c >= 'A' && c <= 'Z') return String.fromCharCode(0x24b6 + c.charCodeAt(0) - 65);
    if (c >= '1' && c <= '9') return String.fromCharCode(0x2460 + c.charCodeAt(0) - 49);
    return c === '0' ? '⓪' : c;
  }).join('');
}
function novowels(t, k, rng) {
  const p = level(k);
  return t.replace(/\b([a-z])([a-z']*)/gi, (m, a, b) => a + b.replace(/[aeiou]/gi, (c) => (chance(rng, 0.3 + p * 0.7) ? '' : c)));
}

// ---------------- requested voices ----------------
/** Stretches the last vowel of some words: "hello" → "hellooo~". */
const singStretch = (s, p, rng) => s.replace(/\b([a-z]*[aeiou])([a-z]?)\b/gi, (m, a, b) => (m.length > 2 && chance(rng, p * 0.35) ? `${a}${a.slice(-1).repeat(2)}${b}~` : m));
function miku(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { hello: 'hiii', hi: 'hiii', hey: 'hiii', yes: 'yes yes', friend: 'fan', friends: 'fans', song: 'song ♪', sing: 'sing ♪', music: 'music ♪', good: 'super cute', great: 'amazing', love: 'love love', thanks: 'thank you~', bye: 'see you at the next concert' }, 0.3 + p * 0.7, rng);
  s = singStretch(s, p, rng);
  s = s.replace(/([.!?])(\s|$)/g, (m, punct, sp) => (chance(rng, 0.3 + p * 0.6) ? `${punct === '.' ? '~' : punct} ${pickR(rng, ['♪', '♫', '☆'])}${sp}` : m));
  s = opener(s, rng, ['Miku Miku~!', 'La la la~ ♪', 'Hiii everyone! ♪'], 0.2 + p * 0.5);
  return sprinkle(s, p * 0.8, rng, ['♪', '♫ la la la~', '*twirls twin tails*', '*waves a leek*', '(ﾉ◕ヮ◕)ﾉ*:・ﾟ✧', '*sings into the mic*', '39! (thank you!)']);
}
function teto(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { hello: 'heh, hello', hi: 'heh, hi', yes: 'obviously', yeah: 'obviously', no: 'absolutely not', good: 'almost as good as me', great: 'second only to me', best: 'best (after me)', food: 'bread', lunch: 'a baguette', dinner: 'a baguette', snack: 'some bread', old: 'a timeless 31', age: 'age (31, by the way)', friend: 'rival', friends: 'rivals', win: 'win, like always', lose: 'lose (impossible)' }, 0.3 + p * 0.7, rng);
  if (p >= 0.5) s = s.replace(/!+/g, '!!');
  s = opener(s, rng, ['Fufu~', 'Heh.', 'Listen up!', 'Ahem!'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['*spins drill hair*', '*munches baguette*', 'Fufu~', 'I’m 31, by the way.', '🥖', 'Don’t forget who the real star is!', '*victory pose*']);
}
/** Swears freely (swear words are fine, slurs never). */
function action(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, { hello: 'listen up', hi: 'listen up', hey: 'hey, you', yes: 'damn right', yeah: 'damn right', no: 'hell no', friend: 'partner', friends: 'partners', problem: 'goddamn situation', wait: 'hold up', tired: 'tired of this bullshit', really: 'for fucking real', crazy: 'fucking insane', ok: 'alright', okay: 'alright', sure: 'you bet your ass' }, 0.3 + p * 0.7, rng);
  if (p >= 0.6) s = s.replace(/\?+/g, '?!');
  s = opener(s, rng, ['Listen up.', 'Now let me tell you something.', 'Say it one more time.', 'Alright, here’s the deal:'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['Fuck!', 'Bullshit.', 'Not today.', '*cracks knuckles*', '*puts on sunglasses*', 'Do I look like I’m joking?', 'Motherfucker.', '*slams the table*']);
}

// ---------------- requested voice ----------------
/**
 * Tsundere (ツンデレ): the anime type who starts out cold and prickly, then lets a warm side slip out. A general character
 * type, not any one character. Cold bits during the message, a warm one at the very end.
 */
function tsundere(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'oh, it’s you', hi: 'hmph, hi', hey: 'what do YOU want', thanks: 'it’s not like I’m grateful or anything… thanks', thank: 'I guess I should thank',
    yes: 'f-fine, yes', yeah: 'whatever, yeah', no: 'as if', please: 'if you insist', sorry: 'I-I’m not apologising! …sorry', like: 'don’t totally hate',
    love: 'd-don’t get the wrong idea, I l-like', friend: 'not-friend', friends: 'not-friends', cute: 'n-not cute at all', happy: 'not THAT happy',
    help: 'help (only because I have nothing better to do)', idiot: 'baka', stupid: 'baka',
  }, 0.3 + p * 0.7, rng);
  // a nervous stutter on the first word
  if (ctx.first && chance(rng, 0.2 + p * 0.6)) s = s.replace(/^(\s*)([a-z])(?=[a-z])/i, (m, sp, c) => `${sp}${c}-${c}`);
  if (p >= 0.6) s = s.replace(/!+/g, '!!');
  s = opener(s, rng, ['Hmph!', 'I-It’s not like I wanted to say this, but…', 'Don’t get the wrong idea!', 'Ugh, fine.', 'Listen, b-baka!'], 0.3 + p * 0.6);
  s = sprinkle(s, p * 0.6, rng, ['Hmph!', 'B-baka!', '*crosses arms*', '*looks away*', 'It’s not like I care!', '*pouts*'], { end: false });
  // the warm side slips out at the end
  if (ctx.last && s.trim() && chance(rng, 0.3 + p * 0.6)) {
    const tail = s.match(/\s*$/)[0];
    s = `${s.replace(/\s+$/, '')} ${pickR(rng, ['…thanks, I guess.', '…b-but I’m glad you’re here. Don’t tell anyone!', '*blushes*', '…you did okay. I suppose.', '…I-I’ll be waiting, okay?'])}${tail}`;
  }
  return s;
}

// ---------------- nine requested voices ----------------
// General character types and plain slang, written for this bot: no film, show, game or real person is copied, and no
// voice adds a swear word or a slur (the swear jar and "Words the bot never repeats" must never be set off by the bot's
// own words; "bloody" counts as a swear here). French and Bri'ish are light and friendly: real words and slang, no
// clichés about the people. Flirt is cheesy and clean, and never names anyone. Discord mod is words only: no case
// numbers, nothing that looks like a real timeout, ban or system message.
/** opener(), but after a lead-in that ends with a comma the message goes on in lower case ("Right then, hello…"). */
function lead(s, rng, lines, c = 1) {
  if (!ctx.first || !s.trim() || !chance(rng, c)) return s;
  const line = pickR(rng, lines);
  let rest = s.replace(/^\s+/, '');
  if (/,$/.test(line) && !/^I(?:\b|[’'])/.test(rest)) rest = rest.replace(/^\p{Lu}(?=\p{Ll})/u, (x) => x.toLowerCase());
  return `${line} ${rest}`;
}
/** Upper-cases some longer words (the "raised voice" of a few voices). */
const shoutSome = (s, c, rng) => (c > 0 ? s.replace(/\b[a-z]{4,}\b/g, (w) => (chance(rng, c) ? w.toUpperCase() : w)) : s);

function christmas(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'ho ho ho, hello', hi: 'ho ho ho, hi', hey: 'ho ho ho', friend: 'fellow elf', friends: 'fellow elves', everyone: 'everyone on the nice list',
    good: 'merry', great: 'jolly good', happy: 'merry', nice: 'nice-list nice', bad: 'naughty', gift: 'present', gifts: 'presents', cold: 'snowy',
    night: 'silent night', cookie: 'gingerbread cookie', cookies: 'gingerbread cookies', server: 'Christmas workshop', house: 'snowy cottage',
    yes: 'yes, by Santa’s beard', no: 'no (that’s the naughty list)', love: 'jolly well love', drink: 'hot cocoa', bye: 'merry Christmas and goodbye',
  }, 0.3 + p * 0.7, rng);
  if (p >= 0.7) s = s.replace(/!+/g, (m) => (chance(rng, 0.5) ? `${m} ❄️` : m));
  s = lead(s, rng, ['Merry Christmas!', 'Jingle bells!', '🎄 Season’s greetings!', '*jingles sleigh bells*'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['🎄', '🎅', '❄️', '🎁', 'Ho ho ho!', '*sips hot cocoa*', 'Don’t forget the cookies for Santa!', '*hangs up a stocking*', 'Merry Christmas to all!', '✨']);
}
/** Clean brainrot slang only: nothing about bodies or anything rude. */
function brainrot(t, k, rng) {
  const p = level(k);
  let s = p >= 0.5 ? t.toLowerCase() : t;
  s = swapWords(s, {
    good: 'bussin', great: 'a W', amazing: 'goated', awesome: 'sigma', cool: 'sigma', bad: 'an L', terrible: 'a massive L', yes: 'no cap', true: 'fr fr',
    really: 'lowkey', very: 'highkey', friend: 'twin', friends: 'the gang', weird: 'so ohio', strange: 'ohio', crazy: 'tweaking', angry: 'crashing out',
    tired: 'cooked', done: 'cooked', person: 'NPC', people: 'NPCs', everyone: 'chat', charm: 'rizz', charming: 'rizzy', food: 'the fanum tax',
    win: 'take the W', lose: 'take the L', lost: 'took the L', won: 'took the W', boring: 'mid', okay: 'bet', ok: 'bet', server: 'skibidi server',
    smart: 'big brain', confident: 'full of aura', vibe: 'aura', vibes: 'aura',
  }, 0.3 + p * 0.7, rng);
  s = lead(s, rng, ['chat is this real?', 'no cap,', 'yo chat,', 'skibidi', 'bro really said'], 0.3 + p * 0.6);
  return sprinkle(s, p, rng, ['fr fr', 'no cap', '💀', '+1000 aura', 'skibidi', 'only in ohio', 'its giving sigma', 'let him cook', 'W rizz', 'touch grass', '🗿', 'chat is this real', 'NPC behaviour']);
}
/** French words and phrases mixed in: light and friendly. */
function french(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'bonjour', hi: 'salut', hey: 'salut', yes: 'oui', yeah: 'ouais', no: 'non', thanks: 'merci', thank: 'merci', friend: 'mon ami', friends: 'mes amis',
    very: 'très', good: 'très bien', great: 'magnifique', beautiful: 'magnifique', wonderful: 'formidable', bye: 'au revoir', goodbye: 'au revoir',
    okay: 'd’accord', ok: 'd’accord', please: 's’il vous plaît', sorry: 'pardon', love: 'adore', everyone: 'tout le monde', cool: 'chic', wow: 'oh là là',
    and: 'et', but: 'mais', the: ['the', 'le'], tonight: 'ce soir', today: 'aujourd’hui', later: 'à bientôt',
  }, 0.25 + p * 0.65, rng);
  s = lead(s, rng, ['Bonjour!', 'Salut, mes amis!', 'Oh là là,', 'Alors,', 'Ah, bonjour!'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['Voilà!', 'C’est la vie.', 'Magnifique!', 'Oh là là!', 'Bien sûr.', 'Très chic.', 'Formidable!', 'À bientôt!', 'Mon ami!', 'Merci beaucoup!']);
}
/** Bri'ish: dropped t's ("be'er", "wha'") and everyday British words; no swearing (not even "bloody"). */
const DROP_T_END = new Set(['what', 'that', 'got', 'lot', 'not', 'but', 'get', 'bit', 'let', 'put', 'set', 'hit', 'sit', 'fit', 'right', 'alright', 'night', 'bought', 'thought']);
function dropT(s, p, rng) {
  const c = 0.2 + p * 0.75;
  // a t (or tt) between a vowel and an ending: better → be'er, water → wa'er, little → li'le, getting → ge'ing, pretty → pre'y
  let out = s.replace(/\b([a-z]*[aeiou])(tt?)(ers?|les?|y|ing|ed|en|ey)\b/gi, (m, a, tt, b) => (chance(rng, c) ? `${a}'${b}` : m));
  // the last t of some short words: what → wha', got → go'
  out = out.replace(/\b[a-z]+\b/gi, (w) => (DROP_T_END.has(w.toLowerCase()) && /t$/i.test(w) && chance(rng, c) ? `${w.slice(0, -1)}'` : w));
  return out.replace(/\bBritish\b/g, 'Bri\'ish').replace(/\bbritish\b/g, 'bri\'ish');
}
function british(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: '’ello', hi: 'alright', hey: 'oi oi', friend: 'mate', friends: 'mates', great: 'brilliant', good: 'proper good', very: 'well', really: 'proper',
    thanks: 'cheers', thank: 'cheers', tired: 'knackered', amazing: 'smashing', awesome: 'ace', nice: 'lovely', bad: 'rubbish', trash: 'rubbish', garbage: 'rubbish',
    mom: 'mum', fries: 'chips', cookie: 'biscuit', cookies: 'biscuits', apartment: 'flat', vacation: 'holiday', soccer: 'football', stupid: 'daft',
    tea: 'a cuppa', yes: 'yeah', okay: 'sorted', ok: 'sorted', bye: 'ta-ra', goodbye: 'cheerio',
  }, 0.3 + p * 0.7, rng);
  s = dropT(s, p, rng);
  s = lead(s, rng, ['Alright mate,', 'Oi oi,', 'Right then,', 'Blimey,', 'Ey up,'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['innit', 'cheers', 'bruv', '*puts the kettle on*', 'proper', '🫖', 'lovely jubbly', 'sorted', 'cheers mate', 'innit, bruv']);
}
/** Karen: everything is a complaint. */
function karen(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'excuse me', hi: 'excuse me', hey: 'excuse me', thanks: 'I suppose thanks are in order', nice: 'acceptable, barely', good: 'mediocre at best',
    great: 'adequate, I guess', fun: 'frankly unacceptable', love: 'tolerate', like: 'put up with', friend: 'so-called friend', friends: 'so-called friends',
    everyone: 'all of you people', server: 'establishment', wait: 'wait (AGAIN)', late: 'UNACCEPTABLY late', okay: 'fine, whatever', ok: 'fine, whatever',
    yes: 'obviously', no: 'absolutely not', food: 'cold food', price: 'outrageous price', service: 'service (if you can call it that)', help: 'help (finally)',
  }, 0.3 + p * 0.7, rng);
  if (p >= 0.6) s = shoutSome(s, (p - 0.5) * 0.25, rng).replace(/!+/g, '!!');
  s = lead(s, rng, ['Excuse me?', 'Um, excuse me.', 'I’d like to make a complaint:', 'This is ridiculous.', 'Not to be rude, but'], 0.35 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['I’d like to speak to the manager.', 'Unbelievable.', 'I want a refund.', 'I’ll be leaving a review.', '*taps foot*', 'Who is in charge here?', 'I’ve been a loyal member for YEARS.', 'This is NOT what I asked for.']);
}
/** Therapist: the member's words, reflected back, and every message ends with the same question. */
const THERAPIST_END = 'And how does that make you feel?';
const REFLECT = { i: 'you', 'i’m': 'you’re', "i'm": "you're", 'i’ve': 'you’ve', "i've": "you've", 'i’ll': 'you’ll', "i'll": "you'll", 'i’d': 'you’d', "i'd": "you'd", me: 'you', my: 'your', mine: 'yours', myself: 'yourself', am: 'are' };
function therapist(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hate: 'have complicated feelings about', angry: 'frustrated', mad: 'frustrated', sad: 'low', annoying: 'challenging', problem: 'challenge', problems: 'challenges',
    stupid: 'not ideal', bad: 'difficult', love: 'feel a deep connection to', want: 'feel a need for', need: 'have a need for', tired: 'drained', crazy: 'overwhelming',
    fine: '“fine”', okay: '“okay”', ok: '“okay”', always: 'always (always?)', never: 'never (never?)',
  }, 0.3 + p * 0.6, rng);
  // reflect it back: "I love" → "you love" (only now and then at a light touch)
  if (chance(rng, 0.2 + p * 0.7)) {
    s = s.replace(/\b[\w’']+\b/g, (w, at, all) => {
      const to = REFLECT[w.toLowerCase()];
      if (!to) return w;
      const start = !all.slice(0, at).trim() || /[.!?]\s*$/.test(all.slice(0, at)); // the start of a sentence keeps its capital
      return start ? to[0].toUpperCase() + to.slice(1) : to;
    });
  }
  s = lead(s, rng, ['Mm-hm.', 'I hear you.', 'Let’s unpack that.', 'Thank you for sharing that.', 'Interesting.'], 0.3 + p * 0.6);
  // the question at the end is added once for the whole message, outside code (withEnding(), from applyFull)
  return sprinkle(s, p * 0.6, rng, ['*nods slowly*', '*writes something down*', 'Mm-hm.', 'Let’s sit with that.', 'That’s valid.', '*clicks pen*'], { end: false });
}
/** Voices whose every message ends with the same line (the Therapist). */
const ENDINGS = { therapist: THERAPIST_END };
/** Adds a voice's ending once, at the very end of the whole text (after code, never inside it). */
function withEnding(name, text) {
  const end = ENDINGS[name];
  const t = String(text ?? '');
  if (!end || !t.trim() || t.trimEnd().endsWith(end)) return t;
  const tail = t.match(/\s*$/)[0];
  const body = t.replace(/\s+$/, '');
  return `${body}${/[.!?…)*~`>]$/.test(body) ? '' : '.'} ${end}${tail}`;
}
/** Angry dad: everyone sounds disappointed. */
function angrydad(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'oh, hello', hi: 'oh, hi', hey: 'hey. we need to talk', good: 'fine, I guess', great: 'okay', love: 'used to love', fun: 'a waste of time',
    game: 'that game again', games: 'those games again', phone: 'phone (always on that phone)', yes: 'yes, apparently', no: 'no, and that’s final',
    everyone: 'every single one of you', money: 'money (it doesn’t grow on trees)', late: 'late AGAIN', room: 'room (clean it)', friend: '“friend”',
    friends: '“friends”', cool: 'fine', awesome: 'fine', amazing: 'acceptable', server: 'server (I pay for the internet, you know)',
  }, 0.3 + p * 0.7, rng);
  s = lead(s, rng, ['I’m not mad.', 'Sit down.', 'Kiddo…', 'We need to talk.', '*sighs deeply*'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['I’m not angry, I’m just disappointed.', '*sighs*', 'Do you think money grows on trees?', 'Who left the lights on?', 'I expected better.', '*takes off glasses*', 'Go to your room.', 'We’ll talk about this later.', 'I’m not mad. I’m just very, very disappointed.']);
}
/** Flirt: everything is unnecessarily romantic. Cheesy and clean; it never names or mentions anyone. */
function flirt(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'well hello', hi: 'well hi', hey: 'hey there', friend: 'sweetheart', friends: 'sweethearts', good: 'lovely', great: 'simply dreamy',
    nice: 'charming', like: 'adore', love: 'am head over heels for', cute: 'adorable', today: 'this romantic day', tonight: 'this moonlit night', night: 'moonlit night',
    server: 'little corner of my heart', everyone: 'every lovely soul here', chat: 'this romantic chat', yes: 'yes, darling', no: 'no, my sweet', bye: 'farewell, my rose',
  }, 0.3 + p * 0.7, rng);
  s = lead(s, rng, ['Hey there, darling.', '*winks*', 'Well, hello there.', '*slides a rose across the table*', '*fluffs hair*'], 0.3 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['😘', '🌹', '💕', '*winks*', '*blows a kiss*', '*hands you a rose*', '💘', 'Do you have a map? I keep getting lost in this conversation.', 'Was that a shooting star, or just this chat sparkling?', 'Roses are red, this chat is sweet.']);
}
/** Discord mod: sounds like they're about to ban someone. Words only: no case numbers, no fake punishments. */
function discordmod(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    hello: 'listen up', hi: 'listen up', hey: 'hey. stop', yes: 'noted', no: 'denied', okay: 'noted', ok: 'noted', friend: 'member (on thin ice)',
    friends: 'members (on thin ice)', everyone: 'everyone (I’m watching)', joke: 'rule violation', jokes: 'rule violations', fun: 'off-topic content',
    meme: 'off-topic meme', memes: 'off-topic memes', lol: 'lol (noted)', love: 'tolerate', server: 'server (read the rules)', chat: 'chat (keep it civil)',
  }, 0.3 + p * 0.7, rng);
  if (p >= 0.8) s = shoutSome(s, 0.15, rng);
  s = lead(s, rng, ['Hey. Stop.', 'Read the rules.', 'Watch it.', '*sharpens the ban hammer*', 'Alright, that’s enough.'], 0.35 + p * 0.6);
  return sprinkle(s, p * 0.8, rng, ['This is your final warning.', 'Keep it civil.', '*hovers over the ban button*', 'Take it to DMs.', 'Off-topic.', 'One more and you’re out.', '*polishes the ban hammer*', 'Don’t make me turn on slowmode.', 'I’ve seen enough.', 'Read the rules.']);
}


// ---------------- fancy letters, and the LLM voice ----------------
/**
 * Turns "fancy" letters back into plain ones, so voices also work on 𝓯𝓪𝓷𝓬𝔂, ⓑⓤⓑⓑⓛⓔ, ｗｉｄｅ, ꜱᴍᴀʟʟ ᴄᴀᴘꜱ,
 * 🅱🅾🆇 and 🇱🇪🇹🇹🇪🇷🇸 text, which people used to dodge a lock. Links, mentions and code are left alone.
 * A run of exactly two regional-indicator letters is kept: that's a flag (🇳🇱).
 */
const SMALLCAPS_BACK = { ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɢ: 'g', ʜ: 'h', ɪ: 'i', ᴊ: 'j', ᴋ: 'k', ʟ: 'l', ᴍ: 'm', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ǫ: 'q', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z' };
const UPSIDE_BACK = { ɐ: 'a', ɔ: 'c', ǝ: 'e', ɟ: 'f', ƃ: 'g', ɥ: 'h', ı: 'i', ɾ: 'j', ʞ: 'k', ɯ: 'm', ɹ: 'r', ʇ: 't', ʌ: 'v', ʍ: 'w', ʎ: 'y', u: 'n', n: 'u', p: 'd', d: 'p', q: 'b', b: 'q', '¿': '?', '¡': '!', '˙': '.' };
const ZERO_WIDTH = /[​-‍⁠﻿­᠎]/g;
function plainLetters(t) {
  let s = String(t).replace(ZERO_WIDTH, '');
  // regional indicator letters (🇦 = U+1F1E6): two side by side are a flag (🇳🇱) and stay; single ones and longer runs are letters
  s = s.replace(/(?:[\u{1F1E6}-\u{1F1FF}]️?)+/gu, (run) => {
    const letters = [...run.replace(/️/gu, '')];
    if (letters.length === 2) return run;
    return letters.map((c) => String.fromCharCode(97 + c.codePointAt(0) - 0x1F1E6)).join('');
  });
  // negative circled 🅐 (U+1F150) and negative squared 🅰 (U+1F170) letters have no plain form in Unicode
  s = s.replace(/[\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}]️?/gu, (c) => { const cp = c.codePointAt(0); return String.fromCharCode(65 + cp - (cp >= 0x1F170 ? 0x1F170 : 0x1F150)); });
  // NFKC turns 𝐛𝐨𝐥𝐝, 𝓼𝓬𝓻𝓲𝓹𝓽, ⓒⓘⓡⓒⓛⓔⓓ, ｆｕｌｌ ｗｉｄｔｈ and ˢᵘᵖᵉʳ letters into plain ones
  s = s.normalize('NFKC');
  s = s.replace(/[ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/g, (c) => SMALLCAPS_BACK[c] || c);
  // upside-down text (only when most letters are upside down: ɐ and friends are real letters in some languages).
  // It is also written backwards, so it is turned around first.
  const ups = (s.match(/[ɐɔǝɟƃɥıɾʞɯɹʇʌʍʎ]/g) || []).length;
  if (ups >= 3 && ups * 3 >= (s.match(/\p{L}/gu) || []).length) s = [...s].reverse().map((c) => UPSIDE_BACK[c] || c).join('');
  // zalgo: stacked marks are removed (a normal accent, like é, stays unless the text is full of marks)
  const marks = (s.match(/\p{M}/gu) || []).length;
  if (marks && marks * 2 >= (s.match(/\p{L}/gu) || []).length) s = s.normalize('NFD').replace(/\p{M}+/gu, '').normalize('NFC');
  else s = s.replace(/(\P{M})(\p{M}{3,})/gu, '$1');
  return s;
}
/** Plain letters on the text parts only (links, mentions, emoji and code stay exactly as they are). */
function plain(text) {
  const parts = String(text ?? '').split(PROTECT);
  return parts.map((p, n) => (n % 2 === 0 ? plainLetters(p) : p)).join('');
}

/** Sounds like a typical AI chatbot. */
function llm(t, k, rng) {
  const p = level(k);
  let s = swapWords(t, {
    use: 'leverage', uses: 'leverages', using: 'leveraging', look: 'delve', explore: 'delve into', help: 'assist', helps: 'assists', important: 'crucial',
    big: 'significant', show: 'showcase', good: 'robust', great: 'invaluable', nice: 'seamless', easy: 'seamless', many: 'a myriad of', lots: 'a plethora',
    change: 'transformation', changes: 'transformations', think: 'believe', idea: 'perspective', ideas: 'perspectives', world: 'landscape', game: 'gaming landscape',
    problem: 'challenge', problems: 'challenges', try: 'strive', make: 'craft', fix: 'address', start: 'embark on', also: 'additionally', but: 'however,', so: 'therefore',
  }, 0.25 + p * 0.6, rng);
  // the famous long dash, instead of commas
  if (p >= 0.3) s = s.replace(/, (?=\w)/g, (m) => (chance(rng, 0.25 + p * 0.5) ? ' — ' : m));
  if (ctx.first && p >= 0.8 && chance(rng, 0.3)) s = `As an AI language model, I must say: ${s.replace(/^\s+/, '')}`;
  else s = opener(s, rng, ['Great question!', 'Certainly!', 'Absolutely!', 'Of course!', 'You’re absolutely right!', 'What a fascinating thought!', 'I’d be happy to help with that!'], 0.35 + p * 0.6);
  if (ctx.last && s.trim()) {
    if (p >= 0.6 && chance(rng, 0.4)) s = `${s.replace(/\s+$/, '')}\n\n**Key takeaways:**\n- ${pickR(rng, ['It’s a nuanced topic.', 'Context matters.', 'Communication is key.', 'Every situation is unique.'])}\n- ${pickR(rng, ['Results may vary.', 'Balance is essential.', 'There is no one-size-fits-all answer.'])}`;
    if (chance(rng, 0.3 + p * 0.6)) s = `${s.replace(/\s+$/, '')} ${pickR(rng, ['I hope this helps! 😊', 'Let me know if you have any other questions!', 'In conclusion, it’s important to consider all perspectives.', 'Feel free to ask if you’d like me to elaborate further!', 'It’s worth noting that this may vary depending on your specific situation.'])}`;
  }
  return s;
}

// ---------------- /text only (no intensity needed, but it's accepted) ----------------
const SMALL = Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').map((c, n) => [c, 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ'[n]]));
const MORSE = {
  a: '.-', b: '-...', c: '-.-.', d: '-..', e: '.', f: '..-.', g: '--.', h: '....', i: '..', j: '.---', k: '-.-', l: '.-..', m: '--', n: '-.', o: '---', p: '.--.', q: '--.-', r: '.-.', s: '...', t: '-', u: '..-', v: '...-', w: '.--', x: '-..-', y: '-.--', z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.', '.': '.-.-.-', ',': '--..--', '?': '..--..', '!': '-.-.--',
};
const clap = (t, k) => t.trim().split(/\s+/).join(level(k) >= 0.6 ? ' 👏👏 ' : ' 👏 ') + (level(k) >= 0.8 ? ' 👏' : '');
const vaporwave = (t) => [...t].map((c) => (c >= '!' && c <= '~' ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c === ' ' ? '　' : c)).join('');
const morse = (t) => t.toLowerCase().split(/\s+/).map((w) => [...w].map((c) => MORSE[c] || '').filter(Boolean).join(' ')).filter(Boolean).join(' / ');
const binary = (t) => [...Buffer.from(t, 'utf8')].map((b) => b.toString(2).padStart(8, '0')).join(' ');
const smallcaps = (t) => t.replace(/[a-z]/gi, (c) => SMALL[c.toLowerCase()] || c);

/** Voices: usable for locks, UwU-only channels and /text. [label, function] */
const VOICES = {
  uwu: ['UwU', uwu], cat: ['Cat (nya~)', cat], lolcat: ['LOLcat (I can has)', lolcat], pirate: ['Pirate', pirate],
  mock: ['Mocking SpOnGeBoB', mock], caps: ['ALL CAPS', caps], whisper: ['Whisper', whisper], leet: ['L33t speak', leet],
  txt: ['Txt spk (2000s phone)', txt], caveman: ['Caveman', caveman], yoda: ['Yoda', yoda], shakespeare: ['Shakespeare', shakespeare],
  zoomer: ['Zoomer slang', zoomer], keysmash: ['Keysmash', keysmash], emojipasta: ['Emojipasta', emojipasta], zalgo: ['Z̷a̶l̵g̸o̷ (cursed)', zalgo],
  reverse: ['sdrawkcaB', reverse], robot: ['Robot', robot], corporate: ['Corporate speak', corporate], doge: ['Doge (such wow)', doge],
  gman: ['G-Man (Half-Life)', gman], kratos: ['Kratos (God of War)', kratos], glados: ['GLaDOS (Portal)', glados], navi: ['Navi (Hey! Listen!)', navi],
  villager: ['Minecraft villager', villager], simlish: ['Simlish (The Sims)', simlish], souls: ['Dark Souls messages', souls], kirby: ['Kirby (poyo!)', kirby],
  pikachu: ['Pikachu', pikachu], freeman: ['Gordon Freeman (silent)', freeman], narrator: ['The Narrator', narrator], radio: ['Military radio', radio],
  tutorial: ['Game tutorial', tutorial], achievement: ['Achievement unlocked', achievement], announcer: ['Arcade announcer', announcer], nerd: ['Um, actually ☝️🤓', nerd],
  warthunder: ['War Thunder forum', warthunder], drill: ['Drill sergeant', drill], noir: ['Noir detective', noir], villain: ['Villain monologue', villain],
  butler: ['Butler', butler], sports: ['Sports commentator', sports], weather: ['Weather forecast', weather], nature: ['Nature documentary', nature],
  valley: ['Valley girl', valley], surfer: ['Surfer dude', surfer], sus: ['Among Us (sus)', sus], baby: ['Baby talk', baby],
  pig: ['Pig Latin', pig], upside: ['uʍop ǝpısdn (upside down)', upside], bubble: ['Ⓑⓤⓑⓑⓛⓔ ⓛⓔⓣⓣⓔⓡⓢ', bubble], novowels: ['N vwls (no vowels)', novowels],
  miku: ['Hatsune Miku ♪', miku], teto: ['Kasane Teto (fufu~)', teto], action: ['Action movie tough guy', action],
  llm: ['AI chatbot (Great question!)', llm],
  tsundere: ['Tsundere (I-it’s not like…)', tsundere],
  christmas: ['Jolly Christmas (ho ho ho!)', christmas], brainrot: ['Brainrot (no cap, fr fr)', brainrot], french: ['French (oui, mon ami)', french],
  british: ['Bri\'ish (innit, cheers)', british], karen: ['Karen (I want the manager)', karen], therapist: ['Therapist (how does that make you feel?)', therapist],
  angrydad: ['Angry dad (just disappointed)', angrydad], flirt: ['Flirt (hey there, darling 🌹)', flirt], discordmod: ['Discord mod (final warning)', discordmod],
};
/** The newest voices. */
const NEW_VOICES_57 = ['christmas', 'brainrot', 'french', 'british', 'karen', 'therapist', 'angrydad', 'flirt', 'discordmod'];
const NEW_VOICES_38 = ['tsundere'];
const NEW_VOICES_35 = ['llm'];
/** A group of voices. */
const NEW_VOICES_30 = ['miku', 'teto', 'action'];
/** A group of voices. */
const NEW_VOICES_26 = ['warthunder', 'drill', 'noir', 'villain', 'butler', 'sports', 'weather', 'nature', 'valley', 'surfer', 'sus', 'baby', 'pig', 'upside', 'bubble', 'novowels'];
const NEW_VOICES = ['gman', 'kratos', 'glados', 'navi', 'villager', 'simlish', 'souls', 'kirby', 'pikachu', 'freeman', 'narrator', 'radio', 'tutorial', 'achievement', 'announcer', 'nerd'];

/** Autocomplete list for a voice/style option (max 25 shown, filtered by what's typed). */
function choicesFor(typed, names) {
  const q = String(typed || '').toLowerCase().trim();
  const all = names.map((k) => ({ name: (VOICES[k] || STYLES[k])[0], value: k }));
  const hit = q ? all.filter((c) => c.value.includes(q) || c.name.toLowerCase().includes(q)) : all;
  return hit.slice(0, 25);
}
/** Extra styles for /text only. */
const STYLES = { clap: ['Clap 👏 between 👏 words', clap], vaporwave: ['Ｖａｐｏｒｗａｖｅ', vaporwave], morse: ['Morse code', morse], binary: ['Binary', binary], smallcaps: ['Sᴍᴀʟʟ ᴄᴀᴘs', smallcaps] };

/**
 * Apply a voice or style without any length limit. The locks use this: a stack of voices can make a message longer than
 * Discord allows, and troll.js splits the result into several posts instead of cutting it short.
 */
function applyFull(name, text, intensity = 5, rng = Math.random, { ending = true } = {}) {
  const v = VOICES[name] || STYLES[name];
  if (!v) throw new Error(`Unknown voice ${name}`);
  const whole = ['reverse', 'doge', 'morse', 'binary', 'vaporwave', 'clap', 'bubble', 'pig', 'novowels'].includes(name); // these change structure, so links are kept by splitting anyway
  const out = name === 'upside' ? v[1](String(text)) : whole && !HAS_PROTECTED.test(String(text)) ? v[1](String(text), intensity, rng) : onText(text, (part) => (part.trim() ? v[1](part, intensity, rng) : part));
  return ending ? withEnding(name, out) : out; // ending: false when the caller voices a text in pieces (the bot's voice)
}
/** Apply a voice or style. Returns text of at most 2000 characters (/text, echo, the bot's voice). */
function apply(name, text, intensity = 5, rng = Math.random, opts = {}) {
  const out = applyFull(name, text, intensity, rng, opts);
  return out.length > MAX ? `${out.slice(0, MAX - 1)}…` : out;
}

module.exports = {
  VOICES, STYLES, NEW_VOICES, NEW_VOICES_26, NEW_VOICES_38, NEW_VOICES_57, THERAPIST_END, withEnding, NEW_VOICES_30, NEW_VOICES_35, apply, applyFull, level, onText, choicesFor, realLink, hiddenWords, plain, plainLetters,
};
