// ---------- live previews of what the bot will post ----------
// A settings page with a box <div class="pv" data-preview="kind"> gets a Discord-style drawing of the message its
// fields describe, redrawn a moment after every change. It is drawn in the browser by /static/dcmock.js, the same code
// that draws the Create event preview on the server: nothing is sent to the server while typing, and nothing is posted.
// Placeholders are filled with sample values ({user} is you), mentions look like Discord's, and under the drawing the
// page says what Discord would refuse or what the bot would cut off, with the limits the bot itself uses. The mock
// keeps Discord's own colours (like the event preview); the page around it follows the site's theme. Each kind below
// builds { content, embed(s), components } the way the module that sends the real message does (the file and function
// are named with each); a test compares the two.
(function () {
  'use strict';
  var doc = document; var DC = window.DCMock;
  var boxes = Array.prototype.slice.call(doc.querySelectorAll('.pv[data-preview]'));
  if (!boxes.length || !DC) return;

  // ---------- Discord's limits (the bot's own cuts are named where they apply) ----------
  var LIMIT = { content: 2000, title: 256, description: 4096, fieldName: 256, fieldValue: 1024, footer: 2048, author: 256, total: 6000, button: 80, fields: 25 };

  // ---------- helpers ----------
  var isUrl = function (u) { return /^https:\/\/\S+$/i.test(String(u || '').trim()); };
  var hexOk = function (v) { return /^#?[0-9a-f]{6}$/i.test(String(v || '').trim()); };
  var colorOf = function (v, fallback) { return hexOk(v) ? '#' + String(v).trim().replace('#', '').toLowerCase() : fallback; };
  var fill = function (template, vars) { return String(template || '').replace(/\{(\w+)\}/g, function (m, k) { return Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m; }); };
  var fillDots = function (template, vars) { return String(template || '').replace(/\{([\w.]+)\}/g, function (m, k) { return vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m; }); };
  /** "🎫", "<:name:id>" or "<a:name:id>" as Discord's emoji object (src/util.js parseEmoji); anything else: none. */
  var parseEmoji = function (text) {
    var t = String(text || '').trim(); if (!t) return null;
    var m = /^<(a?):(\w{2,32}):(\d{15,25})>$/.exec(t);
    if (m) return { id: m[3], name: m[2], animated: Boolean(m[1]) };
    return /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(t) && t.length <= 16 ? { name: t } : null;
  };
  var STYLE_N = { primary: 1, secondary: 2, success: 3, danger: 4 };
  var fmt = function (ms, opts) { try { return new Intl.DateTimeFormat(undefined, opts).format(new Date(ms)); } catch (e) { return new Date(ms).toString(); } };
  var tsText = function (ms, style) {
    if (style === 't' || style === 'T') return fmt(ms, { hour: 'numeric', minute: '2-digit' });
    if (style === 'd' || style === 'D') return fmt(ms, { day: 'numeric', month: 'long', year: 'numeric' });
    if (style === 'R') {
      var d = ms - Date.now(); var abs = Math.abs(d);
      var p = abs < 3600e3 ? [Math.round(abs / 60e3), 'minute'] : abs < 86400e3 ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / 86400e3), 'day'];
      var w = p[0] + ' ' + p[1] + (p[0] === 1 ? '' : 's');
      return d >= 0 ? 'in ' + w : w + ' ago';
    }
    return fmt(ms, style === 'F' ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' } : { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  // the names of this server's roles and channels are already in the page's own lists
  var names = { role: {}, channel: {}, user: {} }; // user: filled in by autofill.js
  var learnNames = function () {
    Array.prototype.forEach.call(doc.querySelectorAll('option[value], .picker-item input[value]'), function (el) {
      var id = el.value; if (!/^\d{15,25}$/.test(id)) return;
      var t = (el.tagName === 'OPTION' ? el.textContent : el.closest('label').textContent).replace('⚠', '').trim();
      if (/^@/.test(t)) names.role[id] = t.slice(1); else if (/^(#|📁|💬|🔊)/u.test(t)) names.channel[id] = t.replace(/^(#|📁\s*|💬\s*|🔊\s*)/u, '');
    });
  };

  /** One preview box. */
  function setup(box) {
    var kind = box.getAttribute('data-preview');
    var spec = KINDS[kind]; if (!spec) return;
    var base = {}; try { base = JSON.parse(box.getAttribute('data-pv') || '{}'); } catch (e) { base = {}; }
    var scope = box.closest('form') || doc;
    var body = box.querySelector('[data-pv-body]'); var warnEl = box.querySelector('[data-pv-warn]'); var tabs = box.querySelector('.pv-tabs');
    var uidv = base.userId || '900000000000000001';
    var me = '<@' + uidv + '>';
    var h = {
      everyone: true, small: true, ts: tsText, nolinks: true, // the mock is a picture (role="img"): no links inside it
      user: function (id) { return id === uidv ? base.user || 'you' : id === base.botId ? base.bot || 'the bot' : names.user[id] || 'a-member'; },
      role: function (id) { return names.role[id] || 'role'; },
      channel: function (id) { return names.channel[id] || 'channel'; },
    };
    var ctx = {
      base: base, me: me, uid: uidv, box: box, scope: scope, variant: 0, last: null,
      el: function (name) { var list = scope.querySelectorAll('[name="' + name + '"]'); for (var i = list.length - 1; i >= 0; i--) { if (list[i].type !== 'hidden' || list.length === 1) return list[i]; } return null; },
      val: function (name) { var el = ctx.el(name); return el ? String(el.value || '') : ''; },
      on: function (name) { var cb = scope.querySelector('input[type=checkbox][name="' + name + '"]'); if (cb) return cb.checked; var el = ctx.el(name); return Boolean(el && el.value && el.value !== 'off' && el.value !== 'false'); },
      radio: function (name) { var el = scope.querySelector('[name="' + name + '"]:checked'); return el ? el.value : ''; },
      many: function (name) { return Array.prototype.map.call(scope.querySelectorAll('[name="' + name + '"]:checked'), function (c) { return c.value; }); },
    };
    var timer = null;
    var draw = function () {
      timer = null;
      learnNames();
      var out; try { out = spec(ctx) || {}; } catch (e) { out = { off: 'The preview could not be drawn (' + e.message + ').' }; }
      var warns = (out.warn || []).slice();
      // tabs: several messages (variants)
      var list = out.messages || (out.message ? [{ label: '', message: out.message }] : []);
      if (ctx.variant >= list.length) ctx.variant = 0;
      if (tabs) {
        tabs.hidden = list.length < 2;
        if (list.length > 1) {
          tabs.innerHTML = list.map(function (m, n) { return '<button type="button" class="pv-tab" role="tab" aria-selected="' + (n === ctx.variant ? 'true' : 'false') + '" data-n="' + n + '" tabindex="' + (n === ctx.variant ? '0' : '-1') + '">' + DC.esc(m.label) + '</button>'; }).join('');
        }
      }
      var cur = list[ctx.variant];
      if (out.off || !cur) {
        body.innerHTML = '<p class="pv-off">' + DC.esc(out.off || 'Nothing to show yet.') + '</p>';
      } else {
        var msg = cur.message;
        var note = cur.note || out.note; // a note for every tab of a kind
        warns = warns.concat(msg.botless ? [] : check(msg), cur.warn || []);
        body.innerHTML = DC.mockHtml(msg, { h: h, botName: msg.asName || base.bot, botAvatar: msg.asAvatar || base.avatar || null, plainImage: true, label: 'Preview of the message in Discord' + (cur.label ? ' (' + cur.label + ')' : '') })
          + (note ? '<p class="pv-note">' + DC.esc(note) + '</p>' : '');
      }
      // the warnings: only said aloud when they change
      var text = warns.join('\n');
      if (text !== ctx.lastWarn) {
        ctx.lastWarn = text;
        warnEl.innerHTML = warns.map(function (w) { return '<li>' + DC.esc(w) + '</li>'; }).join('');
        warnEl.hidden = !warns.length;
      }
      box.__pvLast = { list: list, variant: ctx.variant, warn: warns, off: out.off || null }; // what was drawn, for whoever wants to check it
      box.setAttribute('data-pv-drawn', String((Number(box.getAttribute('data-pv-drawn')) || 0) + 1));
    };
    // typing waits a moment (the drawing is also what a screen reader hears, politely, once it settles)
    var later = function (e) {
      if (e && e.target && e.target.closest && e.target.closest('.pick-pop, [data-nodirty]')) return;
      if (e && e.target && spec.track) spec.track(ctx, e.target);
      if (timer) clearTimeout(timer);
      timer = setTimeout(draw, 250);
    };
    scope.addEventListener('input', later); scope.addEventListener('change', later);
    scope.addEventListener('focusin', function (e) { if (spec.track && spec.track(ctx, e.target)) later(); });
    scope.addEventListener('reset', function () { setTimeout(draw, 0); });
    scope.addEventListener('form:restore', function () { draw(); });
    scope.addEventListener('click', function (e) { if (e.target.closest('.rep-add, .rep-remove, .rep-up, .rep-down')) setTimeout(later, 0); });
    if (tabs) {
      tabs.addEventListener('click', function (e) { var b = e.target.closest('.pv-tab'); if (!b) return; ctx.variant = Number(b.getAttribute('data-n')); draw(); var again = tabs.querySelector('[aria-selected="true"]'); if (again) again.focus(); });
      tabs.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        var n = tabs.querySelectorAll('.pv-tab').length; if (!n) return;
        e.preventDefault(); ctx.variant = (ctx.variant + (e.key === 'ArrowRight' ? 1 : n - 1)) % n; draw(); tabs.querySelector('[aria-selected="true"]').focus();
      });
    }
    box.__pvDraw = draw;
    draw();
  }

  /** What Discord would refuse in this message (the bot's own cuts are added by each kind). */
  function check(msg) {
    var w = []; var total = 0;
    var embeds = msg.embeds || (msg.embed ? [msg.embed] : []);
    if (msg.content && msg.content.length > LIMIT.content) w.push('The text is ' + msg.content.length + ' characters: Discord refuses more than ' + LIMIT.content + '.');
    embeds.forEach(function (e) {
      if (e.title && e.title.length > LIMIT.title) w.push('The title is ' + e.title.length + ' characters: Discord refuses more than ' + LIMIT.title + '.');
      if (e.description && e.description.length > LIMIT.description) w.push('The text in the embed is ' + e.description.length + ' characters: Discord refuses more than ' + LIMIT.description + '.');
      if (e.footer && e.footer.text && e.footer.text.length > LIMIT.footer) w.push('The footer is longer than ' + LIMIT.footer + ' characters: Discord refuses it.');
      if (e.fields && e.fields.length > LIMIT.fields) w.push('Discord takes ' + LIMIT.fields + ' fields at most.');
      (e.fields || []).forEach(function (f, n) {
        if (!String(f.name || '').trim() || !String(f.value || '').trim()) w.push('Field ' + (n + 1) + ' needs a name and a text: Discord refuses an empty field.');
        if (String(f.name || '').length > LIMIT.fieldName) w.push('The name of field ' + (n + 1) + ' is longer than ' + LIMIT.fieldName + ' characters.');
        if (String(f.value || '').length > LIMIT.fieldValue) w.push('The text of field ' + (n + 1) + ' is longer than ' + LIMIT.fieldValue + ' characters.');
        total += String(f.name || '').length + String(f.value || '').length;
      });
      total += (e.title || '').length + (e.description || '').length + ((e.footer && e.footer.text) || '').length + ((e.author && e.author.name) || '').length;
    });
    if (total > LIMIT.total) w.push('All the text of the embeds together is ' + total + ' characters: Discord refuses more than ' + LIMIT.total + '.');
    (msg.components || []).forEach(function (row) { (row.components || []).forEach(function (b) { if (b.label && b.label.length > LIMIT.button) w.push('A button text is longer than ' + LIMIT.button + ' characters.'); }); });
    if (!msg.content && !embeds.length && !msg.attachment) w.push('The message is empty: Discord refuses an empty message.');
    return w;
  }
  /** Placeholders the kind doesn't know stay as typed: say so once. */
  var unknown = function (text, known) {
    var bad = []; String(text || '').replace(/\{([\w.]+)\}/g, function (m, k) { if (known.indexOf(k) === -1 && bad.indexOf(m) === -1) bad.push(m); return m; });
    return bad.length ? [bad.join(' ') + (bad.length === 1 ? ' is' : ' are') + ' not a placeholder here: shown as typed.'] : [];
  };

  // ---------- the kinds ----------
  var KINDS = {};

  // Welcome and goodbye: src/modules/welcome.js build() and pickText()
  var WELCOME_VARS = ['user', 'username', 'server', 'memberCount', 'inviter', 'inviterMention', 'invites', 'inviteCode', 'inviteLabel', 'joinType'];
  function welcomeKind(goodbye) {
    return function (c) {
      var b = c.base; var k = function (key) { return goodbye ? 'goodbye' + key.charAt(0).toUpperCase() + key.slice(1) : key; };
      var normal = c.val(k('message')); var vanity = c.val(k('vanityMessage')); var unk = c.val(k('unknownMessage'));
      var style = c.val('style') || 'embed';
      var banner = !goodbye && c.on('bannerEnabled') && isUrl(c.val('bannerUrl')) ? c.val('bannerUrl').trim() : null;
      var warn = [];
      if (!goodbye && c.on('bannerEnabled') && c.val('bannerUrl').trim() && !isUrl(c.val('bannerUrl'))) warn.push('The banner link must start with https:// and have no spaces: the banner is left out.');
      if (style !== 'text' && c.val('embedColor').trim() && !hexOk(c.val('embedColor'))) warn.push('“' + c.val('embedColor').trim() + '” is not a colour like #5865F2: the normal colour is used.');
      var how = [
        { label: 'Normal', text: normal, vars: { inviter: 'Max', inviterMention: c.me, invites: 5, inviteCode: 'abc123', inviteLabel: '', joinType: 'an invite' } },
        { label: 'Vanity link', text: vanity || normal, vars: { inviter: 'vanity link', inviterMention: 'the vanity link', invites: 0, inviteCode: 'cozy', inviteLabel: '', joinType: 'the vanity link' } },
        { label: 'Invite unknown', text: unk || normal, vars: { inviter: 'unknown', inviterMention: 'someone', invites: 0, inviteCode: 'unknown', inviteLabel: '', joinType: 'an unknown invite' } },
      ];
      var baseVars = { user: c.me, username: b.user || 'you', server: b.server || 'your server', memberCount: b.members || 1 };
      var messages = how.map(function (v) {
        var vars = Object.assign({}, baseVars, v.vars);
        var text = fill(v.text, vars); var w = unknown(v.text, WELCOME_VARS); var msg;
        if (!text.trim()) return { label: v.label, message: { content: '', embed: null }, warn: ['This message is empty, so the bot sends nothing.'] };
        if (style === 'text') {
          var full = text + (banner ? '\n' + banner : '');
          if (full.length > 2000) w.push('Longer than 2000 characters: the bot cuts it off there.');
          msg = { content: full.slice(0, 2000), embed: null };
        } else {
          if (text.length > 4000) w.push('Longer than 4000 characters: the bot cuts it off there.');
          var e = { color: colorOf(c.val('embedColor'), goodbye ? b.neutral : b.house), description: text.slice(0, 4000) };
          if (!goodbye && c.val('embedTitle')) e.title = fill(c.val('embedTitle'), baseVars).slice(0, 256);
          if (c.on('showAvatar')) e.thumbnail = { url: b.userAvatar || '' };
          if (banner) e.image = { url: banner };
          msg = { content: goodbye ? '' : c.me, embed: e };
        }
        return { label: v.label, message: msg, warn: w };
      });
      var onKey = goodbye ? 'goodbyeEnabled' : 'welcomeEnabled';
      if (c.el(onKey) && !c.on(onKey)) warn.push((goodbye ? 'Goodbye' : 'Welcome') + ' messages are switched off above: nothing is sent until you tick the box.');
      return { messages: messages, warn: warn };
    };
  }
  KINDS.welcome = welcomeKind(false);
  KINDS.goodbye = welcomeKind(true);

  // Level-up message: src/modules/leveling.js levelUpText() and announce()
  KINDS.levelup = function (c) {
    var b = c.base; var level = 5; var xp = 1250;
    var roleId = null; var roleName = 'Regular';
    Array.prototype.forEach.call(c.scope.querySelectorAll('select[name="roleRewards_role"]'), function (s) { if (!roleId && s.value) { roleId = s.value; roleName = names.role[s.value] || roleName; } });
    var t = c.val('message');
    t = t.replace(/\{earned:((?:[^{}]|\{[^{}]*\})*)\}/g, function (m, inner) { return inner.replace(/\{name\}/g, roleName).replace(/\{mention\}/g, roleId ? '<@&' + roleId + '>' : '@' + roleName); });
    var vars = { 'user.mention': c.me, 'user.name': b.user || 'you', 'user.level': level, 'user.xp': xp, user: c.me, username: b.user || 'you', level: level, server: b.server || 'your server', xp: xp };
    var text = t.replace(/\{([\w.]+)\}/g, function (m, k) { return vars[k] !== undefined ? String(vars[k]) : m; }).trim();
    var content = text || c.me + ' reached level ' + level + '!';
    var warn = unknown(c.val('message').replace(/\{earned:((?:[^{}]|\{[^{}]*\})*)\}/g, ''), Object.keys(vars));
    if (!text) warn.push('The message is empty: the bot uses its normal text.');
    if (content.length > 2000) warn.push('Longer than 2000 characters: the bot cuts it off there.');
    if (/\{earned:/.test(c.val('message'))) warn.push('The {earned:…} part only shows when a reward role was earned (shown here).');
    if ((c.el('levelUpEnabled') && !c.on('levelUpEnabled')) || c.val('levelUpMode') === 'off') warn.push('Level-up messages are switched off: nothing is sent.');
    return { message: { content: content.slice(0, 2000), embed: null, attachment: c.on('levelUpImage') ? 'The level-up picture (level-up.png) goes here' : null }, warn: warn };
  };

  // Birthday message: src/modules/birthdays.js (the daily post)
  KINDS.birthday = function (c) {
    var b = c.base; var warn = [];
    var desc = fill(c.val('message'), { user: c.me, server: b.server || 'your server' }) + (c.on('showAge') ? '\n\n' + c.me + ' turns **25**' : '');
    var e = { color: colorOf(c.val('embedColor'), b.house), description: desc };
    if (c.val('embedTitle')) e.title = c.val('embedTitle').slice(0, 256);
    if (isUrl(c.val('embedImage'))) e.image = { url: c.val('embedImage').trim() };
    else if (c.val('embedImage').trim()) warn.push('The picture link must start with https:// and have no spaces: the picture is left out.');
    if (c.val('embedColor').trim() && !hexOk(c.val('embedColor'))) warn.push('“' + c.val('embedColor').trim() + '” is not a colour like #EB459E: the normal colour is used.');
    if (!desc.trim()) warn.push('The message is empty: Discord refuses an embed without text, so nothing would be posted.');
    warn = warn.concat(unknown(c.val('message'), ['user', 'server']));
    if (c.on('showAge')) warn.push('The age line only shows for members who saved their year.');
    return { message: { content: c.me, embed: e }, warn: warn };
  };

  // Auto messages: src/modules/announcements.js (splitTexts(), the timer's send)
  KINDS.automsg = function (c) {
    var rows = Array.prototype.slice.call(c.scope.querySelectorAll('.field[data-key="messages"] .row-box'));
    var withText = rows.filter(function (r) { var t = r.querySelector('[name="messages__message"]'); return t && t.value.trim(); });
    var row = c.row && rows.indexOf(c.row) !== -1 ? c.row : withText[0];
    if (!row || !row.querySelector('[name="messages__message"]').value.trim()) return { off: 'Type a message in one of the rows to see it here.' };
    var n = rows.indexOf(row) + 1;
    var texts = row.querySelector('[name="messages__message"]').value.split(/\n\s*-{3,}\s*\n/).map(function (t) { return t.trim(); }).filter(Boolean);
    var style = (row.querySelector('[name="messages__style"]') || {}).value || 'embed';
    var messages = texts.map(function (t, i) {
      return { label: texts.length > 1 ? 'Text ' + (i + 1) : '', message: style === 'text' ? { content: t, embed: null } : { content: '', embed: { color: c.base.house, description: t } } };
    });
    var warn = [];
    if (texts.length > 1) warn.push('This row has ' + texts.length + ' texts: the bot takes turns (' + ((row.querySelector('[name="messages__rotate"]') || {}).value || 'in order') + ').');
    if ((row.querySelector('[name="messages__status"]') || {}).value === 'paused') warn.push('This auto message is paused.');
    if (!(row.querySelector('[name="messages__channel"]') || {}).value) warn.push('No channel is picked for this row: it is not saved without one.');
    return { messages: messages, warn: warn, title: 'Row ' + n };
  };
  KINDS.automsg.track = function (c, target) { var r = target.closest && target.closest('.field[data-key="messages"] .row-box'); if (r && r !== c.row) { c.row = r; c.variant = 0; return true; } return false; };

  // Verification panel: src/modules/verify.js panel()
  KINDS.verify = function (c) {
    var b = c.base; var row = [];
    var e = { color: b.success, title: c.val('panelTitle') || 'Verify', description: c.val('panelMessage') || 'Click the button below to verify.' };
    var label = c.val('buttonLabel');
    if (c.val('method') === 'website') row.push({ style: 5, label: (label && label !== 'Verify' ? label : 'Verify on the website').slice(0, 80), emoji: { name: '🌐' } });
    else row.push({ style: 3, label: (label || 'Verify').slice(0, 80), emoji: parseEmoji(c.val('buttonEmoji')) });
    var warn = [];
    if (c.val('buttonEmoji').trim() && !parseEmoji(c.val('buttonEmoji')) && c.val('method') !== 'website') warn.push('“' + c.val('buttonEmoji').trim() + '” is not an emoji the bot can put on a button: the button gets none.');
    if (c.val('method') === 'website' && c.val('buttonEmoji').trim()) warn.push('With verifying on the website the button always shows 🌐.');
    return { message: { content: '', embed: e, components: [{ components: row }] }, warn: warn.concat(['Post the panel again with /verify panel after changing it.']) };
  };

  // Giveaway post: src/modules/giveaways.js giveawayEmbed() and joinRow()
  KINDS.giveaway = function (c) {
    var b = c.base; var lines = []; var warn = [];
    var prize = c.val('prize'); var desc = c.val('description');
    if (!prize.trim()) return { off: 'Type a giveaway title to see the post here.' };
    var buttons = c.el('useButtons') ? c.on('useButtons') : true;
    var ends = Number(c.val('endsAtMs')) || (c.val('endsAt') ? Date.parse(c.val('endsAt')) : 0) || Date.now() + 7 * 86400e3;
    var sec = Math.floor(ends / 1000);
    if (desc) lines.push(desc, '');
    lines.push(buttons ? 'Click **🎉 Enter** to join!' : 'React with 🎉 to enter!', '**Hosted by:** ' + c.me,
      '**Winners:** ' + (Math.max(1, Number(c.val('winners')) || 1)) + (buttons ? ' • **Entries:** 0' : ''), 'Ends <t:' + sec + ':R> (<t:' + sec + ':f>)');
    var allowed = c.many('allowedRoles');
    if (allowed.length) lines.push('**Only for:** ' + allowed.map(function (r) { return '<@&' + r + '>'; }).join(' '));
    if (c.on('dailyEntries')) lines.push('🔁 Come back every day for an extra entry!');
    var text = lines.join('\n');
    if (text.length > 4000) warn.push('Longer than 4000 characters: the bot cuts the text off there.');
    var e = { color: b.house, title: ('🎉 ' + prize).slice(0, 256), description: text.slice(0, 4000) };
    if (isUrl(c.val('image'))) e.image = { url: c.val('image').trim() };
    else if (c.val('image').trim()) warn.push('The picture link must start with https://: the picture is left out.');
    var row = [];
    if (buttons) { row.push({ style: 1, label: 'Enter', emoji: { name: '🎉' } }); if (c.on('dailyEntries')) row.push({ style: 2, label: 'Daily entry', emoji: { name: '📅' } }); }
    if (/^https:\/\//.test(b.site || '')) row.push({ style: 5, label: 'Details' });
    var ping = c.val('pingRole');
    if (ends < Date.now()) warn.push('The end time is in the past.');
    if (c.val('startsAt') || Number(c.val('startsAtMs'))) warn.push('With a start time the giveaway is posted then, not now.');
    return { message: { content: ping === 'everyone' ? '@everyone' : ping ? '<@&' + ping + '>' : '', embed: e, components: row.length ? [{ components: row }] : [] }, warn: warn };
  };

  // Ticket panels: src/modules/tickets.js buildEmbed(), panelMessage() and the first message of a ticket; src/ticketpanels.js fillText()
  var TICKET_VARS = ['ticket.creator.mention', 'ticket.creator.username', 'ticket.creator.id', 'ticket.number', 'ticket.name', 'panel.name', 'server', 'staff', 'time', 'user', 'username', 'number', 'panel', 'reason'];
  /** src/ticketpanels.js fillText(): the placeholders of ticket texts, by their names there. */
  var ticketFill = function (text, v) {
    return fillDots(text, { 'ticket.creator.mention': v.userMention, 'ticket.creator.username': v.username, 'ticket.creator.id': v.userId, 'ticket.number': v.number, 'ticket.name': v.channelName, 'panel.name': v.panel,
      server: v.server, staff: v.staff, time: v.time, user: v.userMention, username: v.username, number: v.number, panel: v.panel, reason: v.reason });
  };
  function ticketEmbed(c, p, v, footerFallback, warn) {
    var f = function (t, max, what) { var s = ticketFill(t, v); if (s.length > max && what) warn.push(what + ' is longer than ' + max + ' characters: the bot cuts it off there.'); return s.slice(0, max); };
    var g = function (key) { return c.val(p + '[' + key + ']'); };
    var holder = c.scope.querySelector('[data-repeat="' + p + '[fields]"]');
    var fields = holder ? Array.prototype.map.call(holder.querySelectorAll(':scope > .rep-item'), function (it) {
      var q = function (k) { return it.querySelector('[data-key="[' + k + ']"]:not([type=hidden])'); };
      return { name: q('name') ? q('name').value : '', value: q('value') ? q('value').value : '', inline: Boolean(q('inline') && q('inline').checked) };
    }) : [];
    var empty = !(g('author') || g('title') || g('description') || g('image') || g('thumbnail') || g('footer') || fields.length);
    if (empty && !footerFallback) return null;
    var e = { color: colorOf(g('color'), '#5865f2') };
    if (g('author')) e.author = { name: f(g('author'), 256, 'The author'), icon: isUrl(g('authorIcon')) ? g('authorIcon') : '' };
    if (g('title')) e.title = f(g('title'), 256, 'The title');
    if (g('description')) e.description = f(g('description'), 4000, 'The description');
    if (g('thumbnail')) e.thumbnail = { url: isUrl(g('thumbnail')) ? g('thumbnail') : '' };
    if (g('image')) { if (isUrl(g('image'))) e.image = { url: g('image').trim() }; else warn.push('The picture link must start with https://.'); }
    var footer = g('footer') || footerFallback;
    if (footer) e.footer = { text: f(footer, 2048, 'The footer') };
    e.fields = fields.map(function (x) { return { name: f(x.name, 256, 'A field name'), value: f(x.value, 1024, 'A field text'), inline: x.inline }; });
    [g('author'), g('title'), g('description'), g('footer')].concat(fields.map(function (x) { return x.name + ' ' + x.value; })).forEach(function (t) { unknown(t, TICKET_VARS).forEach(function (w) { if (warn.indexOf(w) === -1) warn.push(w); }); });
    return e;
  }
  var buttonOf = function (c, p, fallbackStyle) {
    var color = c.radio(p + '[color]') || fallbackStyle;
    return { style: STYLE_N[color] || 2, label: c.val(p + '[label]').slice(0, 80), emoji: parseEmoji(c.val(p + '[emoji]')) };
  };
  KINDS.ticketpanel = function (c) {
    var b = c.base; var warn = [];
    var v = { userMention: '', username: '', userId: '', number: '', panel: c.val('name'), server: b.server || 'your server' };
    var e = ticketEmbed(c, 'embed', v, null, warn);
    var rows = [];
    if (c.radio('button[style]') === 'dropdown') rows.push({ components: [{ type: 'select', placeholder: (c.val('texts[placeholder]') || 'Choose what you need help with…').slice(0, 150) }] });
    else rows.push({ components: [buttonOf(c, 'button', 'primary')] });
    // Link buttons after the ticket button, role buttons in a row of their own; the team status note
    var links = [0, 1, 2].map(function (n) { var u = c.val('linkButtons[' + n + '][url]').trim(); var l = c.val('linkButtons[' + n + '][label]').slice(0, 80); var em = parseEmoji(c.val('linkButtons[' + n + '][emoji]'));
      if (u && !isUrl(u)) warn.push('Link button ' + (n + 1) + ': the link must start with https://.'); return isUrl(u) && (l || em) ? { style: 5, label: l, emoji: em } : null; }).filter(Boolean);
    if (links.length) { if (c.radio('button[style]') !== 'dropdown' && rows[0].components.length + links.length <= 5) rows[0].components = rows[0].components.concat(links); else rows.push({ components: links }); }
    var roleBtns = [0, 1, 2, 3, 4].map(function (n) { if (!c.val('roleButtons[' + n + '][role]')) return null; var x = buttonOf(c, 'roleButtons[' + n + ']', 'secondary'); if (!x.label && !x.emoji) x.label = 'Role'; return x; }).filter(Boolean);
    if (roleBtns.length) rows.push({ components: roleBtns });
    var status = c.radio('status');
    if (status === 'reduced' || status === 'urgent') warn.push('The team status note is shown under the panel: “' + (c.val(status === 'reduced' ? 'texts[statusReduced]' : 'texts[statusUrgent]') || (status === 'reduced' ? '🟡 Our team is busy right now: replies may take longer than usual.' : '🔴 We only handle urgent issues right now. Is yours urgent?')) + '”');
    var linked = c.many('linked').length;
    if (linked) warn.push(linked + ' linked panel' + (linked === 1 ? '' : 's') + ' add' + (linked === 1 ? 's its' : ' their') + ' own button' + (linked === 1 ? '' : 's') + ' to this message.');
    if (c.val('faq')) warn.push('The FAQ button is added next to it.');
    if (!c.val('button[label]').trim() && !parseEmoji(c.val('button[emoji]'))) warn.push('The button needs a text or an emoji: Discord refuses a button with neither.');
    if (/\{(user|username|ticket\.creator\.\w+|ticket\.number|number)\}/.test(c.val('content') + ' ' + JSON.stringify(e || {}))) warn.push('The panel message is for everyone: placeholders about one member or ticket stay empty here.');
    return { message: { content: ticketFill(c.val('content'), v), embed: e, components: rows }, warn: warn.concat(['Press “Save and send” (or post it again) to update the message in Discord.']) };
  };
  KINDS.ticketwelcome = function (c) {
    var b = c.base; var warn = [];
    var v = { userMention: c.me, username: b.user || 'you', userId: c.uid, number: '0042', channelName: 'ticket-0042', panel: c.val('name'), server: b.server || 'your server' };
    var mentions = [];
    if (c.on('welcome[pingCreator]')) mentions.push(c.me);
    var roles = (c.on('welcome[pingSupport]') ? c.many('supportRoles') : []).concat(c.many('welcome[pingRoles]')).filter(function (r, n, a) { return a.indexOf(r) === n; });
    roles.forEach(function (r) { mentions.push('<@&' + r + '>'); });
    var e = ticketEmbed(c, 'welcome[embed]', v, c.val('footer'), warn);
    var row = [];
    var add = function (p, style) { var toggle = c.scope.querySelector('input[type=checkbox][name="' + p + '[enabled]"]'); if (toggle && !toggle.checked) return; var x = buttonOf(c, p, style); if (x.label || x.emoji) row.push(x); };
    add('closeButton', 'danger'); add('claimButton', 'success'); add('requestCloseButton', 'secondary');
    var content = [mentions.join(' '), ticketFill(c.val('welcome[content]'), v)].filter(Boolean).join('\n');
    unknown(c.val('welcome[content]'), TICKET_VARS).forEach(function (w) { warn.push(w); });
    return { message: { content: content, embeds: e ? [e] : [], components: row.length ? [{ components: row }] : [] }, warn: warn.concat(['Answers to the panel’s questions, opening hours and the auto-close note are added under this when they apply.']) };
  };

  // ---------- the starboard post, custom command replies, the autoresponder, sticky messages ----------
  // A sample channel for "#channel" in a preview: the first text channel the page's lists know, else "general".
  var sampleChannel = function () {
    for (var id in names.channel) if (Object.prototype.hasOwnProperty.call(names.channel, id)) return id;
    names.channel['100000000000000001'] = 'general';
    return '100000000000000001';
  };
  // Several emoji in one box ("👍 <:pog:123…>"), as src/modules/customcommands.js reactionsOf(): at most 10
  var emojiList = function (text) {
    var raw = String(text || '').trim(); if (!raw) return [];
    var custom = raw.match(/<a?:\w+:\d+>/g) || [];
    var rest = raw.replace(/<a?:\w+:\d+>/g, ' ');
    var seg = typeof Intl.Segmenter === 'function' ? Array.prototype.map.call(Array.from(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(rest)), function (x) { return x.segment; }) : Array.from(rest);
    var uni = seg.filter(function (g) { return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(g); });
    return custom.concat(uni).map(parseEmoji).filter(Boolean).slice(0, 10);
  };
  /** The row of a rows field the person works in (the one last clicked or typed in), else the first with text in `key`. */
  var rowFor = function (c, field, key) {
    var rows = Array.prototype.slice.call(c.scope.querySelectorAll('.field[data-key="' + field + '"] .row-box'));
    var withText = rows.filter(function (r) { var t = r.querySelector('[name="' + field + '__' + key + '"]'); return t && t.value.trim(); });
    var row = c.rows && c.rows[field] && rows.indexOf(c.rows[field]) !== -1 ? c.rows[field] : withText[0];
    return { row: row || null, n: row ? rows.indexOf(row) + 1 : 0, get: function (k) { var el = row && row.querySelector('[name="' + field + '__' + k + '"]'); return el ? String(el.value || '') : ''; } };
  };
  var tracker = function (field) {
    return function (c, target) {
      var r = target.closest && target.closest('.field[data-key="' + field + '"] .row-box');
      c.rows = c.rows || {};
      if (r && r !== c.rows[field]) { c.rows[field] = r; c.variant = 0; return true; }
      return false;
    };
  };

  // Starboard: src/modules/starboard.js postOf() (the header "⭐ **3** | #channel", then the embed or the quoted text)
  KINDS.starboard = function (c) {
    var b = c.base; var warn = [];
    var emoji = c.val('emoji').trim() || '⭐';
    var count = Math.max(1, Math.min(100, Number(c.val('threshold')) || 3));
    var ch = sampleChannel();
    var header = emoji + ' **' + count + '** | <#' + ch + '>';
    var text = 'This message got ' + count + ' ' + emoji + ' reactions, so it is highlighted on the starboard.';
    var url = 'https://discord.com/channels/0/' + ch + '/1';
    var name = b.user || 'you';
    var msg;
    if ((c.val('style') || 'embed') === 'text') {
      msg = { content: header + '\n**' + name + ':**\n> ' + text + '\n' + url, embed: null };
    } else {
      msg = { content: header, embeds: [{ color: colorOf(c.val('embedColor'), '#ffac33'), author: { name: name, icon: b.userAvatar || null }, description: text, fields: [{ name: 'Original', value: '[Jump to message](' + url + ')' }], timestamp: Date.now() }] };
    }
    if (c.on('reactToPost')) msg.reactions = [{ emoji: parseEmoji(emoji) || { name: emoji }, count: 1 }];
    if (!c.val('channel')) warn.push('No starboard channel is picked: nothing is posted until you pick one.');
    if (c.val('emoji').trim() && !parseEmoji(c.val('emoji'))) warn.push('“' + c.val('emoji').trim() + '” is not an emoji the bot can count: pick one with the smiley button.');
    return { message: msg, warn: warn, note: 'Sample: a message of yours with ' + count + ' stars. A picture in the starred message shows under its text.' };
  };

  // Custom Commands: src/modules/customcommands.js render() and payload() (a command), autoPayload() (the autoresponder)
  var CC_VARS = ['user', 'username', 'nickname', 'server', 'channel', 'memberCount', 'args', 'date', 'time'];
  /** render(): {random:a|b|c} picks one (the preview shows the first and says so), then the placeholders. */
  var ccRender = function (c, text, args, notes) {
    var b = c.base; var ch = sampleChannel(); var now = Math.floor(Date.now() / 1000);
    var t = String(text || '(empty)').replace(/\{random:([^}]+)\}/gi, function (m, opts) {
      var list = opts.split('|').map(function (o) { return o.trim(); }).filter(Boolean);
      if (list.length > 1) notes.push('{random:…} shows its first option here: the bot picks one of ' + list.length + ' at random.');
      return list.length ? list[0] : '';
    });
    return fill(t, { user: c.me, username: b.user || 'you', nickname: b.user || 'you', server: b.server || 'your server', memberCount: b.members || 1, channel: '<#' + ch + '>', args: args, date: '<t:' + now + ':D>', time: '<t:' + now + ':t>' });
  };
  /** The name and picture of a row set to "A custom webhook" (as src/customhook.js cleans them). */
  var hookLook = function (m, r) {
    var n = String(r.get('hookName') || '').replace(/@|#|:|```/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (n) m.asName = n;
    var a = String(r.get('hookAvatar') || '').trim();
    if (/^https:\/\/[^\s]+$/i.test(a)) m.asAvatar = a;
  };
  KINDS.ccommand = function (c) {
    var b = c.base; var warn = []; var notes = [];
    var r = rowFor(c, 'commands', 'response');
    if (!r.row || !r.get('name').trim()) return { off: 'Type a command’s name and reply in one of the rows to see it here.' };
    var prefix = c.val('prefix') || '!';
    var name = r.get('name').trim().toLowerCase();
    var reply = r.get('response');
    var said = ccRender(c, reply, 'what they typed after it', notes);
    if (!reply.trim()) warn.push('The reply is empty: the bot sends “(empty)”.');
    unknown(reply.replace(/\{random:[^}]*\}/gi, ''), CC_VARS).forEach(function (w) { warn.push(w); });
    if (/\{args\}/.test(reply)) notes.push('{args} is what the member typed after the command (here: “what they typed after it”).');
    var msg = r.get('style') === 'embed' ? { content: '', embeds: [{ color: b.house, description: said.slice(0, 4000) }] } : { content: said.slice(0, 2000), embed: null };
    if (r.get('style') !== 'embed' && said.length > 2000) warn.push('The reply is ' + said.length + ' characters with its placeholders filled in: the bot cuts it at 2000.');
    msg.before = { name: b.user || 'you', avatar: b.userAvatar || null, content: prefix + name + (/\{args\}/.test(reply) ? ' what they typed after it' : '') };
    msg.reply = { name: b.user || 'you', text: prefix + name };
    if (r.get('role')) warn.push('Only members with the role picked in this row can use it.');
    if (r.get('channel')) warn.push('It only works in the channel picked in this row.');
    if (r.get('sendAs') === 'webhook') { // a custom webhook's name and picture; it posts as a normal message
      hookLook(msg, r);
      notes.push('Posted as a custom webhook (a normal message, not a reply; /tag gets a private “Sent.”). Without Manage Webhooks in the channel the bot answers itself.');
      delete msg.reply;
    }
    return { message: msg, warn: warn, note: notes.concat(['Members type ' + prefix + name + ' or use /tag ' + name + '.']).join(' '), title: 'Row ' + r.n };
  };
  KINDS.ccommand.track = tracker('commands');
  /** A line that the rule answers: its first keyword (* as …), as "is exactly", "starts with" or "contains" would see it. */
  var sampleLine = function (trigger, match) {
    var t = String(trigger || '').split('|').map(function (x) { return x.trim(); }).filter(Boolean)[0] || '';
    t = t.replace(/\*/g, '…');
    if (match === 'is exactly') return t;
    if (match === 'starts with') return t + ' everyone';
    return 'well ' + t + ' to you';
  };
  KINDS.ccauto = function (c) {
    var b = c.base; var warn = []; var notes = [];
    var r = rowFor(c, 'autoresponses', 'trigger');
    if (!r.row || !r.get('trigger').trim()) return { off: 'Type a keyword and a reply (or a reaction) in one of the rules to see it here.' };
    var reacts = emojiList(r.get('reaction')).map(function (e) { return { emoji: e, count: 1 }; });
    var before = { name: b.user || 'you', avatar: b.userAvatar || null, content: sampleLine(r.get('trigger'), r.get('match')), reactions: reacts };
    var parts = r.get('response').split(/^\s*---\s*$/m).map(function (x) { return x.trim(); }).filter(Boolean);
    if (r.get('reaction').trim() && !reacts.length) warn.push('“' + r.get('reaction').trim() + '” holds no emoji the bot can react with.');
    if (!parts.length && !reacts.length) return { off: 'This rule has no reply and no reaction yet: it does nothing.' };
    var asHook = r.get('replyAs') === 'webhook';
    var asReply = r.get('replyAs') !== 'message' && !asHook;
    if (asHook) notes.push('Posted as a custom webhook (a normal message, not a reply). Without Manage Webhooks in the channel the bot answers itself.');
    var messages = parts.map(function (t, i) {
      var said = ccRender(c, t, '', notes);
      var m = { content: said.slice(0, 2000), embed: null, before: before };
      if (asReply) m.reply = { name: b.user || 'you', text: before.content };
      if (asHook) hookLook(m, r);
      return { label: parts.length > 1 ? 'Reply ' + (i + 1) : '', message: m };
    });
    if (!messages.length) return { messages: [{ label: '', message: { before: before, botless: true } }], warn: warn, note: 'This rule only reacts: no reply is sent.' };
    if (parts.length > 1) notes.push('The bot picks one of the ' + parts.length + ' replies at random.');
    unknown(r.get('response').replace(/\{random:[^}]*\}/gi, ''), CC_VARS).forEach(function (w) { warn.push(w); });
    return { messages: messages, warn: warn, note: notes.filter(function (x, n, a) { return a.indexOf(x) === n; }).join(' ') || null, title: 'Rule ' + r.n };
  };
  KINDS.ccauto.track = tracker('autoresponses');

  // Sticky messages: src/modules/sticky.js payload() (📌 before the text, or an embed with the author "📌 Pinned message")
  KINDS.sticky = function (c) {
    var b = c.base; var warn = [];
    var r = rowFor(c, 'messages', 'message');
    if (!r.row || !r.get('message').trim()) return { off: 'Type a message in one of the rows to see it here.' };
    var t = r.get('message');
    var msg = r.get('style') === 'text' ? { content: '📌 ' + t, embed: null } : { content: '', embeds: [{ color: b.house, author: { name: '📌 Pinned message' }, description: t }] };
    if (!r.get('channel')) warn.push('No channel is picked for this row: it is not saved without one.');
    var wait = Math.max(3, Math.min(3600, Number(r.get('delaySeconds')) || 6)); var after = Math.max(1, Math.min(100, Number(r.get('afterMessages')) || 1));
    return { message: msg, warn: warn, note: 'Reposted at the bottom ' + wait + ' seconds after ' + (after === 1 ? 'a new message' : after + ' new messages') + '.', title: 'Row ' + r.n };
  };
  KINDS.sticky.track = tracker('messages');

  boxes.forEach(setup);
  window.__preview = { names: names, redraw: function () { boxes.forEach(function (b) { if (b.__pvDraw) b.__pvDraw(); }); }, kinds: Object.keys(KINDS), limits: LIMIT,
    last: function (kind) { var b = boxes.filter(function (x) { return x.getAttribute('data-preview') === kind; })[0]; return b && b.__pvLast ? b.__pvLast : null; } };
})();
