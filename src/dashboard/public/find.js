/*
 * The matcher of the quick jump (Ctrl+K) and the settings search. One file for the browser (loaded only when a search
 * is first used; it sets window.GFind) and the server (the home's settings search without scripts requires it), so both
 * rank results the same way.
 *
 * Every typed word must be found somewhere in an entry (its name, where it lives, or its plain words). A word scores most
 * as a whole word of the name, then at the start of the name or of one of its words, then in the section a setting sits
 * in, then inside the name, then in the other text. A word of 4 letters or more also matches a name word with one letter
 * wrong, missing or extra (two from 7 letters): "welcom", "moderaton". Pages and modules come a little before single
 * settings; recent picks first.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GFind = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var norm = function (s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’'`]/g, '').replace(/&/g, ' and ');
  };
  // words; a word with a hyphen also counts as its parts ("anti-raid" is found by "raid")
  var split = function (s) {
    var out = [];
    norm(s).split(/[^a-z0-9#@/+-]+/).forEach(function (w) {
      if (!w) return;
      out.push(w);
      if (w.indexOf('-') > 0) w.split('-').forEach(function (p) { if (p && p !== w) out.push(p); });
    });
    return out;
  };
  var KIND_BONUS = { page: 1.5, module: 1.5, tab: 1, account: 1, server: 1.2, action: 0.6, command: 0.3, setting: 0 };
  var GROUPS = [
    ['recent', 'Recent'], ['page', 'Pages'], ['server', 'Servers'], ['module', 'Modules'], ['tab', 'Tabs'], ['setting', 'Settings'],
    ['command', 'Commands'], ['action', 'Actions'], ['account', 'Your account'],
  ];
  var GROUP_MAX = { setting: 12, command: 8 };

  // one letter wrong, missing or extra (two from 7 letters); a and b are short, so the plain table is fine
  var near = function (a, b, max) {
    if (Math.abs(a.length - b.length) > max) return false;
    var prev = []; var cur = []; var i; var j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur = [i]; var best = i;
      for (j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
        if (cur[j] < best) best = cur[j];
      }
      if (best > max) return false;
      prev = cur;
    }
    return prev[b.length] <= max;
  };

  /** Adds the lower-case texts once per entry (kept on the entry, so a key press only compares). */
  function prepare(list) {
    for (var n = 0; n < list.length; n++) {
      var it = list[n];
      if (it._l !== undefined) continue;
      it._l = norm(it.label);
      it._lw = split(it.label);
      it._h = norm((it.hint || '') + ' ' + (it.words || '') + ' ' + (it.value || ''));
      it._hw = split((it.hint || '') + ' ' + (it.words || ''));
      var hint = String(it.hint || ''); var cut = hint.lastIndexOf(' › ');
      it._tw = split(cut === -1 ? hint : hint.slice(cut + 3)); // the section a setting sits in ("Moderation log channel"), or a page's group
    }
    return list;
  }

  function wordScore(w, it) {
    var k;
    for (k = 0; k < it._lw.length; k++) if (it._lw[k] === w) return 8;
    if (it._l.indexOf(w) === 0) return 7;
    for (k = 0; k < it._lw.length; k++) if (it._lw[k].indexOf(w) === 0) return 6;
    for (k = 0; k < it._tw.length; k++) if (it._tw[k] === w) return 5;
    for (k = 0; k < it._tw.length; k++) if (it._tw[k].indexOf(w) === 0) return 4;
    if (it._l.indexOf(w) !== -1) return 3;
    for (k = 0; k < it._hw.length; k++) if (it._hw[k] === w) return 2.5;
    for (k = 0; k < it._hw.length; k++) if (it._hw[k].indexOf(w) === 0) return 2;
    if (it._h.indexOf(w) !== -1) return 1;
    if (w.length >= 4) {
      var max = w.length >= 7 ? 2 : 1;
      for (k = 0; k < it._lw.length; k++) if (it._lw[k].length >= 3 && near(w, it._lw[k], max)) return 2.5;
      for (k = 0; k < it._hw.length; k++) if (it._hw[k].length >= 4 && near(w, it._hw[k], max)) return 0.8;
    }
    return -1;
  }

  /** The score of one entry, or -1 when a word is missing. */
  function score(it, words, recent) {
    var s = 0;
    for (var n = 0; n < words.length; n++) {
      var w = wordScore(words[n], it);
      if (w < 0) return -1;
      s += w;
    }
    if (recent && recent[it.id] !== undefined) s += 3 - Math.min(2, recent[it.id] * 0.3);
    return s + (KIND_BONUS[it.kind] || 0) - it._l.length / 200;
  }

  /**
   * Ranked results: [{ item, score }]. opts: { recent: { id: position }, limit, kinds: ['setting'] }.
   */
  function search(list, query, opts) {
    opts = opts || {};
    prepare(list);
    var words = split(query).map(function (w) { return w.replace(/^[/#@]+/, ''); }).filter(Boolean);
    if (!words.length) return [];
    var out = [];
    for (var n = 0; n < list.length; n++) {
      var it = list[n];
      if (opts.kinds && opts.kinds.indexOf(it.kind) === -1) continue;
      var s = score(it, words, opts.recent);
      if (s >= 0) out.push({ item: it, score: s });
    }
    out.sort(function (a, b) { return b.score - a.score || a.item._l.length - b.item._l.length; });
    return out.slice(0, opts.limit || 60);
  }

  /** Results in groups, the group with the best result first: [{ kind, label, items: [item] }]. */
  function group(results) {
    var by = {}; var order = [];
    for (var n = 0; n < results.length; n++) {
      var k = results[n].item.kind;
      if (!by[k]) { by[k] = { kind: k, label: labelOf(k), items: [], best: results[n].score }; order.push(by[k]); }
      if (by[k].items.length < (GROUP_MAX[k] || 6)) by[k].items.push(results[n].item);
    }
    return order;
  }
  var labelOf = function (k) { for (var n = 0; n < GROUPS.length; n++) if (GROUPS[n][0] === k) return GROUPS[n][1]; return 'More'; };

  return { norm: norm, prepare: prepare, search: search, group: group, labelOf: labelOf, near: near };
}));
