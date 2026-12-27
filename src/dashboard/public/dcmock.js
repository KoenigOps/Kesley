/**
 * The Discord-style drawing of a bot message, as HTML (the Create event preview, src/dashboard/eventmock.js).
 * The drawing itself moved here, so the website's own script can use it too: the live previews of settings pages
 * (public/preview.js) are drawn in the browser, with the same code that draws the event preview on the server. One
 * file, loaded with require() on the server and as window.DCMock in the page.
 *
 * Everything that came from a form is escaped first; only Discord's own bits are turned into HTML afterwards: mentions
 * (@name, #channel, @role), timestamps (<t:…:F>), custom emoji, and a small part of Discord's markdown (bold, italics,
 * underline, strike, inline code, masked links). Who a mention is and how a time reads comes from the caller (`h`):
 *   h.user(id), h.role(id), h.channel(id) → the name to show;  h.ts(ms, style) → the time as text;
 *   h.everyone: true → "@everyone" and "@here" are drawn as mentions too;  h.small: true → "-# small print" lines;
 *   h.nolinks: true → a masked link is drawn as link-coloured text, not a link (the settings previews are pictures).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DCMock = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var esc = function (s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); };
  var hex = function (n) { return '#' + Number(n || 0).toString(16).padStart(6, '0'); };

  /** Discord's text (escaped here) with mentions, timestamps, emoji and the simple markdown as HTML. */
  function discordHtml(text, h, opts) {
    if (!text) return '';
    h = h || {};
    var inline = Boolean(opts && opts.inline);
    var codes = [];
    var s = esc(text).replace(/`([^`\n]+)`/g, function (m, c) { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
    s = s
      .replace(/&lt;t:(\d{1,12}):([tTdDfFR])&gt;/g, function (m, sec, style) {
        var ms = Number(sec) * 1000;
        return '<time class="dc-ts" data-dts="' + ms + '" data-dstyle="' + style + '">' + esc(h.ts ? h.ts(ms, style) : '') + '</time>';
      })
      .replace(/&lt;@!?(\d{15,25})&gt;/g, function (m, id) { return '<span class="dc-mention">@' + esc(h.user ? h.user(id) : 'member') + '</span>'; })
      .replace(/&lt;@&amp;(\d{15,25})&gt;/g, function (m, id) { return '<span class="dc-mention">@' + esc(h.role ? h.role(id) : 'role') + '</span>'; })
      .replace(/&lt;#(\d{15,25})&gt;/g, function (m, id) { return '<span class="dc-mention">#' + esc((h.channel ? h.channel(id) : '') || 'unknown') + '</span>'; })
      .replace(/&lt;(a?):(\w{2,32}):(\d{15,25})&gt;/g, function (m, a, name, id) { return '<img class="dc-emoji" src="https://cdn.discordapp.com/emojis/' + id + '.' + (a ? 'gif' : 'png') + '" alt=":' + esc(name) + ':">'; })
      .replace(/\[([^\]\n]{1,200})\]\((https:\/\/[^\s)]{1,500})\)/g, function (m, t, url) { return h.nolinks ? '<span class="dc-a">' + t + '</span>' : '<a href="' + url + '" rel="noopener" target="_blank">' + t + '</a>'; }) // h.nolinks (a preview is a picture: role="img")
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/__([^_\n]+)__/g, '<u>$1</u>')
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<i>$2</i>')
      .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<i>$2</i>')
      .replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
      .replace(/​/g, '');
    if (h.everyone) s = s.replace(/(^|[^\w@])@(everyone|here)\b/g, '$1<span class="dc-mention">@$2</span>');
    if (h.small && !inline) s = s.replace(/(^|\n)-# ([^\n]+)/g, '$1<small class="dc-small">$2</small>');
    // Discord's headings at the start of a line (the honeypot's warning, an application's question)
    if (h.small && !inline) s = s.replace(/(^|\n)(#{1,3}) ([^\n]+)/g, function (m, pre, hashes, t) { return pre + '<b class="dc-h dc-h' + hashes.length + '">' + t + '</b>'; });
    if (!inline) s = s.replace(/\n/g, '<br>');
    return s.replace(/\u0000(\d+)\u0000/g, function (m, n) { return '<code>' + codes[Number(n)] + '</code>'; });
  }

  /** A button's emoji: a plain emoji as text, a server emoji as its picture. */
  function emojiHtml(e) {
    if (!e) return '';
    if (e.id) return '<img class="dc-emoji" src="https://cdn.discordapp.com/emojis/' + esc(e.id) + '.' + (e.animated ? 'gif' : 'png') + '" alt=":' + esc(e.name || 'emoji') + ':">';
    return '<span class="dc-btn-emoji" aria-hidden="true">' + esc(e.name || '') + '</span>';
  }
  var STYLE = { 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger', 5: 'link' };

  /** One embed: colour bar, author, title, description, fields with Discord's inline layout, picture, footer. */
  function embedHtml(embed, o) {
    var h = o.h; var out = [];
    out.push('<div class="dc-embed' + (embed.thumbnail ? ' dc-has-thumb' : '') + '" style="--dc-bar:' + (typeof embed.color === 'string' ? esc(embed.color) : hex(embed.color)) + '">');
    if (embed.thumbnail) out.push(embed.thumbnail.url ? '<img class="dc-thumb" src="' + esc(embed.thumbnail.url) + '" alt="">' : '<span class="dc-thumb dc-thumb-empty" aria-hidden="true"></span>');
    if (embed.author && embed.author.name) out.push('<div class="dc-author">' + (embed.author.icon ? '<img class="dc-author-ic" src="' + esc(embed.author.icon) + '" alt="">' : '') + esc(embed.author.name) + '</div>');
    if (embed.title) out.push('<div class="dc-title">' + discordHtml(embed.title, h, { inline: true }) + '</div>');
    if (embed.description) out.push('<div class="dc-desc">' + discordHtml(embed.description, h) + '</div>');
    if (embed.fields && embed.fields.length) {
      out.push('<div class="dc-fields">');
      embed.fields.forEach(function (f) {
        out.push('<div class="dc-field' + (f.inline ? ' dc-inline' : '') + '"><div class="dc-fname">' + discordHtml(f.name, h, { inline: true }) + '</div><div class="dc-fvalue">' + discordHtml(f.value, h) + '</div></div>');
      });
      out.push('</div>');
    }
    // The generated cover of a themed event: the theme's gradient with the title on its measured plate
    if (o.genCover) {
      out.push('<div class="dc-image dc-gencover" style="background: ' + o.genCover.gradient + '" data-mock-gencover><span class="dc-gencover-plate" style="background: ' + o.genCover.plate + '; color: ' + o.genCover.ink + '">' + esc(o.genCover.title) + '</span></div>');
    } else if (embed.image && embed.image.url) {
      if (o.plainImage) out.push('<div class="dc-image"><img src="' + esc(embed.image.url) + '" alt="Picture" loading="lazy"></div>');
      else out.push('<div class="dc-image"><img data-mock-cover src="' + esc(o.coverSrc || '') + '" alt="Cover picture"' + (o.coverSrc ? '' : ' hidden') + '><span class="dc-image-empty" data-mock-cover-empty' + (o.coverSrc ? ' hidden' : '') + '>The cover picture goes here</span></div>');
    } else if (embed.image && embed.image.note) {
      out.push('<div class="dc-image"><span class="dc-image-empty">' + esc(embed.image.note) + '</span></div>');
    }
    // An embed's timestamp shows after the footer ("Expires • Today at 21:14"), as Discord does (the home page's demos)
    if (embed.footer && embed.footer.text) out.push('<div class="dc-footer">' + esc(embed.footer.text) + (embed.footer.ts && h.ts ? ' • <time class="dc-at" data-dts="' + Number(embed.footer.ts) + '" data-dstyle="day">' + esc(h.ts(Number(embed.footer.ts), 'day')) + '</time>' : '') + '</div>');
    else if (embed.timestamp && h && h.ts) out.push('<div class="dc-footer"><time class="dc-at" data-dts="' + Number(embed.timestamp) + '" data-dstyle="day">' + esc(h.ts(Number(embed.timestamp), 'day')) + '</time></div>'); // a timestamp without a footer (the starboard post)
    out.push('</div>');
    return out.join('');
  }

  /**
   * Reactions under a message ([{ emoji: { name } | { id, name, animated }, count }]): the starboard post's star, an
   * autoresponder's reactions on the member's message.
   */
  function reactsHtml(list) {
    if (!list || !list.length) return '';
    return '<div class="dc-reacts">' + list.map(function (r) {
      var e = r.emoji || {};
      var pic = e.id ? '<img class="dc-emoji" src="https://cdn.discordapp.com/emojis/' + esc(e.id) + '.' + (e.animated ? 'gif' : 'png') + '" alt=":' + esc(e.name || 'emoji') + ':">' : '<span aria-hidden="true">' + esc(e.name || '') + '</span>';
      return '<span class="dc-react">' + pic + '<span>' + Number(r.count || 1) + '</span></span>';
    }).join('') + '</div>';
  }
  /** A member's message above the bot's reply (the custom command typed, the line the autoresponder answers). */
  function beforeHtml(b, h) {
    var av = b.avatar ? '<img class="dc-avatar" src="' + esc(b.avatar) + '" alt="">' : '<span class="dc-avatar dc-ini" aria-hidden="true">' + esc(String(b.name || '?').charAt(0).toUpperCase()) + '</span>';
    return '<div class="dc-before"><div class="dc-head">' + av + '<b class="dc-name">' + esc(b.name || 'member') + '</b><span class="dc-when">Today</span></div>'
      + (b.content ? '<div class="dc-content">' + discordHtml(b.content, h) + '</div>' : '') + reactsHtml(b.reactions) + '</div>';
  }

  /**
   * The whole mock: the bot's name, the text above the embed, the embed(s) and the rows of buttons (or a drop-down).
   * msg.before (a member's message above it: { name, avatar, content, reactions }), msg.reply (the bot's message is a
   * reply: { name, text }: Discord's small line above its name), msg.reactions (under the message) and msg.botless
   * (only the member's message: nothing of the bot). msg: { content, embed, embeds, components, attachment }; o: { h,
   * botName, botAvatar, coverSrc, genCover, label, plainImage }. coverSrc: the picture to show for
   * "attachment://cover.*" (without one, a box says where it goes).
   */
  function mockHtml(msg, o) {
    o = o || {};
    var embeds = msg.embeds || (msg.embed === null ? [] : [msg.embed || {}]);
    var out = [];
    out.push('<div class="dc-msg" role="img" aria-label="' + esc(o.label || 'Preview of the event post in Discord') + '">');
    if (msg.before) out.push(beforeHtml(msg.before, o.h));
    if (msg.botless) { out.push('</div>'); return out.join(''); } // only the member's message (an autoresponder rule that only reacts)
    if (msg.reply) out.push('<div class="dc-reply"><span aria-hidden="true">↪</span> <b>@' + esc(msg.reply.name || 'member') + '</b> <span>' + esc(String(msg.reply.text || '').slice(0, 80)) + '</span></div>');
    out.push('<div class="dc-head">' + (o.botAvatar ? '<img class="dc-avatar" src="' + esc(o.botAvatar) + '" alt="">' : '<span class="dc-avatar" aria-hidden="true"></span>') + '<b class="dc-name">' + esc(o.botName || 'Kesley') + '</b><span class="dc-app">APP</span><span class="dc-when">Today</span></div>');
    if (msg.content) out.push('<div class="dc-content">' + discordHtml(msg.content, o.h) + '</div>');
    embeds.forEach(function (e) { out.push(embedHtml(e, o)); });
    if (msg.attachment) out.push('<div class="dc-image dc-attach"><span class="dc-image-empty">' + esc(msg.attachment) + '</span></div>');
    (msg.components || []).forEach(function (row) {
      out.push('<div class="dc-row">');
      (row.components || []).forEach(function (b) {
        if (b.type === 'select') { out.push('<span class="dc-select"><span>' + esc(b.placeholder || 'Make a selection') + '</span><span aria-hidden="true">▾</span></span>'); return; }
        var style = STYLE[b.style] || 'secondary';
        out.push('<span class="dc-btn dc-' + style + (b.disabled ? ' dc-disabled' : '') + '">' + emojiHtml(b.emoji) + (b.label ? '<span>' + esc(b.label) + '</span>' : '') + (style === 'link' ? '<span class="dc-ext" aria-hidden="true">↗</span>' : '') + '</span>');
      });
      out.push('</div>');
    });
    out.push(reactsHtml(msg.reactions));
    out.push('</div>');
    return out.join('');
  }

  /**
   * One message of a channel, from the bot or a member, as a list item. m: { a: who (a key of o.people, or 'bot'),
   * used: { by, cmd } ("Max used /lfg" above it), eph: only the clicker sees it, at: the time (ms), msg: { content,
   * embeds, components }, pics: [{ src, w, h, alt }], gone: a note in place of a removed message }. o: { h, people: {
   * key: { name, ini, hue } }, botName, botAvatar, live: the ids of the buttons that work now (drawn as real buttons
   * with data-hd-act; the others as Discord draws them, not clickable) }.
   */
  function avatarHtml(who, o, cls) {
    if (who === 'bot') return o.botAvatar ? '<img class="' + cls + '" src="' + esc(o.botAvatar) + '" alt="">' : '<span class="' + cls + '" aria-hidden="true"></span>';
    var p = (o.people || {})[who] || {};
    return '<span class="' + cls + ' dc-ini" style="background:hsl(' + Number(p.hue || 0) + ' 45% 42%)" aria-hidden="true">' + esc(p.ini || '?') + '</span>';
  }
  var nameOf = function (who, o) { return who === 'bot' ? (o.botName || 'Kesley') : (((o.people || {})[who] || {}).name || 'member'); };
  function buttonHtml(b, o) {
    if (b.type === 'select') return '<span class="dc-select"><span>' + esc(b.placeholder || 'Make a selection') + '</span><span aria-hidden="true">▾</span></span>';
    var style = STYLE[b.style] || 'secondary';
    var inner = emojiHtml(b.emoji) + (b.label ? '<span>' + esc(b.label) + '</span>' : '') + (style === 'link' ? '<span class="dc-ext" aria-hidden="true">↗</span>' : '');
    var cls = 'dc-btn dc-' + style + (b.disabled ? ' dc-disabled' : '');
    if (b.act && o.live && o.live.indexOf(b.act) >= 0 && !b.disabled) {
      var name = b.label || (b.emoji && b.emoji.name) || 'Button';
      return '<button type="button" class="' + cls + ' dc-live" data-hd-act="' + esc(b.act) + '"' + (b.label ? '' : ' aria-label="' + esc((o.names && o.names[b.act]) || name) + '"') + '>' + inner + '</button>';
    }
    return '<span class="' + cls + '">' + inner + '</span>';
  }
  function msgHtml(m, o) {
    o = o || {};
    var out = [];
    if (m.gone) return '<li class="dc-line dc-gone"><span class="dc-gone-ic" aria-hidden="true">🗑️</span>' + esc(m.gone) + '</li>';
    out.push('<li class="dc-line' + (m.eph ? ' dc-eph' : '') + '">');
    if (m.used) out.push('<div class="dc-used">' + avatarHtml(m.used.by, o, 'dc-used-av') + '<b>' + esc(nameOf(m.used.by, o)) + '</b> used <span class="dc-cmd">' + esc(m.used.cmd) + '</span></div>');
    out.push('<div class="dc-row-main">' + avatarHtml(m.a, o, 'dc-avatar') + '<div class="dc-body">');
    out.push('<div class="dc-head"><b class="dc-name">' + esc(nameOf(m.a, o)) + '</b>' + (m.a === 'bot' || m.app ? '<span class="dc-app">APP</span>' : '') + (m.at && o.h && o.h.ts ? '<span class="dc-when"><time class="dc-at" data-dts="' + Number(m.at) + '" data-dstyle="day">' + esc(o.h.ts(Number(m.at), 'day')) + '</time></span>' : '') + '</div>');
    var msg = m.msg || {};
    if (msg.content) out.push('<div class="dc-content">' + discordHtml(msg.content, o.h) + '</div>');
    (msg.embeds || []).forEach(function (e) { out.push(embedHtml(e, { h: o.h, plainImage: true })); });
    (m.pics || []).forEach(function (p) { out.push('<div class="dc-pic"><img src="' + esc(p.src) + '" width="' + Number(p.w) + '" height="' + Number(p.h) + '" alt="' + esc(p.alt || '') + '" decoding="async"></div>'); });
    (msg.components || []).forEach(function (row) {
      out.push('<div class="dc-row">');
      (row.components || []).forEach(function (b) { out.push(buttonHtml(b, o)); });
      out.push('</div>');
    });
    if (m.eph) out.push('<div class="dc-eph-note"><span aria-hidden="true">👁️</span> Only you can see this</div>');
    out.push('</div></div></li>');
    return out.join('');
  }

  return { esc: esc, hex: hex, discordHtml: discordHtml, emojiHtml: emojiHtml, embedHtml: embedHtml, mockHtml: mockHtml, msgHtml: msgHtml, reactsHtml: reactsHtml };
});
