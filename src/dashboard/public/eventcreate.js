// The Create event page (views/events-create.ejs). While you type, the mock of the post is asked for again (POST
// …/events/preview: made by the server from the same code as the real post; nothing is saved or posted) and drawn in
// place. Times are shown in your own time zone, and the typed start is sent as an exact moment (app.js [data-ev-form]
// fills startsAtMs on submit; the zone goes in the hidden "tz" field, for repeats and "22:00"). The cover is only shown
// here (from the file you picked); it goes up with Create.
(function () {
  const form = document.querySelector('[data-ev-create]');
  if (!form) return;
  const url = form.dataset.evCreate;
  const box = document.querySelector('[data-ev-mock]');
  const status = document.querySelector('[data-ev-mock-status]');
  const problemsBox = form.querySelector('[data-ev-problems]');
  const coverInput = form.querySelector('input[name=cover]');
  const coverFile = form.querySelector('input[data-pick=cover]');
  const coverClear = form.querySelector('[data-ev-cover-clear]');
  const zoneField = form.querySelector('[data-ev-tz]');
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { zone = ''; }
  if (zoneField) zoneField.value = zone;
  const zoneNote = document.querySelector('[data-ev-mock-zone]');
  if (zoneNote && zone) zoneNote.textContent = `, with times in your time zone (${zone})`;
  // with the script the live preview replaces the Preview button
  form.querySelectorAll('[data-ev-nojs]').forEach((b) => { b.hidden = true; });

  // Discord's timestamps (<t:…:F>) in your own zone
  const fmt = (ms, style) => {
    const d = new Date(ms);
    if (style === 't' || style === 'T') return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    if (style === 'R') {
      const diff = ms - Date.now();
      const abs = Math.abs(diff);
      const [n, unit] = abs < 3600e3 ? [Math.round(abs / 60e3), 'minute'] : abs < 86400e3 ? [Math.round(abs / 3600e3), 'hour'] : [Math.round(abs / 86400e3), 'day'];
      try { return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(diff < 0 ? -n : n, unit); } catch (e) { return `${diff < 0 ? '' : 'in '}${n} ${unit}${n === 1 ? '' : 's'}${diff < 0 ? ' ago' : ''}`; }
    }
    const long = style === 'F';
    return d.toLocaleString(undefined, { ...(long ? { weekday: 'long' } : {}), day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const localTimes = () => box.querySelectorAll('time[data-dts]').forEach((t) => {
    const ms = Number(t.dataset.dts);
    if (!ms) return;
    t.dateTime = new Date(ms).toISOString();
    t.textContent = fmt(ms, t.dataset.dstyle);
  });
  const showCover = () => {
    const src = coverInput.value || '';
    box.querySelectorAll('[data-mock-cover]').forEach((img) => { if (src) { img.src = src; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; } });
    box.querySelectorAll('[data-mock-cover-empty]').forEach((el) => { el.hidden = Boolean(src); });
    if (coverClear) coverClear.hidden = !src;
  };
  const showProblems = (list) => {
    if (!problemsBox) return;
    const ul = problemsBox.querySelector('ul');
    ul.textContent = '';
    for (const t of list || []) { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); }
    problemsBox.hidden = !(list && list.length);
  };
  localTimes();
  showCover();

  // the fields as the server reads them (no picture: only its type, so the mock knows there is a cover)
  const fieldsNow = () => {
    const data = new URLSearchParams();
    for (const [k, v] of new FormData(form).entries()) {
      if (k === 'cover' || k === 'do' || v instanceof File) continue;
      data.append(k, v);
    }
    const start = form.querySelector('[name=startsAt]');
    data.set('startsAtMs', start && start.value ? String(new Date(start.value).getTime()) : '');
    const m = /^data:image\/(png|jpeg|gif|webp);/.exec(coverInput.value || '');
    if (m) data.set('coverType', m[1] === 'jpeg' ? 'jpg' : m[1]);
    return data;
  };

  let timer = null;
  let busy = false;
  let again = false;
  let touched = false;
  const refresh = async () => {
    if (busy) { again = true; return; }
    busy = true;
    if (status) status.textContent = 'Updating…';
    try {
      const res = await fetch(url, { method: 'POST', body: fieldsNow(), credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (res.status === 429) {
        const { wait } = await res.json().catch(() => ({ wait: 5 }));
        if (status) status.textContent = `Preview paused for ${wait} s`;
        setTimeout(refresh, Math.max(1, wait) * 1000);
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const out = await res.json();
      box.innerHTML = out.html;
      localTimes();
      showCover();
      if (touched) showProblems(out.problems);
      if (status) status.textContent = '';
    } catch (e) {
      if (status) status.textContent = 'The preview couldn’t be updated (reload the page if this stays).';
    } finally {
      busy = false;
      if (again) { again = false; refresh(); }
    }
  };
  const later = () => { touched = true; clearTimeout(timer); timer = setTimeout(refresh, 500); };
  form.addEventListener('input', later);
  form.addEventListener('change', later);

  // the preset's options under the drop-down
  const preset = form.querySelector('[data-ev-preset]');
  const presetInfo = () => form.querySelectorAll('[data-preset-info]').forEach((el) => { el.hidden = el.dataset.presetInfo !== preset.value; });
  if (preset) { preset.addEventListener('change', presetInfo); presetInfo(); }

  // the cover: app.js (data-pick) reads the file into the hidden field; wait for it, then draw it
  if (coverFile) {
    coverFile.addEventListener('change', () => {
      let tries = 0;
      const wait = () => {
        if (coverInput.value || tries++ > 40) { showCover(); later(); return; }
        setTimeout(wait, 100);
      };
      coverInput.value = '';
      wait();
    });
  }
  if (coverClear) {
    coverClear.addEventListener('click', () => {
      coverInput.value = '';
      if (coverFile) coverFile.value = '';
      showCover();
      later();
    });
  }
  // the first picture came from the server in its zone: draw it again in yours (with the start you may have kept)
  refresh();
}());
