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

  // ---- Quick-pick counts: loaded after the page so it shows at once (#9).
  var stats = document.querySelector('[data-counts]');
  if (stats && window.fetch) {
    fetch(stats.getAttribute('data-counts'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (d) {
        stats.querySelectorAll('[data-count]').forEach(function (a) {
          var v = d[a.getAttribute('data-count')];
          a.querySelector('.tdc-stat-count').textContent = v === null || v === undefined ? '–' : (typeof v === 'number' ? v.toLocaleString('en-US') : v);
        });
      })
      .catch(function () { stats.querySelectorAll('.tdc-stat-count').forEach(function (c) { if (c.textContent === '…') c.textContent = '–'; }); });
  }

  // ---- Phones: close the filter panel once there are results, so the list shows first.
  var filters = document.getElementById('fi-filters');
  if (filters && filters.getAttribute('data-has') && window.matchMedia('(max-width: 640px)').matches && document.querySelector('[data-row]')) {
    filters.removeAttribute('open');
  }
})();
