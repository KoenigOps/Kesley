// The list editor (views/list-editor.ejs). The page works without this file: the search is a normal form, every tick
// box is a normal tick box. With scripts the search filters while you type (nothing is sent), "Tick all" and "Untick
// all" act on what is shown, and the count of what is on follows the ticks.
(function () {
  'use strict';
  var q = document.querySelector('[data-le-q]');
  var found = document.querySelector('[data-le-found]');
  var rows = Array.prototype.slice.call(document.querySelectorAll('[data-le-row]'));
  var form = document.querySelector('form[data-le-builtin]');
  var onBadge = document.querySelector('[data-le-on]');
  var bulk = document.querySelector('[data-le-bulk]');
  var boxes = form ? Array.prototype.slice.call(form.querySelectorAll('input[name="on"]')) : [];
  var total = boxes.length;
  var fold = function (s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); };
  var shownRows = function () { return rows.filter(function (r) { return !r.hidden; }); };

  function count() {
    if (!onBadge || !form) return;
    // a search made on the server shows a part of the list: its badge keeps the server's count
    if (form.querySelector('input[name="shown"]')) return;
    var on = boxes.filter(function (b) { return b.checked; }).length;
    onBadge.textContent = on + ' of ' + total + ' on';
  }
  function filter() {
    if (!q) return;
    var needle = fold(q.value);
    var n = 0;
    rows.forEach(function (r) {
      // a row of the server's own has its text in fields (data-text); a built-in row's text is the row itself
      var hit = !needle || fold(r.getAttribute('data-text') || r.textContent).indexOf(needle) >= 0;
      r.hidden = !hit;
      if (hit) n += 1;
    });
    if (found) found.textContent = needle ? n + ' of ' + rows.length + ' shown' : '';
    Array.prototype.forEach.call(document.querySelectorAll('[data-le-shown-word]'), function (el) { el.textContent = needle ? ' that are shown' : ''; });
  }
  if (q) {
    q.addEventListener('input', filter);
    filter();
  }
  if (bulk && form) {
    bulk.hidden = false;
    bulk.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-le-all]') : null;
      if (!btn) return;
      var to = btn.getAttribute('data-le-all') === '1';
      shownRows().forEach(function (r) {
        var b = r.querySelector('input[name="on"]');
        if (b && !b.disabled) b.checked = to;
      });
      count();
    });
    form.addEventListener('change', count);
    count();
  }
})();
