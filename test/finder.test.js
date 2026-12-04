'use strict';
// The filters on their own: reading them, combining them, x-rays due, sorting. Invented data.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../lib/finder');
const { createData, settingsFrom } = require('../lib/data');
const { startFakeGateway, close, KEY, TODAY } = require('./helpers');

const settings = settingsFrom({});
const q = (s) => F.parseFilters(new URLSearchParams(s));

test('filters: bad values are dropped, codes cleaned, related filters switched on', () => {
  const f = q('codes=d2740, x;y DROP TABLE,D2950&min=$1,000&age_min=200&prov=abc&seen_before=2026-13-01&xray=nope&never=1');
  assert.deepEqual(f.codes, ['D2740', 'X', 'Y', 'DROP', 'TABLE', 'D2950']);
  assert.equal(f.minPlanned, 1000);
  assert.equal(f.planned, true, 'codes imply planned treatment');
  assert.equal(f.noFuture, true, 'never seen implies no future appointment');
  assert.equal(f.ageMin, null);
  assert.equal(f.prov, null);
  assert.equal(f.seenBefore, null);
  assert.equal(f.xray, '');
  assert.equal(q('age_min=60&age_max=20').ageMin, 20, 'swapped');
  assert.equal(F.anyFilter(q('')), false);
});

test('filters survive a round trip through the query string', () => {
  const s = 'planned=1&codes=D2740&cat=restorative&min=500&nofuture=1&seen_after=2025-01-01&carrier=7&benefits_min=100&xray=bwx&recall=1&prov=2&age_min=18&age_max=65&sort=name&dir=asc';
  assert.equal(F.toQuery(q(s)), s);
  assert.equal(F.presetOf(q('planned=1&sort=name')), 'planned');
  assert.equal(F.presetOf(q('benefits=1')), 'benefits');
  assert.equal(F.presetOf(q('planned=1&recall=1')), '');
});

test('planned treatment per patient: codes, category and minimum', () => {
  const rows = [
    { PatNum: 1, ProcCode: 'D2740', Fee: 1000, DateTP: '2026-01-02' },
    { PatNum: 1, ProcCode: 'D7210', Fee: 300, DateTP: '2025-01-02' },
    { PatNum: 2, ProcCode: 'D2392', Fee: 200, DateTP: '2026-05-01' },
  ];
  const all = F.plannedByPatient(rows);
  assert.equal(all.get(1).total, 1300);
  assert.equal(all.get(1).oldest, '2025-01-02');
  const resto = F.plannedByPatient(rows, { cat: 'restorative', codes: [], minPlanned: 500 });
  assert.deepEqual([...resto.keys()], [1]);
  assert.equal(resto.get(1).total, 1000);
});

test('x-rays due: interval, FMX counts for bitewings, plan not covering yet', () => {
  const s = { bwxMonths: 12, fmxMonths: 60, panoMonths: 60 };
  const t = '2026-11-16';
  assert.deepEqual(F.xrayDue([{ Category: 'BWX', LastDate: '2025-10-01' }], ['BWX'], t, s), ['BWX']);
  assert.deepEqual(F.xrayDue([{ Category: 'BWX', LastDate: '2026-03-01' }], ['BWX'], t, s), []);
  assert.deepEqual(F.xrayDue([{ Category: 'BWX', LastDate: null }, { Category: 'FMX', LastDate: '2026-06-01' }], ['BWX'], t, s), [], 'recent FMX covers bitewings');
  assert.deepEqual(F.xrayDue([{ Category: 'BWX', LastDate: null, CoveredNow: false }], ['BWX'], t, s), [], 'not covered yet');
  assert.deepEqual(F.xrayDue([], ['FMX'], t, s), ['FMX'], 'never taken');
});

test('search combines filters (AND) and fills in the columns', async () => {
  const gw = await startFakeGateway();
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const run = (s) => F.find(data, q(s), { today: TODAY, settings });

    const planned = await run('planned=1');
    assert.deepEqual(planned.rows.map((r) => r.patNum), [9001, 9002], 'biggest first');
    assert.equal(planned.plannedTotal, 2140);
    assert.equal(planned.rows[0].benefits, 1200);
    assert.equal(planned.rows[0].nextVisit, 'booked');
    assert.equal(planned.rows[1].nextVisit, 'none');
    assert.equal(planned.rows[1].lastVisit, '2025-06-01');

    assert.deepEqual((await run('planned=1&nofuture=1')).rows.map((r) => r.patNum), [9002]);
    assert.deepEqual((await run('planned=1&benefits=1')).rows.map((r) => r.patNum), [9001]);
    assert.deepEqual((await run('cat=surgery')).rows.map((r) => r.patNum), [9002]);
    assert.equal((await run('cat=surgery')).rows[0].planned, 400, 'only the matching treatment');

    const recall = await run('recall=1');
    assert.deepEqual(recall.rows.map((r) => r.patNum), [9003]);
    assert.equal(recall.rows[0].recallType, 'Prophy');
    assert.ok(!JSON.stringify(recall).includes('555-01'), 'recall_overdue phone columns are dropped');

    const xr = await run('planned=1&xray=bwx');
    assert.deepEqual(xr.rows.map((r) => r.patNum), [9002], '9001 had bitewings this year');
    assert.deepEqual(xr.rows[0].xrayDue, ['BWX']);

    const alone = await run('xray=fmx');
    assert.ok(alone.notes.some((n) => /insurance on file/.test(n)));

    const age = await run('age_min=18');
    assert.equal(age.needFilter, true);
    assert.equal(age.finderPatients, false);
    assert.ok(age.notes.some((n) => /finder_patients/.test(n)));

    const byName = await run('planned=1&sort=name&dir=desc');
    assert.deepEqual(byName.rows.map((r) => r.patNum), [9001, 9002]);
  } finally { await close(gw); }
});

test('with finder_patients: age, provider and next appointment come from it', async () => {
  const fp = (p) => [
    { PatNum: 9001, LName: 'Testerson', FName: 'Alex', Age: 45, PriProv: 1, Provider: 'DOC1', LastVisit: '2026-10-01', NextVisit: '2026-12-10' },
    { PatNum: 9002, LName: 'Sampleton', FName: 'Bea', Age: 12, PriProv: 1, Provider: 'DOC1', LastVisit: '2025-06-01', NextVisit: null },
  ].filter((r) => (!p.patients || p.patients.includes(r.PatNum)) && (p.min_age === undefined || r.Age >= p.min_age));
  const gw = await startFakeGateway({ finderPatients: fp });
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const r = await F.find(data, q('planned=1&age_min=18'), { today: TODAY, settings });
    assert.deepEqual(r.rows.map((x) => x.patNum), [9001]);
    assert.equal(r.rows[0].nextVisit, '2026-12-10');
    assert.equal(r.rows[0].age, 45);
    assert.equal(r.finderPatients, true);
    assert.deepEqual(r.notes, []);
  } finally { await close(gw); }
});

test('tile summary: total and patients', async () => {
  const gw = await startFakeGateway();
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const s = await F.unscheduledSummary(data);
    assert.equal(s.total, 2140);
    assert.equal(s.patients, 2);
    assert.equal(s.top[0].patNum, 9001);
  } finally { await close(gw); }
});

test('quick picks use icons the shared header draws (CONTRACT §4 / shell.js)', () => {
  const known = ['calendar', 'search', 'chart', 'box', 'home', 'settings', 'user', 'bell', 'alert', 'clock', 'check', 'list', 'plus', 'history', 'dollar', 'pulse', 'filter', 'down', 'x', 'shield'];
  assert.equal(F.PRESETS.find((p) => p.id === 'benefits').icon, 'shield', 'DESIGN §5 Icons: shield means insurance');
  for (const p of F.PRESETS) assert.ok(known.includes(p.icon), `${p.id}: ${p.icon}`);
});

test('unscheduled treatment uses the per-patient and totals reports (#9), and still works with an older gateway', async () => {
  for (const newReports of [true, false]) {
    const gw = await startFakeGateway({ newReports });
    try {
      const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
      const s = await F.unscheduledSummary(data);
      assert.equal(s.total, 2140, `newReports=${newReports}`);
      assert.equal(s.patients, 2);
      const r = await F.find(data, q('planned=1&min=1000'), { today: TODAY, settings });
      assert.deepEqual(r.rows.map((x) => x.patNum), [9001]);
      const cat = await F.find(data, q('cat=surgery'), { today: TODAY, settings });
      assert.deepEqual(cat.rows.map((x) => [x.patNum, x.planned]), [[9002, 400]]);
      assert.equal(gw.calls.includes('unscheduled_by_patient'), true);
      assert.equal(gw.calls.includes('unscheduled_totals'), true);
    } finally { await close(gw); }
  }
});

test('a count that hit the report limit says so ("5,000+"), never a cap that looks like a total (#9)', async () => {
  const gw = await startFakeGateway({ limitHit: ['no_future_appointment'] });
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const c = await F.presetCounts(data);
    assert.equal(c.nofuture, '1+');
    assert.equal(c.planned, 2);
  } finally { await close(gw); }
});

test('#13: a search runs its reports once; re-sorting and paging reuse it for 60 s', async () => {
  const gw = await startFakeGateway();
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const p1 = await F.find(data, q('planned=1'), { today: TODAY, settings, pageSize: 1 });
    assert.equal(p1.total, 2);
    assert.equal(p1.pages, 2);
    assert.deepEqual(p1.rows.map((r) => r.patNum), [9001]);
    assert.equal(p1.plannedTotal, 2140, 'the total covers every match, not just the page');
    const before = gw.calls.filter((c) => c === 'unscheduled_by_patient').length;
    const p2 = await F.find(data, q('planned=1'), { today: TODAY, settings, pageSize: 1, page: 1 });
    assert.deepEqual(p2.rows.map((r) => r.patNum), [9002]);
    const byName = await F.find(data, q('planned=1&sort=name&dir=desc'), { today: TODAY, settings });
    assert.deepEqual(byName.rows.map((r) => r.patNum), [9001, 9002]);
    assert.equal(gw.calls.filter((c) => c === 'unscheduled_by_patient').length, before, 'no new search for page 2 or a new sort');
    // Only the page's patients get their columns read.
    const ins = gw.calls.filter((c) => c === 'insurance_remaining').length;
    assert.ok(ins >= 1);
    // Sorting by a column the filters didn't read reads it for every match, then sorts.
    const byBen = await F.find(data, q('planned=1&sort=benefits'), { today: TODAY, settings, pageSize: 1 });
    assert.deepEqual(byBen.rows.map((r) => r.patNum), [9001], '$1,200 left beats no insurance');
  } finally { await close(gw); }
});

test('a report the key cannot use is logged once by name (no parameters, no patient data)', async () => {
  const gw = await startFakeGateway({ newReports: false });
  try {
    const lines = [];
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true, log: (o) => lines.push(o) });
    await F.unscheduledSummary(data);
    await F.unscheduledSummary(data);
    const miss = lines.filter((l) => l.event === 'report_unavailable');
    assert.deepEqual(miss.map((l) => l.report).sort(), ['unscheduled_by_patient', 'unscheduled_totals']);
    assert.equal(miss[0].status, 404);
  } finally { await close(gw); }
});

// ---- Real-data speed (opendental-claude #87): request limit, background counts, timing log.

function stubClient(rowsFor = () => [], delayMs = 20) {
  const seen = { live: 0, max: 0, maxBackgroundAlone: 0, calls: [] };
  return {
    seen,
    client: {
      async runReport(name, input) {
        seen.calls.push({ name, input });
        seen.live++; seen.max = Math.max(seen.max, seen.live);
        await new Promise((ok) => setTimeout(ok, delayMs));
        seen.live--;
        return { rows: rowsFor(name, input), truncated: false };
      },
    },
  };
}

test('#87: the Finder runs at most 2 reports at once, and background work never jumps ahead of a search', async () => {
  const { seen, client } = stubClient();
  const data = createData({ client, demoOnly: true });
  const order = [];
  const bg = [1, 2, 3].map((i) => data.report('recall_overdue', { limit: i }, { background: true }).then(() => order.push(`bg${i}`)));
  const fg = [1, 2, 3, 4].map((i) => data.report('finder_patients', { limit: i }).then(() => order.push(`fg${i}`)));
  await Promise.all([...bg, ...fg]);
  assert.equal(seen.max, 2);
  // bg1 had already started; every search finishes before the remaining background reports.
  assert.ok(order.indexOf('fg4') < order.indexOf('bg3'), order.join(','));
});

test('#87: each report run is logged with its name, time and row count only', async () => {
  const lines = [];
  const { client } = stubClient(() => [{ PatNum: 9001 }, { PatNum: 9002 }]);
  const data = createData({ client, demoOnly: true, log: (x) => lines.push(x) });
  await data.report('finder_patients', { patients: [9001, 9002], limit: 5000 });
  await data.report('finder_patients', { patients: [9001, 9002], limit: 5000 }); // cached: not run again
  const runs = lines.filter((l) => l.event === 'report');
  assert.equal(runs.length, 1);
  assert.deepEqual(Object.keys(runs[0]).sort(), ['event', 'ms', 'report', 'rows', 'time', 'truncated']);
  assert.equal(runs[0].rows, 2);
  assert.ok(!JSON.stringify(lines).includes('9001'), 'no PatNums in the log');
});

test('#87: with other filters, insurance is read for the patients they found, not the whole office', async () => {
  const { seen, client } = stubClient((name, input) => {
    if (name === 'unscheduled_by_patient') return [{ PatNum: 9001, Total: 900, Codes: ['D2740'] }, { PatNum: 9002, Total: 400, Codes: ['D7140'] }];
    if (name === 'insurance_remaining') return (input.patients || [9001, 9002, 9003]).map((n) => ({ PatNum: n, AnnualMax: 1500, Remaining: 800 }));
    return [];
  });
  const data = createData({ client, demoOnly: true });
  await F.collect(data, q('planned=1&benefits_min=500'), { today: TODAY, settings });
  const ins = seen.calls.filter((c) => c.name === 'insurance_remaining');
  assert.equal(ins.length, 1);
  assert.deepEqual(ins[0].input.patients, [9001, 9002]);
  assert.equal(ins[0].input.min_remaining, 500);
});

test('#87: quick-pick counts can leave out a count that was slow, without asking Open Dental for it', async () => {
  const { seen, client } = stubClient();
  const data = createData({ client, demoOnly: true });
  const c = await F.presetCounts(data, { background: true, skip: new Set(['benefits']) });
  assert.equal(c.benefits, null);
  assert.equal(seen.calls.some((x) => x.name === 'insurance_remaining'), false);
});

test('#87: quick-pick counts come from finder_counts when the gateway has it (no whole-office lists)', async () => {
  const gw = await startFakeGateway({ finderCounts: true });
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    const c = await F.presetCounts(data, { background: true });
    assert.deepEqual(c, { planned: 2, nofuture: 3, recall: 2, benefits: 4 });
    for (const r of ['no_future_appointment', 'recall_overdue', 'insurance_remaining']) assert.equal(gw.calls.includes(r), false, r);
  } finally { await close(gw); }
});
