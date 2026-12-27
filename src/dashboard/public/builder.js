/* Application form builder (vanilla JS). The form lives in `form`; we re-render on structural changes. */
(function () {
  const form = JSON.parse(document.getElementById('form-data').textContent);
  const roles = JSON.parse(document.getElementById('roles-data').textContent);
  const forumsEl = document.getElementById('forums-data');
  const forums = forumsEl ? JSON.parse(forumsEl.textContent) : [];
  const root = document.getElementById('builder');
  // The ticket panels an interview ticket can use
  const tpEl = document.getElementById('tpanels-data');
  const tpanels = tpEl ? JSON.parse(tpEl.textContent) : { panels: [], ticketsOn: false };
  // the "?" helps the page made (#builder-helps); the same node is put back in its field at every render
  const helpNode = (key) => document.querySelector(`#builder-helps [data-bhelp="${key}"], #builder [data-bhelp="${key}"]`);
  let fid = 0;
  /** A field with a "?" help next to its label (the help sits outside the <label>, so a click on it doesn't reach the input). */
  const helpField = (labelText, key, input, extraClass) => {
    const id = `bf_${key}_${(fid += 1)}`;
    input.id = id;
    const help = helpNode(key);
    return h('div', { class: `b-field ${extraClass || ''}` }, h('div', { class: 'b-label-row' }, h('label', { class: 'b-label', for: id }, labelText), help), input);
  };
  const dirtyEl = document.getElementById('dirty');

  const TYPES = {
    short: 'Short text', long: 'Long text (paragraph)', choice: 'Multiple choice (pick one)',
    multi: 'Checkboxes (pick several)', scale: 'Linear scale', agree: 'Agreement (“I agree” button)',
    // A real date or time, read by the bot from what the applicant types
    date: 'Date', time: 'Time', datetime: 'Date and time', timezone: 'Time zone',
  };
  const WHEN_NOTES = {
    date: 'The applicant types the date in the thread (24 Dec 2026, 2026-12-24, friday). The bot reads it and keeps a real date; what it can’t read, it asks again.',
    time: 'The applicant types the time in the thread (20:30, 8:30pm). It is read in their own time zone (/time set), else the server’s, and kept with that zone; reviewers see it in their own time.',
    datetime: 'The applicant types it in the thread (24 Dec 20:30, fri 20:00, tomorrow 9pm) or picks it with menus. It is read in their own time zone and kept as one moment: every reader sees it in their own time.',
    timezone: 'The applicant presses “Use my time zone” (when they saved one with /time set), picks one of 24 common zones from a menu, or types a city.',
  };
  const uid = (p) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

  let dirty = false;
  const markDirty = () => {
    dirty = true;
    dirtyEl.textContent = '● Unsaved changes';
  };
  window.addEventListener('beforeunload', (e) => {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.getElementById('save-form').addEventListener('submit', () => {
    document.getElementById('form-json').value = JSON.stringify(form);
    dirty = false;
  });

  // ---------- tiny DOM helper ----------
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k === 'value') node.value = v ?? '';
      else if (k === 'checked' || k === 'selected' || k === 'disabled') node[k] = Boolean(v);
      else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c.nodeType ? c : document.createTextNode(String(c)));
    return node;
  }
  const field = (label, input, extraClass) => h('label', { class: `b-field ${extraClass || ''}` }, h('span', { class: 'b-label' }, label), input);
  const text = (value, onInput, attrs) => h('input', { type: 'text', value, oninput: (e) => { onInput(e.target.value); markDirty(); }, ...attrs });
  const area = (value, onInput, attrs) => h('textarea', { rows: 2, oninput: (e) => { onInput(e.target.value); markDirty(); }, ...attrs }, value || '');
  const btn = (label, onClick, cls, title) => h('button', { type: 'button', class: `btn btn-small ${cls || 'btn-ghost'}`, title, onclick: (e) => { e.preventDefault(); onClick(); markDirty(); render(); } }, label);
  function roleSelect(value, onChange) {
    return h('select', { onchange: (e) => { onChange(e.target.value || null); markDirty(); } },
      h('option', { value: '' }, '— no role —'),
      roles.map((r) => h('option', { value: r.id, selected: r.id === value }, `@${r.name}${r.assignable ? '' : ' ⚠ (above the bot)'}`)));
  }
  /** Several roles: a small list of checkboxes. */
  function roleMulti(list, onChange) {
    const chosen = new Set(list || []);
    return h('div', { class: 'b-multi' }, roles.map((r) => h('label', { class: 'b-chip' },
      h('input', {
        type: 'checkbox', checked: chosen.has(r.id),
        onchange: (e) => { if (e.target.checked) chosen.add(r.id); else chosen.delete(r.id); onChange([...chosen]); markDirty(); },
      }), ` @${r.name}`)));
  }
  const check = (label, value, onChange) => h('label', { class: 'b-check' },
    h('input', { type: 'checkbox', checked: Boolean(value), onchange: (e) => { onChange(e.target.checked); markDirty(); } }), ` ${label}`);
  const move = (arr, i, d) => {
    const j = i + d;
    if (j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
  };

  // Choice/multi questions that come before section #sIdx (usable in conditions)
  function conditionTargets(sIdx) {
    return form.sections.slice(0, sIdx).flatMap((s) => s.questions.filter((q) => q.type === 'choice' || q.type === 'multi'));
  }

  // ---------- render ----------
  function render() {
    const scrollY = window.scrollY;
    root.replaceChildren(renderSettings(), ...form.sections.map(renderSection),
      h('div', { class: 'b-add-section' }, btn('+ Add section', () => form.sections.push({ id: uid('s'), title: 'New section', description: '', condition: null, questions: [] }), 'btn')));
    window.scrollTo(0, scrollY);
  }

  function renderSettings() {
    const choiceQs = form.sections.flatMap((s) => s.questions.filter((q) => q.type === 'choice'));
    return h('div', { class: 'card b-settings' },
      h('h2', {}, 'Form settings'),
      h('div', { class: 'b-grid' },
        field('Form name', text(form.name, (v) => { form.name = v; }, { maxlength: 60 })),
        field('Status', h('select', { onchange: (e) => { form.enabled = e.target.value === 'open'; markDirty(); } },
          h('option', { value: 'open', selected: form.enabled }, 'Open: members can apply'),
          h('option', { value: 'closed', selected: !form.enabled }, 'Closed'))),
        field('Wait after a denial (days, 0 = no wait)', h('input', {
          type: 'number', min: 0, max: 365, value: form.cooldownDays,
          oninput: (e) => { form.cooldownDays = Number(e.target.value) || 0; markDirty(); },
        })),
        field('Role given to everyone accepted', roleSelect(form.acceptRole, (v) => { form.acceptRole = v; })),
        field('Use this answer in the forum post title', h('select', { onchange: (e) => { form.titleQuestion = e.target.value || null; markDirty(); } },
          h('option', { value: '' }, '— form name —'),
          choiceQs.map((q) => h('option', { value: q.id, selected: q.id === form.titleQuestion }, q.text.slice(0, 80))))),
      ),
      field('Description (shown on the panel and at the start)', area(form.description, (v) => { form.description = v; }, { rows: 3, maxlength: 1000 }), 'b-wide'),
      h('details', { class: 'b-options', open: true },
        h('summary', {}, '⊖ Options'),
        h('div', { class: 'b-grid' },
          field('Who may apply (nothing ticked = everyone)', roleMulti(form.allowedRoles, (v) => { form.allowedRoles = v; }), 'b-wide'),
          field('Who may never apply', roleMulti(form.ignoredRoles, (v) => { form.ignoredRoles = v; }), 'b-wide'),
          field('Must be in the server for at least (days)', h('input', {
            type: 'number', min: 0, max: 365, value: form.minMemberDays || 0,
            oninput: (e) => { form.minMemberDays = Number(e.target.value) || 0; markDirty(); },
          })),
          // Minutes from starting to sending; 0 = none
          helpField('Time limit to send it (minutes, 0 = none)', 'timeLimit', h('input', {
            type: 'number', min: 0, max: 10080, value: form.timeLimit || 0,
            oninput: (e) => { form.timeLimit = Math.max(0, Math.min(10080, Number(e.target.value) || 0)); markDirty(); },
          })),
          h('div', { class: 'b-checks' },
            check('One application per member, ever', form.onlyOnce, (v) => { form.onlyOnce = v; }),
            check('Anonymous: staff don’t see who applied', form.anonymous, (v) => { form.anonymous = v; })),
        )),
      h('details', { class: 'b-options', open: true },
        h('summary', {}, '⊖ Submission options'),
        h('div', { class: 'b-grid' },
          field('Post finished applications in (empty = the forum from the Applications page)', h('select', { onchange: (e) => { form.forumChannel = e.target.value || null; markDirty(); } },
            h('option', { value: '' }, '— default forum —'),
            forums.map((f) => h('option', { value: f.id, selected: f.id === form.forumChannel }, `${f.name}`)))),
          h('div', { class: 'b-checks' }, check('Add thumbs up / down reactions to the post', form.addReactions, (v) => { form.addReactions = v; })),
          // Interview opens a ticket of this panel; empty = no ticket
          helpField('Interview tickets use panel', 'interviewPanel', h('select', { onchange: (e) => { form.interviewPanel = e.target.value || null; markDirty(); } },
            h('option', { value: '' }, '— no interview ticket —'),
            tpanels.panels.map((p) => h('option', { value: p.id, selected: p.id === form.interviewPanel }, `${p.name}${p.enabled ? '' : ' (panel off)'}`)),
            form.interviewPanel && !tpanels.panels.some((p) => p.id === form.interviewPanel) ? h('option', { value: form.interviewPanel, selected: true }, '⚠ a deleted panel') : null)),
          tpanels.ticketsOn ? null : h('p', { class: 'muted small b-wide' }, 'Interview tickets need the Tickets module switched on.'),
          form.anonymous && form.interviewPanel ? h('p', { class: 'muted small b-wide' }, 'This form is anonymous, so Interview opens no ticket (it would show who applied).') : null,
          field('Also ping these roles on a new application', roleMulti(form.mentionRoles, (v) => { form.mentionRoles = v; }), 'b-wide'),
          field('Give these roles when someone sends it in', roleMulti(form.submitAddRoles, (v) => { form.submitAddRoles = v; }), 'b-wide'),
          field('Take these roles away when someone sends it in', roleMulti(form.submitRemoveRoles, (v) => { form.submitRemoveRoles = v; }), 'b-wide'),
        )),
    );
  }

  function renderSection(s, sIdx) {
    const targets = conditionTargets(sIdx);
    const target = s.condition && targets.find((q) => q.id === s.condition.question);
    if (s.condition && !target) s.condition = null;

    const conditionBox = h('div', { class: 'b-condition' },
      field('When is this section shown?', h('select', {
        onchange: (e) => {
          s.condition = e.target.value ? { question: e.target.value, values: [] } : null;
          markDirty();
          render();
        },
      },
      h('option', { value: '' }, 'Always'),
      targets.map((q) => h('option', { value: q.id, selected: s.condition?.question === q.id }, `Only if “${q.text.slice(0, 60)}” is…`)))),
      target ? h('div', { class: 'b-chips' }, target.options.map((o) => h('label', { class: 'b-chip' },
        h('input', {
          type: 'checkbox', checked: s.condition.values.includes(o.label),
          onchange: (e) => {
            s.condition.values = e.target.checked ? [...s.condition.values, o.label] : s.condition.values.filter((v) => v !== o.label);
            markDirty();
          },
        }), o.label))) : null,
      sIdx === 0 ? h('p', { class: 'muted small' }, 'Tip: the first section is usually always shown.') : null,
    );

    return h('div', { class: `card b-section ${s.condition ? 'b-conditional' : ''}` },
      h('div', { class: 'b-head' },
        h('h2', {}, `Section ${sIdx + 1} of ${form.sections.length}`),
        h('div', { class: 'b-tools' },
          btn('↑', () => move(form.sections, sIdx, -1), '', 'Move up'),
          btn('↓', () => move(form.sections, sIdx, 1), '', 'Move down'),
          btn('Delete', () => {
            if (form.sections.length === 1) return alert('A form needs at least one section.');
            if (confirm(`Delete section “${s.title}” and its ${s.questions.length} question(s)?`)) form.sections.splice(sIdx, 1);
          }, '', 'Delete section'))),
      h('div', { class: 'b-grid' },
        field('Section title', text(s.title, (v) => { s.title = v; }, { maxlength: 100 })),
        conditionBox),
      field('Section description (optional, shown before its questions)', area(s.description, (v) => { s.description = v; }, { rows: 2, maxlength: 2000 }), 'b-wide'),
      h('div', { class: 'b-questions' }, s.questions.map((q, qIdx) => renderQuestion(s, q, qIdx))),
      h('div', { class: 'b-add' },
        btn('+ Add question', () => s.questions.push({ id: uid('q'), type: 'long', text: '', help: '', required: true }), 'btn')),
    );
  }

  function renderQuestion(s, q, qIdx) {
    const typeSelect = h('select', {
      onchange: (e) => {
        q.type = e.target.value;
        if ((q.type === 'choice' || q.type === 'multi') && !q.options?.length) q.options = [{ label: 'Option 1', role: null }, { label: 'Option 2', role: null }];
        if (q.type === 'scale' && !q.max) Object.assign(q, { min: 1, max: 5, minLabel: '', maxLabel: '' });
        markDirty();
        render();
      },
    }, Object.entries(TYPES).map(([v, label]) => h('option', { value: v, selected: q.type === v }, label)));

    let extra = null;
    if (q.type === 'choice' || q.type === 'multi') {
      extra = h('div', { class: 'b-options' },
        h('span', { class: 'b-label' }, 'Options (and an optional role to give if this option is picked and the application is accepted)'),
        q.options.map((o, oIdx) => h('div', { class: 'b-option' },
          h('span', { class: 'b-bullet' }, q.type === 'multi' ? '☐' : '○'),
          text(o.label, (v) => { o.label = v; }, { maxlength: 100, placeholder: `Option ${oIdx + 1}` }),
          roleSelect(o.role, (v) => { o.role = v; }),
          btn('↑', () => move(q.options, oIdx, -1), '', 'Move up'),
          btn('✕', () => { if (q.options.length > 1) q.options.splice(oIdx, 1); }, '', 'Remove option'))),
        q.options.length < 25 ? btn('+ Add option', () => q.options.push({ label: '', role: null })) : null);
    } else if (WHEN_NOTES[q.type]) { // a date, a time, a date and time, a time zone
      extra = h('p', { class: 'b-when muted small' }, WHEN_NOTES[q.type]);
    } else if (q.type === 'scale') {
      const num = (key, min, max) => h('select', { onchange: (e) => { q[key] = Number(e.target.value); markDirty(); } },
        Array.from({ length: max - min + 1 }, (_, n) => min + n).map((n) => h('option', { value: n, selected: q[key] === n }, n)));
      extra = h('div', { class: 'b-grid b-scale' },
        field('From', num('min', 0, 1)),
        field('To', num('max', 2, 10)),
        field('Label for the lowest value (optional)', text(q.minLabel, (v) => { q.minLabel = v; }, { maxlength: 60, placeholder: 'e.g. None at all' })),
        field('Label for the highest value (optional)', text(q.maxLabel, (v) => { q.maxLabel = v; }, { maxlength: 60, placeholder: 'e.g. A lot' })));
    }

    return h('div', { class: 'b-question' },
      h('div', { class: 'b-head' },
        h('strong', {}, `Question ${qIdx + 1}`),
        h('div', { class: 'b-tools' },
          typeSelect,
          h('label', { class: 'b-required' }, h('input', { type: 'checkbox', checked: q.required, onchange: (e) => { q.required = e.target.checked; markDirty(); } }), ' Required'),
          btn('↑', () => move(s.questions, qIdx, -1), '', 'Move up'),
          btn('↓', () => move(s.questions, qIdx, 1), '', 'Move down'),
          btn('Copy', () => s.questions.splice(qIdx + 1, 0, { ...JSON.parse(JSON.stringify(q)), id: uid('q') }), '', 'Duplicate'),
          btn('Delete', () => { if (confirm('Delete this question?')) s.questions.splice(qIdx, 1); }, '', 'Delete question'))),
      field('Question', area(q.text, (v) => { q.text = v; }, { rows: 2, maxlength: 1000, placeholder: 'Type your question…' }), 'b-wide'),
      field('Extra explanation (optional)', text(q.help, (v) => { q.help = v; }, { maxlength: 1000 }), 'b-wide'),
      extra);
  }

  render();
})();
