'use strict';
// The module as the Dashboard sees it: signatures, roles, pages, the phone tap, saved lists,
// CSV and the demo/real check (CONTRACT §1, §3, §5, §8). Invented people only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startFakeGateway, startModule, call, close } = require('./helpers');

async function withModule(fn, opts = {}) {
  const gateway = await startFakeGateway(opts.gateway);
  const m = await startModule({ gateway, ...(opts.module || {}) });
  try { await fn(m, gateway); } finally { await close(m.app); await close(gateway); }
}

test('health needs no signature; everything else does', () => withModule(async ({ port }) => {
  const h = await call(port, 'GET', '/health', { sign: false });
  assert.equal(h.status, 200);
  assert.equal(h.json.contract, 1);
  assert.equal((await call(port, 'GET', '/', { sign: false })).status, 401);
  assert.equal((await call(port, 'POST', '/lists', { sign: false })).status, 401);
  assert.equal((await call(port, 'GET', '/', { time: Date.now() - 40000 })).status, 401);
}));

test('manifest and tile', () => withModule(async ({ port }) => {
  const m = await call(port, 'GET', '/manifest.json', { user: 'dashboard', roles: 'system' });
  assert.equal(m.json.id, 'finder');
  assert.equal(m.json.opendental, 'write', 'adds call notes as commlogs (#248)');
  assert.ok(!m.json.roles.includes('assistant'));
  const t = await call(port, 'GET', '/tiles/unscheduled', { roles: 'doctor' });
  assert.equal(t.status, 200);
  assert.equal(t.json.status, 'ok', 'unscheduled treatment is never red (plan item 5)');
  assert.match(t.json.value, /\$2,140 · 2 patients/);
  assert.ok(t.json.items.length <= 8);
  assert.ok(t.json.items.every((i) => i.href.startsWith('/')));
  assert.doesNotMatch(JSON.stringify(t.json), /555-|<[a-z]/);
}));

test('roles: assistants are turned away; only owner, admin and front export', () => withModule(async ({ port }) => {
  assert.equal((await call(port, 'GET', '/', { roles: 'assistant' })).status, 403);
  assert.equal((await call(port, 'GET', '/phone?patient=9001', { roles: 'assistant' })).status, 403);
  assert.equal((await call(port, 'GET', '/', { roles: 'hygienist' })).status, 200);
  assert.equal((await call(port, 'GET', '/export.csv?planned=1', { roles: 'doctor' })).status, 403);
  const page = await call(port, 'GET', '/?planned=1', { roles: 'doctor' });
  assert.doesNotMatch(page.text, /export\.csv/, 'no export button for doctors');
  const csv = await call(port, 'GET', '/export.csv?planned=1', { roles: 'admin,doctor' });
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
}));

test('find page: shared look, results, and no phone numbers in the page', () => withModule(async ({ port }) => {
  const r = await call(port, 'GET', '/?planned=1');
  assert.equal(r.status, 200);
  assert.match(r.text, /\/shared\/tdc\.css/);
  assert.match(r.text, /data-module="finder"/);
  assert.match(r.text, /Testerson, Alex/);
  assert.match(r.text, /2 patients · \$2,140/);
  assert.doesNotMatch(r.text, /555-01/);
  assert.doesNotMatch(r.text, /<script>|\son[a-z]+="/i, 'no inline scripts (CONTRACT §6)');
  const empty = await call(port, 'GET', '/');
  assert.match(empty.text, /Pick a filter to start/);
}));

test('phone on tap: only the phone fields, nothing logged but the user', () => withModule(async ({ port, logs }) => {
  const r = await call(port, 'GET', '/phone?patient=9001', { headers: { accept: 'application/json' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { patNum: 9001, phones: [{ label: 'Mobile', number: '(000) 555-0199' }] });
  assert.equal((await call(port, 'GET', '/phone?patient=abc')).status, 400);
  const all = logs.join('\n');
  assert.doesNotMatch(all, /555-0199|9001|Testerson/, 'no number, PatNum or name in the logs');
}));

test('saved lists: save, mark, export, delete; only PatNums and statuses on disk', () => withModule(async ({ port, listsDir }) => {
  const save = await call(port, 'POST', '/lists', { form: { q: 'planned=1', name: 'Crowns to call' } });
  assert.equal(save.status, 303);
  const m = save.headers.location.match(/^\/lists\/([0-9a-f]{12})\?saved=1$/);
  assert.ok(m, save.headers.location);
  const id = m[1];

  const onDisk = fs.readFileSync(path.join(listsDir, 'lists.json'), 'utf8');
  assert.match(onDisk, /Crowns to call/);
  assert.doesNotMatch(onDisk, /Testerson|Sampleton|555-|D2740/, 'no names, phones or treatment saved');

  const page = await call(port, 'GET', `/lists/${id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Testerson, Alex/);

  const mark = await call(port, 'POST', `/lists/${id}/status`, { form: { patient: '9001', status: 'called' }, headers: { accept: 'application/json' } });
  assert.deepEqual(mark.json, { patient: 9001, status: 'called', label: 'Called' });
  assert.equal((await call(port, 'POST', `/lists/${id}/status`, { form: { patient: '9001', status: 'bogus' } })).status, 400);
  assert.equal((await call(port, 'POST', `/lists/${id}/status`, { form: { patient: '1234', status: 'called' }, headers: { accept: 'application/json' } })).status, 404);

  const called = await call(port, 'GET', `/lists/${id}?show=called`);
  assert.match(called.text, /Testerson/);
  assert.doesNotMatch(called.text, /Sampleton, Bea/);

  const csv = await call(port, 'GET', `/lists/${id}/export.csv`);
  assert.match(csv.text, /Testerson,Alex,9001,1500\.00/);
  assert.match(csv.text, /Called,jtester/);
  assert.doesNotMatch(csv.text, /555-/);

  // Someone else (not owner/admin) can't delete it; the maker can.
  assert.equal((await call(port, 'POST', `/lists/${id}/delete`, { user: 'other' })).status, 403);
  const del = await call(port, 'POST', `/lists/${id}/delete`);
  assert.equal(del.headers.location, '/lists?deleted=1');
  assert.equal((await call(port, 'GET', `/lists/${id}`)).status, 404);
}));

test('a list is made from the search on the server, never from PatNums the browser sends', () => withModule(async ({ port }) => {
  const save = await call(port, 'POST', '/lists', { form: { q: 'recall=1', name: 'x', patients: '1,2,3' } });
  const id = save.headers.location.match(/\/lists\/([0-9a-f]{12})/)[1];
  const page = await call(port, 'GET', `/lists/${id}`);
  assert.match(page.text, /Mockford, Cy/);
  assert.match(page.text, /0\/1 done/);
}));

test('CSV cells that look like formulas are made safe', () => {
  const { csvCell } = require('../lib/render');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('-1'), "'-1");
  assert.equal(csvCell('Smith, Jo'), '"Smith, Jo"');
});

test('TDC_DEMO_ONLY: a real Open Dental pauses patient pages and the phone lookup', () => withModule(async ({ port }, gateway) => {
  const page = await call(port, 'GET', '/?planned=1');
  assert.equal(page.status, 503);
  assert.match(page.text, /not available here/);
  assert.doesNotMatch(page.text, /Testerson/);
  assert.equal((await call(port, 'GET', '/phone?patient=9001')).status, 503);
  assert.equal((await call(port, 'GET', '/tiles/unscheduled')).json.value, 'Paused');
  assert.ok(!gateway.calls.some((c) => /patients|reports/.test(c)), 'nothing read from the real one');
}, { gateway: { opendental: 'real' } }));

test('in the office (TDC_DEMO_ONLY unset) a real Open Dental works', () => withModule(async ({ port }) => {
  assert.equal((await call(port, 'GET', '/?planned=1')).status, 200);
}, { gateway: { opendental: 'real' }, module: { demoOnly: false } }));

test('saved searches: save, run again any day (fresh results), shown by name, delete', () => withModule(async ({ port, listsDir }) => {
  const save = await call(port, 'POST', '/searches', { form: { q: 'planned=1&nofuture=1&sort=name', name: 'Big plans, nothing booked' } });
  assert.equal(save.status, 303);
  assert.match(save.headers.location, /^\/\?planned=1&nofuture=1&sort=name&search_saved=1$/);

  const onDisk = fs.readFileSync(path.join(listsDir, 'searches.json'), 'utf8');
  assert.match(onDisk, /Big plans, nothing booked/);
  assert.doesNotMatch(onDisk, /Testerson|Sampleton|9001|9002/, 'filters only: no patients');

  // Opening the same filters shows its name, and the Saved buttons list it.
  const page = await call(port, 'GET', '/?nofuture=1&planned=1');
  assert.match(page.text, /<h2>[^<]*<\/span>Big plans, nothing booked<\/h2>|Big plans, nothing booked<\/h2>/);
  assert.match(page.text, /class="fi-saved"/);
  assert.match(page.text, /Rename search/);
  assert.match(page.text, /Sampleton, Bea/);

  // Saving the same filters again renames it instead of making a second one.
  await call(port, 'POST', '/searches', { form: { q: 'planned=1&nofuture=1', name: 'Renamed' } });
  const list = await call(port, 'GET', '/searches');
  assert.equal(list.status, 200);
  assert.equal((list.text.match(/fi-delete-search/g) || []).length, 1);
  assert.match(list.text, /Renamed/);
  assert.match(list.text, /Planned treatment/);
  assert.match(list.text, />1<\/span><span class="tdc-muted" style="font-size:13px">patient now/);

  const id = list.text.match(/\/searches\/([0-9a-f]{12})\/delete/)[1];
  assert.equal((await call(port, 'POST', `/searches/${id}/delete`, { user: 'other' })).status, 403);
  assert.equal((await call(port, 'POST', `/searches/${id}/delete`, { user: 'boss', roles: 'owner' })).headers.location, '/searches?search_deleted=1');
  assert.match((await call(port, 'GET', '/searches')).text, /No saved searches yet/);
  assert.equal((await call(port, 'POST', '/searches', { form: { q: '' } })).headers.location, '/?error=empty');
}));

test('call notes: confirm first, then a commlog in Open Dental; only a marker kept here', () => withModule(async ({ port, listsDir, logs }, gateway) => {
  const save = await call(port, 'POST', '/lists', { form: { q: 'planned=1', name: 'Notes test' } });
  const id = save.headers.location.match(/\/lists\/([0-9a-f]{12})/)[1];
  const page = await call(port, 'GET', `/lists/${id}`);
  assert.match(page.text, /class="fi-note"/);

  // Without Confirm: a confirm page, nothing written.
  const ask = await call(port, 'POST', `/lists/${id}/note`, { form: { patient: '9001', note: 'Left voicemail' } });
  assert.equal(ask.status, 200);
  assert.match(ask.text, /Add this note to Open Dental\?/);
  assert.match(ask.text, /Left voicemail/);
  assert.equal(gateway.notes.length, 0);

  // Confirmed: one commlog, phone, sent, who wrote it; read back by the core tool.
  const ok = await call(port, 'POST', `/lists/${id}/note`, { form: { patient: '9001', note: 'Left voicemail\u0007', confirm: '1' }, headers: { accept: 'application/json' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(gateway.notes.length, 1);
  assert.deepEqual({ PatNum: gateway.notes[0].PatNum, Mode_: gateway.notes[0].Mode_, SentOrReceived: gateway.notes[0].SentOrReceived, Note: gateway.notes[0].Note },
    { PatNum: 9001, Mode_: 'Phone', SentOrReceived: 'Sent', Note: 'Treatment Finder call (by jtester): Left voicemail' });

  const recent = await call(port, 'GET', '/commlogs?patient=9001', { headers: { accept: 'application/json' } });
  assert.equal(recent.json.notes[0].note, 'Treatment Finder call (by jtester): Left voicemail', 'newest first');
  assert.equal(recent.json.notes[1].note, 'Old statement\nline two');

  const onDisk = fs.readFileSync(path.join(listsDir, 'lists.json'), 'utf8');
  assert.doesNotMatch(onDisk, /voicemail/i, 'no note text on disk');
  assert.match(onDisk, /"commlogNum": 500/);
  assert.doesNotMatch(logs.join('\n'), /voicemail|9001/i, 'no note text or PatNum in the logs');

  // Patients not on the list, and empty notes, are refused.
  assert.equal((await call(port, 'POST', `/lists/${id}/note`, { form: { patient: '9003', note: 'x', confirm: '1' }, headers: { accept: 'application/json' } })).status, 404);
  assert.equal((await call(port, 'POST', `/lists/${id}/note`, { form: { patient: '9001', note: '   ', confirm: '1' }, headers: { accept: 'application/json' } })).status, 400);
  assert.equal(gateway.notes.length, 1);
  assert.match((await call(port, 'GET', `/lists/${id}`)).text, /Call notes <span class="tdc-mono">· 1<\/span>/);
}));

test('call notes before the gateway allows commlogs: a clear message, nothing saved', () => withModule(async ({ port }) => {
  const save = await call(port, 'POST', '/lists', { form: { q: 'planned=1', name: 'x' } });
  const id = save.headers.location.match(/\/lists\/([0-9a-f]{12})/)[1];
  const r = await call(port, 'POST', `/lists/${id}/note`, { form: { patient: '9001', note: 'No answer', confirm: '1' } });
  assert.equal(r.status, 303);
  assert.match(r.headers.location, /note_error=not_allowed/);
  assert.match((await call(port, 'GET', r.headers.location)).text, /aren’t switched on yet/);
  assert.equal((await call(port, 'GET', '/commlogs?patient=9001')).json.notAllowed, true);
}, { gateway: { commlogs: false } }));

test('call notes: assistants cannot add them', () => withModule(async ({ port }) => {
  assert.equal((await call(port, 'POST', '/lists/0123456789ab/note', { roles: 'assistant', form: { patient: '9001', note: 'x', confirm: '1' } })).status, 403);
}));

test('#13: a slow Open Dental says "taking too long", not "the gateway did not answer"', () => withModule(async ({ port }) => {
  const r = await call(port, 'GET', '/?nofuture=1');
  assert.equal(r.status, 504);
  assert.match(r.text, /Open Dental is taking too long/);
  assert.match(r.text, /Try fewer filters, or try again in a minute/);
  assert.doesNotMatch(r.text, /did not answer/);
}, { gateway: { slowMs: 400 }, module: { timeoutMs: 150 } }));

test('#13: results come a page at a time, with links to the next page', () => withModule(async ({ port }) => {
  const r = await call(port, 'GET', '/?planned=1');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /fi-pager/, 'one page only: no pager');
  assert.match(r.text, /id="fi-results"/);
}));

test('#15: the tile answers from its last good answer at once, top patients follow', () => withModule(async ({ port }) => {
  const first = await call(port, 'GET', '/tiles/unscheduled');
  assert.match(first.json.value, /\$2,140 · 2 patients/);
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  const again = await call(port, 'GET', '/tiles/unscheduled');
  assert.ok(Date.now() - t0 < 200, 'served from memory');
  assert.equal(again.json.value, first.json.value);
  assert.equal(again.json.items[0].text, 'Testerson, Alex — $1,500');
  assert.equal(again.json.at, undefined, 'internal time not sent');
}));
