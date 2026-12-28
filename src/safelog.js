/**
 * What the bot's log may say. An error of Discord's library carries the whole message that was refused, and the address it went
 * to, which can hold a webhook's key: both are more than a log needs, and people paste their log somewhere to ask for help.
 * console.error() and console.warn() print an error as: where it happened, its number and state, and the address without keys.
 */
const KEYS = [[/(webhooks\/\d+\/)[\w-]+/g, '$1…'], [/(interactions\/\d+\/)[^/\s"']+/g, '$1…'], [/\b[MNO][\w-]{22,28}\.[\w-]{5,8}\.[\w-]{25,}/g, '…'],
  [/\bbk_[\w-]{8,}/g, 'bk_…'], [/\b(Bearer|DeepL-Auth-Key)(\s+)[\w.:~+/=-]{16,}/g, '$1$2…'], [/([?&](?:api_?key|auth_?key|key|token|secret|access_token)=)[^&\s"'#]+/gi, '$1…']];
const mask = (text) => KEYS.reduce((t, [re, to]) => t.replace(re, to), String(text));

function describe(err, depth = 0) {
  const lines = [err.stack || `${err.name}: ${err.message}`];
  const more = [['code', err.code], ['status', err.status], ['method', err.method], ['url', err.url]].filter(([, v]) => ['string', 'number'].includes(typeof v)).map(([k, v]) => `${k} ${v}`);
  if (more.length) lines.push(`  (${more.join(', ')})`);
  if (err.cause instanceof Error && depth < 3) lines.push(`  because of: ${describe(err.cause, depth + 1)}`);
  return mask(lines.join('\n'));
}
const tidy = (x) => (x instanceof Error ? describe(x) : typeof x === 'string' ? mask(x) : x);

for (const name of ['error', 'warn']) {
  const print = console[name];
  if (print.tidied) continue;
  console[name] = (...args) => print.apply(console, args.map(tidy));
  console[name].tidied = true;
}

module.exports = { describe, mask };
