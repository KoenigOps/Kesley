/*
 * What scripts add to a list (views/partials/list.ejs). The page works without this file: the filters are a GET form,
 * the column headers are submit buttons, Details is a link, the columns menu and the bulk bar are forms. Loaded only on
 * a page that drew a list.
 *
 *  - a list that fits on one page is sorted here, without a reload (the server marks it data-lt-client-sort and gives
 *    every cell its sort value); a longer list is sorted by the server, as without scripts;
 *  - the header stays in view while the table scrolls under the top bar;
 *  - Details opens in place; a column is hidden or shown at once and saved to the account in the background;
 *  - the bulk bar counts the ticked rows, floats while something is ticked, and has "select all on this page";
 *  - the menus (saved filters, columns, export) close on Esc and on a click outside.
 */
(() => {
  const toast = (text, kind) => { if (typeof window.__toast === 'function') window.__toast(kind || 'success', text); };
  const zoom = () => Number(getComputedStyle(document.documentElement).getPropertyValue('--zf')) || 1;

  document.querySelectorAll('[data-lt]').forEach((root) => {
    const table = root.querySelector('[data-lt-table]');
    const form = root.querySelector('[data-lt-form]');
    const body = table ? table.tBodies[0] : null;
    const live = document.createElement('p');
    live.className = 'sr-only';
    live.setAttribute('aria-live', 'polite');
    root.appendChild(live);

    // ---------- the header stays in view ----------
    const bar = document.querySelector('.topbar');
    const stick = () => {
      if (!table) return;
      const h = bar && getComputedStyle(bar).position === 'sticky' ? bar.getBoundingClientRect().height / zoom() : 0;
      root.style.setProperty('--lt-top', `${Math.round(h)}px`);
      root.setAttribute('data-lt-sticky', '');
    };
    // a table that does not fit its box becomes cards (the styles do this by the box's width; this catches the rest:
    // a long name that can't break, a browser that doesn't know container queries)
    const fit = () => {
      if (!table) return;
      root.classList.remove('lt-cards');
      const box = table.parentElement;
      if (table.scrollWidth > box.clientWidth + 1) root.classList.add('lt-cards');
    };
    fit();
    stick();
    window.addEventListener('resize', () => { fit(); stick(); });
    // again when a font arrives (the dyslexia font is wider) and when the list's box changes width (the side menu folds)
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { fit(); stick(); });
    // And when a reading option changes while the page is open (the dyslexia font, the text size, more space): the font
    // may be loaded already, so no new font arrives to say so
    if (window.MutationObserver) new MutationObserver(() => { fit(); stick(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-a11y-font', 'data-a11y-size', 'data-a11y-space', 'data-density'] });
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => { fit(); stick(); });
    if (table && window.ResizeObserver) {
      let width = table.parentElement.clientWidth;
      new ResizeObserver(() => { const w = table.parentElement.clientWidth; if (w !== width) { width = w; fit(); } }).observe(table.parentElement);
    }

    // ---------- menus ----------
    const menus = [...root.querySelectorAll('.lt-menu')];
    menus.forEach((m) => m.addEventListener('toggle', () => { if (m.open) menus.forEach((o) => { if (o !== m) o.open = false; }); }));
    document.addEventListener('click', (e) => { menus.forEach((m) => { if (m.open && !m.contains(e.target)) m.open = false; }); });
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const m = e.target.closest ? e.target.closest('.lt-menu[open]') : null;
      if (!m) return;
      m.open = false;
      m.querySelector('summary').focus();
      e.stopPropagation();
    });

    // ---------- details in place ----------
    root.addEventListener('click', (e) => {
      const a = e.target.closest ? e.target.closest('[data-lt-detail]') : null;
      if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
      const row = document.getElementById(a.dataset.ltDetail);
      if (!row) return;
      e.preventDefault();
      row.hidden = !row.hidden;
      // a row has two ways to its details (its first cell, and the Details button of the cards): both say the same
      root.querySelectorAll(`[data-lt-detail="${a.dataset.ltDetail}"]`).forEach((x) => x.setAttribute('aria-expanded', row.hidden ? 'false' : 'true'));
    });

    // ---------- sorting a short list here ----------
    const clientSort = root.hasAttribute('data-lt-client-sort') && body;
    /** Puts `sort` in every address and field of this list that carries the list's query. */
    const carry = (sortValue, isDefault) => {
      const fix = (query) => { const p = new URLSearchParams(query); p.delete('sort'); p.delete('sortby'); p.delete('open'); if (!isDefault) p.set('sort', sortValue); return p.toString(); };
      const here = new URL(location.href);
      here.search = fix(here.search);
      history.replaceState(null, '', here);
      root.querySelectorAll('[data-lt-export]').forEach((a) => { const u = new URL(a.href, location.href); u.search = fix(u.search); a.href = u.pathname + u.search; });
      root.querySelectorAll('input[name="q"], input[name="back"]').forEach((i) => { i.value = fix(i.value); });
      root.dataset.ltQuery = fix(root.dataset.ltQuery || '');
    };
    const defaultSort = (() => { const s = root.querySelector('[data-lt-sortlist]'); return s ? s.dataset.default || '' : ''; })();
    const sortBy = (key, dir) => {
      const num = (v) => (v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);
      const pairs = [...body.querySelectorAll('tr.lt-row')].map((tr) => ({ tr, detail: tr.nextElementSibling && tr.nextElementSibling.classList.contains('lt-detail') ? tr.nextElementSibling : null, v: (tr.querySelector(`td[data-col="${key}"]`) || {}).dataset?.sort ?? '', tie: Number(tr.dataset.tie) || 0 }));
      const allNum = Boolean(table.querySelector(`th[data-col="${key}"][data-num]`)); // numbers only where the server says so: an ID is text
      pairs.sort((a, b) => {
        let c = 0;
        if (allNum) c = num(a.v) - num(b.v);
        else c = a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
        if (dir === 'desc') c = -c;
        return c || a.tie - b.tie;
      });
      pairs.forEach((p) => { body.appendChild(p.tr); if (p.detail) body.appendChild(p.detail); });
      table.querySelectorAll('th[aria-sort]').forEach((th) => {
        const mine = th.dataset.col === key;
        th.setAttribute('aria-sort', mine ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
        const btn = th.querySelector('.lt-sortbtn');
        if (btn) btn.value = `${th.dataset.col}:${mine ? (dir === 'asc' ? 'desc' : 'asc') : btn.dataset.first}`;
      });
      const list = root.querySelector('[data-lt-sortlist]');
      if (list) list.value = `${key}:${dir}`;
      carry(`${key}:${dir}`, `${key}:${dir}` === defaultSort);
      const name = list && list.selectedOptions[0] ? list.selectedOptions[0].textContent : key;
      live.textContent = `Sorted by ${name}.`;
    };
    if (clientSort) {
      table.addEventListener('click', (e) => {
        const btn = e.target.closest ? e.target.closest('.lt-sortbtn') : null;
        if (!btn) return;
        e.preventDefault();
        const [key, dir] = btn.value.split(':');
        sortBy(key, dir === 'desc' ? 'desc' : 'asc');
      });
      // the "Sort by" list (the cards have no headers): before the form's own "apply at once" hears of it
      if (form) form.addEventListener('change', (e) => {
        if (!e.target.matches('[data-lt-sortlist]')) return;
        e.stopPropagation();
        const [key, dir] = e.target.value.split(':');
        sortBy(key, dir === 'desc' ? 'desc' : 'asc');
      }, true);
    }

    // ---------- columns: at once, saved in the background ----------
    const cols = root.querySelector('[data-lt-cols]');
    if (cols) {
      const saveBtn = cols.querySelector('[data-lt-cols-save]');
      if (saveBtn) saveBtn.hidden = true; // a tick saves by itself
      cols.addEventListener('change', (e) => {
        const box = e.target;
        if (!box.matches('[data-lt-col]')) return;
        if (table) table.querySelectorAll(`[data-col="${box.dataset.ltCol}"]`).forEach((cell) => { cell.hidden = !box.checked; });
        const data = new URLSearchParams(new FormData(cols));
        data.set('do', 'columns');
        fetch(cols.action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: data.toString(), credentials: 'same-origin' })
          .then((r) => { if (!r.ok) throw new Error(String(r.status)); live.textContent = `Column ${box.checked ? 'shown' : 'hidden'}. Saved.`; })
          .catch(() => { toast('The column choice was not saved. Reload the page and try again.', 'error'); if (saveBtn) saveBtn.hidden = false; });
      });
    }

    // ---------- the bulk bar ----------
    const bulk = root.querySelector('[data-lt-bulk]');
    if (bulk && table) {
      const picked = bulk.querySelector('[data-lt-picked]');
      const clear = bulk.querySelector('[data-lt-clear]');
      const all = bulk.querySelector('[data-lt-all]');
      const idle = picked ? picked.textContent : '';
      const [one, many] = picked ? picked.dataset.noun.split('|') : ['row', 'rows'];
      const boxes = () => [...table.querySelectorAll('[data-lt-pick]')];
      let last = null;
      const update = () => {
        const b = boxes();
        const n = b.filter((x) => x.checked).length;
        if (picked) picked.textContent = n ? `${n} ${n === 1 ? one : many} selected` : idle;
        if (clear) clear.hidden = n === 0;
        bulk.classList.toggle('bulk-bar', n > 0);
        if (all) { all.checked = b.length > 0 && n === b.length; all.indeterminate = n > 0 && n < b.length; }
      };
      if (all) {
        all.hidden = boxes().length === 0;
        all.addEventListener('change', () => { boxes().forEach((x) => { x.checked = all.checked; }); update(); });
      }
      table.addEventListener('click', (e) => {
        const box = e.target;
        if (!box.matches || !box.matches('[data-lt-pick]')) return;
        // Shift + click ticks the rows in between, like a file list
        if (e.shiftKey && last && last !== box) {
          const b = boxes();
          const [from, to] = [b.indexOf(last), b.indexOf(box)].sort((x, y) => x - y);
          if (from !== -1) b.slice(from, to + 1).forEach((x) => { x.checked = box.checked; });
        }
        last = box;
        update();
      });
      table.addEventListener('change', (e) => { if (e.target.matches('[data-lt-pick]')) update(); });
      if (clear) clear.addEventListener('click', () => { boxes().forEach((x) => { x.checked = false; }); update(); if (all && !all.hidden) all.focus(); });
      bulk.addEventListener('submit', (e) => {
        if (boxes().some((x) => x.checked)) return;
        e.preventDefault();
        if (picked) picked.textContent = `Tick at least one ${one} first.`;
        toast(`Tick at least one ${one} first.`, 'error');
      });
      update();
    }
  });
})();
