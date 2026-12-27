/**
 * Pages for members without everything ("look + download").
 *
 * Someone with Manage Server, or Edit on every column of the access grid, gets every page exactly as before: this
 * file does nothing for them. For everyone else a server page is finished here, after its template drew it:
 *
 *   1. A form that posts to an address this member may not post to is switched off by the browser itself: its
 *      contents sit in a <fieldset disabled>, so no field can be changed, no button pressed and nothing is sent, also
 *      without scripts and with the keyboard. A button that sends its form somewhere else (formaction) is switched
 *      off on its own when that address is closed to them. Forms that only look (GET: filters, search, pages) and
 *      downloads stay as they are.
 *   2. A link to a page of this server that this member may not open is no link any more (no address, not reachable
 *      with Tab, marked aria-disabled): nothing is offered that the door would refuse.
 *   3. When the page itself is view-only for them (View but not Edit on its column): a note on top, "You can look at
 *      this page but not change it.", and <body data-view-only>, which keeps the unsaved-changes bar and the pickers
 *      closed (the scripts read it).
 *
 * "May not" is never decided here: every address is asked at the same door as the request itself (server.js gives
 * mayGet / mayPost, which find the route of that address and ask its own gate). So a new page or button needs no line
 * in its template to be right for a view-only member, and this file can't disagree with the routes.
 *
 * This is how the page LOOKS. It is not the protection: every request is refused at the door, whatever the page showed.
 * A page that shows a secret must not hand it to its template at all for someone who can only look (Server settings
 * does that for the HTTP events address and token): nothing here tries to cut a secret out of finished HTML.
 */
const NOTE = '<div class="notice view-only-note" role="note" data-view-only-note><b>You can look at this page but not change it.</b> '
  + 'Your access to this part of the dashboard is view-only. An Administrator of this server can give you Edit.</div>';

const attr = (attrs, name) => (new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs) || new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i').exec(attrs) || [])[1];
const unescape = (s) => String(s).replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&#x26;/gi, '&');

/**
 * The page for this member. opts: { guildId, here (the address of the page), mayGet(pathAndQuery), mayPost(path),
 * viewOnly }.
 */
function tailor(html, opts) {
  if (typeof html !== 'string' || !html) return html;
  const { guildId, here = '', mayGet, mayPost, viewOnly = false } = opts;
  const base = `/servers/${guildId}`;
  const ours = (address) => address === base || address.startsWith(`${base}/`) || address.startsWith(`${base}?`) || address.startsWith(`${base}#`);
  const pathOf = (address) => address.split('#')[0].split('?')[0];

  // 1. forms that post where this member may not post
  let out = html.replace(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi, (all, attrs, inner) => {
    if (!/\bmethod\s*=\s*["']?post\b/i.test(attrs)) return all;
    const raw = attr(attrs, 'action');
    const action = raw === undefined || raw === '' ? here : unescape(raw);
    if (!ours(action)) return all; // not this server's: their own look (/look), an account page
    if (!mayPost(pathOf(action))) return `<form${attrs} data-view-only-form><fieldset disabled class="view-only-set">${inner}</fieldset></form>`;
    // the form itself is theirs: a button that sends it to another address may still be closed
    const body = inner.replace(/<(button|input)\b([^>]*?)\sformaction\s*=\s*"([^"]*)"([^>]*)>/gi, (tag, el, before, target, after) => {
      const to = unescape(target);
      return ours(to) && !mayPost(pathOf(to)) && !/\sdisabled\b/i.test(before + after) ? `<${el}${before} disabled data-no-access formaction="${target}"${after}>` : tag;
    });
    return body === inner ? all : `<form${attrs}>${body}</form>`;
  });

  // 2. links to pages of this server that are closed to them
  out = out.replace(/<a\b([^>]*?)\shref\s*=\s*"([^"]*)"([^>]*)>/gi, (tag, before, href, after) => {
    const to = unescape(href);
    if (!ours(to) || mayGet(to.split('#')[0])) return tag;
    return `<a${before} data-no-access aria-disabled="true"${after}>`;
  });

  // 3. the page itself is view-only
  if (viewOnly) {
    out = out.replace(/<body(?=[\s>])/i, '<body data-view-only');
    // the note opens the page's own column (the layout of every server page); a page without it gets it on top of <main>
    const marks = ['<div class="page-main">', '<div class="module-page">', '<div class="modules page-main">'];
    const mark = marks.map((m) => [m, out.indexOf(m)]).filter(([, i]) => i !== -1).sort((a, b) => a[1] - b[1])[0];
    if (mark) out = `${out.slice(0, mark[1] + mark[0].length)}\n${NOTE}${out.slice(mark[1] + mark[0].length)}`;
    else out = out.replace(/(<main\b[^>]*>)/i, `$1\n${NOTE}`);
  }
  return out;
}

/** From now on this response finishes its pages for this member (res.render and its callback form both). */
function wrap(req, res, opts) {
  if (res.tailored) { res.tailored.viewOnly = res.tailored.viewOnly || Boolean(opts.viewOnly); return; }
  res.tailored = { ...opts };
  const render = res.render.bind(res);
  const finish = (html) => tailor(html, { ...res.tailored, guildId: req.guild?.id || req.params.guildId, here: req.path });
  res.render = (view, data, done) => {
    if (typeof data === 'function') { done = data; data = undefined; }
    if (typeof done === 'function') return render(view, data, (err, html) => done(err, err ? html : finish(html)));
    return render(view, data, (err, html) => (err ? req.next(err) : res.send(finish(html))));
  };
}

module.exports = { tailor, wrap, NOTE };
