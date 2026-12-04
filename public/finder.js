// Treatment Finder page script (CONTRACT §6: no inline scripts). Works without it too,
// except the phone numbers, which are only fetched when a staff member taps a row.
(function () {
  'use strict';
  var base = document.body.getAttribute('data-base') || '';

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text) e.textContent = text;
    return e;
  }

  function toast(msg) {
    var t = el('div', { 'class': 'tdc-toast', role: 'status' }, msg);
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 4000);
  }

  // ---- Phone numbers: fetched for one patient when tapped, never stored in the page's URL.
  function showPhone(btn) {
    if (!btn || btn.disabled) return;
    var pat = btn.getAttribute('data-phone');
    btn.disabled = true;
    btn.textContent = 'Loading…';
    fetch(base + '/phone?patient=' + encodeURIComponent(pat), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (d) {
        var box = el('span', { 'class': 'fi-phones' });
        if (!d.phones || !d.phones.length) box.appendChild(el('span', {}, 'No phone on file'));
        (d.phones || []).forEach(function (p) {
          var line = el('div');
          line.appendChild(el('span', {}, p.label));
          line.appendChild(el('a', { href: 'tel:' + String(p.number).replace(/[^\d+]/g, '') }, p.number));
          box.appendChild(line);
        });
        btn.replaceWith(box);
      })
      .catch(function () {
        btn.disabled = false;
        btn.textContent = 'Phone';
        toast('Could not load the phone number. Try again.');
      });
  }

  document.addEventListener('click', function (e) {
    var t = e.target;
    var btn = t.closest && t.closest('button.fi-phone');
    if (btn) { e.preventDefault(); showPhone(btn); return; }
    // Tapping anywhere on a results row (not a link or form control) shows the phone too.
    var row = t.closest && t.closest('tr[data-row]');
    if (row && !t.closest('a, button, input, select, form')) showPhone(row.querySelector('button.fi-phone'));
  });

  // ---- Call status on a saved list: save without reloading the page.
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form.classList.contains('fi-delete')) {
      var msg = form.classList.contains('fi-delete-search')
        ? 'Delete this saved search? Open Dental is not changed.'
        : 'Delete this call list? The call statuses on it are lost. Open Dental is not changed.';
      if (!window.confirm(msg)) e.preventDefault();
      return;
    }
    if (!form.classList.contains('fi-status')) return;
    var btn = e.submitter;
    if (!btn || !window.fetch || !window.URLSearchParams) return;
    e.preventDefault();
    var body = new URLSearchParams();
    body.set('patient', form.querySelector('[name=patient]').value);
    body.set('status', btn.value);
    fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (d) {
        form.querySelectorAll('button[name=status]').forEach(function (b) { b.setAttribute('aria-pressed', b.value === d.status ? 'true' : 'false'); });
        var row = form.closest('.tdc-row');
        if (row) row.setAttribute('data-status', { '': 'new', called: 'info', scheduled: 'ok', declined: 'warn' }[d.status] || 'new');
        toast(d.label + (d.status ? ' · saved' : ''));
      })
      .catch(function () { toast('Could not save. Try again.'); });
  });

  // ---- Searching… (#13): say it's working the moment a search starts, and stop double searches.
  function searching() {
    var box = document.getElementById('fi-results');
    if (!box || document.getElementById('fi-searching')) return;
    var c = el('div', { id: 'fi-searching', 'class': 'tdc-callout', 'data-status': 'info', role: 'status', 'aria-live': 'polite' });
    var d = el('div');
    d.appendChild(el('strong', {}, 'Searching Open Dental…'));
    d.appendChild(document.createTextNode(' This can take up to a minute.'));
    c.appendChild(d);
    box.insertBefore(c, box.firstChild);
    box.setAttribute('aria-busy', 'true');
    c.scrollIntoView({ block: 'nearest' });
  }
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (form.getAttribute('role') !== 'search') return;
    var btn = form.querySelector('button[type=submit]');
    if (btn && btn.disabled) { e.preventDefault(); return; }
    if (btn) { btn.disabled = true; btn.textContent = 'Searching…'; }
    searching();
  });
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('.tdc-stats[data-counts] a, .fi-saved a, .fi-table th a, .fi-pager a');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
    if (a.getAttribute('data-busy')) { e.preventDefault(); return; }
    a.setAttribute('data-busy', '1');
    searching();
  });
  // Back/forward from the browser's cache: forget the busy state.
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    var s = document.getElementById('fi-searching'); if (s) s.remove();
    document.querySelectorAll('[data-busy]').forEach(function (a) { a.removeAttribute('data-busy'); });
    document.querySelectorAll('form[role=search] button[type=submit]').forEach(function (b) { b.disabled = false; b.textContent = 'Find patients'; });
  });

  // ---- Quick-pick counts: loaded after the page so it shows at once (#9).
  // The counts are worked out in the background; any not ready yet are asked for again once.
  var stats = document.querySelector('[data-counts]');
  function loadCounts(again) {
    fetch(stats.getAttribute('data-counts'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (d) {
        var missing = false;
        stats.querySelectorAll('[data-count]').forEach(function (a) {
          var v = d[a.getAttribute('data-count')];
          if (v === null || v === undefined) missing = true;
          a.querySelector('.tdc-stat-count').textContent = v === null || v === undefined ? '–' : (typeof v === 'number' ? v.toLocaleString('en-US') : v);
        });
        if (missing && again) setTimeout(function () { loadCounts(false); }, 20000);
      })
      .catch(function () { stats.querySelectorAll('.tdc-stat-count').forEach(function (c) { if (c.textContent === '…') c.textContent = '–'; }); });
  }
  if (stats && window.fetch) loadCounts(true);

  // ---- Call notes: quick phrases, recent notes when the box opens, inline Confirm.
  document.addEventListener('click', function (e) {
    var q = e.target.closest && e.target.closest('button[data-phrase]');
    if (!q) return;
    var ta = q.closest('form').querySelector('textarea');
    ta.value = (ta.value.trim() ? ta.value.trim() + '. ' : '') + q.getAttribute('data-phrase');
    ta.focus();
  });

  function loadRecent(box) {
    var out = box.querySelector('.fi-note-recent');
    if (!out || box.getAttribute('data-loaded')) return;
    box.setAttribute('data-loaded', '1');
    out.textContent = 'Loading notes from Open Dental…';
    fetch(base + '/commlogs?patient=' + encodeURIComponent(box.getAttribute('data-patnum')), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (d) {
        out.textContent = '';
        if (d.notAllowed) { out.appendChild(el('p', { 'class': 'tdc-hint' }, 'Notes from Open Dental can’t be shown yet (the gateway hasn’t allowed it).')); return; }
        if (!d.notes.length) { out.appendChild(el('p', { 'class': 'tdc-hint' }, 'No notes in this patient’s communication log yet.')); return; }
        var ul = el('ul', { 'class': 'fi-note-list', 'aria-label': 'Recent communication log' });
        d.notes.forEach(function (n) { ul.appendChild(noteItem(n.at, n.mode, n.note)); });
        out.appendChild(el('p', { 'class': 'tdc-hint' }, 'Latest in Open Dental:'));
        out.appendChild(ul);
      })
      .catch(function () { box.removeAttribute('data-loaded'); out.textContent = 'Could not load the notes.'; });
  }
  function noteItem(at, mode, text) {
    var li = el('li');
    li.appendChild(el('span', { 'class': 'tdc-mono tdc-muted' }, String(at).replace('T', ' ') + (mode && mode !== 'None' ? ' · ' + mode : '')));
    li.appendChild(el('div', {}, text));
    return li;
  }
  document.addEventListener('toggle', function (e) {
    if (e.target.classList && e.target.classList.contains('fi-note') && e.target.open) loadRecent(e.target);
  }, true);

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.classList.contains('fi-note-form') || !window.fetch) return;
    e.preventDefault();
    var ta = form.querySelector('textarea');
    var text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    var old = form.querySelector('.fi-confirm');
    if (old) old.remove();
    // Confirm before anything goes to Open Dental (PLAN.md: writes go through Confirm).
    var box = el('div', { 'class': 'fi-confirm tdc-callout', 'data-status': 'info', role: 'group', 'aria-label': 'Confirm call note' });
    var body = el('div');
    body.appendChild(el('strong', {}, 'Add to Open Dental as a phone call?'));
    body.appendChild(el('p', { style: 'margin:4px 0 8px;white-space:pre-wrap' }, text));
    var yes = el('button', { type: 'button', 'class': 'tdc-btn tdc-btn-primary' }, 'Confirm');
    var no = el('button', { type: 'button', 'class': 'tdc-btn' }, 'Edit');
    var row = el('div', { 'class': 'tdc-btn-row' });
    row.appendChild(yes); row.appendChild(no);
    body.appendChild(row);
    box.appendChild(body);
    form.appendChild(box);
    yes.focus();
    no.addEventListener('click', function () { box.remove(); ta.focus(); });
    yes.addEventListener('click', function () {
      yes.disabled = true; yes.textContent = 'Saving…';
      var p = new URLSearchParams();
      p.set('patient', form.querySelector('[name=patient]').value);
      p.set('note', text);
      p.set('confirm', '1');
      fetch(form.action, { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() })
        .then(function (r) { return r.json().then(function (d) { return r.ok ? d : Promise.reject(d.error || r.status); }); })
        .then(function (d) {
          box.remove();
          ta.value = '';
          var details = form.closest('.fi-note');
          var out = details.querySelector('.fi-note-recent');
          var ul = out.querySelector('ul');
          if (!ul) { out.textContent = ''; out.appendChild(el('p', { 'class': 'tdc-hint' }, 'Latest in Open Dental:')); ul = el('ul', { 'class': 'fi-note-list' }); out.appendChild(ul); }
          ul.insertBefore(noteItem(d.at, 'Phone', d.text), ul.firstChild);
          var sum = details.querySelector('summary');
          var n = (Number((sum.textContent.match(/(\d+)\s*$/) || [])[1]) || 0) + 1;
          sum.textContent = 'Call notes · ' + n;
          toast('Note added to Open Dental');
        })
        .catch(function (err) {
          yes.disabled = false; yes.textContent = 'Confirm';
          toast(err === 'not_allowed' ? 'Call notes aren’t switched on in the gateway yet. Nothing was saved.' : 'The note wasn’t saved. Try again.');
        });
    });
  });

  // ---- Phones: close the filter panel once there are results, so the list shows first.
  var filters = document.getElementById('fi-filters');
  if (filters && filters.getAttribute('data-has') && window.matchMedia('(max-width: 640px)').matches && document.querySelector('[data-row]')) {
    filters.removeAttribute('open');
  }
})();
