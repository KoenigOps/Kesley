// The starter pages (views/starters.ejs). The page works without this file: the server leaves out a ticked suggestion
// that misses a channel, the invite link or a role, and says which. With scripts the tick follows the field: a
// suggestion whose field is empty is unticked and can't be ticked, and gets its tick back when the field is filled in;
// the button says how many will be added. Nothing is sent to the server while typing.
(function () {
  'use strict';
  var form = document.querySelector('form[data-sg]');
  if (!form) return;
  var rows = Array.prototype.slice.call(form.querySelectorAll('[data-sg-row]'));
  var go = form.querySelector('[data-sg-go]');
  var label = form.querySelector('[data-sg-label]');
  var blocked = go ? go.disabled : true; // the page itself switched the button off (the bot lacks a permission)
  var list = function (row, attr) { return (row.getAttribute(attr) || '').split(' ').filter(Boolean); };
  var filled = function (name) {
    var el = form.elements[name];
    if (!el) return false;
    if (!el.tagName && el.length) el = el[el.length - 1];
    return String(el.value || '').trim() !== '';
  };
  function sync() {
    var n = 0; var roles = 0;
    rows.forEach(function (row) {
      var box = row.querySelector('input[name="pick"]');
      if (!box) return;
      var needs = list(row, 'data-needs'); var any = list(row, 'data-any'); var requires = list(row, 'data-requires');
      var miss = needs.some(function (x) { return !filled(x); }) || requires.some(function (x) { return !filled(x); }) || (any.length > 0 && !any.some(filled));
      if (miss) {
        if (!box.disabled) { box.setAttribute('data-was', box.checked || requires.length ? '1' : '0'); box.checked = false; box.disabled = true; }
      } else if (box.disabled) {
        box.disabled = false; box.checked = box.getAttribute('data-was') === '1';
      }
      row.classList.toggle('sg-missing', miss);
      if (box.checked) { n += 1; roles += row.querySelectorAll('.sg-sub-make input:checked').length; }
    });
    // a role menu page also says how many roles the press makes (the ones marked "a new role" that are ticked)
    var extra = roles ? ' (makes ' + roles + ' ' + (roles === 1 ? 'role' : 'roles') + ')' : '';
    if (label) label.textContent = n ? 'Add ' + n + ' ' + (n === 1 ? form.getAttribute('data-noun') : form.getAttribute('data-nouns')) + extra : 'Tick something to add';
    if (go && !blocked) go.disabled = n === 0;
  }
  form.addEventListener('change', sync);
  form.addEventListener('input', sync);
  sync();
})();
