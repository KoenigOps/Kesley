/**
 * The page "Host it yourself" (/self-host): what somebody needs who wants this bot on a machine of their own, with links to
 * the guides that come with the code. It is there when SELF_HOST_URL in .env has the address of that code; without it there
 * is no page and no link to it, so nobody is sent to a page that isn't open.
 */
const env = () => String(process.env.SELF_HOST_URL || '').trim();
/** The address, tidied, or null when there is none or it isn't an https one. */
function url() {
  let u;
  try { u = new URL(env()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '').replace(/\.git$/, '');
}
/** A guide in the code's folder docs/ (on GitHub the readable page of it); elsewhere the code's own first page. */
const guide = (name, base = url()) => (base && new URL(base).hostname === 'github.com' ? `${base}/blob/main/docs/${name}` : base);
/** The line that fetches the code. */
const clone = (base = url()) => (base && new URL(base).hostname === 'github.com' ? `git clone ${base}.git` : null);

module.exports = { url, guide, clone };
