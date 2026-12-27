// Filter boxes for role/channel pickers
document.querySelectorAll('.picker').forEach((picker) => {
  const input = picker.querySelector('.picker-filter');
  input.addEventListener('input', () => {
    const q = input.value.toLowerCase();
    picker.querySelectorAll('.picker-item').forEach((item) => {
      item.style.display = item.textContent.toLowerCase().includes(q) ? '' : 'none';
    });
  });
});

// Highlight the module card you jumped to
function highlight() {
  document.querySelectorAll('.card.active').forEach((c) => c.classList.remove('active'));
  const target = location.hash && document.querySelector(location.hash);
  if (target) target.classList.add('active');
}
window.addEventListener('hashchange', highlight);
highlight();

// Fade the flash message out
const flash = document.querySelector('.flash.flash-success'); // errors stay visible
if (flash) setTimeout(() => flash.classList.add('hide'), 3500);

// "+ English list" buttons: add ready-made words to a list box (skipping words already there)
document.querySelectorAll('[data-add-words]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const box = document.getElementById(btn.dataset.addWords);
    if (!box) return;
    const have = box.value.split(/\r?\n/).map((w) => w.trim()).filter(Boolean);
    const lower = new Set(have.map((w) => w.toLowerCase()));
    const add = btn.dataset.words.split('\n').filter((w) => !lower.has(w.toLowerCase()));
    box.value = have.concat(add).join('\n');
    btn.textContent = `✓ ${add.length} word${add.length === 1 ? '' : 's'} added`;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
});

// Action Log: colour the events that are on, and "all to main channel / all off" buttons
document.querySelectorAll('.ev-select').forEach((sel) => {
  sel.addEventListener('change', () => sel.closest('.ev-item').classList.toggle('on', sel.value !== ''));
});
document.querySelectorAll('[data-ev-all]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.ev-select').forEach((sel) => {
      sel.value = btn.dataset.evAll;
      sel.dispatchEvent(new Event('change'));
    });
  });
});

// Auto delete: show the words box when "Contains a word…" is ticked
document.querySelectorAll('[data-words-toggle]').forEach((box) => {
  const words = document.querySelector('.ad-words');
  const sync = () => { if (words) words.hidden = !box.checked; };
  box.addEventListener('change', sync);
  sync();
});

// Colour presets: click a dot to pick that colour
document.querySelectorAll('[data-color-for]').forEach((dot) => {
  dot.addEventListener('click', () => {
    const input = document.getElementById(dot.dataset.colorFor);
    if (input) input.value = dot.dataset.color.toLowerCase();
  });
});

// Tabs on pages without their own tab script (panel editor)
document.querySelectorAll('button.tab[data-tab]').forEach((btn) => {
  if (btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', () => {
    const t = btn.dataset.tab;
    document.querySelectorAll('button.tab[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.dataset.tab !== t; });
    document.querySelectorAll('.tab-input').forEach((i) => { i.value = t; });
    const u = new URL(location.href);
    u.searchParams.set('tab', t);
    history.replaceState(null, '', u);
  });
});

// Repeaters: lists you can add to, remove from and reorder (embed fields, form questions, FAQ entries)
function repSync(box) {
  const items = [...box.querySelectorAll(':scope > .rep-item')];
  const max = Number(box.dataset.max || 99);
  box.querySelectorAll('.rep-count').forEach((c) => { c.textContent = items.length; });
  const add = box.querySelector(':scope > .rep-add');
  if (add) add.disabled = items.length >= max;
}
document.querySelectorAll('[data-repeat]').forEach((box) => {
  repSync(box);
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.closest('[data-repeat]') !== box) return;
    if (btn.classList.contains('rep-add')) {
      const item = box.querySelector(':scope > template').content.firstElementChild.cloneNode(true);
      box.insertBefore(item, btn);
      const first = item.querySelector('input[type=text], textarea');
      if (first) first.focus();
    } else if (btn.classList.contains('rep-remove')) {
      e.preventDefault();
      btn.closest('.rep-item').remove();
    } else if (btn.classList.contains('rep-up')) {
      e.preventDefault();
      const item = btn.closest('.rep-item');
      const prev = item.previousElementSibling;
      if (prev && prev.classList.contains('rep-item')) box.insertBefore(item, prev);
    } else return;
    repSync(box);
  });
});
document.querySelectorAll('form.rep-form').forEach((form) => {
  form.addEventListener('submit', () => {
    form.querySelectorAll('[data-repeat]').forEach((box) => {
      box.querySelectorAll(':scope > .rep-item').forEach((item, n) => {
        item.querySelectorAll('[data-key]').forEach((el) => {
          if (el.closest('[data-repeat]') === box) el.name = `${box.dataset.repeat}[${n}]${el.dataset.key}`;
        });
      });
    });
  });
});
// A question's type shows its own fields (dropdown choices, number range) and names itself in the summary
document.addEventListener('change', (e) => {
  if (!e.target.matches('[data-q-type]')) return;
  const item = e.target.closest('.q-item');
  if (!item) return;
  item.dataset.qtype = e.target.value;
  const kind = item.querySelector('.q-kind');
  if (kind) kind.textContent = e.target.selectedOptions[0]?.textContent || '';
});
// Question titles follow the label you type
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-q-label]')) {
    const sum = e.target.closest('.q-item')?.querySelector('.q-sum');
    if (sum) sum.textContent = e.target.value || 'New question';
  }
});

// Button editors: live preview
document.querySelectorAll('[data-btn-ed]').forEach((ed) => {
  const prev = ed.querySelector('[data-prev]');
  const sync = () => {
    ed.querySelector('[data-prev-e]').textContent = ed.querySelector('[data-prev-emoji]').value;
    ed.querySelector('[data-prev-l]').textContent = ed.querySelector('[data-prev-label]').value || 'Button';
    const c = ed.querySelector('[data-prev-color]:checked');
    prev.className = `dc-btn dc-${c ? c.value : 'secondary'}`;
  };
  ed.addEventListener('input', sync);
  ed.addEventListener('change', sync);
});

// Embed editor: the colour bar follows the colour picker
document.querySelectorAll('[data-ee-color]').forEach((input) => {
  input.addEventListener('input', () => input.closest('.ee').style.setProperty('--ee-color', input.value));
});

// Show something only when a switch is on: data-show-if="name"
document.querySelectorAll('[data-show-if]').forEach((el) => {
  const box = document.querySelector(`input[type=checkbox][name="${el.dataset.showIf}"]`);
  if (!box) return;
  const sync = () => { el.hidden = !box.checked; };
  box.addEventListener('change', sync);
  sync();
});

// Times in your own time zone
document.querySelectorAll('time[data-ts]').forEach((t) => {
  const ts = Number(t.dataset.ts);
  if (!ts) return;
  const d = new Date(ts);
  t.dateTime = d.toISOString();
  // data-style="time" (only the clock time, for an end time) and "long" (with the weekday, for an event page)
  const style = t.dataset.style;
  // "list" (a cell of a list: short, the year only when it is not this year)
  t.textContent = style === 'time' ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : style === 'list' ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(undefined, { ...(style === 'long' ? { weekday: 'short' } : {}), month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
});
// With the script running, times are the visitor's own; say which zone that is
document.querySelectorAll('[data-ev-zone]').forEach((el) => {
  try { el.textContent = `Times are in your time zone (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`; } catch { /* keep the server's text */ }
});
// The calendar is drawn in one time zone; ask for the visitor's own once (the address keeps it after that)
document.querySelectorAll('[data-cal-tz]').forEach((el) => {
  let own = '';
  try { own = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return; }
  const url = new URL(window.location.href);
  if (own && own !== el.dataset.calTz && !url.searchParams.has('tz')) { url.searchParams.set('tz', own); window.location.replace(url.toString()); }
});
// The Manage events form: start and end in your own time zone, sent as exact moments
document.querySelectorAll('[data-ev-form]').forEach((form) => {
  const pad = (n) => String(n).padStart(2, '0');
  const localValue = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  form.querySelectorAll('[data-init]').forEach((input) => { if (input.dataset.init) input.value = localValue(new Date(Number(input.dataset.init))); });
  form.addEventListener('submit', () => {
    form.querySelectorAll('[data-ms]').forEach((input) => {
      const hidden = form.querySelector(`[name=${input.dataset.ms}]`);
      hidden.value = input.value ? String(new Date(input.value).getTime()) : '';
    });
  });
});

// Search boxes that filter rows on the page: data-filter=".row-selector"
document.querySelectorAll('[data-filter]').forEach((input) => {
  input.addEventListener('input', () => {
    const q = input.value.toLowerCase();
    document.querySelectorAll(input.dataset.filter).forEach((row) => { row.hidden = !row.textContent.toLowerCase().includes(q); });
  });
});

// Chart tooltips: anything with data-tip (hover or keyboard focus)
(() => {
  const tip = document.createElement('div');
  tip.className = 'viz-tip';
  tip.hidden = true;
  document.body.appendChild(tip);
  const show = (el, x, y) => {
    tip.replaceChildren();
    el.dataset.tip.split('\n').forEach((line, n) => {
      const row = document.createElement('div');
      if (n === 0) row.className = 'viz-tip-title';
      row.textContent = line;
      tip.appendChild(row);
    });
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(window.innerWidth - r.width - 8, x + 14)}px`;
    tip.style.top = `${Math.max(8, y - r.height - 10)}px`;
  };
  const at = (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (el) show(el, e.clientX, e.clientY);
    else tip.hidden = true;
  };
  document.addEventListener('pointermove', at);
  document.addEventListener('pointerdown', at); // a tap on a chart (its parts no longer take focus)
  document.addEventListener('focusin', (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el) return;
    const r = el.getBoundingClientRect();
    show(el, r.left + r.width / 2, r.top);
  });
  document.addEventListener('focusout', () => { tip.hidden = true; });
})();

// Access control: "Full access" includes everything; remove buttons; panels only with Ticket Management
document.querySelectorAll('.rule').forEach((rule) => {
  const full = rule.querySelector('[data-full]');
  const sync = () => {
    const on = full && full.checked;
    rule.querySelectorAll('[data-area]').forEach((a) => { if (on) a.checked = true; a.disabled = on; });
    rule.querySelectorAll('.included').forEach((x) => { x.hidden = !on; });
    const t = rule.querySelector('[data-area=tickets]');
    const panels = rule.querySelector('.rule-panels');
    if (panels) panels.hidden = on || !(t && t.checked);
    const badge = rule.querySelector('.rule-badge');
    if (badge) { badge.textContent = on ? 'Full access' : 'Partial access'; badge.classList.toggle('pill-on', on); }
  };
  rule.addEventListener('change', (e) => {
    if (e.target.name && e.target.name.endsWith('[remove]')) rule.classList.toggle('removing', e.target.checked);
    sync();
  });
  // Disabled boxes aren't sent: re-enable them just before saving
  rule.closest('form').addEventListener('submit', () => rule.querySelectorAll('[data-area]').forEach((a) => { a.disabled = false; }));
  sync();
});

// HTTP events token: show / copy
document.querySelectorAll('[data-token-show]').forEach((btn) => btn.addEventListener('click', () => {
  const code = document.querySelector('[data-token]');
  code.textContent = code.textContent.startsWith('•') ? code.dataset.token : '•'.repeat(28);
}));
document.querySelectorAll('[data-token-copy]').forEach((btn) => btn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(document.querySelector('[data-token]').dataset.token);
    btn.textContent = '✓';
  } catch { btn.textContent = '✗'; }
}));

// Bot personalizer: read the picked picture (made smaller when needed) and preview it
document.querySelectorAll('[data-pick]').forEach((input) => {
  input.addEventListener('change', () => {
    const file = input.files[0];
    if (!file) return;
    const kind = input.dataset.pick;
    const target = input.form.querySelector(`input[name=${kind}]`);
    if (file.size > 8 * 1024 * 1024) { alert('That picture is bigger than 8 MB.'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const done = (url) => {
        target.value = url;
        document.querySelectorAll(`[data-preview=${kind}]`).forEach((el) => {
          if (el.tagName === 'IMG') { el.src = url; el.hidden = false; } else el.style.backgroundImage = `url('${url}')`; // a hidden cover preview shows
        });
      };
      // GIFs stay as they are (animated); big pictures are scaled down
      if (file.type === 'image/gif' || file.size < 700 * 1024) return done(reader.result);
      const img = new Image();
      img.onload = () => {
        const maxW = kind === 'avatar' ? 512 : 1200;
        const scale = Math.min(1, maxW / img.width);
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * scale);
        c.height = Math.round(img.height * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        done(c.toDataURL(kind === 'avatar' ? 'image/png' : 'image/jpeg', 0.88));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
});
document.querySelectorAll('[data-look-name]').forEach((input) => input.addEventListener('input', () => {
  const p = document.querySelector('[data-look-preview]');
  if (p) p.textContent = input.value || input.placeholder;
}));

// Level calculator: uses the curve, multiplier and message XP fields on the page
document.querySelectorAll('[data-levelcalc]').forEach((box) => {
  const form = box.closest('form');
  const val = (name, d) => { const el = form.querySelector(`[name="${name}"]`); return el ? el.value : d; };
  const CURVES = { exponential: (l) => 5 * l * l + 50 * l + 100, linear: (l) => 100 + 100 * l, flat: () => 1000 };
  const fmtTime = (min) => (min < 60 ? `${Math.round(min)} minutes` : min < 2880 ? `${(min / 60).toFixed(1)} hours` : `${(min / 1440).toFixed(1)} days`);
  const calc = () => {
    const curve = CURVES[val('curve', 'exponential')] || CURVES.exponential;
    const mult = Number(val('multiplier', 100)) / 100 || 1;
    const maxLevel = Number(val('maxLevel', 0)) || Infinity;
    const perLevel = (l) => Math.max(1, Math.round(curve(l) * mult));
    const total = (lv) => { let t = 0; for (let l = 0; l < Math.min(lv, maxLevel); l++) t += perLevel(l); return t; };
    const min = Number(val('xpMin', 15));
    const max = Number(val('xpMax', 25));
    const perMsg = val('xpMode', 'random') === 'per word' ? Math.min(max, min * 8) : (min + max) / 2;
    const cooldown = Math.max(Number(val('cooldownSeconds', 60)), 10) / 60;
    const lv = Math.max(1, Number(box.querySelector('[data-lc-level]').value) || 1);
    const t = total(lv);
    box.querySelector('[data-lc-total]').textContent = `${t.toLocaleString()} XP`;
    box.querySelector('[data-lc-time]').textContent = perMsg > 0 ? `${Math.ceil(t / perMsg).toLocaleString()} messages · ${fmtTime((t / perMsg) * cooldown)} of chatting` : 'message XP is off';
    const table = box.querySelector('[data-lc-table]');
    table.replaceChildren();
    [5, 10, 20, 30, 50, 75, 100].filter((l) => l <= maxLevel).forEach((l) => {
      const cell = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = `Level ${l}`;
      const span = document.createElement('span');
      span.textContent = `${total(l).toLocaleString()} XP`;
      cell.append(b, span);
      table.appendChild(cell);
    });
  };
  form.addEventListener('input', calc);
  form.addEventListener('change', calc);
  calc();
});

// Rank card: pick a background picture, then save it
document.querySelectorAll('[data-card-pick]').forEach((input) => {
  input.addEventListener('change', () => {
    const file = input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = 934;
        c.height = 282;
        const scale = Math.max(c.width / img.width, c.height / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        c.getContext('2d').drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
        input.form.querySelector('[name=cardImageData]').value = c.toDataURL('image/jpeg', 0.9);
        const save = input.form.querySelector('[data-card-save]');
        if (save) { save.hidden = false; save.textContent = `Save “${file.name.slice(0, 30)}”`; }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
});

// Economy: preview of the currency symbol
document.querySelectorAll('[data-cur-preview]').forEach((box) => {
  const input = box.closest('form').querySelector('[name=currency]');
  const sync = () => {
    const sym = (input.value || '🪙').trim();
    const custom = /^<a?:\w+:(\d+)>$/.exec(sym);
    const word = /^[\p{L} ]{3,}$/u.test(sym);
    box.querySelectorAll('[data-cur-amount]').forEach((el) => {
      const n = Number(el.dataset.curAmount).toLocaleString('en');
      el.replaceChildren();
      if (custom) {
        const img = document.createElement('img');
        img.src = `https://cdn.discordapp.com/emojis/${custom[1]}.png?size=32`;
        img.className = 'cur-emoji';
        el.append(img, ` ${n}`);
      } else el.textContent = word ? `${n} ${sym}` : `${sym} ${n}`;
    });
  };
  input.addEventListener('input', sync);
  sync();
});

// Store: filter by category
document.querySelectorAll('[data-cat-filter]').forEach((sel) => {
  sel.addEventListener('change', () => {
    document.querySelectorAll('.store-item').forEach((card) => { card.hidden = Boolean(sel.value) && card.dataset.cat !== sel.value; });
  });
});

// Giveaway form: send times as exact moments (your own time zone), default end = in a week
document.querySelectorAll('[data-gw-form]').forEach((form) => {
  const pad = (n) => String(n).padStart(2, '0');
  const localValue = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const end = form.querySelector('[name=endsAt]');
  if (end) end.value = localValue(new Date(Date.now() + 7 * 86400e3));
  form.addEventListener('submit', () => {
    form.querySelectorAll('[data-ms]').forEach((input) => {
      const hidden = form.querySelector(`[name=${input.dataset.ms}]`);
      hidden.value = input.value ? String(new Date(input.value).getTime()) : '';
    });
  });
});


// ---------- small motion (skipped for people who ask for reduced motion) ----------
(function () {
  const reduce = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) || document.documentElement.hasAttribute('data-a11y-calm');

  // the example chat, the lock timeline and the numbers: play once, when they scroll into view
  const countUp = (el) => {
    const to = Number(el.dataset.count);
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - t0) / 900);
      el.textContent = Math.round(to * (1 - Math.pow(1 - p, 3))).toLocaleString('en-GB');
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  const items = document.querySelectorAll('[data-count], .chat, .life, .demo');
  if (reduce || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-in'));
  } else {
    // start the counters at zero so they can count up
    document.querySelectorAll('[data-count]').forEach((el) => { el.textContent = '0'; });
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        io.unobserve(en.target);
        en.target.classList.add('is-in');
        if (en.target.dataset.count) countUp(en.target);
      });
    }, { threshold: 0.35 });
    items.forEach((el) => io.observe(el));
  }
})();

// ---------- the look (theme, light/dark/AMOLED, spacing) ----------
// One place that applies and saves a pick: the options panel and the sun/moon button both use it. Logged in = saved to the
// Discord account (POST /look with the form token) and copied into this browser; not logged in = this browser only.
(function () {
  const html = document.documentElement;
  const L = window.__look || { acct: null, page: null, user: false };
  const MODES = ['auto', 'light', 'dark', 'amoled'];
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  const read = () => { try { return JSON.parse(localStorage.getItem('look') || 'null') || {}; } catch (e) { return {}; } };
  const now = () => ({ theme: html.getAttribute('data-gt') || 'celadon', mode: html.getAttribute('data-mode') || 'auto', density: html.getAttribute('data-density') === 'compact' ? 'compact' : 'comfortable' });
  const paint = (look) => {
    const mode = MODES.includes(look.mode) ? look.mode : 'auto';
    const dark = mode === 'auto' ? !(media && media.matches) : mode !== 'light';
    html.setAttribute('data-theme', dark ? 'dark' : 'light');
    if (mode === 'amoled') html.setAttribute('data-amoled', ''); else html.removeAttribute('data-amoled');
    html.setAttribute('data-mode', mode);
    if (look.theme) html.setAttribute('data-gt', look.theme);
    if (look.density === 'compact') html.setAttribute('data-density', 'compact'); else html.removeAttribute('data-density');
  };
  const csrf = () => (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const where = (text) => document.querySelectorAll('[data-look-where]').forEach((p) => { p.textContent = text; });
  const send = (part, first) => {
    const token = csrf();
    if (!L.user || !token) return Promise.resolve(null);
    const body = new URLSearchParams({ _csrf: token, ...part, ...(first ? { first: '1' } : {}) });
    return fetch('/look', { method: 'POST', body, credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  };
  let timer = null; let pending = {};
  /** applies a pick at once and saves it (to the account a moment later, so quick clicks send one request) */
  window.__setLook = (part) => {
    const look = { ...now(), ...part };
    paint(look);
    const saved = { ...read(), ...part };
    try { localStorage.setItem('look', JSON.stringify(saved)); localStorage.setItem('theme', html.getAttribute('data-theme')); } catch (e) { /* storage blocked: it works on this page */ }
    if (!L.user) return;
    pending = { ...pending, ...part };
    clearTimeout(timer);
    timer = setTimeout(() => {
      const p = pending; pending = {};
      send(p).then((r) => { if (!r || !r.ok) where('Couldn’t save to your Discord account just now: kept in this browser. Try again later.'); });
    }, 350);
  };
  // Follow my device: a change of the device setting while the page is open
  if (media) {
    const follow = () => { if (html.getAttribute('data-mode') === 'auto') paint(now()); };
    if (media.addEventListener) media.addEventListener('change', follow); else if (media.addListener) media.addListener(follow);
  }
  // The login rule: a choice made in this browser before logging in is saved to the account only when the account has
  // none yet (the server checks that too: first=1)
  if (L.user && !L.acct) {
    const b = read();
    const part = {};
    if (b.theme) part.theme = b.theme; if (b.mode) part.mode = b.mode; if (b.density) part.density = b.density;
    if (Object.keys(part).length) send(part, true).then((r) => { if (r && r.look) L.acct = r.look; });
  }
  // The options panel: the radios show the current look; a pick applies at once the pickers sit in three places of the
  // options panel: the panel is the one place to listen
  const panel = document.querySelector('[data-look-mode]') ? document.getElementById('a11y-panel') : null;
  if (!panel) return;
  const sync = () => {
    const n = now();
    panel.querySelectorAll('input[name="look-mode"]').forEach((r) => { r.checked = r.value === n.mode; });
    panel.querySelectorAll('input[name="look-theme"]').forEach((r) => { r.checked = r.value === n.theme; });
    panel.querySelectorAll('input[name="look-density"]').forEach((r) => { r.checked = r.value === n.density; });
  };
  sync();
  new MutationObserver(sync).observe(html, { attributes: true, attributeFilter: ['data-gt', 'data-mode', 'data-density'] });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'look-mode') window.__setLook({ mode: t.value });
    else if (t.name === 'look-theme' && t.dataset.css) {
      // One of your own custom themes: its small stylesheet first (never part of themes.css), then the pick
      const id = t.value;
      const have = document.querySelector(`style[data-custom-theme="${id}"], link[data-custom-theme="${id}"]`);
      if (have) { window.__setLook({ theme: id }); return; }
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = t.dataset.css; link.setAttribute('data-custom-theme', id);
      const go = () => window.__setLook({ theme: id });
      link.addEventListener('load', go, { once: true });
      link.addEventListener('error', () => { link.remove(); sync(); }, { once: true });
      document.head.appendChild(link);
    } else if (t.name === 'look-theme') window.__setLook({ theme: t.value });
    else if (t.name === 'look-density') window.__setLook({ density: t.value });
  });
})();

// ---------- theme, sidebar ----------
(function () {
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage blocked: fine */ } },
  };
  const toggle = document.getElementById('theme-toggle');
  if (toggle) toggle.addEventListener('click', (e) => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    // The button picks Light or Dark (from AMOLED: Light), saved like a pick in the options panel
    const apply = () => {
      if (window.__setLook) window.__setLook({ mode: next });
      else { document.documentElement.setAttribute('data-theme', next); store.set('theme', next); }
    };
    // the "No animations" option skips the wipe too, like the browser's reduced-motion setting
    const reduce = (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) || document.documentElement.hasAttribute('data-a11y-calm');
    if (!document.startViewTransition || reduce) return apply();
    // the new colours spread out from the button (keyboard presses start from its centre)
    const rect = toggle.getBoundingClientRect();
    const x = e.detail === 0 ? rect.left + rect.width / 2 : e.clientX;
    const y = e.detail === 0 ? rect.top + rect.height / 2 : e.clientY;
    const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const vt = document.startViewTransition(apply);
    vt.ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        { duration: 520, easing: 'cubic-bezier(.2, .7, .2, 1)', pseudoElement: '::view-transition-new(root)' },
      );
    }).catch(() => {});
  });

  const side = document.getElementById('sidebar');
  if (!side) return;
  // groups: remember which are open (the group with the current page is always open)
  const opened = new Set((store.get('side-open') || '').split(',').filter(Boolean));
  const secs = [...side.querySelectorAll('.side-sec')];
  secs.forEach((sec) => {
    if (opened.has(sec.dataset.key)) sec.open = true;
    sec.addEventListener('toggle', () => {
      if (side.classList.contains('searching')) return;
      if (sec.open) opened.add(sec.dataset.key); else opened.delete(sec.dataset.key);
      store.set('side-open', [...opened].join(','));
    });
  });
  // Keep the current link in view. Only the side menu scrolls (scrollIntoView also moved the page itself once the menu
  // grew longer than the screen: the Manage events link pushed the current module below the menu's bottom)
  const current = side.querySelector('.side-modules .side-link.current');
  if (current) {
    const s = side.getBoundingClientRect(); const c = current.getBoundingClientRect();
    const bottom = Math.min(s.bottom, window.innerHeight); const top = Math.max(s.top, 0); // the part of the menu on the screen
    if (c.bottom > bottom) side.scrollTop += c.bottom - bottom;
    else if (c.top < top) side.scrollTop -= top - c.top;
  }
  // On a wide screen the menu scrolls on its own and is never taller than the part of the window below its top, so its
  // last item can always be reached by scrolling the menu alone (at the top of a page the menu starts lower than where it
  // sticks later). The height is in the page's own pixels: the text size options zoom the page (--zf). A fade at its
  // bottom edge shows there is more below.
  const html = document.documentElement;
  const more = () => side.classList.toggle('side-more', side.scrollHeight - side.clientHeight - side.scrollTop > 4);
  let lastMax = '';
  const fit = () => {
    const wide = window.innerWidth > 900 && getComputedStyle(side).position === 'sticky';
    let want = '';
    if (wide) {
      const zf = parseFloat(getComputedStyle(html).getPropertyValue('--zf')) || 1;
      const top = Math.max(side.getBoundingClientRect().top, 0);
      want = Math.max(72, Math.floor((window.innerHeight - top) / zf - 16)) + 'px'; // at least a few items (at the top of a page on a very low window it grows as the page scrolls)
    }
    if (want !== lastMax) { side.style.maxHeight = want; lastMax = want; }
    more();
  };
  let queued = false;
  const soon = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fit(); }); } };
  side.addEventListener('scroll', more, { passive: true });
  window.addEventListener('scroll', soon, { passive: true });
  window.addEventListener('resize', soon);
  side.addEventListener('toggle', soon, true);
  new MutationObserver(soon).observe(html, { attributes: true, attributeFilter: ['data-a11y-size', 'data-side-fold', 'data-density', 'data-a11y-font', 'data-a11y-space'] });
  // anything above the menu that changes size (a font that loads late, a notice) moves its top
  if (window.ResizeObserver) new ResizeObserver(soon).observe(document.body);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(soon);
  window.addEventListener('load', soon);
  fit();

  // search: shows matching pages and modules, opens every group that has a match
  const box = document.getElementById('side-search');
  if (box) {
    const none = side.querySelector('.side-none');
    const links = [...side.querySelectorAll('.side-link')];
    const run = () => {
      const q = box.value.trim().toLowerCase();
      side.classList.toggle('searching', Boolean(q));
      let found = 0;
      links.forEach((a) => { const hit = !q || a.dataset.name.includes(q); a.hidden = !hit; if (hit && q) found++; });
      secs.forEach((sec) => {
        const any = [...sec.querySelectorAll('.side-link')].some((a) => !a.hidden);
        sec.hidden = !any;
        if (q) sec.open = any; else sec.open = opened.has(sec.dataset.key) || sec.hasAttribute('data-current');
      });
      if (none) none.hidden = !q || found > 0;
    };
    box.addEventListener('input', run);
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const first = links.find((a) => !a.hidden); if (first) location.href = first.href; }
      if (e.key === 'Escape') { box.value = ''; run(); box.blur(); }
    });
    // "/" jumps to the search box
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !document.activeElement.isContentEditable) { e.preventDefault(); box.focus(); }
    });
  }

  // On a phone the side menu is the drawer of the one menu button (see "one menu button, one drawer" below)
})();

// ---------- easier forms ----------
(function () {
  const ICON_CHEVRON = '<svg class="ic" aria-hidden="true"><use href="#i-chevron"/></svg>';

  // --- 1. time boxes: "amount + unit" instead of a bare number of seconds/minutes/hours/days ---
  const UNITS = {
    seconds: [['seconds', 1], ['minutes', 60], ['hours', 3600], ['days', 86400]],
    minutes: [['minutes', 1], ['hours', 60], ['days', 1440]],
    hours: [['hours', 1], ['days', 24]],
    days: [['days', 1]],
  };
  const labelOf = (input) => {
    const f = input.closest('.field, .row-cell, .b-field');
    return f ? f.querySelector(':scope > label, :scope > .lbl-row > label, :scope > .row-label, :scope > .b-label') : null;
  };
  document.querySelectorAll('input[type=number]').forEach((input) => {
    if (input.dataset.plain !== undefined || input.closest('.dur, .unit-input, .slider-input') || input.hidden) return;
    const label = labelOf(input);
    if (!label) return;
    const text = label.textContent;
    const m = text.match(/\((seconds|minutes|hours|days)\b/);
    if (m) return enhanceUnit(input, label, m[1]);
    if (/%/.test(text) && input.min !== '' && input.max !== '') enhanceSlider(input);
  });

  function enhanceUnit(input, label, base) {
    const units = UNITS[base];
    const min = input.min === '' ? 0 : Number(input.min);
    const max = input.max === '' ? Infinity : Number(input.max);
    // tidy the label: "Delete after (seconds)" → "Delete after", "(days, 0 = never)" → "(0 = never)"
    if (label.childElementCount === 0) {
      label.textContent = label.textContent.replace(/\s*\((?:seconds|minutes|hours|days)(?:[,;]\s*([^)]*))?\)/, (all, rest) => (rest ? ` (${rest})` : '')).trim();
    }
    const wrap = document.createElement('div');
    wrap.className = 'unit-input';
    const amount = document.createElement('input');
    amount.type = 'number'; amount.min = '0'; amount.className = 'unit-amount'; amount.setAttribute('aria-label', label.textContent.trim());
    const select = document.createElement('select');
    select.className = 'unit-select';
    select.setAttribute('aria-label', `${label.textContent.trim()}: unit`); // screen readers name the field it belongs to
    units.forEach(([name]) => { const o = document.createElement('option'); o.value = name; o.textContent = name; select.appendChild(o); });
    const plural = () => { const one = Number(amount.value) === 1; [...select.options].forEach((o) => { o.textContent = one ? o.value.replace(/s$/, '') : o.value; }); };
    wrap.append(amount, select);
    input.after(wrap);
    input.type = 'hidden';
    const factor = () => units.find(([n]) => n === select.value)[1];
    const show = () => {
      const v = Number(input.value);
      let pick = units[0];
      if (v > 0) units.forEach((u) => { if (v % u[1] === 0) pick = u; });
      select.value = pick[0];
      amount.value = input.value === '' ? '' : String(v / pick[1]);
    };
    const store = () => {
      if (amount.value === '') { input.value = ''; } else {
        const v = Math.min(max, Math.max(min, Math.round(Number(amount.value) * factor())));
        input.value = String(v);
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    amount.addEventListener('input', () => { store(); plural(); });
    select.addEventListener('change', store);
    amount.addEventListener('blur', () => { show(); plural(); });
    if (input.form) input.form.addEventListener('form:restore', () => { show(); plural(); }); // Discard puts the saved value back
    show(); plural();
  }

  // --- 2. percentages: slider + number box ---
  function enhanceSlider(input) {
    const wrap = document.createElement('div');
    wrap.className = 'slider-input';
    const range = document.createElement('input');
    range.type = 'range'; range.min = input.min; range.max = input.max; range.step = '1';
    range.value = input.value === '' ? input.min : input.value;
    input.before(wrap);
    wrap.append(range, input);
    const suffix = document.createElement('span'); suffix.className = 'slider-suffix'; suffix.textContent = '%';
    wrap.append(suffix);
    const paint = () => { const p = (range.value - range.min) / (range.max - range.min || 1) * 100; range.style.setProperty('--fill', p + '%'); };
    range.addEventListener('input', () => { input.value = range.value; paint(); input.dispatchEvent(new Event('input', { bubbles: true })); });
    input.addEventListener('input', () => { if (input.value !== '') { range.value = input.value; paint(); } });
    if (input.form) input.form.addEventListener('form:restore', () => { range.value = input.value === '' ? input.min : input.value; paint(); });
    paint();
  }

  // --- 3. searchable drop-downs for long lists (roles, channels, categories) ---
  document.querySelectorAll('select').forEach((select) => {
    const looksLikeList = [...select.options].some((o) => /^[#@📁💬]/u.test(o.textContent.trim()));
    if (select.multiple || (select.options.length < 8 && !looksLikeList) || select.dataset.plain !== undefined || select.closest('.unit-input, .ev-grid, .seg, .combo')) return;
    if (select.classList.contains('cmd-filter') || select.hasAttribute('data-cat-filter')) return;
    // A list of channels or roles is a real picker now (public/pick.js, loaded before this file)
    if (select.hasAttribute('data-picker-on') || (window.__pick && window.__pick.takes(select))) return;
    const combo = document.createElement('div');
    combo.className = 'combo';
    combo.innerHTML = `<button type="button" class="combo-btn"><span class="combo-dot" hidden></span><span class="combo-text"></span>${ICON_CHEVRON}</button>
      <div class="combo-pop" hidden><input type="search" class="combo-search" placeholder="Search…" autocomplete="off"><ul class="combo-list" role="listbox"></ul><p class="combo-none muted small" hidden>Nothing found.</p></div>`;
    select.after(combo);
    select.hidden = true;
    const btn = combo.querySelector('.combo-btn');
    const dot = combo.querySelector('.combo-dot');
    const text = combo.querySelector('.combo-text');
    const pop = combo.querySelector('.combo-pop');
    const search = combo.querySelector('.combo-search');
    const list = combo.querySelector('.combo-list');
    const none = combo.querySelector('.combo-none');
    const items = [...select.options].map((o) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.dataset.value = o.value;
      const c = o.dataset.color;
      if (c && c !== '#000000') { const d = document.createElement('span'); d.className = 'role-dot'; d.style.background = c; li.appendChild(d); }
      li.appendChild(document.createTextNode(o.textContent));
      if (o.value === '') li.classList.add('combo-empty');
      list.appendChild(li);
      return li;
    });
    let active = -1;
    const refresh = () => {
      const o = select.options[select.selectedIndex];
      text.textContent = o ? o.textContent : '';
      btn.classList.toggle('is-empty', !select.value);
      const c = o && o.dataset.color;
      dot.hidden = !(c && c !== '#000000' && select.value);
      if (!dot.hidden) dot.style.background = c;
      items.forEach((li) => li.classList.toggle('selected', li.dataset.value === select.value));
    };
    const visible = () => items.filter((li) => !li.hidden);
    const setActive = (n) => {
      const v = visible();
      if (!v.length) { active = -1; return; }
      active = (n + v.length) % v.length;
      items.forEach((li) => li.classList.remove('active'));
      v[active].classList.add('active');
      v[active].scrollIntoView({ block: 'nearest' });
    };
    const open = () => {
      document.querySelectorAll('.combo-pop:not([hidden])').forEach((p) => { if (p !== pop) p.hidden = true; });
      pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); search.value = ''; filter(); search.focus();
      const sel = items.findIndex((li) => li.classList.contains('selected'));
      setActive(Math.max(0, visible().indexOf(items[sel])));
    };
    const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
    const choose = (li) => {
      select.value = li.dataset.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      refresh(); close(); btn.focus();
    };
    const filter = () => {
      const q = search.value.trim().toLowerCase();
      items.forEach((li) => { li.hidden = q && !li.textContent.toLowerCase().includes(q); });
      none.hidden = visible().length > 0;
      setActive(0);
    };
    btn.addEventListener('click', () => (pop.hidden ? open() : close()));
    search.addEventListener('input', filter);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); const v = visible()[active]; if (v) choose(v); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); btn.focus(); }
      else if (e.key === 'Tab') close();
    });
    list.addEventListener('click', (e) => { const li = e.target.closest('li'); if (li) choose(li); });
    document.addEventListener('click', (e) => { if (!combo.contains(e.target)) close(); });
    select.addEventListener('change', refresh);
    refresh();
  });

  // --- 4. unsaved changes: one bar for the page --- A bar comes up from the bottom as soon as a form differs from what
  // was saved, and goes again when the difference is undone: "You have unsaved changes", Discard and Save. The unit is
  // the form: on a page with several forms the bar names every changed part, Save sends them one after another and
  // Discard puts every one back, in place. Save presses the form's own Save button (same address, same form token, same
  // fields: no second way to write settings); with several changed forms the earlier ones are sent in the background
  // the same way, the last one normally. Ctrl+S / Cmd+S saves while the bar shows. Leaving the page with changes asks
  // first. Nothing here shows on load or after a save.
  const SKIP = '.picker-filter, .combo-search, .side-search, .pick-search, [data-nodirty], input[type=search], input[type=file], .tab-input';
  // On a view-only page (the access grid gave View, not Edit) the forms are switched off and the bar never comes
  const forms = (document.body.hasAttribute('data-view-only') ? [] : [...document.querySelectorAll('form')]).filter((f) => (f.querySelector('.save-bar') || f.hasAttribute('data-unsaved')) && !f.querySelector('#dirty') && !f.hasAttribute('data-no-unsaved'));
  let submitting = false;
  const fieldsOf = (form) => [...form.querySelectorAll('input, select, textarea')].filter((el) => (el.name || el.hasAttribute('data-key')) && el.name !== '_csrf' && el.name !== '_tab'
    && !['file', 'submit', 'button', 'image', 'reset'].includes(el.type) && !el.closest(SKIP) && !el.closest('template'));
  const now = (el) => (el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.tagName === 'SELECT' && el.multiple ? [...el.options].map((o) => (o.selected ? 1 : 0)).join('') : el.type === 'color' ? el.value.toLowerCase() : el.value);
  // what the page was sent with. On a settings page of a module the browser may have brought back what was typed before a
  // reload: there the starting value is the one in the page itself, so such a change still counts as unsaved.
  const sent = (el) => {
    if (el.type === 'hidden' || el.type === 'range') return now(el);
    if (el.type === 'checkbox' || el.type === 'radio') return el.defaultChecked;
    if (el.type === 'color') return (el.defaultValue || el.value).toLowerCase();
    if (el.tagName === 'SELECT') {
      if (el.multiple) return [...el.options].map((o) => (o.defaultSelected ? 1 : 0)).join('');
      let start = 0; [...el.options].forEach((o, k) => { if (o.defaultSelected) start = k; });
      return el.options[start] ? el.options[start].value : '';
    }
    return el.defaultValue;
  };
  const state = new Map(); // form → { base: Map(el → value), order: [el], name }
  const nameOf = (form) => {
    if (form.dataset.unsavedName) return form.dataset.unsavedName;
    const h = form.querySelector('.page-title, .panel-title, h1, h2, h3') || form.closest('section, .panel, .card, main')?.querySelector('.panel-title, h2, h3, .page-title, h1');
    return h ? h.textContent.trim().replace(/\s+/g, ' ').slice(0, 60) : 'this page';
  };
  const snapshot = (form, fromPage) => {
    const list = fieldsOf(form);
    state.set(form, { base: new Map(list.map((el) => [el, fromPage ? sent(el) : now(el)])), order: list, name: nameOf(form) });
  };
  const isDirty = (form) => {
    const st = state.get(form); if (!st) return false;
    const list = fieldsOf(form);
    if (list.length !== st.order.length || list.some((el, n) => el !== st.order[n])) return true; // a row was added, removed or moved
    return list.some((el) => now(el) !== st.base.get(el));
  };
  const changedIn = (el) => { const st = el.form && state.get(el.form); return Boolean(st && st.base.has(el) && now(el) !== st.base.get(el)); };

  let bar = null; let live = null; let shown = false;
  const buildBar = () => {
    bar = document.createElement('div');
    bar.className = 'unsaved'; bar.id = 'unsaved-bar'; bar.hidden = true; bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'Unsaved changes');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
    bar.innerHTML = `<span class="unsaved-dot" aria-hidden="true"></span><p class="unsaved-text"><b>You have unsaved changes</b><span class="unsaved-where"></span></p>
      <div class="unsaved-actions"><button type="button" class="btn btn-small btn-ghost" data-unsaved-discard>Discard</button><button type="button" class="btn btn-small" data-unsaved-save><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg><span>Save</span><kbd class="unsaved-key" aria-hidden="true">${mac ? '⌘S' : 'Ctrl+S'}</kbd></button></div>`;
    live = document.createElement('div'); live.className = 'sr-only'; live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
    document.body.append(bar, live);
    bar.querySelector('[data-unsaved-save]').setAttribute('aria-keyshortcuts', mac ? 'Meta+S' : 'Control+S');
    bar.querySelector('[data-unsaved-save]').addEventListener('click', saveAll);
    bar.querySelector('[data-unsaved-discard]').addEventListener('click', discardAll);
  };
  const dirtyForms = () => forms.filter(isDirty);
  const update = () => {
    const dirty = dirtyForms();
    if (dirty.length && !bar) buildBar();
    if (!bar) return;
    const on = dirty.length > 0;
    if (on) {
      const names = dirty.map((f) => state.get(f).name);
      bar.querySelector('.unsaved-where').textContent = forms.length > 1 || dirty.length > 1 ? ` in ${names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join(' and ')}` : '';
    }
    if (on === shown) return;
    shown = on;
    bar.hidden = !on;
    document.documentElement.classList.toggle('has-unsaved', on);
    // the page keeps room for the bar, so it never covers the last fields
    document.body.style.paddingBottom = on ? `${bar.offsetHeight + 28}px` : '';
    live.textContent = on ? 'You have unsaved changes. Save or discard them with the bar at the bottom of the page.' : '';
  };
  let due = null;
  const soon = () => { if (!due) due = setTimeout(() => { due = null; update(); }, 60); };

  /** A short message that floats over the page: success fades out, an error stays until closed. */
  const toast = (type, text) => {
    const f = document.createElement('div');
    f.className = `flash flash-${type === 'error' ? 'error' : 'success'} flash-toast`; f.setAttribute('role', type === 'error' ? 'alert' : 'status');
    f.textContent = text;
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'flash-x'; x.setAttribute('aria-label', 'Close'); x.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-x"/></svg>';
    x.addEventListener('click', () => f.remove());
    f.appendChild(x);
    document.querySelectorAll('.flash-toast').forEach((old) => old.remove());
    document.body.appendChild(f);
    if (type !== 'error') { setTimeout(() => f.classList.add('hide'), 3500); setTimeout(() => f.remove(), 4300); }
    return f;
  };
  window.__toast = toast;
  // On the Change history, Copy settings, Reset and the checker the server's own message ("Put back: Channel.", "Copied
  // 4 settings…") shows as a toast. Without scripts it stays where the page put it.
  if (document.querySelector('[data-flash-as-toast]')) {
    const said = document.querySelector('main > .flash');
    if (said) { toast(said.classList.contains('flash-error') ? 'error' : 'success', said.textContent.trim()); said.remove(); }
  }

  const saveButton = (form) => form.querySelector('.save-bar [type=submit]:not([formaction]):not([name])') || form.querySelector('.save-bar [type=submit]') || form.querySelector('[type=submit]:not([formaction])');
  const send = (form) => { const b = saveButton(form); if (form.requestSubmit) form.requestSubmit(b || undefined); else if (b) b.click(); else form.submit(); };
  /** One form sent in the background exactly as its Save button sends it; true when the server took it. */
  const post = async (form) => {
    const name = state.get(form).name;
    // what the page does when a form is sent (lists get their field names, switched-off boxes are sent too) happens here as well
    const ev = new Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(ev);
    submitting = false;
    if (ev.defaultPrevented) return false; // an "Are you sure?" that was answered with No
    const data = new FormData(form, saveButton(form) || undefined);
    const body = /multipart/i.test(form.enctype) ? data : new URLSearchParams(data);
    // every save answers by sending the browser back to a page of this site, which then shows how it went ("saved", or
    // why not). The answer is not followed blindly: the message is read from this page's own address instead.
    let res;
    try { res = await fetch(form.action, { method: 'POST', body, credentials: 'same-origin', redirect: 'manual', headers: { Accept: 'text/html' } }); } catch (e) { res = null; }
    const sentBack = Boolean(res && (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)));
    if (!res || (!res.ok && !sentBack)) {
      toast('error', res && res.status === 403 ? `“${name}” was not saved: the page is too old. Reload the page and make the change again.`
        : res && res.status === 429 ? `“${name}” was not saved: too many saves in a short time. Wait a minute and press Save again.`
          : res && res.status === 413 ? `“${name}” was not saved: that was too much to save at once. Use a smaller picture or shorter texts.`
            : `“${name}” was not saved${res ? ` (the website answered ${res.status})` : ': the website could not be reached'}. Check your connection and press Save again.`);
      return false;
    }
    let html = '';
    try { html = sentBack ? await (await fetch(location.href, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/html' } })).text() : await res.text(); } catch (e) { html = ''; }
    let flash = null;
    try { flash = html ? new DOMParser().parseFromString(html, 'text/html').querySelector('.flash') : null; } catch (e) { flash = null; }
    if (flash && flash.classList.contains('flash-error')) { toast('error', flash.textContent.trim()); return false; }
    toast('success', flash ? flash.textContent.trim() : `${name} saved.`);
    return true;
  };
  let busy = false;
  async function saveAll() {
    if (busy) return;
    const dirty = dirtyForms();
    if (!dirty.length) return;
    // a field the browser refuses: it shows its own message at that field (a folded section opens for it)
    for (const f of dirty) { if (!f.reportValidity()) return; }
    busy = true; bar.classList.add('is-busy');
    try {
      for (const f of dirty.slice(0, -1)) {
        if (!(await post(f))) { update(); return; }
        snapshot(f, false); // this part is saved now
        update();
      }
      send(dirty[dirty.length - 1]);
    } finally { busy = false; if (bar) bar.classList.remove('is-busy'); }
  }
  function discardAll() {
    const dirty = dirtyForms();
    if (!dirty.length) return;
    // a list that got rows added, removed or moved can't be put back field by field: the page is loaded again
    if (dirty.some((f) => { const st = state.get(f); const list = fieldsOf(f); return list.length !== st.order.length || list.some((el, n) => el !== st.order[n]); })) { submitting = true; location.reload(); return; }
    for (const f of dirty) {
      const st = state.get(f);
      const back = [...st.base].filter(([el, v]) => now(el) !== v);
      for (const [el, v] of back) {
        if (el.type === 'checkbox' || el.type === 'radio') el.checked = v;
        else if (el.tagName === 'SELECT' && el.multiple) [...el.options].forEach((o, k) => { o.selected = v[k] === '1'; });
        else el.value = v;
      }
      // everything drawn from these fields follows: pickers, sliders, previews, the "unsaved" marks of the sections
      for (const [el] of back) { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
      f.dispatchEvent(new CustomEvent('form:restore', { bubbles: true }));
    }
    update();
    if (live) live.textContent = 'Changes discarded.';
    toast('success', 'Changes discarded.');
  }

  forms.forEach((form) => {
    snapshot(form, form.id === 'module-form');
    const mark = (e) => { if (e.target.closest && e.target.closest(SKIP)) return; soon(); };
    form.addEventListener('input', mark);
    form.addEventListener('change', mark);
    // a button of the page may change fields itself (a list's add / remove / move, the Action Log's "All off"): look again
    form.addEventListener('click', (e) => { if (e.target.closest('button, .btn, .swatch')) soon(); });
    form.addEventListener('reset', () => setTimeout(update, 0));
    form.addEventListener('submit', (e) => {
      if (e.defaultPrevented) return;
      submitting = true;
      try { sessionStorage.setItem('scroll', JSON.stringify({ path: location.pathname, y: window.scrollY })); } catch (err) { /* fine */ }
    });
  });
  if (forms.length) {
    update(); // a reload can bring back what was typed and not saved
    window.addEventListener('beforeunload', (e) => { if (!submitting && dirtyForms().length) { e.preventDefault(); e.returnValue = ''; } });
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S') && shown) { e.preventDefault(); saveAll(); }
    });
    // a page shown again from the browser's memory (Back) can hold a "leaving" from before
    window.addEventListener('pageshow', () => { submitting = false; update(); });
  }
  window.__unsaved = { changed: changedIn, dirty: () => dirtyForms().length, update, forms: () => forms.length };
  try {
    const saved = JSON.parse(sessionStorage.getItem('scroll') || 'null');
    sessionStorage.removeItem('scroll');
    if (saved && saved.path === location.pathname) window.scrollTo(0, saved.y);
  } catch (e) { /* fine */ }

  // --- 5. messages as a floating toast: success fades out, errors stay until closed ---
  document.querySelectorAll('.flash').forEach((f) => {
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'flash-x'; x.setAttribute('aria-label', 'Close'); x.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-x"/></svg>';
    x.addEventListener('click', () => f.remove());
    f.appendChild(x);
  });
})();

// ---------- lists, bulk actions, breadcrumbs, quick jump ----------
(function () {
  const IC = (n) => `<svg class="ic" aria-hidden="true"><use href="#i-${n}"/></svg>`;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // --- 1. lists: [data-list="x"] with [data-item]; controls carry data-lf="x" and data-key ---
  // keys: search (text in data-search), from/to (date vs data-time), sort ("name" / "-price"), anything else
  // matches a word in the item's data-<key>. Values are kept in the address bar, so a filtered view can be bookmarked.
  document.querySelectorAll('[data-list]').forEach((list) => {
    const id = list.dataset.list;
    const items = [...list.querySelectorAll('[data-item]')];
    const controls = [...document.querySelectorAll(`[data-lf="${id}"]`)];
    const countEl = document.querySelector(`[data-lf-count="${id}"]`);
    const emptyEl = document.querySelector(`[data-lf-empty="${id}"]`);
    const clearEls = [...document.querySelectorAll(`[data-lf-clear="${id}"]`)];
    const groups = [...list.querySelectorAll('[data-group]')];
    const words = list.hasAttribute('data-words');
    const fold = (t) => String(t).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    const params = new URLSearchParams(location.search);
    const valueOf = (c) => (c.type === 'checkbox' ? (c.checked ? c.value : '') : c.type === 'radio' ? (c.checked ? c.value : null) : c.value);
    // what each control shows when nothing is filtered (a <select> has no defaultValue, so use its default option)
    const initial = (c) => (c.type === 'radio' || c.type === 'checkbox' ? c.defaultChecked
      : c.tagName === 'SELECT' ? ([...c.options].find((o) => o.defaultSelected) || c.options[0] || { value: '' }).value : c.defaultValue);
    const defaults = new Map(controls.map((c) => [c, initial(c)]));
    // fill controls from the address bar
    controls.forEach((c) => {
      if (!c.name || !params.has(c.name)) return;
      const v = params.get(c.name);
      if (c.type === 'checkbox') c.checked = v === c.value;
      else if (c.type === 'radio') c.checked = v === c.value;
      else c.value = v;
      c.dispatchEvent(new Event('change'));
    });
    const read = () => {
      const f = {};
      controls.forEach((c) => { const v = valueOf(c); if (v !== null && v !== '') f[c.dataset.key] = v; });
      return f;
    };
    const apply = (push) => {
      const f = read();
      const q = (f.search || '').trim().toLowerCase();
      const from = f.from ? new Date(f.from + 'T00:00').getTime() : null;
      const to = f.to ? new Date(f.to + 'T23:59:59').getTime() : null;
      let shown = 0;
      items.forEach((it) => {
        // A list with data-words matches every word typed, accents ignored (the public FAQ page)
        const hay = (it.dataset.search || it.textContent).toLowerCase();
        let ok = !q || (words ? fold(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean).every((w) => hay.includes(w)) : hay.includes(q));
        for (const [k, v] of Object.entries(f)) {
          if (!ok || ['search', 'sort', 'from', 'to'].includes(k) || v === 'all') continue;
          ok = (it.dataset[k] || '').split(' ').includes(v);
        }
        const t = Number(it.dataset.time);
        if (ok && from && t < from) ok = false;
        if (ok && to && t > to) ok = false;
        it.hidden = !ok;
        if (ok) shown++;
      });
      if (f.sort) {
        const desc = f.sort.startsWith('-');
        const key = 'sort' + f.sort.replace(/^-/, '').replace(/^./, (c) => c.toUpperCase());
        const parents = new Map();
        items.forEach((it) => { const p = it.parentElement; if (!parents.has(p)) parents.set(p, []); parents.get(p).push(it); });
        parents.forEach((arr, p) => {
          arr.slice().sort((a, b) => {
            const x = a.dataset[key] || '', y = b.dataset[key] || '';
            const r = (x !== '' && y !== '' && !isNaN(x) && !isNaN(y)) ? Number(x) - Number(y) : x.localeCompare(y, undefined, { sensitivity: 'base' });
            return desc ? -r : r;
          }).forEach((it) => p.appendChild(it));
        });
      }
      groups.forEach((g) => { g.hidden = ![...g.querySelectorAll('[data-item]')].some((it) => !it.hidden); });
      if (countEl) countEl.textContent = shown === items.length ? `${items.length}` : `${shown} of ${items.length}`;
      if (emptyEl) emptyEl.hidden = shown > 0 || !items.length;
      const active = controls.some((c) => (c.type === 'radio' || c.type === 'checkbox' ? c.checked !== defaults.get(c) : c.value !== defaults.get(c)));
      clearEls.forEach((b) => { if (!b.closest('.empty-box')) b.hidden = !active; });
      if (push !== false) {
        const p = new URLSearchParams(location.search);
        controls.forEach((c) => {
          if (!c.name) return;
          const v = valueOf(c);
          if (v === null) return;
          const def = c.type === 'radio' ? (c.defaultChecked ? c.value : null) : c.type === 'checkbox' ? '' : defaults.get(c);
          if (v === '' || v === def) p.delete(c.name); else p.set(c.name, v);
        });
        const qs = p.toString();
        history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
      }
      document.dispatchEvent(new CustomEvent('list-filtered', { detail: id }));
    };
    let timer;
    controls.forEach((c) => {
      c.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(apply, c.type === 'search' || c.type === 'text' ? 120 : 0); });
      c.addEventListener('change', () => apply());
      if (c.type === 'search') c.addEventListener('keydown', (e) => { if (e.key === 'Escape' && c.value) { e.preventDefault(); c.value = ''; apply(); } });
    });
    clearEls.forEach((b) => b.addEventListener('click', () => {
      controls.forEach((c) => {
        if (c.type === 'radio' || c.type === 'checkbox') c.checked = defaults.get(c); else c.value = defaults.get(c);
        c.dispatchEvent(new Event('change'));
      });
      apply();
    }));
    apply(false);
  });

  // --- 2. bulk actions: [data-bulk="x"] checkboxes + a bar [data-bulk-bar="x"] with a form ---
  document.querySelectorAll('[data-bulk-bar]').forEach((bar) => {
    const id = bar.dataset.bulkBar;
    const boxes = () => [...document.querySelectorAll(`[data-bulk="${id}"]`)];
    const all = document.querySelector(`[data-bulk-all="${id}"]`);
    const count = bar.querySelector('.bulk-count');
    const visibleBoxes = () => boxes().filter((b) => !b.closest('[hidden]'));
    const update = () => {
      const picked = boxes().filter((b) => b.checked && !b.closest('[hidden]'));
      bar.hidden = picked.length === 0;
      if (count) count.textContent = `${picked.length} selected`;
      if (all) { const v = visibleBoxes(); all.checked = v.length > 0 && v.every((b) => b.checked); all.indeterminate = picked.length > 0 && !all.checked; }
    };
    document.addEventListener('change', (e) => { if (e.target.matches(`[data-bulk="${id}"]`)) update(); });
    document.addEventListener('list-filtered', update);
    // clicking the checkbox inside a <summary> must not open the row
    boxes().forEach((b) => b.addEventListener('click', (e) => e.stopPropagation()));
    if (all) all.addEventListener('change', () => { visibleBoxes().forEach((b) => { b.checked = all.checked; }); update(); });
    const clear = bar.querySelector('[data-bulk-clear]');
    if (clear) clear.addEventListener('click', () => { boxes().forEach((b) => { b.checked = false; }); update(); });
    bar.querySelectorAll('form').forEach((form) => form.addEventListener('submit', (e) => {
      const picked = boxes().filter((b) => b.checked && !b.closest('[hidden]'));
      const confirmText = e.submitter?.dataset.confirm || form.dataset.confirm;
      if (!picked.length || (confirmText && !confirm(confirmText.replace('{n}', picked.length)))) { e.preventDefault(); return; }
      form.querySelectorAll('.bulk-value').forEach((x) => x.remove());
      picked.forEach((b) => { const h = document.createElement('input'); h.type = 'hidden'; h.className = 'bulk-value'; h.name = bar.dataset.bulkName; h.value = b.value; form.appendChild(h); });
      const back = form.querySelector('[name=back]');
      if (back) back.value = location.search;
    }));
    update();
  });

  // --- 3. breadcrumbs: Server › Group › Page › Tab, built from the sidebar ---
  const main = document.querySelector('.page-main, .module-page');
  const side = document.getElementById('sidebar');
  if (main && side) {
    // A label without the count next to it (the steps left on "Setup guide", the number on a tab)
    const plainLabel = (el) => { const c = el.cloneNode(true); c.querySelectorAll('.side-num, .tab-count, .sr-only').forEach((x) => x.remove()); return c.textContent.trim(); };
    const guildName = side.dataset.guild || document.querySelector('.guild-head .page-title')?.textContent.trim() || '';
    const home = side.querySelector('.side-top .side-link');
    const cur = side.querySelector('.side-link.current');
    const parts = [];
    if (guildName && home) parts.push({ label: guildName, href: home.getAttribute('href') });
    if (cur) {
      const sec = cur.closest('.side-sec');
      if (sec) parts.push({ label: sec.querySelector('.side-group').textContent.trim(), href: home && home.getAttribute('href') + '#group-' + sec.dataset.key });
      if (cur !== home) parts.push({ label: plainLabel(cur), href: cur.getAttribute('href') });
    }
    // titles like "Economy / Store": the links move into the crumbs, the title keeps only the last part
    const h1 = main.querySelector('h1.page-title');
    const links = h1 ? [...h1.querySelectorAll('a.crumb-link')] : [];
    if (links.length) {
      const clean = (t) => t.replace(/^[‹<\s]+/, '').trim();
      const have = new Set(parts.map((p) => p.label.toLowerCase()));
      links.forEach((a) => { const l = clean(a.textContent); if (l !== 'Modules' && !have.has(l.toLowerCase())) { parts.push({ label: l, href: a.getAttribute('href') }); have.add(l.toLowerCase()); } });
      const last = h1.textContent.split('/').pop().trim();
      if (last) { h1.textContent = last; if (!have.has(last.toLowerCase())) parts.push({ label: last }); }
    }
    const extra = main.querySelector('[data-crumb]');
    if (extra) parts.push({ label: extra.dataset.crumb });
    const tabLabel = () => { const t = main.querySelector('.tab.active'); return t ? plainLabel(t) : undefined; };
    if (parts.length > 1 || (parts.length && tabLabel())) {
      const nav = document.createElement('nav');
      nav.className = 'crumbs-bar'; nav.setAttribute('aria-label', 'You are here');
      const draw = () => {
        const t = tabLabel();
        const all = t && main.querySelectorAll('.tab').length > 1 ? parts.concat({ label: t }) : parts;
        nav.innerHTML = all.map((p, n) => (n === all.length - 1 || !p.href ? `<span${n === all.length - 1 ? ' aria-current="page"' : ''}>${esc(p.label)}</span>` : `<a href="${esc(p.href)}">${esc(p.label)}</a>`))
          .join(`<span class="crumb-sep">${IC('chevron')}</span>`);
      };
      draw();
      main.prepend(nav);
      main.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => setTimeout(draw)));
    }
  }
  document.documentElement.classList.remove('crumbs-soon');

  // --- 4. arriving via a link to one setting (#set-key): open its tab, scroll to it, light it up ---
  const showSetting = () => {
    const m = /^#set-([\w-]+)$/.exec(location.hash);
    if (!m) return;
    const field = document.querySelector(`[data-key="${m[1]}"]`);
    if (!field) return;
    const pane = field.closest('.tab-panel');
    if (pane && pane.hidden) document.querySelector(`button.tab[data-tab="${CSS.escape(pane.dataset.tab)}"]`)?.click();
    setTimeout(() => {
      field.scrollIntoView({ block: 'center', behavior: 'smooth' });
      field.classList.remove('flash-field'); void field.offsetWidth; field.classList.add('flash-field');
      field.querySelector('input:not([type=hidden]), select, textarea, .combo-btn')?.focus({ preventScroll: true });
    }, 60);
  };
  window.addEventListener('hashchange', showSetting);
  showSetting();

  // --- 5. quick jump (Ctrl+K / ⌘K; "/" where the page has no side menu search; the search button on phones) ---
  // One index (src/dashboard/findindex.js) of every page, tab, setting, command, server and account page this member
  // may open; the matcher is /static/find.js (the same file ranks the home's settings search on the server). A dialog
  // with a combobox and a grouped listbox: arrows move, Enter opens, Esc closes and gives the focus back, Tab stays
  // inside. Recent picks are kept in this browser only.
  const gid = (/^\/servers\/(\d+)/.exec(location.pathname) || /\/servers\/(\d+)/.exec(document.querySelector('#sidebar .side-top a')?.getAttribute('href') || '') || [])[1];
  const csrf = document.querySelector('meta[name="csrf"]')?.content;
  const loggedIn = Boolean(document.querySelector('[data-quickjump]'));
  const html = document.documentElement;
  const KIND = { page: 'Page', module: 'Module', tab: 'Tab', setting: 'Setting', action: 'Action', command: 'Command', server: 'Server', account: 'Account' };
  const ICON = { page: 'grid', module: 'sliders', tab: 'sliders', setting: 'gear', action: 'activity', command: 'terminal', server: 'server', account: 'user' };
  const ver = encodeURIComponent((document.querySelector('script[src*="/static/app.js"]')?.getAttribute('src') || '').split('v=')[1] || '');
  // the matcher is loaded the first time a search is used (no weight on pages where nobody searches)
  let finder = null;
  const loadFinder = () => finder || (finder = new Promise((resolve, reject) => {
    if (window.GFind) return resolve(window.GFind);
    const s = document.createElement('script');
    s.src = `/static/find.js${ver ? `?v=${ver}` : ''}`; s.async = true;
    s.onload = () => (window.GFind ? resolve(window.GFind) : reject(new Error('no finder')));
    s.onerror = () => { finder = null; reject(new Error('finder failed')); };
    document.head.appendChild(s);
  }));
  // the index: this site's part (account pages, commands, servers) and, on a server page, the server's part
  let indexP = null;
  const getJson = (url) => fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  // logged out: the public pages and the look (the server and account parts need a login)
  const LOCAL = [['/commands', 'All commands', 'command list help'], ['/quickstart', 'Quickstart', 'guide help start how'], ['/changelog', 'What’s new', 'changelog updates version'], ['/privacy', 'Privacy', 'data'], ['/terms', 'Terms', 'rules'], ['/login', 'Log in with Discord', 'sign in account servers']]
    .map(([href, label, words]) => ({ id: `acct:${href}`, kind: 'account', label, hint: 'Public page', words, href }))
    .concat([{ id: 'look:panel', kind: 'action', label: 'Accessibility options and themes', hint: 'Your look', words: 'theme dark light amoled text size dyslexia font contrast spacing compact', look: 'panel' },
      { id: 'look:toggle', kind: 'action', label: 'Switch dark / light', hint: 'Your look', words: 'dark mode light mode colours', look: 'toggle' }]);
  const loadIndex = () => indexP || (indexP = !loggedIn ? loadFinder().catch(() => null).then(() => LOCAL.slice()) : Promise.all([gid ? getJson(`/servers/${gid}/search-index.json`) : Promise.resolve([]), getJson('/find/site.json'), loadFinder().catch(() => null)])
    .then(([server, site]) => {
      const seen = new Set(); const out = [];
      for (const it of [...(Array.isArray(server) ? server : []), ...(Array.isArray(site) ? site : [])]) {
        if (!it || !it.id || seen.has(it.id)) continue;
        if (typeof it.href === 'string' && it.href[0] === '@') it.href = `/servers/${gid}${it.href.slice(1)}`; // the server sends its addresses short
        if (it.kind === 'server' && gid && it.id === `srv:${gid}`) it.hint = 'This server';
        seen.add(it.id); out.push(it);
      }
      return out;
    }));
  // Recent picks, per server (or "site" off the server pages), at most 8, in this browser only
  const RECENT_KEY = 'qj-recent';
  const recentAll = () => { try { const r = JSON.parse(localStorage.getItem(RECENT_KEY) || '{}'); return r && typeof r === 'object' && !Array.isArray(r) ? r : {}; } catch (e) { return {}; } };
  const recentIds = () => { const r = recentAll()[gid || 'site']; return Array.isArray(r) ? r.filter((x) => typeof x === 'string').slice(0, 8) : []; };
  const remember = (it) => {
    if (!it || !it.id || it.look) return;
    try {
      const all = recentAll(); const scope = gid || 'site';
      all[scope] = [it.id, ...(Array.isArray(all[scope]) ? all[scope] : []).filter((x) => x !== it.id)].slice(0, 8);
      const keys = Object.keys(all); if (keys.length > 20) delete all[keys[0]]; // a few servers, not every server ever opened
      localStorage.setItem(RECENT_KEY, JSON.stringify(all));
    } catch (e) { /* storage blocked: nothing is remembered */ }
  };

  let dialog, box, input, listEl, live, closeBtn, index = null, flat = [], active = -1, opener = null, query = '';
  const calm = () => html.hasAttribute('data-a11y-calm') || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const build = () => {
    dialog = document.createElement('div');
    dialog.className = 'qj'; dialog.hidden = true;
    dialog.innerHTML = `<div class="qj-backdrop" data-qj-close></div><div class="qj-box" role="dialog" aria-modal="true" aria-labelledby="qj-title">
      <h2 class="sr-only" id="qj-title">Quick jump</h2>
      <div class="qj-input">${IC('search')}<input type="text" id="qj-input" role="combobox" aria-expanded="true" aria-controls="qj-list" aria-autocomplete="list" aria-describedby="qj-help"
        placeholder="Search pages, settings, commands…" aria-label="Search pages, settings, commands and servers" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
        <button type="button" class="qj-close" data-qj-close aria-label="Close the quick jump">${IC('x')}</button></div>
      <div class="qj-list" id="qj-list" role="listbox" aria-label="Results"></div>
      <p class="sr-only" id="qj-live" aria-live="polite" aria-atomic="true"></p>
      <div class="qj-foot" id="qj-help"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Esc</kbd> close</span><span><kbd>Ctrl</kbd><kbd>K</kbd> anywhere</span></div></div>`;
    document.body.appendChild(dialog);
    box = dialog.querySelector('.qj-box');
    input = dialog.querySelector('input');
    listEl = dialog.querySelector('.qj-list');
    live = dialog.querySelector('#qj-live');
    closeBtn = dialog.querySelector('.qj-close');
    dialog.addEventListener('click', (e) => { if (e.target.closest('[data-qj-close]')) close(); });
    input.addEventListener('input', () => { query = input.value; search(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Home' && e.ctrlKey) { e.preventDefault(); setActive(0); }
      else if (e.key === 'End' && e.ctrlKey) { e.preventDefault(); setActive(flat.length - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); run(flat[active]); }
    });
    // Tab stays inside the dialog (the box and the close button)
    dialog.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key !== 'Tab') return;
      const stops = [input, closeBtn];
      const at = stops.indexOf(document.activeElement);
      e.preventDefault();
      stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    });
    listEl.addEventListener('click', (e) => { const o = e.target.closest('[data-n]'); if (o) run(flat[Number(o.dataset.n)]); });
    listEl.addEventListener('mousemove', (e) => { const o = e.target.closest('[data-n]'); if (o && Number(o.dataset.n) !== active) setActive(Number(o.dataset.n), false); });
  };
  const skeleton = () => {
    listEl.setAttribute('aria-busy', 'true');
    listEl.innerHTML = `<div class="qj-skel" aria-hidden="true">${'<span class="sk-row"><i class="sk-ic"></i><i class="sk-line"></i></span>'.repeat(5)}</div>`;
    live.textContent = 'Loading…';
  };
  const where = (it) => it.hint || '';
  function search() {
    if (!index) { skeleton(); return; }
    listEl.removeAttribute('aria-busy');
    const q = query.trim();
    let groups = [];
    if (!q) {
      // nothing typed: recent picks first, then the main pages and a few actions
      const byId = new Map(index.map((it) => [it.id, it]));
      const recent = recentIds().map((id) => byId.get(id)).filter(Boolean);
      const rset = new Set(recent.map((it) => it.id));
      if (recent.length) groups.push({ kind: 'recent', label: 'Recent', items: recent });
      const att = index.find((it) => it.id === 'page:attention');
      const pages = index.filter((it) => (it.kind === 'page' || (it.kind === 'account' && !gid)) && !rset.has(it.id) && it !== att).slice(0, gid ? 8 : 6);
      if (att && !rset.has(att.id)) pages.unshift(att);
      if (pages.length) groups.push({ kind: 'page', label: gid ? 'Pages' : 'Your account', items: pages });
      if (!gid) { const sv = index.filter((it) => it.kind === 'server').slice(0, 6); if (sv.length) groups.push({ kind: 'server', label: 'Servers', items: sv }); }
      const acts = index.filter((it) => it.kind === 'action' && !it.toggle && !rset.has(it.id)).slice(0, 4);
      if (acts.length) groups.push({ kind: 'action', label: 'Actions', items: acts });
    } else if (window.GFind) {
      const recent = {}; recentIds().forEach((id, n) => { recent[id] = n; });
      groups = window.GFind.group(window.GFind.search(index, q, { recent, limit: 60 }));
    }
    paint(groups);
  }
  function paint(groups) {
    flat = [];
    if (!groups.length) {
      active = -1;
      input.removeAttribute('aria-activedescendant');
      listEl.innerHTML = `<div class="qj-empty" role="presentation">${IC('search')}<b>Nothing found for “${esc(query.trim())}”</b>
        <span>Try a shorter word, or a word from what it does: “log”, “welcome”, “timeout”. Commands start with /, like /ban.</span>${gid ? '' : '<span>On a server page this box also finds that server’s settings.</span>'}</div>`;
      live.textContent = query.trim() ? 'No results' : '';
      return;
    }
    let n = 0;
    listEl.innerHTML = groups.map((g, gi) => `<div class="qj-group" role="group" aria-labelledby="qj-g${gi}"><div class="qj-ghead" id="qj-g${gi}" role="presentation">${esc(g.label)}</div>${g.items.map((it) => {
      flat.push(it);
      const i = n++;
      const state = it.kind === 'module' ? `<span class="qj-state ${it.on ? 'on' : ''}">${it.on ? 'On' : 'Off'}</span>` : it.value ? `<span class="qj-val">${esc(it.value)}</span>` : '';
      return `<div class="qj-opt" role="option" id="qj-o${i}" data-n="${i}" aria-selected="false">
        <span class="qj-ic">${IC(ICON[it.kind] || 'grid')}</span>
        <span class="qj-text"><b>${esc(it.label)}</b>${where(it) ? `<span>${esc(where(it))}</span>` : ''}</span>${state}
        <span class="qj-kind">${KIND[it.kind] || ''}</span></div>`;
    }).join('')}</div>`).join('');
    live.textContent = `${flat.length} result${flat.length === 1 ? '' : 's'}`;
    setActive(0, false);
  }
  function setActive(i, scroll = true) {
    if (!flat.length) return;
    active = Math.max(0, Math.min(flat.length - 1, i));
    listEl.querySelectorAll('[role="option"]').forEach((o) => { const on = Number(o.dataset.n) === active; o.classList.toggle('active', on); o.setAttribute('aria-selected', on ? 'true' : 'false'); });
    input.setAttribute('aria-activedescendant', `qj-o${active}`);
    if (scroll) listEl.querySelector(`#qj-o${active}`)?.scrollIntoView({ block: 'nearest', behavior: calm() ? 'instant' : 'auto' });
  }
  function move(d) { if (flat.length) setActive((active + d + flat.length) % flat.length); }
  function run(it) {
    if (!it) return;
    remember(it);
    if (it.look === 'toggle') { close(); document.getElementById('theme-toggle')?.click(); return; }
    if (it.look === 'panel') {
      close(false);
      const small = window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
      if (small && !document.body.classList.contains('side-open')) document.getElementById('menu-toggle')?.click();
      setTimeout(() => document.getElementById('a11y-toggle')?.click(), 0);
      return;
    }
    if (it.toggle) {
      const f = document.createElement('form');
      f.method = 'post'; f.action = `/servers/${gid}/m/${it.toggle}/toggle`;
      const add = (n, v) => { const i = document.createElement('input'); i.type = 'hidden'; i.name = n; i.value = v; f.appendChild(i); };
      add('_csrf', csrf || ''); add('back', location.pathname + location.search);
      if (it.enable) add('enabled', 'on');
      document.body.appendChild(f); f.submit(); return;
    }
    if (it.href) {
      const url = new URL(it.href, location.origin);
      close(false);
      if (url.pathname === location.pathname && url.search === location.search && url.hash) { if (location.hash === url.hash) showSetting(); else location.hash = url.hash; if (url.hash === '#attention') document.getElementById('attention')?.scrollIntoView({ behavior: calm() ? 'instant' : 'smooth' }); }
      else location.href = it.href;
    }
  }
  async function open() {
    if (!dialog) build();
    if (!dialog.hidden) { input.focus(); return; }
    opener = document.activeElement;
    dialog.hidden = false;
    document.body.classList.add('qj-open');
    input.value = ''; query = '';
    input.focus();
    if (!index) {
      skeleton();
      index = await loadIndex();
      if (!window.GFind) await loadFinder().catch(() => null);
    }
    if (!dialog.hidden) search();
  }
  function close(giveBack = true) {
    const wasOpen = dialog && !dialog.hidden;
    if (dialog) dialog.hidden = true;
    document.body.classList.remove('qj-open');
    if (giveBack && wasOpen && opener && opener !== document.body && document.contains(opener) && opener.getClientRects().length) opener.focus();
    opener = null;
  }
  const typing = (el) => el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); if (dialog && !dialog.hidden) close(); else open(); return; }
    // "/" opens the quick jump where the page has no side menu search (there "/" keeps focusing that box)
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(document.activeElement) && !document.getElementById('side-search') && (!dialog || dialog.hidden)) { e.preventDefault(); open(); }
  });
  document.querySelectorAll('[data-quickjump]').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); open(); }));

  // --- 6. the home's search box finds settings too: the tiles filter as before, the matching settings list under the
  // box, from the same index. The index is fetched once, when the box is first used.
  const setForm = document.querySelector('form[data-setsearch]');
  const hits = document.querySelector('[data-set-hits]');
  if (setForm && hits && gid) {
    const box2 = setForm.querySelector('input[name="q"]');
    const listH = hits.querySelector('[data-set-list]');
    const countH = hits.querySelector('[data-set-count]');
    let setIndex = null; let timer = null;
    const none = (q) => { const p = document.createElement('p'); p.className = 'muted small set-hits-none'; p.textContent = `No setting matches “${q}”. Try a shorter word, or a word from what the setting does (“log”, “welcome”, “timeout”).`; return p; };
    const draw = () => {
      const q = box2.value.trim();
      hits.querySelector('.set-hits-none')?.remove();
      if (q.length < 2) { hits.hidden = true; listH.innerHTML = ''; return; }
      hits.hidden = false;
      if (!setIndex || !window.GFind) {
        hits.setAttribute('aria-busy', 'true'); countH.textContent = 'Searching…';
        listH.innerHTML = '<li class="sk-row" aria-hidden="true"><i class="sk-line"></i></li>'.repeat(3);
        return;
      }
      hits.removeAttribute('aria-busy');
      const found = window.GFind.search(setIndex, q, { kinds: ['setting', 'tab'], limit: 40 }).map((r) => r.item);
      countH.textContent = found.length ? `${found.length} found` : 'none found';
      listH.innerHTML = found.slice(0, 12).map((h) => `<li><a href="${esc(h.href)}" data-qid="${esc(h.id)}"><b>${esc(h.label)}</b><span class="muted small">${esc(h.hint || '')}</span></a>${h.value ? `<span class="set-val">${esc(h.value)}</span>` : ''}</li>`).join('')
        + (found.length > 12 ? `<li class="set-more"><button type="button" class="link-btn small" data-qj-more>Show all ${found.length} in the quick jump</button></li>` : '');
      if (!found.length) hits.appendChild(none(q));
    };
    const ensure = () => {
      if (setIndex) return;
      loadIndex().then((all) => { setIndex = all.filter((it) => it.kind === 'setting' || it.kind === 'tab'); return loadFinder(); }).then(draw).catch(() => { countH.textContent = 'Search isn’t available right now.'; hits.removeAttribute('aria-busy'); });
    };
    box2.addEventListener('focus', ensure, { once: true });
    box2.addEventListener('input', () => { ensure(); clearTimeout(timer); timer = setTimeout(draw, 120); });
    setForm.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); ensure(); draw(); hits.querySelector('a')?.focus(); });
    hits.addEventListener('click', (e) => {
      const a = e.target.closest('a[data-qid]');
      if (a && setIndex) remember(setIndex.find((it) => it.id === a.dataset.qid));
      if (e.target.closest('[data-qj-more]')) { const q = box2.value; open().then(() => { input.value = q; query = q; search(); }); }
    });
    if (box2.value.trim().length >= 2) { ensure(); }
  }
})();

// Server-side filter forms (tickets): selects apply at once, search on Enter
document.querySelectorAll('form[data-autosubmit]').forEach((form) => {
  form.querySelectorAll('select').forEach((s) => s.addEventListener('change', () => form.requestSubmit()));
});

// ---------- confirm questions and auto-submit without inline code (the security policy blocks onclick="") ----------
(() => {
  // A button or form with data-confirm="question?" asks first. Bulk bars ask themselves (they count the picked items).
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (form.closest('[data-bulk-bar], .bulkbar') && form.closest('[data-bulk-name]')) return;
    const text = e.submitter?.dataset.confirm || form.dataset.confirm;
    if (text && !window.confirm(text)) e.preventDefault();
  }, true);
  document.addEventListener('change', (e) => {
    if (e.target.matches('select[data-submit-on-change], input[data-submit-on-change]') && e.target.form) e.target.form.submit();
  });
  // A button with data-ask-reason="question" asks for a short text and sends it as "reason"
  document.addEventListener('submit', (e) => {
    const q = e.submitter?.dataset.askReason;
    if (!q || e.defaultPrevented) return;
    const answer = window.prompt(q, '');
    if (answer === null) { e.preventDefault(); return; }
    const field = e.target.querySelector('[name=reason]');
    if (field) field.value = answer.slice(0, 300);
  });
})();

// "← Back" links go to the previous page when there is one
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-history-back]');
  if (a && history.length > 1 && document.referrer.startsWith(location.origin)) { e.preventDefault(); history.back(); }
});


// ---------- one menu button, one drawer ----------
// At 900 px and narrower the top bar holds the bot's name and one menu button. That button opens the side menu as a
// drawer: the page links first, then the links of the top bar (#topnav) and, always in view at the bottom, theme,
// accessibility and log in / out (#topmenu). The two blocks are moved between the bar and the drawer when the width
// crosses 900 px, so every control exists once. Esc and the close button close the drawer and give the focus back to
// the menu button; Tab stays inside the open drawer.
(function () {
  const btn = document.getElementById('menu-toggle');
  const nav = document.querySelector('.topbar nav');
  if (!btn || !nav) return;
  let side = document.getElementById('sidebar');
  let backdrop = document.getElementById('side-backdrop');
  if (!side) { // a page that brought no side menu: an empty drawer for the blocks of the top bar
    side = document.createElement('aside');
    side.className = 'sidebar site-sidebar drawer-only'; side.id = 'sidebar'; side.setAttribute('aria-label', 'Menu');
    document.body.appendChild(side);
  }
  if (!backdrop) { backdrop = document.createElement('div'); backdrop.className = 'side-backdrop'; backdrop.id = 'side-backdrop'; document.body.appendChild(backdrop); }
  const blocks = [document.getElementById('topnav'), document.getElementById('topmenu')].filter(Boolean);
  const close = document.createElement('button');
  close.type = 'button'; close.className = 'drawer-close'; close.setAttribute('aria-label', 'Close the menu');
  close.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-x"/></svg>';
  side.prepend(close);
  const small = window.matchMedia('(max-width: 900px)');
  const isOpen = () => document.body.classList.contains('side-open');
  // On a phone the accessibility options open inside the drawer, in place of the menu (they were a loose box at the top
  // of the screen, where the old header button was). The panel is moved into the drawer with the blocks of the top bar;
  // a closed drawer always comes back showing the menu.
  const a11yPanel = document.getElementById('a11y-panel');
  const a11yHome = a11yPanel && a11yPanel.parentNode;
  const closeA11y = () => {
    side.classList.remove('a11y-open');
    if (!a11yPanel || a11yPanel.hidden) return;
    a11yPanel.hidden = true;
    const t = document.getElementById('a11y-toggle'); if (t) t.setAttribute('aria-expanded', 'false');
  };
  // The bottom bar's Menu opens the same drawer (a link to the menu without scripts, a button here). Where the bar
  // shows, the top bar's own menu button is hidden on a phone, so the focus goes back to whichever button opened the
  // drawer.
  const openers = [...document.querySelectorAll('[data-menu-open]')];
  let opener = btn;
  openers.forEach((o) => { o.setAttribute('role', 'button'); o.setAttribute('aria-expanded', 'false'); });
  const setOpen = (yes, focus = true) => {
    if (!yes) closeA11y();
    document.body.classList.toggle('side-open', yes);
    btn.setAttribute('aria-expanded', yes ? 'true' : 'false');
    openers.forEach((o) => o.setAttribute('aria-expanded', yes ? 'true' : 'false'));
    if (!focus) return;
    const back = opener && opener.getClientRects().length ? opener : (openers.find((o) => o.getClientRects().length) || btn);
    if (yes) close.focus({ preventScroll: true }); else back.focus({ preventScroll: true });
  };
  openers.forEach((o) => {
    o.addEventListener('click', (e) => { if (!small.matches) return; e.preventDefault(); opener = o; setOpen(!isOpen()); });
    o.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); o.click(); } }); // a link that acts as a button: Space too
  });
  // A wide screen: the menu button sits on the left of the top bar and folds the side menu to a strip of icons and back.
  // The choice is remembered in this browser (the header applies it before the page paints). Only on pages that show a
  // side menu on a wide screen. In the strip a group of modules is one icon: it opens the menu again, at that group.
  const html = document.documentElement;
  const hasWide = Boolean(document.querySelector('.topbar[data-wide-side]'));
  const folded = () => html.hasAttribute('data-side-fold');
  const setFold = (yes) => {
    if (yes) html.setAttribute('data-side-fold', ''); else html.removeAttribute('data-side-fold');
    try { localStorage.setItem('side-fold', yes ? '1' : '0'); } catch (e) { /* storage blocked: it works on this page */ }
    btn.setAttribute('aria-expanded', yes ? 'false' : 'true');
  };
  const place = () => {
    closeA11y(); // the panel changes place: it starts closed there
    if (small.matches) { blocks.forEach((b) => side.appendChild(b)); if (a11yPanel) side.appendChild(a11yPanel); btn.setAttribute('aria-expanded', isOpen() ? 'true' : 'false'); }
    else { blocks.forEach((b) => nav.appendChild(b)); if (a11yPanel) a11yHome.appendChild(a11yPanel); if (isOpen()) setOpen(false, false); btn.setAttribute('aria-expanded', folded() ? 'false' : 'true'); }
  };
  place();
  if (small.addEventListener) small.addEventListener('change', place); else small.addListener(place);
  btn.addEventListener('click', () => {
    if (!small.matches) { if (hasWide) setFold(!folded()); return; } // a wide screen: full menu ↔ strip of icons
    opener = btn;
    setOpen(!isOpen());
  });
  side.addEventListener('click', (e) => {
    const sum = e.target.closest('.side-sec > summary');
    if (!sum || small.matches || !hasWide || !folded()) return;
    e.preventDefault(); // in the strip a group icon opens the full menu at that group
    setFold(false);
    sum.parentElement.open = true;
    sum.focus({ preventScroll: true });
    side.scrollTop = Math.max(0, sum.offsetTop - 80); // inside the menu only: the page itself stays where it is
  });
  close.addEventListener('click', () => setOpen(false));
  backdrop.addEventListener('click', () => setOpen(false, false));
  side.addEventListener('click', (e) => { if (isOpen() && e.target.closest('a')) setOpen(false, false); });
  // "Jump to…" hands over to its own panel (the accessibility options open inside the drawer)
  side.addEventListener('click', (e) => { if (isOpen() && e.target.closest('[data-quickjump]')) setOpen(false, false); });
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') { if (side.classList.contains('a11y-open')) return; e.preventDefault(); setOpen(false); return; } // with the options open, Esc goes back to the menu first
    if (e.key !== 'Tab') return;
    const items = [...side.querySelectorAll('a[href], button, input, select, summary')].filter((el) => !el.disabled && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    if (!items.length) return;
    const first = items[0]; const last = items[items.length - 1];
    if (!side.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
})();

// ---------- text boxes on touch screens grow by themselves (and have no drag handle: see the style sheet) ----------
// On a phone a swipe over the drag handle resized the box instead of scrolling the page. With a touch screen the handle is
// gone, and a box is as tall as its text, up to half the screen; past that it scrolls inside. Every textarea on the site,
// also ones that appear later (a new row, a tab or a section that opens).
(function () {
  if (!window.matchMedia || !window.matchMedia('(pointer: coarse)').matches) return;
  const most = () => Math.max(160, Math.round(window.innerHeight * 0.5));
  const fit = (ta) => {
    if (!ta.getClientRects().length) return; // not on screen now (a closed tab or section): fitted when it shows
    ta.classList.add('autogrow');
    ta.style.height = 'auto';
    const want = ta.scrollHeight + (ta.offsetHeight - ta.clientHeight);
    const cap = most();
    ta.style.height = Math.min(want, cap) + 'px';
    ta.classList.toggle('at-max', want > cap);
  };
  const all = (root) => { if (root && root.querySelectorAll) root.querySelectorAll('textarea').forEach(fit); };
  document.addEventListener('input', (e) => { if (e.target && e.target.tagName === 'TEXTAREA') fit(e.target); });
  document.addEventListener('focusin', (e) => { if (e.target && e.target.tagName === 'TEXTAREA') fit(e.target); });
  document.addEventListener('toggle', (e) => all(e.target), true);
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('.tab, [data-tab], summary')) setTimeout(() => all(document), 0); });
  window.addEventListener('resize', () => all(document));
  new MutationObserver((list) => {
    for (const m of list) m.addedNodes.forEach((n) => { if (n.nodeType !== 1) return; if (n.tagName === 'TEXTAREA') fit(n); else all(n); });
  }).observe(document.body, { childList: true, subtree: true });
  all(document);
})();

// ---------- accessibility options (saved in this browser) ----------
(function () {
  const toggle = document.getElementById('a11y-toggle');
  const panel = document.getElementById('a11y-panel');
  if (!toggle || !panel) return;
  const html = document.documentElement;
  const KEYS = ['font', 'space', 'contrast', 'clear', 'calm', 'left'];
  const read = () => {
    const a = {};
    if (html.getAttribute('data-a11y-font') === 'dys') a.font = 'dys';
    const size = html.getAttribute('data-a11y-size'); if (size) a.size = size;
    ['space', 'contrast', 'clear', 'calm', 'left'].forEach((k) => { if (html.hasAttribute('data-a11y-' + k)) a[k] = true; });
    return a;
  };
  const sync = () => {
    const a = read();
    panel.querySelectorAll('input[data-a11y]').forEach((c) => { c.checked = c.dataset.a11y === 'font' ? a.font === 'dys' : !!a[c.dataset.a11y]; });
    const sel = panel.querySelector('select[data-a11y="size"]'); if (sel) sel.value = a.size || '';
  };
  const save = () => { try { localStorage.setItem('a11y', JSON.stringify(read())); } catch (e) { /* storage blocked: the option still works on this page */ } };
  const showAll = () => document.querySelectorAll('[data-count], .chat, .life, .demo').forEach((el) => { el.classList.add('is-in'); if (el.dataset.count) el.textContent = Number(el.dataset.count).toLocaleString('en-GB'); });
  const set = (key, on, value) => {
    if (key === 'font') { if (on) html.setAttribute('data-a11y-font', 'dys'); else html.removeAttribute('data-a11y-font'); }
    else if (key === 'size') { if (value) html.setAttribute('data-a11y-size', value); else html.removeAttribute('data-a11y-size'); }
    else if (on) html.setAttribute('data-a11y-' + key, ''); else html.removeAttribute('data-a11y-' + key);
    if (key === 'calm' && on) showAll();
    save();
  };
  panel.addEventListener('change', (e) => {
    const t = e.target; if (!t.dataset || !t.dataset.a11y) return;
    if (t.dataset.a11y === 'size') set('size', false, t.value); else set(t.dataset.a11y, t.checked);
  });
  panel.querySelector('[data-a11y-reset]').addEventListener('click', () => {
    KEYS.forEach((k) => set(k, false)); set('size', false, ''); sync();
  });
  // On a phone the panel sits inside the menu drawer (the drawer script moves it); the drawer then shows the options in
  // place of the menu, and "Back to the menu" (or Esc) brings the menu back
  const drawer = () => panel.closest('.sidebar');
  const open = (yes) => {
    panel.hidden = !yes; toggle.setAttribute('aria-expanded', yes ? 'true' : 'false');
    const d = drawer(); if (d) { d.classList.toggle('a11y-open', yes); if (yes) d.scrollTop = 0; }
    if (yes) { sync(); const f = panel.querySelector('input[name="look-mode"]:checked') || panel.querySelector('input'); if (f) f.focus({ preventScroll: true }); } // the picked light/dark choice (arrow keys move through the choices)
  };
  const back = panel.querySelector('[data-a11y-back]');
  if (back) back.addEventListener('click', (e) => { e.stopPropagation(); open(false); toggle.focus({ preventScroll: true }); });
  toggle.addEventListener('click', () => open(panel.hidden));
  // on a phone the accessibility button lives in the menu: focus goes back to whatever is on screen
  // At 900 px and narrower the button sits in the drawer, which is closed by then: the menu button gets the focus
  const onScreen = (el) => Boolean(el.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden';
  const giveFocusBack = () => { (onScreen(toggle) ? toggle : document.getElementById('menu-toggle') || toggle).focus(); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { open(false); giveFocusBack(); } });
  document.addEventListener('click', (e) => { if (!panel.hidden && !panel.contains(e.target) && !toggle.contains(e.target) && e.target.isConnected) open(false); });
  // reduced motion chosen on this site counts like the browser setting
  if (html.hasAttribute('data-a11y-calm')) showAll();
})();

// A search box that used to grab focus on load now does it only on a big screen with a mouse. On a phone it opened the keyboard and scrolled the page past the heading.
(function () {
  var box = document.querySelector('[data-focus-big]');
  if (box && window.matchMedia && window.matchMedia('(min-width: 700px) and (hover: hover)').matches) box.focus({ preventScroll: true });
})();

// Tab pills are one row that scrolls sideways when it does not fit (a phone, or many tabs). This part brings the
// selected tab into view (on load, and when a tab is picked), tells the styles which side has more tabs (for the fade),
// keeps what a screen reader hears in step with the selected tab, and adds the arrow keys to rows of tab buttons.
// Without scripts the row still scrolls by hand.
(function () {
  var rows = Array.prototype.slice.call(document.querySelectorAll('.tabs'));
  if (!rows.length) return;
  var calm = function () { return document.documentElement.hasAttribute('data-a11y-calm') || Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); };
  var edges = function (row) {
    var max = row.scrollWidth - row.clientWidth;
    row.toggleAttribute('data-more-left', max > 2 && row.scrollLeft > 2);
    row.toggleAttribute('data-more-right', max > 2 && row.scrollLeft < max - 2);
  };
  // the tab in the middle of the row (the row is its offset parent, so these numbers do not depend on the text size option)
  var show = function (row, tab, smooth) {
    if (!tab || row.scrollWidth <= row.clientWidth + 2) return;
    var left = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2));
    if (Math.abs(left - row.scrollLeft) < 1) return;
    if (smooth && !calm() && row.scrollTo) row.scrollTo({ left: left, behavior: 'smooth' }); else row.scrollLeft = left;
  };
  var selected = function (row) { return row.querySelector('.tab.active'); };
  var announce = function (row) {
    if (row.getAttribute('role') !== 'tablist') return;
    Array.prototype.forEach.call(row.querySelectorAll('.tab'), function (t) { t.setAttribute('aria-selected', t.classList.contains('active') ? 'true' : 'false'); });
  };
  rows.forEach(function (row) {
    announce(row); show(row, selected(row), false); edges(row);
    row.addEventListener('scroll', function () { edges(row); }, { passive: true });
    // a picked tab: the page's own tab script marks it first, then it is brought into view and announced
    row.addEventListener('click', function (e) {
      var tab = e.target.closest && e.target.closest('.tab');
      if (tab) setTimeout(function () { announce(row); show(row, tab, true); }, 0);
    });
    if (row.getAttribute('role') === 'tablist') {
      row.addEventListener('keydown', function (e) {
        var tabs = Array.prototype.slice.call(row.querySelectorAll('.tab'));
        var at = tabs.indexOf(document.activeElement);
        if (at === -1 || e.altKey || e.ctrlKey || e.metaKey) return;
        var to = e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
        if (to === -1) return;
        e.preventDefault();
        tabs[to].focus(); tabs[to].click();
      });
    }
  });
  var again = function () { rows.forEach(function (row) { edges(row); }); };
  window.addEventListener('resize', again);
  // fonts that arrive late and the text size option change how wide the row is
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { rows.forEach(function (row) { show(row, selected(row), false); edges(row); }); });
  if (window.ResizeObserver) { var ro = new ResizeObserver(again); rows.forEach(function (row) { ro.observe(row); }); }
})();

// The first-setup pop-up on the server overview (administrators only, once per server). A native <dialog> opened as a
// modal: the browser moves the focus in, keeps it inside, closes on Esc and gives the focus back. Closing it in any way
// tells the server, so it is not shown again for this server.
(function () {
  var pop = document.getElementById('setup-pop');
  if (!pop || typeof pop.showModal !== 'function') return;
  var url = pop.getAttribute('data-seen-url');
  var meta = document.querySelector('meta[name="csrf"]');
  var told = false;
  var seen = function () {
    if (told || !url) return;
    told = true;
    var body = new URLSearchParams({ _csrf: meta ? meta.getAttribute('content') : '' });
    try { if (navigator.sendBeacon && navigator.sendBeacon(url, body)) return; } catch (e) { /* no beacon: the request below does it */ }
    try { fetch(url, { method: 'POST', body: body, credentials: 'same-origin', keepalive: true }).catch(function () {}); } catch (e) { /* it shows once more next time */ }
  };
  pop.addEventListener('close', function () { document.documentElement.classList.remove('pop-open'); seen(); });
  Array.prototype.forEach.call(pop.querySelectorAll('[data-pop-close]'), function (b) { b.addEventListener('click', function () { pop.close(); }); });
  // a link in the pop-up leaves the page: that counts as closing it
  Array.prototype.forEach.call(pop.querySelectorAll('a[href]'), function (a) { a.addEventListener('click', seen); });
  // a click next to the box (on the dimmed page) closes it too
  pop.addEventListener('click', function (e) { if (e.target === pop) pop.close(); });
  try { pop.showModal(); document.documentElement.classList.add('pop-open'); } catch (e) { /* already open, or not allowed: the banner is still there */ }
})();

// ---------- Simple setup ----------
// A link with data-simple-setup (on a module page that is off, the central Simple setup page and the setup guide) opens
// the module's Simple setup form in a pop-up: the same form the link opens as a page without scripts, fetched from the
// server (…?part=1). A native <dialog> opened as a modal, like the setup guide's pop-up: the focus moves to the title,
// stays inside, Esc closes it and the focus goes back to the link. Closing (the cross, Cancel, Esc) changes nothing.
// A click next to the box does NOT close it, so what was typed is not lost by a stray click. Confirm sends the form; an
// error comes back as the same form with the messages and what was typed, and the pop-up stays open.
(function () {
  if (typeof HTMLDialogElement === 'undefined' || !window.fetch || !window.URLSearchParams) return; // the links work as pages
  var root = document.documentElement;
  var opener = null;
  var loading = false;

  var labelOf = function (box) {
    var l = box.querySelector('label, .ss-label');
    return l ? l.textContent.replace(/\(needed[^)]*\)/, '').trim() : 'a setting';
  };
  // Confirm stays disabled until every needed picker is filled ("Create a new channel" counts, with a name)
  var check = function (form) {
    var missing = [];
    Array.prototype.forEach.call(form.querySelectorAll('[data-ss-need]'), function (box) {
      var ok;
      var pick = box.querySelector('select[data-ss-pick]');
      if (pick) {
        var nameBox = box.querySelector('.ss-new input');
        ok = pick.value !== '' && (pick.value !== '__new__' || (nameBox && nameBox.value.trim() !== ''));
      } else {
        var picked = Array.prototype.filter.call(box.querySelectorAll('input[type=checkbox]'), function (c) { return c.checked; });
        var make = picked.some(function (c) { return c.value === '__new__'; });
        var named = box.querySelector('.ss-new input');
        ok = picked.length > 0 && (!make || picked.length > 1 || (named && named.value.trim() !== ''));
      }
      if (!ok) missing.push(labelOf(box));
    });
    var btn = form.querySelector('[data-ss-confirm]');
    var wait = form.querySelector('[data-ss-wait]');
    if (btn) btn.disabled = missing.length > 0 || form.hasAttribute('data-busy');
    if (wait) wait.textContent = missing.length ? 'Pick first: ' + missing.join(', ') + '.' : '';
  };
  // the name box of "Create a new channel" shows only while that is picked; the category only while a channel is made
  var toggles = function (form) {
    var any = false;
    Array.prototype.forEach.call(form.querySelectorAll('select[data-ss-pick]'), function (sel) {
      var box = form.querySelector('[data-ss-new="' + sel.id + '"]');
      if (box) { box.hidden = sel.value !== '__new__'; any = any || !box.hidden; }
    });
    Array.prototype.forEach.call(form.querySelectorAll('[data-ss-new-box]'), function (box) {
      var key = box.getAttribute('data-ss-new-box');
      var c = form.querySelector('input[type=checkbox][name="' + key + '"][value="__new__"]');
      box.hidden = !(c && c.checked); any = any || !box.hidden;
    });
    var cat = form.querySelector('[data-key="_category"]');
    if (cat) cat.hidden = !any;
  };

  var wire = function (pop) {
    Array.prototype.forEach.call(pop.querySelectorAll('[data-ss-close]'), function (b) { b.addEventListener('click', function () { pop.close(); }); });
    var form = pop.querySelector('form[data-ss-form]');
    if (!form) return;
    var refresh = function () { toggles(form); check(form); };
    form.addEventListener('input', function (e) {
      if (e.target.classList.contains('picker-filter')) {
        var q = e.target.value.toLowerCase();
        Array.prototype.forEach.call(e.target.closest('.picker').querySelectorAll('.picker-item'), function (item) { item.style.display = item.textContent.toLowerCase().indexOf(q) !== -1 ? '' : 'none'; });
        return;
      }
      refresh();
    });
    form.addEventListener('change', refresh);
    refresh();
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = form.querySelector('[data-ss-confirm]');
      if (form.hasAttribute('data-busy') || (btn && btn.disabled)) return;
      if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;
      form.setAttribute('data-busy', '');
      if (btn) btn.disabled = true;
      var wait = form.querySelector('[data-ss-wait]');
      if (wait) wait.textContent = 'Switching on…';
      var data = new URLSearchParams(new FormData(form));
      fetch(form.getAttribute('action'), { method: 'POST', body: data, credentials: 'same-origin', headers: { Accept: 'application/json, text/html' } })
        .then(function (res) {
          var type = res.headers.get('content-type') || '';
          if (type.indexOf('application/json') !== -1) return res.json().then(function (j) { if (j && j.ok) { pop.setAttribute('data-done', ''); location.assign(j.redirect || location.href); } });
          return res.text().then(function (html) {
            var wrap = document.createElement('div');
            wrap.innerHTML = html;
            var fresh = wrap.querySelector('dialog.ss-pop');
            if (!fresh) throw new Error(String(res.status));
            // the same form, with the messages and what was typed; the pop-up stays open
            pop.innerHTML = fresh.innerHTML;
            pop.setAttribute('data-state', fresh.getAttribute('data-state') || 'form');
            wire(pop);
            var errs = pop.querySelector('[data-ss-errors]') || pop.querySelector('.ss-status') || pop.querySelector('#ss-title');
            if (errs) errs.focus();
          });
        })
        .catch(function (err) {
          form.removeAttribute('data-busy');
          check(form);
          if (wait) wait.textContent = 'That didn’t work' + (err && /^\d+$/.test(err.message) ? ' (' + err.message + ')' : '') + '. Nothing was switched on. Reload the page and try again.';
        });
    });
  };

  var open = function (html, from) {
    var wrap = document.createElement('div');
    wrap.innerHTML = html;
    var pop = wrap.querySelector('dialog.ss-pop');
    if (!pop) return false;
    var old = document.getElementById('ss-pop');
    if (old) old.remove();
    document.body.appendChild(pop);
    opener = from;
    pop.addEventListener('close', function () {
      root.classList.remove('pop-open');
      pop.remove();
      if (opener && document.contains(opener)) opener.focus();
    });
    wire(pop);
    try { pop.showModal(); } catch (e) { pop.remove(); return false; }
    root.classList.add('pop-open');
    var title = pop.querySelector('#ss-title');
    if (title) title.focus();
    return true;
  };

  document.addEventListener('click', function (e) {
    var a = e.target.closest ? e.target.closest('a[data-simple-setup]') : null;
    if (!a || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (loading) return;
    loading = true;
    var url = new URL(a.getAttribute('href'), location.href);
    url.searchParams.set('part', '1');
    url.searchParams.set('back', location.pathname + location.search); // after Confirm, this page again (now showing it on)
    fetch(url.toString(), { credentials: 'same-origin', headers: { Accept: 'text/html' } })
      .then(function (res) { return res.ok ? res.text() : Promise.reject(new Error(String(res.status))); })
      .then(function (html) { if (!open(html, a)) location.assign(a.href); })
      .catch(function () { location.assign(a.href); }) // the page works without the pop-up
      .then(function () { loading = false; });
  });
})();

// ---------- the custom theme builder (src/dashboard/themebuilder.js) ----------
// The colour pickers and hex fields stay in step, ↑ ↓ and dragging reorder the 5 colours (a role on a colour follows it),
// "Apply fix" puts the nearest passing shade in that role, and after a short pause the page asks the server to measure
// (the registry's own maths) and paints the CSS mocks. Nothing is saved until Save; no picture is drawn on the server.
(function () {
  const form = document.querySelector('form[data-tb-preview]');
  if (!form) return;
  const url = form.getAttribute('data-tb-preview');
  const hexOk = (v) => /^#?[0-9a-fA-F]{6}$/.test(v.trim());
  const norm = (v) => '#' + v.trim().replace(/^#/, '').toLowerCase();
  const pickers = () => [...form.querySelectorAll('[data-tb-color]')];
  const hexes = () => [...form.querySelectorAll('[data-tb-hex]')];
  let timer = null; let busy = false; let again = false;
  const report = form.querySelector('[data-tb-report]');
  const nameNote = form.querySelector('[data-tb-name-note]');
  const nameNoteText = nameNote ? nameNote.textContent : '';
  const nojs = form.querySelector('[data-tb-nojs]');
  if (nojs) nojs.hidden = true; // the preview follows by itself
  const paint = (p) => {
    document.querySelectorAll('[data-tb-mock]').forEach((el) => { el.style.cssText = p.mocks[el.getAttribute('data-tb-mock')] || ''; });
    document.querySelectorAll('[data-tb-quote], [data-tb-rank]').forEach((el) => el.style.setProperty('--tb-ramp', p.gradient));
    document.querySelectorAll('[data-tb-plate]').forEach((el) => {
      const v = p[el.getAttribute('data-tb-plate')];
      el.style.background = v.plate; el.style.color = v.ink;
      const name = el.querySelector('.tb-quote-name'); if (name) name.style.color = v.soft;
    });
    const rank = document.querySelector('[data-tb-rank] .tb-rank-plate');
    if (rank) { rank.style.background = p.dark.plate; rank.style.color = p.dark.ink; }
    document.querySelectorAll('[data-tb-accent]').forEach((el) => { el.style.color = p.dark.accent; });
    document.querySelectorAll('[data-tb-accent-bg]').forEach((el) => { el.style.background = p.dark.accent; });
    document.querySelectorAll('[data-tb-accent-border]').forEach((el) => { el.style.borderColor = p.dark.accent; });
    document.querySelectorAll('[data-tb-embed]').forEach((el) => { el.style.borderLeftColor = p.embed; });
    if (report && typeof p.reportHtml === 'string') report.innerHTML = p.reportHtml; // the server's own template (escaped)
    if (nameNote) nameNote.textContent = p.nameProblem || nameNoteText;
  };
  const measure = () => {
    if (busy) { again = true; return; }
    if (!hexes().every((h) => hexOk(h.value))) return;
    busy = true;
    const body = new URLSearchParams(new FormData(form));
    body.delete('act'); body.delete('move'); body.delete('fix');
    fetch(url, { method: 'POST', body, credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null)).then((p) => { if (p && p.mocks) paint(p); })
      .catch(() => {}).then(() => { busy = false; if (again) { again = false; measure(); } });
  };
  const soon = () => { clearTimeout(timer); timer = setTimeout(measure, 300); };
  form.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('[data-tb-color]')) { const k = t.getAttribute('data-tb-color'); form.querySelector(`[data-tb-hex="${k}"]`).value = t.value; }
    if (t.matches('[data-tb-hex]') && hexOk(t.value)) { const k = t.getAttribute('data-tb-hex'); form.querySelector(`[data-tb-color="${k}"]`).value = norm(t.value); }
    soon();
  });
  form.addEventListener('change', soon);
  // the order: swap two colours (and a role that points at one of them follows it)
  const swap = (i, j) => {
    if (j < 0 || j > 4 || i === j) return;
    const h = hexes(); const c = pickers();
    [h[i].value, h[j].value] = [h[j].value, h[i].value];
    [c[i].value, c[j].value] = [c[j].value, c[i].value];
    form.querySelectorAll('[data-tb-role]').forEach((s) => {
      if (s.value === `s${i}`) s.value = `s${j}`; else if (s.value === `s${j}`) s.value = `s${i}`;
    });
    soon();
  };
  form.addEventListener('click', (e) => {
    const mv = e.target.closest('button[name="move"]');
    if (mv) {
      e.preventDefault();
      const [k, dir] = mv.value.split(':');
      const i = Number(k); const j = dir === 'up' ? i - 1 : i + 1;
      swap(i, j);
      const next = form.querySelector(`button[name="move"][value="${j}:${dir}"]`);
      (next && !next.disabled ? next : form.querySelector(`[data-tb-hex="${j}"]`) || mv).focus();
      return;
    }
    const fix = e.target.closest('[data-tb-fix]');
    if (fix) {
      e.preventDefault();
      const field = form.querySelector(`select[name="${fix.getAttribute('data-tb-fix')}"]`);
      const v = fix.getAttribute('data-tb-value');
      if (!field || !/^[0-9a-f]{6}$/.test(v)) return;
      let opt = [...field.options].find((o) => o.value === v);
      if (!opt) { opt = document.createElement('option'); opt.value = v; opt.textContent = `Own shade #${v}`; field.appendChild(opt); }
      field.value = v;
      const det = form.querySelector('.tb-roles'); if (det) det.open = true;
      measure();
    }
  });
  // dragging a colour onto another one (a computer; the arrows do the same everywhere)
  let from = null;
  form.querySelectorAll('[data-tb-stop]').forEach((row) => {
    row.addEventListener('dragstart', (e) => { from = Number(row.getAttribute('data-tb-stop')); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', String(from)); } catch (x) { /* fine */ } });
    row.addEventListener('dragover', (e) => { if (from !== null) { e.preventDefault(); row.classList.add('tb-drop'); } });
    row.addEventListener('dragleave', () => row.classList.remove('tb-drop'));
    row.addEventListener('drop', (e) => { e.preventDefault(); row.classList.remove('tb-drop'); const to = Number(row.getAttribute('data-tb-stop')); if (from !== null) swap(from, to); from = null; });
    row.addEventListener('dragend', () => { from = null; });
  });
})();

// ---------- the bottom bar and My page ----------
// The bar itself is plain links (partials/bottombar.ejs); its Search opens the quick jump ([data-quickjump]) and its Menu
// the drawer (above). Here: (1) with the accessibility option "Menu on the left", Menu is the first button for the
// keyboard too (the style sheet already shows it first); (2) the bars that float above the bottom bar (the unsaved-changes
// bar, a list's bulk bar) tell the style sheet their height, so a toast stacks above them and nothing covers anything;
// (3) My page: a server picked in the switcher opens at once, and Copy for the calendar feed address.
(function () {
  const html = document.documentElement;
  const bar = document.getElementById('bbar');
  if (bar) {
    const menu = bar.querySelector('.bbar-menu');
    const order = () => {
      if (!menu) return;
      if (html.hasAttribute('data-a11y-left')) { if (bar.firstElementChild !== menu) bar.prepend(menu); } else if (bar.lastElementChild !== menu) bar.append(menu);
    };
    order();
    new MutationObserver(order).observe(html, { attributes: true, attributeFilter: ['data-a11y-left'] });
    const shown = (el) => Boolean(el && !el.hidden && el.getClientRects().length && getComputedStyle(el).position === 'fixed');
    const stack = () => {
      html.style.setProperty('--bb-real', getComputedStyle(bar).display === 'none' ? '0px' : bar.offsetHeight + 'px');
      const u = document.querySelector('.unsaved');
      const b = document.querySelector('.bulk-bar');
      const uh = shown(u) ? u.offsetHeight + 8 : 0;
      const bh = shown(b) ? b.offsetHeight + 8 : 0;
      html.style.setProperty('--bb-unsaved', uh + 'px');
      html.style.setProperty('--bb-float', (uh + bh) + 'px');
    };
    let due = null;
    const soon = () => { if (!due) due = requestAnimationFrame(() => { due = null; stack(); }); };
    new MutationObserver(soon).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    new MutationObserver(soon).observe(html, { attributes: true, attributeFilter: ['data-a11y-size', 'data-a11y-font', 'data-a11y-space', 'data-density'] });
    window.addEventListener('resize', soon);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(soon);
    stack();
  }
  document.querySelectorAll('form[data-auto-submit] select').forEach((sel) => sel.addEventListener('change', () => {
    const f = sel.form; if (f.requestSubmit) f.requestSubmit(); else f.submit();
  }));
  document.querySelectorAll('[data-copy-from]').forEach((b) => {
    const src = document.getElementById(b.dataset.copyFrom);
    if (!src || !navigator.clipboard) return;
    b.hidden = false;
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(src.value); if (window.__toast) window.__toast('success', 'Address copied.'); } catch (e) { src.select(); }
    });
  });
})();

// the "?" help next to a setting's label (src/helptext.js; partials/field.ejs). Without this script it is a <details> that
// opens under the label. Here it becomes a real button (aria-expanded, aria-controls, aria-describedby) that opens a small
// popover: placed below the button (above when there is no room), kept inside the screen, one at a time; Esc, a click outside
// or the button again closes it and the focus goes back to the button. It adds no form field, so the unsaved-changes bar, the
// pickers and the previews never see it. On a page a member may only look at, it stays the <details> (a disabled form would
// switch a button off).
(() => {
  const all = document.querySelectorAll('details[data-qhelp]');
  if (!all.length) return;
  let open = null; // { btn, pop }
  const place = (btn, pop) => {
    const m = 8;
    // the text size options zoom the page's body (style.css): measured boxes are on the screen, the popover's own values
    // are inside the zoom, so everything is turned into the popover's units first
    const z = parseFloat(getComputedStyle(document.body).zoom) || 1;
    const vw = document.documentElement.clientWidth / z;
    const vh = window.innerHeight / z;
    pop.style.maxWidth = Math.max(160, Math.min(360, vw - 2 * m)) + 'px';
    const rb = btn.getBoundingClientRect();
    const r = { left: rb.left / z, top: rb.top / z, bottom: rb.bottom / z };
    const rp = pop.getBoundingClientRect();
    const w = rp.width / z;
    const h = rp.height / z;
    let left = Math.min(Math.max(m, r.left), vw - w - m);
    if (left < m) left = m;
    const below = r.bottom + 6;
    const above = r.top - 6 - h;
    const top = below + h <= vh - m || above < m ? below : above;
    pop.style.left = left + 'px';
    pop.style.top = Math.max(m, top) + 'px';
    pop.dataset.side = top === below ? 'below' : 'above';
  };
  const close = (back) => {
    if (!open) return;
    const { btn, pop } = open;
    open = null;
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (back) btn.focus({ preventScroll: true }); // it is on the screen already: no jump
  };
  const show = (btn, pop) => {
    if (open && open.btn === btn) { close(false); return; }
    close(false);
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    open = { btn, pop };
    place(btn, pop);
  };
  all.forEach((d) => {
    const pop = d.querySelector('.qhelp-pop');
    const sum = d.querySelector('summary');
    if (!pop || !sum) return;
    // a page you may only look at switches its forms off (<fieldset disabled>), which would switch a button off too: there
    // the help stays the <details> it is without scripts (it opens under the label)
    if (d.closest('fieldset[disabled]')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qhelp-btn';
    btn.setAttribute('aria-label', sum.getAttribute('aria-label') || 'Help');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', pop.id);
    btn.setAttribute('aria-describedby', pop.id);
    btn.innerHTML = '<span aria-hidden="true">?</span>';
    pop.hidden = true;
    pop.classList.add('qhelp-float');
    document.body.appendChild(pop); // on top of everything, never cut off by a scrolling box
    d.replaceWith(btn);
    btn.addEventListener('click', (e) => { e.preventDefault(); show(btn, pop); });
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); close(true); } }, true);
  document.addEventListener('click', (e) => { if (open && !open.pop.contains(e.target) && !open.btn.contains(e.target)) close(false); });
  const again = () => { if (open) place(open.btn, open.pop); };
  window.addEventListener('resize', again);
  window.addEventListener('scroll', again, { passive: true, capture: true });
})();

// A job that runs on the server (the level import's read): data-poll="<address>" asks for { finished, text } every 2
// seconds, puts the text in [data-poll-text] (a polite live region) and reloads the page when it is done.
(() => {
  const el = document.querySelector('[data-poll]');
  if (!el || !window.fetch) return;
  const out = el.querySelector('[data-poll-text]') || el;
  const tick = () => fetch(el.getAttribute('data-poll'), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then((r) => r.json()).then((j) => {
      if (j.text && out.textContent !== j.text) out.textContent = j.text;
      if (j.finished) window.location.reload(); else setTimeout(tick, 2000);
    }).catch(() => setTimeout(tick, 5000));
  setTimeout(tick, 2000);
})();

// The More menu, Read more, old #links of /owner
(() => {
  document.querySelectorAll('[data-mod-more]').forEach((d) => {
    const sum = d.querySelector('summary');
    const menu = d.querySelector('.mod-more-menu');
    d.addEventListener('toggle', () => {
      if (!d.open) { d.classList.remove('open-up'); return; }
      if (!menu) return;
      d.classList.remove('open-up');
      const r = sum.getBoundingClientRect();
      const mh = menu.getBoundingClientRect().height + 8;
      const topOf = (sel) => { const t = document.querySelector(sel)?.getBoundingClientRect(); return t?.height ? t.top : innerHeight; };
      const low = Math.min(topOf('#bbar'), topOf('#module-form .save-bar'));
      const high = document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0;
      if (r.bottom + mh > low && r.top - mh > Math.max(0, high)) d.classList.add('open-up');
    });
    d.addEventListener('keydown', (e) => { if (e.key === 'Escape' && d.open) { d.open = false; sum?.focus(); } });
    document.addEventListener('click', (e) => { if (d.open && !d.contains(e.target)) d.open = false; });
  });
  const desc = document.getElementById('module-desc');
  const btn = document.querySelector('[data-desc-more]');
  if (desc && btn) {
    const sync = () => {
      const clamped = desc.classList.contains('is-clamped');
      if (clamped) btn.classList.toggle('is-shown', desc.scrollHeight > desc.clientHeight + 2);
    };
    sync();
    window.addEventListener('resize', sync);
    btn.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); btn.click(); } });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const nowOpen = !desc.classList.toggle('is-clamped');
      btn.setAttribute('aria-expanded', nowOpen);
      btn.textContent = nowOpen ? 'Show less' : 'Read more';
    });
  }
  if (location.pathname === '/owner' && location.hash) {
    const map = { servers: 'servers users', settings: 'switches protect-bot-owner alerts word-file translation link-fixer', health: 'vm errors slow-moments timers', log: 'log' };
    const want = Object.keys(map).find((k) => map[k].split(' ').includes(location.hash.slice(1)));
    const cur = new URLSearchParams(location.search).get('tab') || 'servers';
    if (want && want !== cur) location.replace('/owner?tab=' + want + location.hash);
  }
})();
