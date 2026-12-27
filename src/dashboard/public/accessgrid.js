/* The access grid. The page works without this file: every cell is a real list and
   the server applies "Set whole row" and "Set whole column" on Save. Here: the cells become one-letter buttons that
   change on a click or a key, the setters work at once, the sentence under a row follows what is picked, the two search
   boxes filter rows and columns, and on a phone a row's columns fold away. Every pick is written to the real list and
   announced with input and change events, so the form posts what it always posted and the unsaved-changes bar sees it. */
(function () {
  'use strict';
  var table = document.querySelector('[data-acc-table]');
  if (!table) return;
  var form = table.closest('form');
  var LETTER = { '': '–', none: '–', view: 'V', edit: 'E' };
  var WORD = { none: 'None', view: 'View', edit: 'Edit' };
  var rows = [].slice.call(table.querySelectorAll('tbody tr[data-row]'));
  var heads = [].slice.call(table.querySelectorAll('thead th[data-col]'));
  var label = {};
  heads.forEach(function (th) { label[th.getAttribute('data-col')] = th.querySelector('.acc-cl').textContent; });
  var say = function (el) { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  var cellsOf = function (tr) { return [].slice.call(tr.querySelectorAll('select[data-acc-cell]')); };
  var isUser = function (tr) { return tr.getAttribute('data-kind') === 'user'; };
  var wordOf = function (tr, v) { return v === '' ? (isUser(tr) ? 'As their roles' : 'None') : WORD[v]; };

  function paint(sel) {
    var tr = sel.closest('tr');
    var btn = sel._btn;
    if (!btn) return;
    var full = tr.classList.contains('acc-full');
    var v = full ? 'edit' : sel.value;
    btn.setAttribute('data-v', v === '' && isUser(tr) ? 'roles' : v);
    btn.firstChild.textContent = v === '' && isUser(tr) ? '·' : LETTER[v];
    btn.lastChild.textContent = ' ' + wordOf(tr, v);
    btn.setAttribute('aria-label', sel.getAttribute('aria-label') + ': ' + wordOf(tr, v) + (full ? ' (full access)' : ''));
    btn.disabled = full;
  }
  function sentence(tr) {
    var p = tr.querySelector('[data-acc-words]');
    if (!p) return;
    if (tr.classList.contains('acc-full')) { p.textContent = 'Full access: can open and change everything, also modules a later update adds.'; return; }
    var open = [], edit = [], blocked = [];
    cellsOf(tr).forEach(function (s) {
      var name = label[s.closest('td').getAttribute('data-col')];
      if (s.value === 'view' || s.value === 'edit') open.push(name);
      if (s.value === 'edit') edit.push(name);
      if (s.value === 'none') blocked.push(name);
    });
    var parts = [];
    if (open.length) parts.push('Can open: ' + open.join(', ') + '.');
    if (edit.length) parts.push('Can change: ' + edit.join(', ') + '.');
    if (blocked.length) parts.push('Blocked from: ' + blocked.join(', ') + '.');
    p.textContent = parts.length ? parts.join(' ') + (isUser(tr) ? ' Everything else: what their roles give.' : '')
      : isUser(tr) ? 'This row changes nothing yet: this member gets what their roles give.' : 'This row gives nothing yet.';
  }
  function set(sel, v) {
    if (v === 'none' && !isUser(sel.closest('tr'))) v = '';
    if (sel.value === v) return;
    sel.value = v;
    paint(sel);
    say(sel);
  }

  // the cells: a button per list
  rows.forEach(function (tr) {
    cellsOf(tr).forEach(function (sel) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'acc-cell';
      var a = document.createElement('span'); a.setAttribute('aria-hidden', 'true'); a.className = 'acc-letter';
      var b = document.createElement('span'); b.className = 'acc-word';
      btn.appendChild(a); btn.appendChild(b);
      sel._btn = btn;
      sel.hidden = true;
      sel.parentNode.appendChild(btn);
      paint(sel);
      btn.addEventListener('click', function () {
        var order = [].map.call(sel.options, function (o) { return o.value; });
        set(sel, order[(order.indexOf(sel.value) + 1) % order.length]);
        sentence(tr);
      });
      btn.addEventListener('keydown', function (e) {
        var key = e.key.toLowerCase();
        var pick = key === 'n' ? 'none' : key === 'v' ? 'view' : key === 'e' ? 'edit' : key === 'r' || key === 'backspace' || key === 'delete' ? '' : null;
        if (pick !== null && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); set(sel, pick); sentence(tr); return; }
        var td = btn.closest('td'), go = null;
        var next = function (el, dir) { do { el = dir > 0 ? el.nextElementSibling : el.previousElementSibling; } while (el && (!el.classList.contains('acc-c') || el.hidden)); return el; };
        if (e.key === 'ArrowRight') go = next(td, 1);
        else if (e.key === 'ArrowLeft') go = next(td, -1);
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          var r = tr; var col = td.getAttribute('data-col');
          do { r = e.key === 'ArrowDown' ? r.nextElementSibling : r.previousElementSibling; } while (r && r.hidden);
          go = r ? r.querySelector('td[data-col="' + col + '"]') : null;
        }
        if (go) { var t = go.querySelector('.acc-cell'); if (t && !t.disabled) { e.preventDefault(); t.focus(); } }
      });
    });
    // full access, remove, the whole row
    var full = tr.querySelector('[data-acc-full]');
    if (full) full.addEventListener('change', function () { tr.classList.toggle('acc-full', full.checked); cellsOf(tr).forEach(paint); sentence(tr); });
    var rm = tr.querySelector('[data-acc-remove]');
    if (rm) rm.addEventListener('change', function () { tr.classList.toggle('acc-removed', rm.checked); });
    var all = tr.querySelector('.acc-rowset');
    if (all) all.addEventListener('change', function () {
      if (all.value === '') return;
      if (full && full.checked) { full.checked = false; say(full); }
      var v = all.value;
      cellsOf(tr).forEach(function (s) { set(s, v); });
      all.value = '';
      sentence(tr);
    });
  });
  // the whole column
  heads.forEach(function (th) {
    var pick = th.querySelector('.acc-colset');
    if (!pick) return;
    pick.addEventListener('change', function () {
      if (pick.value === '') return;
      var v = pick.value, col = th.getAttribute('data-col');
      rows.forEach(function (tr) {
        if (tr.classList.contains('acc-full')) return;
        var s = tr.querySelector('td[data-col="' + col + '"] select');
        if (s) { set(s, v); sentence(tr); }
      });
      pick.value = '';
    });
  });

  // search: rows by name, columns by name
  var findRow = form.querySelector('[data-acc-find-row]');
  var findCol = form.querySelector('[data-acc-find-col]');
  var none = form.querySelector('[data-acc-none]');
  function filter() {
    var qr = (findRow && findRow.value || '').trim().toLowerCase();
    var qc = (findCol && findCol.value || '').trim().toLowerCase();
    var shownRows = 0, shownCols = 0, keep = {};
    heads.forEach(function (th) { var ok = !qc || th.getAttribute('data-name').indexOf(qc) !== -1; th.hidden = !ok; keep[th.getAttribute('data-col')] = ok; if (ok) shownCols++; });
    [].forEach.call(table.querySelectorAll('thead th[data-group]'), function (th) {
      var n = heads.filter(function (h) { return !h.hidden && h.parentNode && groupOf[h.getAttribute('data-col')] === th.getAttribute('data-group'); }).length;
      th.hidden = n === 0; if (n) th.colSpan = n;
    });
    rows.forEach(function (tr) {
      var ok = !qr || tr.getAttribute('data-name').indexOf(qr) !== -1;
      tr.hidden = !ok; if (ok) shownRows++;
      [].forEach.call(tr.querySelectorAll('td.acc-c'), function (td) { td.hidden = !keep[td.getAttribute('data-col')]; });
    });
    if (none) none.hidden = shownRows > 0 && shownCols > 0;
  }
  var groupOf = {};
  (function () {
    var groups = [].slice.call(table.querySelectorAll('thead th[data-group]'));
    var i = 0;
    groups.forEach(function (g) { for (var n = g.colSpan; n > 0 && i < heads.length; n--, i++) groupOf[heads[i].getAttribute('data-col')] = g.getAttribute('data-group'); });
  })();
  if (findRow) findRow.addEventListener('input', filter);
  if (findCol) findCol.addEventListener('input', filter);

  // a phone: a row's columns fold away (the first row starts open)
  var narrow = window.matchMedia('(max-width: 760px)');
  function folds() {
    rows.forEach(function (tr, n) {
      var b = tr.querySelector('[data-acc-fold]');
      if (!b) return;
      b.hidden = !narrow.matches;
      if (!narrow.matches) { tr.classList.remove('acc-closed'); return; }
      if (!b._on) {
        b._on = true;
        b.addEventListener('click', function () {
          var closed = tr.classList.toggle('acc-closed');
          b.setAttribute('aria-expanded', closed ? 'false' : 'true');
          b.textContent = closed ? 'Show the columns' : 'Hide the columns';
        });
        if (n > 0) { tr.classList.add('acc-closed'); b.setAttribute('aria-expanded', 'false'); b.textContent = 'Show the columns'; }
      }
    });
  }
  folds();
  if (narrow.addEventListener) narrow.addEventListener('change', folds); else if (narrow.addListener) narrow.addListener(folds);
  document.documentElement.setAttribute('data-acc-js', '');
})();
