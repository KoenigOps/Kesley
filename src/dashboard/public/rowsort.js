/*
 * ↑ and ↓ on the rows of a setting whose order counts (a rows field with `sortable`, like the staff list's ranks).
 * The rows are posted in the order they stand in, so moving the box is all there is to do. Without this script the order is
 * the order they were typed in. A field of its own file: app.js is full.
 */
(function () {
  'use strict';
  if (window.__rowsort) return; window.__rowsort = true; // a page with two such lists has this file in it twice
  var lists = document.querySelectorAll('.rows[data-sortable]');
  Array.prototype.forEach.call(lists, function (list) {
    var boxes = function () { return Array.prototype.filter.call(list.children, function (x) { return x.classList.contains('row-box'); }); };
    var say = document.createElement('p'); say.className = 'sr-only'; say.setAttribute('aria-live', 'polite'); list.appendChild(say);
    var titleOf = function (box) { var s = box.querySelector('select'); var o = s && s.options[s.selectedIndex]; if (s) return o && o.value ? o.textContent.trim() : 'this row'; var h = box.querySelector('.row-title'); return h && !box.classList.contains('row-new') ? h.textContent.trim() : 'this row'; };
    var refresh = function () { var all = boxes(); all.forEach(function (b, n) { b.querySelector('[data-row-up]').disabled = n === 0; b.querySelector('[data-row-down]').disabled = n === all.length - 1; }); };
    boxes().forEach(function (box) {
      var bar = document.createElement('div'); bar.className = 'row-move';
      [['up', '↑'], ['down', '↓']].forEach(function (d) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-ghost'; b.textContent = d[1];
        b.setAttribute('data-row-' + d[0], ''); b.setAttribute('aria-label', 'Move ' + titleOf(box) + ' ' + d[0]);
        b.addEventListener('click', function () {
          var all = boxes(); var n = all.indexOf(box); var to = d[0] === 'up' ? n - 1 : n + 1; if (to < 0 || to >= all.length) return;
          if (d[0] === 'up') list.insertBefore(box, all[to]); else list.insertBefore(all[to], box);
          refresh(); (b.disabled ? bar.querySelector('button:not(:disabled)') : b).focus(); say.textContent = titleOf(box) + ': place ' + (to + 1) + ' of ' + all.length;
          var field = box.querySelector('select,input'); if (field) field.dispatchEvent(new Event('change', { bubbles: true })); // "not saved yet"
        });
        bar.appendChild(b);
      });
      box.insertBefore(bar, box.firstChild);
    });
    refresh();
  });
}());
