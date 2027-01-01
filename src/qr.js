'use strict';
/**
 * /image qr: makes a QR code of a text, or reads the one in a picture.
 * Made with qrcode-generator (MIT), read with jsQR (Apache-2.0), both from npm.
 *
 * What a code says is shown as plain text to the member who asked and nobody else, never as a link to press. Codes are used for
 * scams, so links on the scam lists are named, and so is the code of Discord's own login page: whoever scans one that somebody
 * sent them hands over their account.
 */
const qrcode = require('qrcode-generator');
const T = require('./imagetools');

const fail = (msg) => Object.assign(new Error(msg), { expose: true });
qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];

async function make(text, job) {
  let q = null;
  for (const level of ['M', 'L']) { try { q = qrcode(0, level); q.addData(text, 'Byte'); q.make(); break; } catch { q = null; } }
  if (!q) throw fail('That is too much text for a QR code. Make it shorter.');
  await job.check();
  const n = q.getModuleCount(); const edge = 4; const px = Math.max(4, Math.floor(640 / (n + edge * 2))); const side = (n + edge * 2) * px;
  const fr = Buffer.alloc(side * side * 4, 255);
  for (let r = 0; r < n; r += 1) for (let c = 0; c < n; c += 1) {
    if (!q.isDark(r, c)) continue;
    for (let y = 0; y < px; y += 1) { const from = (((r + edge) * px + y) * side + (c + edge) * px) * 4; for (let x = 0; x < px; x += 1) { fr[from + x * 4] = 0; fr[from + x * 4 + 1] = 0; fr[from + x * 4 + 2] = 0; } }
  }
  return T.encode({ w: side, h: side, frames: [fr], delays: [100], animated: false }, { format: 'png' });
}

/** The text of the QR code in a picture, or null. Tried at a few sizes: a big photo is read best when it is smaller. */
async function read(buf, job) {
  const jsQR = require('jsqr'); const find = jsQR.default || jsQR;
  for (const maxSide of [640, 1024, 320]) {
    await job.check();
    const { w, h, frames: [fr] } = await T.decode(buf, { maxSide, maxFrames: 1 });
    // on white, with a white edge: a code cut out tightly (or see-through) can't be found without one
    const e = Math.round(Math.max(w, h) * 0.06) + 4; const W = w + e * 2; const H = h + e * 2; const d = new Uint8ClampedArray(W * H * 4).fill(255);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { const s = (y * w + x) * 4; const t = ((y + e) * W + x + e) * 4; const a = fr[s + 3] / 255; for (let c = 0; c < 3; c += 1) d[t + c] = fr[s + c] * a + 255 * (1 - a); }
    const hit = find(d, W, H, { inversionAttempts: 'attemptBoth' });
    if (hit?.data) return hit.data;
  }
  return null;
}

const plain = (s) => require('./textdraw').safe(String(s), { oneLine: false, max: 1500 });
/** On one line under a code we made: as code, so it is no link and pings nobody. */
const shown = (s) => { const t = plain(s).replace(/\s+/g, ' ').replace(/`/g, 'ˋ'); return `\`${t.length > 150 ? `${t.slice(0, 149)}…` : t}\``; };
const LOGIN = /^https?:\/\/(?:[\w-]+\.)*(?:discord(?:app)?\.com|discord\.gg)\/ra\//i;
/** The private answer. i: for the server's lists and channel. */
function words(text, i) {
  if (text === null) return '🔍 I can’t find a QR code in that picture. Try a sharper picture, or cut it out first with `/image resize`.';
  const t = plain(text).trim();
  if (!t) return '🔍 There is a QR code, but it has no text in it.';
  const problem = require('./modules/automod').textProblem(i.guildId, i.channel, t);
  if (problem === 'a word the bot never repeats') return '🚫 I found a QR code, but it has a word the bot never repeats.';
  const out = ['**This QR code says:**', `\`\`\`\n${t.replace(/```/g, 'ˋˋˋ')}\n\`\`\``];
  if (LOGIN.test(t)) out.push('🚨 **Don’t scan this.** It is a Discord login code: if you scan it in the app, whoever made it gets into your account.');
  else if (problem === 'a scam or phishing link') out.push('🚨 **Don’t open this.** That link is on the scam list.');
  else if (/^https?:\/\//i.test(t)) { let host = ''; try { host = new URL(t).hostname; } catch { /* no address */ } out.push(`-# ${host ? `It goes to ${host.replace(/[`*_~|]/g, '')}. ` : ''}Only open it when you know who it is from.`); }
  return out.join('\n');
}
module.exports = { make, read, words, shown };
