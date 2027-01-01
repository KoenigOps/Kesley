// ---------- autofill while typing in a text box ----------
// In every text box whose text the bot posts, a sign opens a small list at the cursor that narrows while you type:
//   @ roles and members, # channels, { the placeholders of that box, : the server's emoji and the common ones (from two letters).
// Arrow keys and Enter or Tab (or a tap) pick, Esc closes. What is put in the box is what is saved: Discord's own code
// (<@&123>, <@123>, <#123>, <:name:123>). Under a box with such codes a line says who and what they are.
// Which boxes: every <textarea> except data-fill="off"; a one-line box only for { (when its help names placeholders), and
// for what data-fill says ("{:": also emoji, a title for example). Discord shows no mention in a title.
// The placeholders are the ones that the page itself names: the help of the box, else of its section, else of the module.
// data-fill="@m" is a box for one member: no @ needed, only members in the list, and a text that is nobody is not saved.
// Nothing is asked before the first sign is typed (or a box holds a code): names.json once, members.json per search.
(function () {
  'use strict';
  var doc = document; var gid = (location.pathname.match(/^\/servers\/(\d{15,25})/) || [])[1];
  if (!gid) return;
  var ver = (doc.querySelector('script[src*="/static/autofill.js"]') || { src: '' }).src.split('?')[1] || ''; ver = ver ? '?' + ver : '';
  var esc = function (s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
  var json = function (url) { return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }); };
  var low = function (s) { return String(s || '').toLowerCase(); };
  var CODE = /<(@&|@!?|#)(\d{15,25})>|<(a?):(\w{2,32}):(\d{15,25})>/g;

  // ---------- what there is to pick ----------
  var known = { role: {}, channel: {}, user: {} }; var roles = []; var channels = []; var emoji = [];
  var namesAsked = null; var emojiAsked = null; var searches = {};
  function loadNames() {
    return namesAsked || (namesAsked = json('/servers/' + gid + '/names.json').then(function (m) {
      if (!m) { namesAsked = null; return; }
      roles = m.r.map(function (r) { known.role[r[0]] = r[1]; return { name: r[1], sign: '@', color: r[2] ? '#' + r[2] : '', kind: 'role', code: '<@&' + r[0] + '>' }; });
      channels = m.c.map(function (c) { known.channel[c[0]] = c[1]; return { name: c[1], sign: '#', kind: { v: 'voice', s: 'stage', f: 'forum', a: 'news' }[c[2]] || '', code: '<#' + c[0] + '>' }; });
      share();
    }));
  }
  function loadEmoji() {
    return emojiAsked || (emojiAsked = Promise.all([json('/servers/' + gid + '/pick-emoji.json'), json('/static/emoji-common.json' + ver)]).then(function (out) {
      (out[0] || []).forEach(function (e) { emoji.push({ name: e[1], sign: ':', kind: 'this server', img: url(e[0], e[2]), code: '<' + (e[2] ? 'a' : '') + ':' + e[1] + ':' + e[0] + '>' }); });
      (out[1] || []).forEach(function (g) { g.e.forEach(function (e) { emoji.push({ name: e[1], sign: '', char: e[0], kind: '', code: e[0] }); }); });
    }));
  }
  var url = function (id, moving) { return 'https://cdn.discordapp.com/emojis/' + id + '.' + (moving && !calm() ? 'gif' : 'png') + '?size=48'; };
  var calm = function () { return doc.documentElement.hasAttribute('data-a11y-calm') || matchMedia('(prefers-reduced-motion: reduce)').matches; };
  /** The live preview draws the names too. */
  function share() {
    var p = window.__preview; if (!p || !p.names) return;
    ['role', 'channel', 'user'].forEach(function (k) { for (var id in known[k]) if (known[k][id] && p.names[k]) p.names[k][id] = known[k][id]; });
    p.redraw();
  }

  // ---------- the placeholders of a box ----------
  var WORDS = { user: 'mentions the member', username: 'their username', nickname: 'their name here', server: 'the server’s name', channel: 'the channel', memberCount: 'how many members', level: 'the level', reason: 'the reason', staff: 'the staff member', time: 'the time', link: 'the link', count: 'the number', amount: 'the amount', item: 'the item', price: 'the price', balance: 'what they have left' };
  var HELP = '.help, .panel-desc, .muted, .qhelp-text, small, label';
  function braces(text, out) {
    var m; var re = /\{([A-Za-z][\w.]{0,40})(:(?:[^{}\n]|\{\w+\}){1,60})?\}/g;
    while ((m = re.exec(text))) if (!out.some(function (o) { return o.name === m[1]; })) out.push({ name: m[1], sign: '{', kind: WORDS[m[1]] || '', code: m[0] });
    return out;
  }
  function placeholders(box) {
    var out = []; var at = box;
    while (!out.length && (at = at.parentElement) && at !== doc.body) {
      Array.prototype.forEach.call(at.querySelectorAll(HELP), function (x) {
        // the help of another box is not this box's help
        var f = x.closest('.field, .row-cell, .b-field'); if (f && !f.contains(box)) return;
        braces(x.textContent, out);
      });
      if (at.matches('form, section, .panel, main')) break;
    }
    if (!out.length) { var d = doc.getElementById('module-desc'); if (d) braces(d.textContent, out); }
    if (out.length || box.tagName === 'TEXTAREA') braces((box.placeholder || '') + ' ' + box.defaultValue, out);
    return out;
  }
  /** Which signs work in this box: "@#{:" or fewer, '' for none. */
  function signs(box) {
    if (!box || box.readOnly || box.disabled) return '';
    var d = box.getAttribute('data-fill'); if (d === 'off') return '';
    if (box.tagName === 'TEXTAREA') return d || '@#{:';
    if (box.tagName !== 'INPUT' || box.type !== 'text' || /^emoji/.test(box.getAttribute('data-picker') || '') || box.closest('.combo, .pick-sheet')) return '';
    if (d) return d;
    // only when its own help, example or first text names one: a time or an address next to a message takes none
    var f = box.closest('.field, .row-cell, .b-field'); var own = box.placeholder + ' ' + box.defaultValue;
    if (f) Array.prototype.forEach.call(f.querySelectorAll(HELP), function (x) { own += ' ' + x.textContent; });
    return braces(own, []).length ? '{' : '';
  }

  // ---------- what is being typed ----------
  var START = '(?:^|[\\s(\\[*_~|>"“‘/-])';
  var FORMS = [['{', /\{([\w.]{0,40})$/], ['@', new RegExp(START + '@([^\\n@#<>{}:]{0,32})$')], ['#', new RegExp(START + '#([^\\s@#<>{}]{0,50})$')], [':', new RegExp(START + ':([\\w+-]{2,32})$')]];
  var single = function (box) { return box.getAttribute('data-fill') === '@m'; };
  function typed(box) {
    if (single(box)) { var name = box.value.replace(/^\s*@?/, ''); return name && !/^<@|^\d{5}/.test(name) ? { sign: '@', q: name.slice(0, 33), from: 0, to: box.value.length } : null; }
    var at = box.selectionStart; if (at !== box.selectionEnd) return null;
    var before = box.value.slice(Math.max(0, at - 60), at); var may = signs(box);
    for (var i = 0; i < FORMS.length; i++) {
      var m = may.indexOf(FORMS[i][0]) >= 0 && FORMS[i][1].exec(before);
      if (m) return { sign: FORMS[i][0], q: m[1], from: at - m[1].length - 1, to: at };
    }
    return null;
  }
  /** 0 starts with it, 1 a word in it does, 2 it is somewhere in it; -1 no. */
  function score(name, q) { var n = low(name); var at = n.indexOf(q); return !q || !at ? 0 : at < 0 ? -1 : /[a-z0-9]/.test(n.charAt(at - 1)) ? 2 : 1; }
  function best(list, q) {
    return list.map(function (it, n) { return { it: it, s: Math.max(score(it.name, q), -1), n: n, u: it.user ? score(it.user, q) : -1 }; })
      .map(function (x) { if (x.s < 0 || (x.u >= 0 && x.u < x.s)) x.s = x.u; return x; })
      .filter(function (x) { return x.s >= 0; }).sort(function (a, b) { return a.s - b.s || a.n - b.n; }).map(function (x) { return x.it; });
  }

  // ---------- the list ----------
  var pop = doc.createElement('div'); pop.className = 'af-pop'; pop.hidden = true;
  pop.innerHTML = '<ul class="af-list" id="af-list" role="listbox" aria-label="Suggestions"></ul><p class="af-hint" hidden></p>';
  var ul = pop.firstChild; var hint = pop.lastChild;
  var live = doc.createElement('p'); live.className = 'af-live'; live.setAttribute('role', 'status');
  var cur = null; // { box, t, items, on, moved }
  function close() {
    if (!cur) return;
    ['aria-controls', 'aria-activedescendant'].forEach(function (a) { cur.box.removeAttribute(a); });
    cur = null; pop.hidden = true; live.textContent = '';
  }
  function draw() {
    ul.innerHTML = cur.items.map(function (it, n) {
      var pic = it.img ? '<img src="' + esc(it.img) + '" alt="" width="20" height="20">' : it.char ? '<span class="af-char">' + esc(it.char) + '</span>' : it.color ? '<span class="af-dot" data-n="' + n + '"></span>' : '';
      return '<li role="option" id="af-' + n + '" data-n="' + n + '" aria-selected="' + (n === cur.on) + '">' + pic + '<span class="af-name">' + esc((it.char || it.sign === '{' ? '' : it.sign) + (it.sign === '{' ? it.code : it.name)) + '</span>' + (it.user || it.kind ? '<span class="af-kind">' + esc(it.user && it.user !== it.name ? it.user : it.kind) + '</span>' : '') + '</li>';
    }).join('');
    Array.prototype.forEach.call(ul.querySelectorAll('.af-dot'), function (d) { d.style.background = cur.items[d.getAttribute('data-n')].color; });
    var h = cur.t.sign === '@' && !cur.t.q ? 'Keep typing to find a member.' : ''; hint.hidden = !h; hint.textContent = h;
    pop.hidden = false; mark(cur.on); place();
  }
  function mark(n) {
    cur.on = n;
    Array.prototype.forEach.call(ul.children, function (li, k) { li.setAttribute('aria-selected', String(k === n)); if (k === n) li.scrollIntoView({ block: 'nearest' }); });
    if (n >= 0) cur.box.setAttribute('aria-activedescendant', 'af-' + n); else cur.box.removeAttribute('aria-activedescendant');
  }
  /** Under the line with the cursor; above it when there is no room (a phone's keyboard takes half the screen). */
  function place() {
    var box = cur.box; var r = box.getBoundingClientRect(); var cs = getComputedStyle(box); var x = 0; var y = r.height; var line = 20;
    var z = pop.offsetWidth ? pop.getBoundingClientRect().width / pop.offsetWidth : 1; // the bigger text sizes zoom the page: its px are not the screen's
    if (Math.abs(z - 1) < 0.02) z = 1;
    if (box.tagName === 'TEXTAREA') {
      var twin = doc.createElement('div');
      ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'paddingTop', 'paddingLeft', 'paddingRight', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'tabSize', 'textIndent'].forEach(function (k) { twin.style[k] = cs[k]; });
      twin.style.cssText += ';position:absolute;visibility:hidden;top:0;left:-9999px;white-space:pre-wrap;overflow-wrap:break-word;border-style:solid;width:' + (box.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)) + 'px';
      twin.textContent = box.value.slice(0, cur.t.from); var dot = doc.createElement('span'); dot.textContent = '@'; twin.appendChild(dot); doc.body.appendChild(twin);
      x = dot.offsetLeft * z; line = (dot.offsetHeight || 20) * z; y = Math.min(r.height, Math.max(0, (dot.offsetTop - box.scrollTop) * z + line)); twin.remove();
    }
    var vv = window.visualViewport; var top0 = vv ? vv.offsetTop : 0; var high = vv ? vv.height : innerHeight; var wide = doc.documentElement.clientWidth;
    wide = Math.min(wide, vv ? vv.width : wide); var w = Math.min(340 * z, wide - 16); pop.style.width = w / z + 'px';
    var below = top0 + high - (r.top + y) - 12; var above = r.top + y - line - top0 - 12; var up = below < 180 && above > below;
    ul.style.maxHeight = Math.max(96, Math.min(300, (up ? above : below) / z - (hint.hidden ? 0 : 30))) + 'px';
    pop.style.left = pop.style.top = '0'; var zero = pop.getBoundingClientRect();
    pop.style.left = (Math.max(8, Math.min(wide - w - 8, r.left + x)) - zero.left) / z + 'px';
    pop.style.top = ((up ? r.top + y - line - pop.offsetHeight * z - 4 : r.top + y + 4) - zero.top) / z + 'px';
  }
  function items(t) {
    var q = low(t.q);
    if (t.sign === '{') return best(cur.own || (cur.own = placeholders(cur.box)), q).slice(0, 30);
    if (t.sign === '#') return best(channels, q).slice(0, 30);
    if (t.sign === ':') return best(emoji, q).slice(0, 30);
    // a text with a space in it is only still a name when a name starts that way
    var all = best((single(cur.box) ? [] : roles).concat(q ? searches[q] || nearest(q) : []), q);
    return (/\s/.test(q) ? all.filter(function (it) { return !low(it.name).indexOf(q); }) : all).slice(0, 30);
  }
  /** The members found for a shorter text, until the answer for this one is there. */
  function nearest(q) { for (var n = q.length - 1; n > 0; n--) if (searches[q.slice(0, n)]) return searches[q.slice(0, n)]; return []; }
  function show() {
    var was = cur.items && cur.moved && cur.items[cur.on]; var list = items(cur.t);
    if (!list.length) { if (cur.items) { cur.items = null; pop.hidden = true; mark(-1); live.textContent = ''; } return; }
    cur.items = list; var n = was ? list.map(function (x) { return x.code; }).indexOf(was.code) : -1;
    cur.on = n >= 0 ? n : cur.t.q || cur.t.sign === '{' ? 0 : -1; if (n < 0) cur.moved = false;
    cur.box.setAttribute('aria-controls', 'af-list'); draw();
    live.textContent = list.length + (list.length === 1 ? ' suggestion' : ' suggestions') + ', arrow keys to choose, Enter to pick';
  }
  var timer = null;
  function members(q) {
    clearTimeout(timer); if (!q || searches[q] || q.length > 32) return;
    var box = cur.box; timer = setTimeout(function () {
      json('/servers/' + gid + '/members.json?q=' + encodeURIComponent(q)).then(function (m) {
        if (!m) return;
        searches[q] = m.m.map(function (r) { known.user[r[0]] = r[1]; return { name: r[1], user: r[2], sign: '@', kind: r[3] ? 'bot' : 'member', code: '<@' + r[0] + '>' }; });
        if (cur && cur.box === box && cur.t.sign === '@') show();
      });
    }, 180);
  }
  var shut = null; // after Esc: this sign stays quiet until another one is typed
  function look(box) {
    var t = typed(box);
    if (!t || (shut && shut.box === box && shut.from === t.from)) { if (!t) shut = null; return close(); }
    if (!cur || cur.box !== box || cur.t.from !== t.from || cur.t.sign !== t.sign) { close(); cur = { box: box, t: t, items: null, on: -1, moved: false }; }
    cur.t = t; var mine = cur; var again = function () { if (cur === mine) show(); };
    var home = box.closest('dialog') || doc.body; if (pop.parentNode !== home) { home.appendChild(pop); home.appendChild(live); } // a pop-up form lies over the rest of the page
    if (t.sign === '@' || t.sign === '#') loadNames().then(again);
    if (t.sign === ':') loadEmoji().then(again);
    show();
    if (t.sign === '@') members(low(t.q).trim());
  }
  function pick(n) {
    var it = cur.items[n]; var box = cur.box; var t = cur.t; var text = it.code + (t.sign === '{' || box.value.charAt(t.to) === ' ' ? '' : ' ');
    var to = t.sign === '{' && box.value.charAt(t.to) === '}' ? t.to + 1 : t.to; var room = box.maxLength > 0 ? box.maxLength : 1e9;
    if (single(box)) text = it.code;
    close();
    if (box.value.length - (to - t.from) + text.length > room) { note(box, 'There is no room for this here (' + room + ' characters at most).'); return; }
    box.focus(); box.setSelectionRange(t.from, to);
    var done = false; try { done = doc.execCommand('insertText', false, text); } catch (e) { done = false; } // this way Ctrl+Z works
    if (!done) { box.setRangeText(text, t.from, to, 'end'); box.dispatchEvent(new Event('input', { bubbles: true })); }
    under(box);
  }

  // ---------- the line under a box: who and what the codes are ----------
  /** A box for one member holds somebody, or the form is not sent (the browser says why). */
  function check(box) { if (single(box)) box.setCustomValidity(!box.value.trim() || /^\s*(<@!?\d{15,25}>|\d{15,25})\s*$/.test(box.value) ? '' : 'Pick a member from the list that opens while you type.'); }
  var lines = new WeakMap(); var warned = null;
  function note(box, text) { warned = { box: box, text: text }; under(box); }
  function under(box) {
    var found = []; var m; var ask = []; var need = false; CODE.lastIndex = 0;
    var text = /[<]/.test(box.value) && signs(box) ? box.value : '';
    while ((m = CODE.exec(text)) && found.length < 25) {
      if (found.some(function (f) { return f.code === m[0]; })) continue;
      if (m[5]) { found.push({ code: m[0], img: url(m[5], m[3]), text: ':' + m[4] + ':' }); continue; }
      var kind = m[1] === '#' ? 'channel' : m[1] === '@&' ? 'role' : 'user'; var name = known[kind][m[2]];
      if (name === undefined) { if (kind === 'user') ask.push(m[2]); else need = true; }
      found.push({ code: m[0], gone: name === '' || (kind !== 'user' && name === undefined && roles.length > 0), text: name ? (kind === 'channel' ? '#' : '@') + name : name === undefined && (kind === 'user' || !roles.length) ? '…' : 'a ' + (kind === 'user' ? 'member' : kind) + ' that is not here' });
    }
    if (need && !roles.length) loadNames().then(function () { if (roles.length) under(box); });
    if (ask.length) {
      var ids = ask.filter(function (id) { return !asked[id]; });
      if (ids.length) { ids.forEach(function (id) { asked[id] = 1; }); json('/servers/' + gid + '/members.json?ids=' + ids.join(',')).then(function (out) { ((out && out.m) || []).forEach(function (r) { known.user[r[0]] = r[1]; }); share(); boxes().forEach(under); }); }
    }
    var p = lines.get(box); var warn = warned && warned.box === box ? warned.text : '';
    if (!found.length && !warn) { if (p) { p.remove(); lines.delete(box); } return; }
    if (!p) { p = doc.createElement('p'); p.className = 'af-under'; p.setAttribute('data-nodirty', ''); box.after(p); lines.set(box, p); }
    p.innerHTML = (warn ? '<span class="af-warn">' + esc(warn) + '</span>' : '') + (found.length ? (single(box) ? '' : '<span class="af-in">In this text:</span>') + found.map(function (f) { return '<span class="af-tag' + (f.gone ? ' af-gone' : '') + '">' + (f.img ? '<img src="' + esc(f.img) + '" alt="" width="18" height="18">' : '') + esc(f.text) + '</span>'; }).join('') : '');
  }
  var asked = {};
  var boxes = function (scope) { return Array.prototype.filter.call((scope || doc).querySelectorAll('textarea, input[type="text"]'), function (b) { return !b.closest('template') && /<[@#a:]/.test(b.value); }); };

  // ---------- the page ----------
  var css = doc.createElement('link'); css.rel = 'stylesheet'; css.href = '/static/autofill.css' + ver; doc.head.appendChild(css);
  var isBox = function (el) { return el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text')); };
  doc.addEventListener('input', function (e) { if (!isBox(e.target)) return; warned = null; check(e.target); look(e.target); if (lines.has(e.target) || /<[@#a:]/.test(e.target.value)) under(e.target); });
  doc.addEventListener('keydown', function (e) {
    if (!cur || !cur.items || e.target !== cur.box || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    var n = cur.items.length; var stop = function () { e.preventDefault(); e.stopPropagation(); };
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { stop(); cur.moved = true; mark(e.key === 'ArrowDown' ? (cur.on + 1) % n : (cur.on <= 0 ? n : cur.on) - 1); }
    else if (e.key === 'Escape') { stop(); shut = { box: cur.box, from: cur.t.from }; close(); }
    else if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && cur.on >= 0) { stop(); pick(cur.on); }
  }, true);
  doc.addEventListener('keyup', function (e) { if (cur && e.target === cur.box && /^(Arrow(Left|Right)|Home|End)$/.test(e.key)) look(cur.box); });
  pop.addEventListener('mousedown', function (e) { e.preventDefault(); }); // the box keeps the cursor (and a phone its keyboard)
  pop.addEventListener('click', function (e) { var li = e.target.closest('li'); if (li && cur) pick(Number(li.getAttribute('data-n'))); });
  doc.addEventListener('focusout', function (e) { if (cur && e.target === cur.box) setTimeout(function () { if (cur && doc.activeElement !== cur.box) close(); }, 150); });
  doc.addEventListener('mousedown', function (e) { if (cur && e.target === cur.box) close(); });
  addEventListener('scroll', function (e) { if (cur && cur.items && !(e.target.nodeType === 1 && pop.contains(e.target))) place(); }, true);
  addEventListener('resize', function () { if (cur && cur.items) place(); });
  var all = function () { boxes().forEach(under); };
  doc.addEventListener('reset', function () { setTimeout(all, 0); }); doc.addEventListener('form:restore', function () { setTimeout(all, 0); });
  all();
  window.__autofill = { signs: signs, placeholders: placeholders, under: all };
})();
