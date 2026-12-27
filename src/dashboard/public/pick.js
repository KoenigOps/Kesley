// ---------- channel, role and emoji pickers ----------
// One component for every field that takes a channel, a role or an emoji. It is progressive enhancement: the page still
// holds the normal <select>, tick list (.picker) or text box, which posts exactly what it always posted and which the
// server checks as before. This script hides that field and draws a button (or chips) in its place:
//   - a channel shows its icon by kind, its category as a muted prefix and its #name; channels the bot can't see are
//     greyed and can't be picked, channels it can't post in carry a warning (the setup guide's own check);
//   - a role shows its colour and @name; where the setting hands the role out, a role above the bot's own is marked;
//   - an emoji box gets a button that opens the server's own emoji and about 300 common ones (the box itself still
//     takes anything typed or pasted, and stores what it stored before).
// The list opens under the field on a computer and as a full-screen sheet on a phone. Search as you type, arrow keys,
// Enter, Esc; a combobox with a listbox and a live count, like the quick jump. What a picker draws around a name (kind,
// category, marks, colours) comes from /servers/<id>/pick.json, fetched once per page and kept by the browser (ETag); the
// names themselves are the ones already in the page. Nothing is asked from the server while typing.
(function () {
  'use strict';
  var doc = document; var root = doc.documentElement;
  var gid = (location.pathname.match(/^\/servers\/(\d{15,25})/) || [])[1] || '';
  var esc = function (s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); };
  var use = function (id, cls) { return '<svg class="ic' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + id + '"/></svg>'; };
  var svg = function (d) { return '<svg class="pick-kind" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>'; };
  var KIND = {
    t: { name: 'text channel', icon: svg('<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>') },
    a: { name: 'announcement channel', icon: svg('<path d="M3 11v2a1 1 0 0 0 1 1h3l6 4V6L7 10H4a1 1 0 0 0-1 1zM16.5 9a4 4 0 0 1 0 6"/>') },
    v: { name: 'voice channel', icon: svg('<path d="M4 10v4h4l5 4V6l-5 4H4zM16 9.5a3.5 3.5 0 0 1 0 5M18.5 7a7 7 0 0 1 0 10"/>') },
    s: { name: 'stage channel', icon: svg('<circle cx="12" cy="10" r="3"/><path d="M6 20a6 6 0 0 1 12 0M6 5.5a8 8 0 0 0 0 9M18 5.5a8 8 0 0 1 0 9"/>') },
    f: { name: 'forum', icon: svg('<path d="M4 5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM18 9h2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-1v3l-4-3h-2"/>') },
    c: { name: 'category', icon: svg('<path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7z"/>') },
  };
  var WORD = { channel: ['channel', 'channels'], role: ['role', 'roles'], emoji: ['emoji', 'emoji'] };
  var ABOVE = 'The bot’s own role is not above this role, so the bot can’t give it. Move the bot’s role higher in Discord (Server Settings → Roles).';
  var isPhone = function () { return window.matchMedia('(max-width: 640px)').matches; };
  var calm = function () { return root.hasAttribute('data-a11y-calm') || window.matchMedia('(prefers-reduced-motion: reduce)').matches; };
  var fire = function (el, type) { el.dispatchEvent(new Event(type, { bubbles: true })); };
  var uid = 0;

  // ---------- what the server knows about the channels and roles (asked once per page; the names are in the page) ----------
  var meta = null; var metaAsked = null; var waiting = [];
  var chan = {}; var role = {}; var order = {};
  function loadMeta() {
    if (metaAsked || !gid) return metaAsked;
    metaAsked = fetch('/servers/' + gid + '/pick.json', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (m) {
        if (!m || !Array.isArray(m.c)) return;
        meta = m;
        m.c.forEach(function (row, n) { chan[row[0]] = { kind: row[1], cat: row[2] >= 0 ? m.cats[row[2]] || '' : '', mark: row[3], why: (m.why || {})[row[0]] || '' }; order[row[0]] = n; });
        m.r.forEach(function (row) { role[row[0]] = { color: row[1] ? '#' + row[1] : '', above: row[2] === 1 }; });
        waiting.splice(0).forEach(function (fn) { fn(); });
        root.setAttribute('data-picker-ready', '');
      })
      .catch(function () { /* without it the pickers still work, with plain icons and no marks */ });
    return metaAsked;
  }
  var emoji = null; var emojiAsked = null;
  function loadEmoji() {
    if (emojiAsked) return emojiAsked;
    var v = (doc.querySelector('script[src*="/static/pick.js"]') || { src: '' }).src.split('?')[1] || '';
    var json = function (url) { return fetch(url, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }); };
    emojiAsked = Promise.all([json('/static/emoji-common.json' + (v ? '?' + v : '')), gid ? json('/servers/' + gid + '/pick-emoji.json') : null]).then(function (out) {
      emoji = { common: Array.isArray(out[0]) ? out[0] : [], server: Array.isArray(out[1]) ? out[1] : [] };
    });
    return emojiAsked;
  }

  // ---------- which fields ----------
  /** The kind of a <select>: what the page says (data-picker), else what its options look like ("#name", "@name"). */
  function kindOfSelect(sel) {
    var d = sel.getAttribute('data-picker');
    if (d === 'channel' || d === 'role') return d;
    if (d || sel.multiple || sel.hasAttribute('data-plain')) return null;
    for (var i = 0; i < sel.options.length && i < 6; i++) {
      var o = sel.options[i]; var t = o.textContent.trim();
      if (!/^\d{15,25}$/.test(o.value)) continue;
      if (/^(#|📁|💬|🔊)/u.test(t)) return 'channel';
      if (/^@/.test(t)) return 'role';
      if (meta) { if (chan[o.value]) return 'channel'; if (role[o.value]) return 'role'; }
    }
    return null;
  }
  var skipped = function (el) { return Boolean(el.closest('.pick, .combo, .unit-input, .seg, template, [data-picker="off"]')) || el.hasAttribute('data-picker-on'); };
  function takes(sel) { return !skipped(sel) && Boolean(kindOfSelect(sel)); }
  var stripName = function (t) { return String(t).trim().replace(/^(#|@|📁\s*|💬\s*|🔊\s*)/u, ''); };
  var labelOf = function (el) {
    if (el.id) { var l = doc.querySelector('label[for="' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id) + '"]'); if (l) return l; }
    return null;
  };
  var labelText = function (el) {
    var l = labelOf(el);
    if (l) return l.textContent.trim();
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    var f = el.closest('.field, .row-cell, .b-field, .ev-item');
    var x = f && f.querySelector(':scope > label, :scope > .lbl-row > label, :scope > .row-label, :scope > .b-label');
    return x ? x.textContent.trim() : '';
  };

  /** One row of a list: a channel or role of the field (or a choice like "— none —"), with what the server said about it. */
  function rowOf(kind, value, text, gives) {
    var isId = /^\d{15,25}$/.test(value);
    var it = { value: value, id: isId, name: isId ? stripName(text) : (value === '' && /^[—–-]/.test(text.trim()) ? 'None' : text.trim()), raw: text.trim(), off: false, warn: '', cat: '', kind: '', color: '' };
    if (!isId) return it;
    if (kind === 'channel') {
      var c = chan[value] || {};
      it.kind = c.kind || (/^📁/u.test(it.raw) ? 'c' : /^💬/u.test(it.raw) ? 'f' : /^🔊/u.test(it.raw) ? 'v' : 't');
      it.cat = it.kind === 'c' ? '' : c.cat || '';
      if (c.mark === 1) { it.off = true; it.warn = c.why || 'The bot can’t see this channel.'; }
      else if (c.mark === 2) it.warn = c.why || 'The bot can’t post in this channel.';
    } else {
      var r = role[value] || {};
      it.color = r.color || '';
      if (gives && r.above) it.warn = ABOVE;
    }
    return it;
  }
  var iconOf = function (kind, it) {
    if (!it.id) return '<span class="pick-ic pick-ic-none" aria-hidden="true"></span>';
    if (kind === 'role') return '<span class="pick-ic"><span class="role-dot" style="background:' + esc(it.color || '#99aab5') + '"></span></span>';
    return '<span class="pick-ic">' + (KIND[it.kind] || KIND.t).icon + '</span>';
  };
  var nameOf = function (kind, it) {
    if (!it.id) return '<span class="pick-name pick-plain">' + esc(it.name) + '</span>';
    return (it.cat ? '<span class="pick-cat">' + esc(it.cat) + ' <span aria-hidden="true">›</span> </span>' : '') + '<span class="pick-name">' + (kind === 'role' ? '@' : '') + esc(it.name) + '</span>';
  };
  /** What a screen reader says for a row. */
  var spoken = function (kind, it) {
    if (!it.id) return it.name;
    var s = kind === 'role' ? '@' + it.name : it.name + ', ' + (KIND[it.kind] || KIND.t).name + (it.cat ? ' in ' + it.cat : '');
    return s + (it.warn ? '. ' + it.warn : '');
  };

  // ---------- the list (one for the whole page): under the field on a computer, a full-screen sheet on a phone ----------
  var pop = null; var sheet = null; var cur = null; var els = {};
  function buildPop() {
    pop = doc.createElement('div');
    pop.className = 'pick-pop'; pop.hidden = true;
    pop.innerHTML = '<div class="pick-head"><h2 class="pick-title" id="pick-title" tabindex="-1"></h2><button type="button" class="pick-close" aria-label="Close">' + use('x') + '</button></div>'
      + '<div class="pick-find">' + use('search') + '<input type="text" class="pick-search" id="pick-search" role="combobox" aria-expanded="true" aria-controls="pick-list" aria-autocomplete="list" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" data-nodirty></div>'
      + '<div class="sr-only" role="status" aria-live="polite" id="pick-status"></div>'
      + '<ul class="pick-list" id="pick-list" role="listbox" tabindex="-1"></ul>'
      + '<p class="pick-none" hidden></p>'
      + '<div class="pick-foot" hidden><span class="pick-count muted small"></span><button type="button" class="btn btn-small pick-done">Done</button></div>';
    els = { title: pop.querySelector('.pick-title'), close: pop.querySelector('.pick-close'), search: pop.querySelector('.pick-search'), status: pop.querySelector('#pick-status'),
      list: pop.querySelector('.pick-list'), none: pop.querySelector('.pick-none'), foot: pop.querySelector('.pick-foot'), count: pop.querySelector('.pick-count'), done: pop.querySelector('.pick-done') };
    sheet = doc.createElement('dialog');
    sheet.className = 'pick-sheet'; sheet.setAttribute('aria-labelledby', 'pick-title');
    doc.body.appendChild(sheet);
    sheet.addEventListener('close', function () { if (cur) close(true); });
    sheet.addEventListener('cancel', function (e) { e.preventDefault(); close(true); });
    els.close.addEventListener('click', function () { close(true); });
    els.done.addEventListener('click', function () { close(true); });
    els.search.addEventListener('input', function () { cur.active = 0; draw(true); });
    els.search.addEventListener('keydown', onKey);
    els.list.addEventListener('keydown', onKey);
    els.list.addEventListener('click', function (e) { var li = e.target.closest('[role=option]'); if (li) choose(Number(li.getAttribute('data-n'))); });
    els.list.addEventListener('mousemove', function (e) { var li = e.target.closest('[role=option]'); if (li && cur && Number(li.getAttribute('data-n')) !== cur.active) setActive(Number(li.getAttribute('data-n')), true); });
    doc.addEventListener('mousedown', function (e) { if (cur && !cur.sheet && !pop.contains(e.target) && !cur.host.contains(e.target)) close(false); });
    doc.addEventListener('focusin', function (e) { if (cur && !cur.sheet && !pop.contains(e.target) && !cur.host.contains(e.target)) close(false); });
  }

  /** Opens the list for one field. spec: { kind, multi, host, opener, label, rows(), isOn(row), pick(row), grid } */
  function open(spec) {
    if (!pop) buildPop();
    if (cur) close(false);
    cur = spec; cur.active = 0; cur.sheet = isPhone();
    var w = spec.words || WORD[spec.kind]; // spec.words = a list's own words (categories)
    els.title.textContent = spec.title || ('Pick ' + (spec.multi ? w[1] : (/^[aeiou]/.test(w[0]) ? 'an ' : 'a ') + w[0]));
    els.search.value = ''; els.search.placeholder = 'Search ' + w[1] + '…';
    els.search.setAttribute('aria-label', 'Search ' + w[1] + (spec.label ? ' for ' + spec.label : ''));
    els.list.setAttribute('aria-label', spec.label || w[1]);
    if (spec.multi) els.list.setAttribute('aria-multiselectable', 'true'); else els.list.removeAttribute('aria-multiselectable');
    els.list.classList.toggle('pick-grid', Boolean(spec.grid));
    els.foot.hidden = !spec.multi;
    pop.classList.toggle('is-sheet', cur.sheet);
    pop.setAttribute('data-kind', spec.kind);
    if (cur.sheet) { sheet.appendChild(pop); pop.hidden = false; if (!sheet.open) sheet.showModal(); }
    else { spec.host.appendChild(pop); pop.hidden = false; }
    spec.opener.setAttribute('aria-expanded', 'true');
    cur.shown = [];
    els.status.textContent = '';
    if (!spec.wait) {
      draw(false);
      // start on what is picked now
      var at = cur.shown.findIndex(function (it) { return cur.isOn(it) && it.id; });
      setActive(at < 0 ? 0 : at, false);
    }
    // a phone: the title gets the focus, so the keyboard doesn't jump up over the list (tap the box to search);
    // a computer: the search box, as in a combobox
    if (cur.sheet) els.title.focus({ preventScroll: true }); else { els.search.focus({ preventScroll: true }); if (pop.scrollIntoView) pop.scrollIntoView({ block: 'nearest', behavior: 'instant' }); }
    if (spec.wait) {
      els.list.innerHTML = '<li class="pick-skel" role="presentation" aria-hidden="true">' + '<span class="sk-row"><i class="sk-ic"></i><i class="sk-line"></i></span>'.repeat(5) + '</li>';
      els.status.textContent = 'Loading…';
      els.none.hidden = true;
      spec.wait.then(function () { if (cur === spec) { spec.wait = null; els.status.textContent = ''; draw(true); setActive(0, false); if (!spec.sheet && pop.scrollIntoView) pop.scrollIntoView({ block: 'nearest', behavior: 'instant' }); } });
    }
  }
  function close(giveFocus) {
    if (!cur) return;
    var was = cur; cur = null;
    was.opener.setAttribute('aria-expanded', 'false');
    pop.hidden = true;
    if (sheet.open) sheet.close();
    if (was.done) was.done();
    if (giveFocus && was.opener.focus) was.opener.focus({ preventScroll: true });
  }
  var words = function (q) { return q.toLowerCase().split(/\s+/).filter(Boolean); };
  function draw(announce) {
    if (!cur || cur.wait) return;
    var q = els.search.value.trim(); var ws = words(q);
    var all = cur.rows();
    var shown = ws.length ? all.filter(function (it) { var hay = (it.name + ' ' + (it.cat || '') + ' ' + (it.words || '')).toLowerCase(); return ws.every(function (w) { return hay.indexOf(w) !== -1; }); }) : all;
    var more = 0;
    if (cur.grid && shown.length > 400) { more = shown.length - 400; shown = shown.slice(0, 400); }
    cur.shown = shown;
    var w = (cur.words || WORD[cur.kind]); var html = ''; var group = null;
    shown.forEach(function (it, n) {
      if (cur.grid && it.group !== group) { group = it.group; html += '<li class="pick-ghead" role="presentation">' + esc(group) + '</li>'; }
      var on = cur.isOn(it);
      if (cur.grid) {
        html += '<li class="pick-e" role="option" id="pick-o-' + n + '" data-n="' + n + '" aria-selected="' + (on ? 'true' : 'false') + '" aria-label="' + esc(it.name) + '" title="' + esc(it.name) + '">'
          + (it.img ? '<img src="' + esc(it.img) + '" alt="" loading="lazy" width="28" height="28">' : '<span aria-hidden="true">' + esc(it.char) + '</span>') + '</li>';
      } else {
        html += '<li class="pick-opt' + (it.off ? ' is-off' : '') + (it.id ? '' : ' is-plain') + '" role="option" id="pick-o-' + n + '" data-n="' + n + '" aria-selected="' + (on ? 'true' : 'false') + '"' + (it.off ? ' aria-disabled="true"' : '')
          + ' aria-label="' + esc(spoken(cur.kind, it)) + '">' + iconOf(cur.kind, it) + '<span class="pick-text"><span class="pick-line">' + nameOf(cur.kind, it) + '</span>'
          + (it.warn ? '<span class="pick-sub">' + (it.off ? '' : use('alert')) + esc(it.warn) + '</span>' : '') + '</span>'
          + '<span class="pick-tick" aria-hidden="true">' + (on ? use('check') : '') + '</span></li>';
      }
    });
    els.list.innerHTML = html;
    var real = all.filter(function (it) { return cur.grid || it.id; }).length; var hit = shown.filter(function (it) { return cur.grid || it.id; }).length;
    els.none.hidden = shown.length > 0;
    if (!shown.length) els.none.textContent = q ? 'No ' + w[1] + ' match “' + q + '”.' + (cur.grid ? ' You can still type or paste any emoji in the box.' : ' Check the spelling, or search part of the name.') : (cur.empty || 'This server has no ' + w[1] + ' to pick here yet.');
    var say = !shown.length ? els.none.textContent : q ? hit + ' of ' + real + ' ' + w[hit === 1 && real === 1 ? 0 : 1] + ' match' : real + ' ' + w[real === 1 ? 0 : 1] + (more ? ', the first 400 shown: type to search' : '');
    if (announce || !els.status.textContent) els.status.textContent = say;
    if (cur.multi) els.count.textContent = cur.picked ? cur.picked() : '';
    if (cur.active >= shown.length) cur.active = Math.max(0, shown.length - 1);
    setActive(cur.active, false);
  }
  function setActive(n, quiet) {
    if (!cur || !cur.shown || !cur.shown.length) { els.search.removeAttribute('aria-activedescendant'); return; }
    cur.active = Math.max(0, Math.min(cur.shown.length - 1, n));
    var old = els.list.querySelector('.is-active'); if (old) old.classList.remove('is-active');
    var li = doc.getElementById('pick-o-' + cur.active);
    if (!li) return;
    li.classList.add('is-active');
    els.search.setAttribute('aria-activedescendant', li.id); els.list.setAttribute('aria-activedescendant', li.id);
    if (!quiet) li.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
  /** In the emoji grid: the row above or below, at about the same place across. */
  function moveVert(dir) {
    var here = doc.getElementById('pick-o-' + cur.active); if (!here) return cur.active;
    var best = cur.active; var bestScore = Infinity; var top = here.offsetTop; var left = here.offsetLeft;
    for (var n = cur.active + dir; n >= 0 && n < cur.shown.length; n += dir) {
      var li = doc.getElementById('pick-o-' + n);
      if (li.offsetTop === top) continue;
      var rowTop = li.offsetTop; var score = Math.abs(li.offsetLeft - left);
      if (bestScore === Infinity || (li.offsetTop === bestRow && score < bestScore)) { best = n; bestScore = score; var bestRow = rowTop; }
      else if (li.offsetTop !== bestRow) break;
    }
    return best;
  }
  function onKey(e) {
    if (!cur) return;
    var k = e.key; var n = cur.active; var last = (cur.shown || []).length - 1;
    if (k === 'ArrowDown') n = cur.grid ? moveVert(1) : n + 1;
    else if (k === 'ArrowUp') n = cur.grid ? moveVert(-1) : n - 1;
    else if (cur.grid && k === 'ArrowRight' && (e.target !== els.search || els.search.value === '')) n += 1;
    else if (cur.grid && k === 'ArrowLeft' && (e.target !== els.search || els.search.value === '')) n -= 1;
    else if (k === 'Home' && (e.ctrlKey || e.target !== els.search)) n = 0;
    else if (k === 'End' && (e.ctrlKey || e.target !== els.search)) n = last;
    else if (k === 'PageDown') n += 8;
    else if (k === 'PageUp') n -= 8;
    else if (k === 'Enter' || (k === ' ' && e.target !== els.search)) { e.preventDefault(); if (last >= 0) choose(cur.active); return; }
    else if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
    else if (k === 'Tab' && !cur.sheet) { close(false); return; } // a computer: Tab leaves the list and moves on (in the sheet the browser keeps Tab inside)
    else return;
    e.preventDefault();
    if (!cur.grid) n = n < 0 ? last : n > last ? 0 : n; // the list wraps around; the grid stops at its ends
    setActive(n, false);
  }
  function choose(n) {
    var it = cur && cur.shown && cur.shown[n];
    if (!it) return;
    if (it.off) { els.status.textContent = it.warn + ' It can’t be picked.'; setActive(n, false); return; }
    var spec = cur;
    spec.pick(it);
    if (spec.multi) { var keep = n; draw(false); setActive(keep, true); els.status.textContent = (spec.isOn(it) ? 'Picked ' : 'Removed ') + (spec.kind === 'role' ? '@' : '') + it.name + '. ' + (spec.picked ? spec.picked() : ''); }
    else close(true);
  }

  // ---------- 1. one channel or role: a <select> ----------
  function enhanceSelect(sel) {
    var kind = kindOfSelect(sel);
    if (!kind || skipped(sel)) return;
    sel.setAttribute('data-picker-on', kind);
    var gives = sel.hasAttribute('data-picker-gives');
    var id = 'pick-' + (++uid);
    var host = doc.createElement('div');
    host.className = 'pick pick-one'; host.setAttribute('data-kind', kind);
    host.innerHTML = '<button type="button" class="pick-btn" id="' + id + '" aria-haspopup="listbox" aria-expanded="false" aria-controls="pick-list"><span class="pick-val"></span>' + use('chevron', 'pick-chev') + '</button><p class="pick-note" id="' + id + '-note" hidden></p>';
    var btn = host.querySelector('.pick-btn'); var val = host.querySelector('.pick-val'); var note = host.querySelector('.pick-note');
    sel.after(host); sel.hidden = true;
    var label = labelOf(sel); var text = labelText(sel);
    if (label) { if (!label.id) label.id = id + '-l'; btn.setAttribute('aria-labelledby', label.id + ' ' + id); label.addEventListener('click', function (e) { e.preventDefault(); btn.focus(); }); }
    var rows = function () {
      var list = Array.prototype.map.call(sel.options, function (o) { return rowOf(kind, o.value, o.textContent, gives); });
      if (kind === 'channel' && meta) {
        // Discord's own order (categories with their channels), the choices that are no channel first
        list = list.map(function (it, n) { return [it, it.id ? (order[it.value] === undefined ? 1e6 + n : order[it.value]) : -1e6 + n]; }).sort(function (a, b) { return a[1] - b[1]; }).map(function (x) { return x[0]; });
      }
      return list;
    };
    var refresh = function () {
      var o = sel.options[sel.selectedIndex];
      var it = o ? rowOf(kind, o.value, o.textContent, gives) : { id: false, name: 'None', value: '' };
      val.innerHTML = iconOf(kind, it) + '<span class="pick-text">' + nameOf(kind, it) + '</span>' + (it.warn ? '<span class="pick-warn" title="' + esc(it.warn) + '">' + use('alert') + '</span>' : '');
      btn.classList.toggle('is-empty', !it.id);
      if (!label) btn.setAttribute('aria-label', (text ? text + ': ' : '') + spoken(kind, it));
      note.hidden = !it.warn; note.textContent = it.warn || '';
      if (it.warn) btn.setAttribute('aria-describedby', note.id); else btn.removeAttribute('aria-describedby');
      btn.disabled = sel.disabled;
    };
    btn.addEventListener('click', function () {
      if (cur && cur.opener === btn) return close(true);
      open({ kind: kind, multi: false, host: host, opener: btn, label: text, rows: rows,
        isOn: function (it) { return it.value === sel.value; },
        pick: function (it) { if (sel.value !== it.value) { sel.value = it.value; fire(sel, 'input'); fire(sel, 'change'); } refresh(); } });
    });
    btn.addEventListener('keydown', function (e) { if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !(cur && cur.opener === btn)) { e.preventDefault(); btn.click(); } });
    sel.addEventListener('change', refresh);
    // a field the browser refuses (nothing picked where one is needed): the hidden list can't show its message
    sel.addEventListener('invalid', function (e) { e.preventDefault(); note.hidden = false; note.textContent = 'Pick ' + (kind === 'role' ? 'a role' : 'a channel') + ' first.'; btn.setAttribute('aria-describedby', note.id); btn.focus(); });
    sel.__pickRefresh = refresh;
    refresh();
    if (!meta) waiting.push(refresh);
  }

  // ---------- 2. several channels or roles: a tick list (.picker) becomes chips ----------
  function enhanceMany(box) {
    if (box.hasAttribute('data-picker-on') || box.closest('template, [data-picker="off"]') || box.getAttribute('data-picker') === 'off') return;
    var boxes = function () { return Array.prototype.slice.call(box.querySelectorAll('input[type=checkbox]')); };
    var first = boxes()[0];
    var kind = box.getAttribute('data-picker');
    if (kind !== 'channel' && kind !== 'role') {
      if (!first) return;
      var t = first.closest('label').textContent.trim();
      kind = /^@/.test(t) ? 'role' : /^(#|🔊|💬|📁)/u.test(t) ? 'channel' : meta && role[first.value] ? 'role' : meta && chan[first.value] ? 'channel' : null;
      if (!kind) return;
    }
    box.setAttribute('data-picker-on', kind);
    var gives = box.hasAttribute('data-picker-gives');
    var id = 'pick-' + (++uid);
    var text = box.getAttribute('data-picker-label') || labelText(box) || (function () { var f = box.closest('.field'); var l = f && f.querySelector(':scope > label, :scope > .lbl-row > label'); if (l) return l.textContent.trim(); var p = box.previousElementSibling; return p && p.matches('.row-label, label') ? p.textContent.trim() : ''; })();
    var w = WORD[kind];
    var own = box.getAttribute('data-picker-word'); // a list of categories says "categories" ("category,categories")
    if (own && own.split(',').length === 2) w = own.split(',');
    var host = doc.createElement('div');
    host.className = 'pick pick-many'; host.setAttribute('data-kind', kind);
    host.innerHTML = '<ul class="pick-chips" aria-label="' + esc((text ? text + ': ' : '') + 'picked ' + w[1]) + '"></ul><button type="button" class="pick-btn pick-add" id="' + id + '" aria-haspopup="listbox" aria-expanded="false" aria-controls="pick-list">' + use('plus') + '<span class="pick-add-text"></span></button>';
    var chips = host.querySelector('.pick-chips'); var btn = host.querySelector('.pick-add'); var addText = host.querySelector('.pick-add-text');
    box.after(host); box.hidden = true;
    var rowFor = function (cb) { return rowOf(kind, cb.value, (cb.closest('label') || cb).textContent.replace('⚠', ''), gives); };
    var rows = function () {
      var list = boxes().map(function (cb) { var it = rowFor(cb); it.cb = cb; return it; });
      if (kind === 'channel' && meta) list = list.map(function (it, n) { return [it, order[it.value] === undefined ? 1e6 + n : order[it.value]]; }).sort(function (a, b) { return a[1] - b[1]; }).map(function (x) { return x[0]; });
      return list;
    };
    var count = function () { var n = boxes().filter(function (cb) { return cb.checked; }).length; return n + ' ' + w[n === 1 ? 0 : 1] + ' picked'; };
    var refresh = function () {
      var on = rows().filter(function (it) { return it.cb.checked; });
      chips.innerHTML = on.map(function (it) {
        return '<li class="pick-chip' + (it.warn ? ' has-warn' : '') + '"' + (it.warn ? ' title="' + esc(it.warn) + '"' : '') + '>' + iconOf(kind, it) + '<span class="pick-text">' + nameOf(kind, it) + '</span>'
          + (it.warn ? '<span class="pick-warn">' + use('alert') + '<span class="sr-only">' + esc(it.warn) + '</span></span>' : '')
          + '<button type="button" class="pick-x" data-v="' + esc(it.value) + '" aria-label="Remove ' + esc((kind === 'role' ? '@' : '') + it.name) + '">' + use('x') + '</button></li>';
      }).join('');
      chips.hidden = !on.length;
      addText.textContent = on.length ? 'Add or remove ' + w[1] : 'Pick ' + w[1];
      btn.setAttribute('aria-label', (text ? text + ': ' : '') + (on.length ? count() + '. Add or remove ' + w[1] : 'none picked. Pick ' + w[1]));
    };
    var set = function (cb, on) { if (cb.checked !== on) { cb.checked = on; fire(cb, 'input'); fire(cb, 'change'); } };
    chips.addEventListener('click', function (e) {
      var x = e.target.closest('.pick-x'); if (!x) return;
      var cb = boxes().find(function (c) { return c.value === x.getAttribute('data-v'); });
      var next = x.closest('li').nextElementSibling || x.closest('li').previousElementSibling;
      if (cb) set(cb, false);
      refresh();
      var to = next && chips.querySelector('.pick-x[data-v="' + next.querySelector('.pick-x').getAttribute('data-v') + '"]');
      (to || btn).focus();
    });
    btn.addEventListener('click', function () {
      if (cur && cur.opener === btn) return close(true);
      open({ kind: kind, multi: true, words: w, host: host, opener: btn, label: text, rows: rows, picked: count,
        isOn: function (it) { return it.cb.checked; },
        pick: function (it) { set(it.cb, !it.cb.checked); refresh(); } });
    });
    btn.addEventListener('keydown', function (e) { if (e.key === 'ArrowDown' && !(cur && cur.opener === btn)) { e.preventDefault(); btn.click(); } });
    box.addEventListener('change', refresh);
    box.__pickRefresh = refresh;
    refresh();
    if (!meta) waiting.push(refresh);
  }

  // ---------- 3. an emoji: the text box stays, a button opens the picker ----------
  var CUSTOM = /<(a?):(\w{2,32}):(\d{15,25})>/;
  var emojiUrl = function (id, animated) { return 'https://cdn.discordapp.com/emojis/' + id + '.' + (animated && !calm() ? 'gif' : 'png') + '?size=48'; };
  function enhanceEmoji(input) {
    var mode = input.getAttribute('data-picker');
    if (!/^emoji/.test(mode || '') || input.hasAttribute('data-picker-on') || input.closest('template')) return;
    input.setAttribute('data-picker-on', 'emoji');
    var host = doc.createElement('span');
    host.className = 'pick pick-emoji';
    input.before(host);
    var now = doc.createElement('span'); now.className = 'pick-enow'; now.hidden = true;
    var btn = doc.createElement('button');
    btn.type = 'button'; btn.className = 'pick-ebtn'; btn.setAttribute('aria-haspopup', 'dialog'); btn.setAttribute('aria-expanded', 'false');
    var text = labelText(input);
    btn.setAttribute('aria-label', 'Pick an emoji' + (text ? ' for ' + text : ''));
    btn.innerHTML = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/></svg>';
    var note = doc.createElement('p'); note.className = 'pick-note'; note.hidden = true; note.id = 'pick-' + (++uid) + '-note';
    var line = doc.createElement('span'); line.className = 'pick-eline';
    host.appendChild(line); line.appendChild(now); line.appendChild(input); line.appendChild(btn); host.appendChild(note);
    var refresh = function () {
      var m = CUSTOM.exec(input.value);
      now.hidden = !m;
      now.innerHTML = m ? '<img src="' + esc(emojiUrl(m[3], m[1] === 'a')) + '" alt=":' + esc(m[2]) + ':" title=":' + esc(m[2]) + ':" width="24" height="24">' : '';
    };
    var say = function (t) { note.hidden = !t; note.textContent = t || ''; };
    var rows = function () {
      if (!emoji) return [];
      var out = [];
      if (mode !== 'emoji-unicode') emoji.server.forEach(function (e) { out.push({ id: true, group: 'This server', name: ':' + e[1] + ':', words: e[1], img: emojiUrl(e[0], e[2] === 1), code: '<' + (e[2] === 1 ? 'a' : '') + ':' + e[1] + ':' + e[0] + '>' }); });
      emoji.common.forEach(function (g) { g.e.forEach(function (e) { out.push({ id: true, group: g.g, name: e[1], words: e[1], char: e[0], code: e[0] }); }); });
      return out;
    };
    btn.addEventListener('click', function () {
      if (cur && cur.opener === btn) return close(true);
      say('');
      open({ kind: 'emoji', multi: false, grid: true, host: host, opener: btn, label: text, title: 'Pick an emoji', rows: rows, wait: emoji ? null : loadEmoji(),
        empty: 'No emoji to show. You can still type or paste any emoji in the box.',
        isOn: function (it) { return mode === 'emoji-add' ? false : input.value.trim() === it.code; },
        pick: function (it) {
          var max = input.maxLength > 0 ? input.maxLength : 1e9; var v;
          if (mode === 'emoji-add') {
            var a = input.selectionStart; var b = input.selectionEnd; var old = input.value;
            if (typeof a !== 'number' || doc.activeElement !== input) { a = b = old.length; }
            v = old.slice(0, a) + it.code + old.slice(b);
          } else v = it.code;
          if (v.length > max) { say('There is no room for this emoji here (' + max + ' characters at most). Remove something first.'); return; }
          input.value = v; fire(input, 'input'); fire(input, 'change'); refresh();
        } });
    });
    input.addEventListener('input', refresh); input.addEventListener('change', refresh);
    input.__pickRefresh = refresh;
    refresh();
  }

  // ---------- every field of the page, and whatever is added later (a new row, a pop-up form) ----------
  function enhance(scope) {
    var el = scope && scope.querySelectorAll ? scope : doc;
    Array.prototype.forEach.call(el.querySelectorAll('select'), function (s) { if (takes(s)) enhanceSelect(s); });
    Array.prototype.forEach.call(el.querySelectorAll('.picker'), enhanceMany);
    Array.prototype.forEach.call(el.querySelectorAll('input[data-picker^="emoji"]'), enhanceEmoji);
    if (!metaAsked && doc.querySelector('[data-picker-on="channel"], [data-picker-on="role"]')) loadMeta();
  }
  function refresh(scope) {
    Array.prototype.forEach.call((scope || doc).querySelectorAll('[data-picker-on]'), function (el) { if (el.__pickRefresh) el.__pickRefresh(); });
  }
  window.__pick = { takes: takes, enhance: enhance, refresh: refresh, loadMeta: loadMeta, version: 1 };
  enhance(doc);
  // fields whose kind only the server's list can tell (no "#" or "@" in front of the names)
  if (gid && doc.querySelector('select:not([data-picker-on]):not([data-plain]):not([multiple])')) { var p = loadMeta(); if (p) p.then(function () { enhance(doc); }); }
  doc.addEventListener('reset', function (e) { setTimeout(function () { refresh(e.target); }, 0); });
  doc.addEventListener('form:restore', function (e) { refresh(e.target); });
  if (window.MutationObserver) {
    var due = false;
    new MutationObserver(function (list) {
      if (due) return;
      for (var i = 0; i < list.length; i++) {
        for (var j = 0; j < list[i].addedNodes.length; j++) {
          var n = list[i].addedNodes[j];
          if (n.nodeType === 1 && !n.closest('.pick, .pick-sheet') && (n.matches('select, .picker, input[data-picker]') || n.querySelector('select, .picker, input[data-picker]'))) { due = true; break; }
        }
        if (due) break;
      }
      if (due) setTimeout(function () { due = false; enhance(doc); }, 0);
    }).observe(doc.body, { childList: true, subtree: true });
  }
})();
