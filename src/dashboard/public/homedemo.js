/**
 * The home page's explainer. The page holds every state of every demo (made on the server by the bot's own code,
 * dashboard/homedemo.js); this script only switches between them and draws them with public/dcmock.js. Nothing is sent
 * anywhere: no request, no cookie, no storage. Without this script the page shows one section per feature with each
 * channel as it starts.
 *  - a real tab list (arrow keys, Home / End, aria-selected, panels labelled by their tab);
 *  - the buttons in the mock and under it are real <button>s; what changed is said once in a polite live region;
 *  - nothing moves on its own; the pictures are loaded when the explainer comes near the screen, not on a click.
 */
(function () {
  'use strict';
  var root = document.querySelector('[data-hd]');
  var store = document.getElementById('hd-data');
  if (!root || !store || !window.DCMock) return;
  var data;
  try { data = JSON.parse(store.textContent); } catch (e) { return; }
  var DC = window.DCMock;
  // the page's copy is packed (dashboard/homedemo.js pack()): a shared part is { "@": n } in data.X, a text of lines { "~": [...] }
  var unpack = function (v) {
    if (Array.isArray(v)) return v.map(unpack);
    if (v && typeof v === 'object') {
      var keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === '@') return unpack(data.X[v['@']]);
      if (keys.length === 1 && keys[0] === '~') { var lines = unpack(v['~']); if (Array.isArray(lines)) return lines.join('\n'); }
      var o = {};
      keys.forEach(function (k) { o[k] = unpack(v[k]); });
      return o;
    }
    return v;
  };
  data.pool = data.pool.map(unpack);
  var DAY = 864e5;
  // the sample times move on in whole days, so "tomorrow" stays tomorrow however long the bot has been running
  var shift = Math.floor(Math.max(0, Date.now() - data.at) / DAY) * DAY;

  var fmts = {};
  // the site's own English and a 24-hour clock, the way the server writes the first view (so nothing moves when the
  // script writes the times again in the visitor's own time zone)
  var fmt = function (ms, o) { var k = JSON.stringify(o); if (!fmts[k]) fmts[k] = new Intl.DateTimeFormat('en-GB', o); return fmts[k].format(new Date(ms)); };
  var dayKey = function (ms) { return fmt(ms, { year: 'numeric', month: '2-digit', day: '2-digit' }); };
  var tsText = function (ms, style, by) {
    ms += by;
    var hm = fmt(ms, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (style === 't' || style === 'T') return hm;
    if (style === 'day') {
      var today = dayKey(Date.now()); var y = dayKey(Date.now() - DAY); var d = dayKey(ms);
      return d === today ? 'Today at ' + hm : d === y ? 'Yesterday at ' + hm : fmt(ms, { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + hm;
    }
    if (style === 'R') {
      var diff = ms - Date.now(); var abs = Math.abs(diff);
      var p = abs < 3600e3 ? [Math.max(1, Math.round(abs / 60e3)), 'minute'] : abs < DAY ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / DAY), 'day'];
      var w = p[0] + ' ' + p[1] + (p[0] === 1 ? '' : 's');
      return diff >= 0 ? 'in ' + w : w + ' ago';
    }
    return fmt(ms, style === 'F' ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  };
  var helpers = function (by) {
    return {
      user: function (id) { return data.names.u[id] || 'member'; },
      role: function (id) { return data.names.r[id] || 'role'; },
      channel: function (id) { return data.names.c[id] || 'channel'; },
      everyone: true, small: true,
      ts: function (ms, style) { return tsText(ms, style, by); },
    };
  };
  var H = helpers(shift);

  // ---------- the live region: one short sentence per change ----------
  var live = root.querySelector('[data-hd-live]');
  var sayTimer = null;
  var say = function (text) {
    if (!live) return;
    live.textContent = '';
    clearTimeout(sayTimer);
    sayTimer = setTimeout(function () { live.textContent = text; }, 60);
  };

  // ---------- drawing a scene ----------
  var state = {}; // "tab:scene" → state id
  var sceneOf = function (tk, sid) {
    var t = data.tabs.filter(function (x) { return x.key === tk; })[0];
    return t && t.scenes.filter(function (s) { return s.id === sid; })[0];
  };
  var esc = DC.esc;
  function draw(panel, tk, el) {
    var sid = el.getAttribute('data-hd-scene');
    var sc = sceneOf(tk, sid);
    if (!sc) return;
    var st = sc.S[state[tk + ':' + sid]] || sc.S[sc.start];
    var names = {};
    Object.keys(st.a).forEach(function (id) { if (st.a[id][3]) names[id] = st.a[id][3]; });
    var o = { h: H, people: data.people, botName: data.bot.name, botAvatar: data.bot.avatar, live: Object.keys(st.a), names: names };
    el.querySelector('[data-hd-view]').innerHTML = st.m.map(function (k) {
      var m = data.pool[k];
      if (m.thread) return '<li class="dc-thread"><span aria-hidden="true">🧵</span> Private thread: <b>' + esc(m.thread) + '</b></li>';
      return DC.msgHtml(m, o);
    }).join('');
    var list = el.querySelector('[data-hd-list]');
    if (list && st.l) {
      list.innerHTML = st.l.map(function (c) {
        return '<li' + (c.locked ? ' class="locked"' : '') + '><span aria-hidden="true">#</span>' + esc(c.name) + (c.locked ? ' <span class="hd-lock">🔒<span class="sr-only"> locked</span></span>' : '') + '</li>';
      }).join('');
    }
    var bar = el.querySelector('[data-hd-try]');
    var acts = Object.keys(st.a).filter(function (id) { return st.a[id][2]; });
    bar.innerHTML = acts.map(function (id) { return '<button type="button" class="btn btn-sm hd-act" data-hd-act="' + esc(id) + '">' + esc(st.a[id][2]) + '</button>'; }).join('');
    bar.hidden = !acts.length;
    var reset = panel.querySelector('[data-hd-reset]');
    if (reset) reset.hidden = !Object.keys(state).some(function (k) { var p = k.split(':'); return p[0] === tk && state[k] !== sceneOf(tk, p[1]).start; });
  }
  function drawPanel(panel) {
    var tk = panel.getAttribute('data-hd-tab');
    Array.prototype.forEach.call(panel.querySelectorAll('[data-hd-scene]'), function (el) { draw(panel, tk, el); });
  }

  // ---------- the buttons ----------
  root.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-hd-act], [data-hd-reset]') : null;
    if (!b || !root.contains(b)) return;
    var panel = b.closest('[data-hd-tab]');
    var tk = panel.getAttribute('data-hd-tab');
    if (b.hasAttribute('data-hd-reset')) {
      Object.keys(state).forEach(function (k) { if (k.split(':')[0] === tk) delete state[k]; });
      drawPanel(panel);
      say('The demo starts over.');
      var first = panel.querySelector('[data-hd-act]');
      if (first) first.focus();
      return;
    }
    var el = b.closest('[data-hd-scene]');
    var sid = el.getAttribute('data-hd-scene');
    var sc = sceneOf(tk, sid);
    var key = tk + ':' + sid;
    var st = sc.S[state[key] || sc.start];
    var id = b.getAttribute('data-hd-act');
    var act = st.a[id];
    if (!act || !sc.S[act[0]]) return;
    state[key] = act[0];
    var inMock = b.classList.contains('dc-btn');
    draw(panel, tk, el);
    say(act[1]);
    // the focus stays on the same button when it is still there, else the next thing to try, else Start over
    var again = el.querySelector((inMock ? '.dc-btn' : '.hd-act') + '[data-hd-act="' + id + '"]') || el.querySelector('[data-hd-act]') || panel.querySelector('[data-hd-act]') || panel.querySelector('[data-hd-reset]:not([hidden])');
    if (again) again.focus();
  });

  // ---------- the tab list ----------
  // the tab list is in the page already (shown only with scripts, so nothing moves when this script takes over)
  var panels = Array.prototype.slice.call(root.querySelectorAll('[data-hd-tab]'));
  var tabs = root.querySelector('[data-hd-tabs]');
  var buttons = panels.map(function (p) {
    var b = document.getElementById('hd-tab-' + p.getAttribute('data-hd-tab'));
    p.setAttribute('role', 'tabpanel');
    p.setAttribute('aria-labelledby', b.id);
    p.tabIndex = 0;
    return b;
  });
  function select(n, focus) {
    buttons.forEach(function (b, k) {
      var on = k === n;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      panels[k].hidden = !on;
    });
    if (focus) buttons[n].focus();
  }
  tabs.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[role="tab"]') : null;
    if (b) select(buttons.indexOf(b), false);
  });
  tabs.addEventListener('keydown', function (e) {
    var n = buttons.indexOf(document.activeElement);
    if (n < 0) return;
    var to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? (n + 1) % buttons.length
      : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? (n - 1 + buttons.length) % buttons.length
        : e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    select(to, true);
  });
  var fromHash = panels.map(function (p) { return '#' + p.id; }).indexOf(location.hash);
  select(fromHash < 0 ? 0 : fromHash, false);
  panels.forEach(drawPanel); // the visitor's own time zone, and the buttons that work

  // the top section's example: its times in the visitor's own zone too (made now: no shift)
  var Hnow = helpers(0);
  Array.prototype.forEach.call(document.querySelectorAll('.chat-real time[data-dts]'), function (t) {
    t.textContent = Hnow.ts(Number(t.getAttribute('data-dts')), t.getAttribute('data-dstyle'));
  });

  // ---------- the pictures: fetched once when the explainer comes near the screen (never because of a click) ----------
  var srcs = [];
  data.pool.forEach(function (m) { (m.pics || []).forEach(function (p) { if (srcs.indexOf(p.src) < 0) srcs.push(p.src); }); });
  var warm = function () { srcs.forEach(function (s) { var i = new Image(); i.decoding = 'async'; i.src = s; }); warm = function () {}; };
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { if (es.some(function (x) { return x.isIntersecting; })) { warm(); io.disconnect(); } }, { rootMargin: '600px 0px' });
    io.observe(root);
  } else {
    warm();
  }
  root.setAttribute('data-hd-ready', '1');
}());
