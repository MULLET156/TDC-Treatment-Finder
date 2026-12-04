'use strict';
// Test helpers: a small pretend gateway with invented patients, and a way to call the module
// the way the Dashboard does (signed). Invented data only; the real checks run against the
// shared demo Open Dental in CI (the "demo" job).
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { tdcSignature } = require('../lib/tdc-verify');
const { createApp } = require('../lib/app');
const { createData } = require('../lib/data');
const { createLists } = require('../lib/lists');
const { createSearches } = require('../lib/searches');

const SECRET = crypto.randomBytes(32).toString('hex');
const TODAY = '2026-11-16';
const KEY = 'odg_test_key_for_unit_tests_0001';

// Invented people. 9001 planned + insured, 9002 planned + no future appt, 9003 recall + insured,
// 9004 nothing planned, no future appt, never seen x-rays, 9005 on a list only.
const PEOPLE = {
  9001: { LName: 'Testerson', FName: 'Alex' },
  9002: { LName: 'Sampleton', FName: 'Bea' },
  9003: { LName: 'Mockford', FName: 'Cy' },
  9004: { LName: 'Fakely', FName: 'Dee' },
  9005: { LName: 'Exampleby', FName: 'Eli' },
};
const who = (n) => ({ PatNum: n, ...PEOPLE[n] });
const only = (rows, params) => rows.filter((r) => !params.patients || params.patients.map(Number).includes(r.PatNum));

function fakeRows(name, params) {
  switch (name) {
    case 'unscheduled_treatment': {
      let rows = [
        { ...who(9001), ProcNum: 1, ProcCode: 'D2740', Fee: 1200, DateTP: '2026-09-01', Priority: '' },
        { ...who(9001), ProcNum: 2, ProcCode: 'D2950', Fee: 300, DateTP: '2026-09-01', Priority: '' },
        { ...who(9002), ProcNum: 3, ProcCode: 'D2392', Fee: 240, DateTP: '2025-06-01', Priority: '' },
        { ...who(9002), ProcNum: 4, ProcCode: 'D7210', Fee: 400, DateTP: '2025-06-01', Priority: '' },
      ];
      if (params.codes) rows = rows.filter((r) => params.codes.includes(r.ProcCode));
      if (params.code_prefixes) rows = rows.filter((r) => params.code_prefixes.some((x) => r.ProcCode.startsWith(x)));
      return only(rows, params);
    }
    case 'no_future_appointment':
      return only([
        { ...who(9002), LastVisit: '2025-06-01', PlannedTotal: 640, AsOf: TODAY },
        ...(params.include_never_seen === 'true' ? [{ ...who(9004), LastVisit: null, PlannedTotal: 0, AsOf: TODAY }] : []),
      ], params).filter((r) => (!params.last_visit_before || (r.LastVisit && r.LastVisit < params.last_visit_before)) && (!params.last_visit_after || (r.LastVisit && r.LastVisit >= params.last_visit_after)));
    case 'insurance_remaining':
      return only([
        { ...who(9001), Carrier: 'Pretend Mutual', AnnualMax: 1500, Used: 300, Remaining: 1200 },
        { ...who(9003), Carrier: 'Imaginary Dental', AnnualMax: 2000, Used: 1900, Remaining: 100 },
      ], params).filter((r) => params.min_remaining === undefined || r.Remaining >= params.min_remaining);
    case 'recall_overdue':
      return [{ ...who(9003), RecallType: 'Prophy', DateDue: '2026-05-01', HmPhone: '(000) 555-0100', WirelessPhone: '(000) 555-0101', Email: 'cy@example.invalid' }];
    case 'xray_history':
      return only([9001, 9002, 9003, 9004, 9005].flatMap((n) => [
        { ...who(n), Category: 'BWX', LastDate: n === 9001 ? '2026-03-01' : null, CoveredNow: n === 9001 ? false : true },
        { ...who(n), Category: 'FMX', LastDate: '2024-01-01', CoveredNow: false },
        { ...who(n), Category: 'PANO', LastDate: null, CoveredNow: null },
      ]), params);
    case 'unscheduled_by_patient': {
      if (!fakeRows.newReports) return null;
      const by = new Map();
      for (const r of fakeRows('unscheduled_treatment', params)) {
        const x = by.get(r.PatNum) || { PatNum: r.PatNum, LName: r.LName, FName: r.FName, Procedures: 0, Total: 0, OldestDateTP: r.DateTP, Codes: [] };
        x.Procedures++; x.Total += r.Fee; if (r.DateTP < x.OldestDateTP) x.OldestDateTP = r.DateTP; if (!x.Codes.includes(r.ProcCode)) x.Codes.push(r.ProcCode);
        by.set(r.PatNum, x);
      }
      return [...by.values()].filter((x) => params.min_total === undefined || x.Total >= params.min_total);
    }
    case 'finder_counts':
      return fakeRows.finderCounts ? [{ NoFuture: 3, RecallOverdue: 2, BenefitsLeft: 4, AsOf: TODAY }] : null;
    case 'unscheduled_totals': {
      if (!fakeRows.newReports) return null;
      const rows = fakeRows('unscheduled_treatment', params);
      return [{ Patients: new Set(rows.map((r) => r.PatNum)).size, Procedures: rows.length, Total: rows.reduce((a, r) => a + r.Fee, 0) }];
    }
    default:
      return null; // finder_patients: not released yet (opendental-claude#51)
  }
}

/** A pretend gateway. opendental: what /health reports ("demo" | "real" | "not-set"). */
function startFakeGateway({ opendental = 'demo', finderPatients = null, commlogs = true, newReports = true, limitHit = [], slowMs = 0, finderCounts = false } = {}) {
  fakeRows.newReports = newReports;
  fakeRows.finderCounts = finderCounts;
  const calls = [];
  const notes = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://gw');
      const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (url.pathname === '/health') return send(200, { ok: true, version: '0.27.1', opendental: server.opendental });
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: 'bad key' } });
      calls.push(url.pathname);
      if (url.pathname === '/v1/od/providers') return send(200, [{ ProvNum: 1, Abbr: 'DOC1', FName: 'Pat', LName: 'Pretend', IsHidden: 0 }]);
      if (url.pathname === '/v1/od/carriers') return send(200, [{ CarrierNum: 7, CarrierName: 'Pretend Mutual' }]);
      if (url.pathname === '/v1/od/commlogs') {
        if (!commlogs) return send(403, { error: { message: 'Not allowed for this key' } });
        if (req.method === 'POST') {
          const b = JSON.parse(body || '{}');
          const c = { CommlogNum: 500 + notes.length, CommDateTime: '2026-11-16 10:00:00', ...b };
          notes.push(c);
          return send(201, c);
        }
        // Like Open Dental: oldest first, an old one with Windows line ends first.
        const old = { CommlogNum: 1, PatNum: 9001, CommDateTime: '2019-09-03 00:00:00', Mode_: 'Text', Note: 'Old statement\r\nline two' };
        return send(200, [old, ...notes].filter((c) => String(c.PatNum) === url.searchParams.get('PatNum')));
      }
      const pm = url.pathname.match(/^\/v1\/od\/patients\/(\d+)$/);
      if (pm) return PEOPLE[pm[1]] ? send(200, { PatNum: Number(pm[1]), ...PEOPLE[pm[1]], WirelessPhone: '(000) 555-0199', HmPhone: '', WkPhone: '', Birthdate: '1980-01-01', Email: 'x@example.invalid', Address: '1 Nowhere St' }) : send(404, { error: { message: 'not found' } });
      const m = url.pathname.match(/^\/v1\/reports\/([a-z0-9_]+)$/);
      if (!m) return send(403, { error: { message: 'not allowed' } });
      if (slowMs && m[1] !== 'unscheduled_totals') return setTimeout(() => send(200, { report: m[1], count: 0, truncated: false, rows: [] }), slowMs);
      const params = (body && JSON.parse(body).params) || {};
      calls.push(m[1]);
      const rows = m[1] === 'finder_patients' && finderPatients ? finderPatients(params) : fakeRows(m[1], params);
      if (!rows) return send(404, { error: { message: 'Unknown report' } });
      return send(200, { report: m[1], count: rows.length, truncated: limitHit.includes(m[1]), rows });
    });
  });
  server.opendental = opendental;
  server.calls = calls;
  server.notes = notes;
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const tmpDir = (p = 'finder-test-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

async function startModule({ gateway, demoOnly = true, today = TODAY, listsDir = tmpDir(), timeoutMs } = {}) {
  const logs = [];
  const data = createData({ gatewayUrl: `http://127.0.0.1:${gateway.address().port}`, gatewayKey: KEY, demoOnly, ...(timeoutMs ? { timeoutMs } : {}) });
  const app = createApp({ secret: SECRET, data, lists: createLists(listsDir), searches: createSearches(listsDir), log: (o) => logs.push(JSON.stringify(o)), today: () => today });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  return { app, data, logs, listsDir, port: app.address().port };
}

function call(port, method, pathAndQuery, { user = 'jtester', name = 'Jo Tester', roles = 'front', base = '/m/finder', sign = true, time = Date.now(), headers: extra = {}, form = null } = {}) {
  const headers = { ...extra };
  if (sign) {
    headers['x-tdc-user'] = user; headers['x-tdc-name'] = name; headers['x-tdc-roles'] = roles; headers['x-tdc-base'] = base;
    headers['x-tdc-time'] = String(time);
    headers['x-tdc-sig'] = tdcSignature(SECRET, String(time), method, pathAndQuery, user, roles, base);
  }
  const body = form ? new URLSearchParams(form).toString() : null;
  if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathAndQuery, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* html */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const close = (s) => new Promise((r) => s.close(r));

module.exports = { SECRET, TODAY, KEY, PEOPLE, startFakeGateway, startModule, call, close, tmpDir };
