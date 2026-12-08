'use strict';
// Everything the Treatment Finder reads from Open Dental, through the gateway only
// (CONTRACT §7), with the shared core/ code. Read only: this module never writes to
// Open Dental.
//
// Open Dental data stays in memory, briefly (CONTRACT §1, PLAN.md "Keep patient data where
// it belongs"): report answers are cached for CACHE_MS, never written to disk, and cleared
// when the demo/real check fails (lib/demo.js) or the gateway switches between demo and real.
// Phone numbers are never cached: they're read for one patient when a row is tapped.
//
// Reports used (opendental-claude core/reports.js, "finder" preset):
//   unscheduled_treatment  planned procedures not on a scheduled appointment (hygiene left out)
//   no_future_appointment  active patients with nothing scheduled, last visit, planned total
//   insurance_remaining    primary plan: carrier, annual max, used, left (estimate)
//   xray_history           BWX / FMX / PANO dates, plan limit, next covered
//   recall_overdue         recall past due and not scheduled (its phone and email columns are dropped at once)
//   finder_counts          the quick-pick counts in one row (opendental-claude #87; optional)
//   finder_patients        age, primary provider, last and next visit (requested: opendental-claude#51;
//                          optional until released)
// Plus GET /providers and /carriers (names for the filter dropdowns) and GET /patients/{n}
// (phone numbers for one tapped row only).
//
// The one write (TDC-Office-Plan #248, approved by Ryan): a call note from a call list is added
// to the patient's commlog after Confirm, with the shared core tool od_add_commlog, which reads
// it back. GET /commlogs shows a patient's recent notes when their note box is opened. Neither
// is cached, kept on disk or logged.

const { createClient } = require('../vendor/opendental-core/odclient');
const { runReport } = require('../vendor/opendental-core/reports');
const { buildTools } = require('../vendor/opendental-core/tools');
const { checkOpenDental } = require('./demo');

const CACHE_MS = 60 * 1000;
const CHECK_EVERY_MS = 5 * 60 * 1000;
// #21: after a failed check (at startup the gateway is often still starting), check again
// every FAST_MS for FAST_WINDOW_MS, and log the failure only if it lasts past that window.
const FAST_MS = 5 * 1000;
const FAST_WINDOW_MS = 2 * 60 * 1000;
const CACHE_MAX = 300;
const BATCH = 500; // patients per report call (the reports accept up to 500)
// Open Dental requests the Finder runs at once. The gateway shares 4 with every module, and Open
// Dental re-runs a report's whole query for each 1,000-row page, so the Finder takes at most 2
// and background work (the quick-pick counts) at most 1 of those, after any waiting search.
const SLOTS = 2;
const BACKGROUND_SLOTS = 1;

/** Settings that differ between practices (README "Settings"). */
function settingsFrom(env = process.env) {
  const months = (v, d) => Math.max(1, Math.min(240, Number(v) || d));
  return {
    tz: env.OFFICE_TZ || 'America/Los_Angeles',
    bwxMonths: months(env.XRAY_BWX_MONTHS, 12),
    fmxMonths: months(env.XRAY_FMX_MONTHS, 60),
    panoMonths: months(env.XRAY_PANO_MONTHS, 60),
    // Benefits left below this are amber, at or above green (DESIGN.md §5 "Benefits left"; same setting as the Daysheet).
    insuranceLow: Math.max(0, Number.isFinite(Number(env.INSURANCE_LOW)) && env.INSURANCE_LOW !== undefined && env.INSURANCE_LOW !== '' ? Number(env.INSURANCE_LOW) : 500),
  };
}

// Only these columns of recall_overdue are kept (it also returns phones and email).
const RECALL_KEEP = ['PatNum', 'LName', 'FName', 'RecallType', 'DateDue'];

function createData({ gatewayUrl, gatewayKey, demoOnly, stage, client, now = () => Date.now(), log = () => {}, settings = settingsFrom(), timeoutMs = 75000, fastMs = FAST_MS, fastWindowMs = FAST_WINDOW_MS }) {
  // The gateway key can change while running (Dashboard → /config/shared/module.env, CONTRACT §8).
  // No key = the module is switched off in the Dashboard: no client, no Open Dental calls.
  const makeClient = (k) => (k ? createClient({ gatewayUrl: gatewayUrl || 'http://127.0.0.1:8787', gatewayKey: k, timeoutMs }) : null);
  let key = client ? 'given' : String(gatewayKey || '').trim();
  let od = client || makeClient(key);
  // CONTRACT §1. `stage` is the old setting: "design" means demo only.
  const onlyDemo = demoOnly !== undefined ? Boolean(demoOnly) : String(stage || '').toLowerCase() === 'design';
  const cache = new Map();
  const missing = new Map(); // optional report name -> time we learned this key can't run it
  const guard = { ok: false, reason: 'Not checked yet', checkedAt: 0, gateway: null };
  let checking = null;
  let failingSince = 0; // when the current run of failed checks began (0: last check passed)
  let failLogged = false; // that run has lasted past fastWindowMs and was logged

  function setGatewayKey(next) {
    next = String(next || '').trim();
    if (client || next === key) return false;
    key = next;
    od = makeClient(key);
    cache.clear();
    missing.clear();
    Object.assign(guard, { ok: false, reason: key ? 'Not checked yet' : 'Switched off', checkedAt: 0, gateway: null });
    return true;
  }
  const isOff = () => !od;

  async function checkNow() {
    if (checking) return checking;
    if (!od) {
      cache.clear();
      Object.assign(guard, { ok: false, reason: 'Switched off', checkedAt: now(), gateway: null });
      return guard;
    }
    checking = (async () => {
      try {
        const { health: h, kind } = await checkOpenDental(od, onlyDemo);
        if (guard.gateway && guard.gateway.opendental !== kind) { cache.clear(); missing.clear(); }
        Object.assign(guard, { ok: true, reason: '', gateway: { version: h.version, opendental: kind } });
        failingSince = 0; failLogged = false;
      } catch (e) {
        Object.assign(guard, {
          ok: false,
          reason: e && e.code === 'unreachable' ? 'The Open Dental gateway is not responding.' : String((e && e.message) || 'Open Dental check failed'),
          gateway: null,
        });
        cache.clear(); // never keep data from a gateway we no longer trust
        if (!failingSince) failingSince = now();
        if (!failLogged && now() - failingSince >= fastWindowMs) {
          failLogged = true;
          log({ event: 'opendental_check_failed', code: (e && e.code) || 'error' });
        }
      } finally {
        guard.checkedAt = now();
        checking = null;
      }
      return guard;
    })();
    return checking;
  }

  const fast = () => Boolean(failingSince) && now() - failingSince < fastWindowMs;

  async function ready() {
    const retryMs = fast() ? fastMs : 30 * 1000;
    if (!guard.checkedAt || now() - guard.checkedAt > CHECK_EVERY_MS || (!guard.ok && now() - guard.checkedAt > retryMs)) await checkNow();
    return guard;
  }

  /**
   * The regular gateway check (CONTRACT §1): every 5 minutes, but every fastMs while a run of
   * failures is younger than fastWindowMs (#21). onOk(guard) runs on the first pass and on
   * every recovery; onFailLasting(guard) once per run of failures that outlasts the window.
   */
  function startChecks({ onOk = () => {}, onFailLasting = () => {} } = {}) {
    let timer = null;
    let wasOk = false;
    let told = false;
    const tick = async () => {
      const g = await checkNow();
      if (g.ok && !wasOk) onOk(g);
      if (!g.ok && !od) told = false; // switched off: no failure to report
      else if (!g.ok && failLogged && !told) { told = true; onFailLasting(g); }
      if (g.ok) told = false;
      wasOk = g.ok;
      timer = setTimeout(tick, !g.ok && od && fast() ? fastMs : CHECK_EVERY_MS);
      if (timer.unref) timer.unref();
    };
    tick();
    return () => clearTimeout(timer);
  }

  function prune() {
    for (const [k, v] of cache) if (now() - v.at >= CACHE_MS) cache.delete(k);
    while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  function remember(cacheKey, make) {
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < CACHE_MS) return hit.value;
    let value;
    try {
      if (!od) return Promise.reject(Object.assign(new Error('Switched off'), { code: 'off' }));
      value = make();
    } catch (e) { value = Promise.reject(e); }
    value.catch(() => cache.delete(cacheKey));
    prune();
    cache.set(cacheKey, { at: now(), value });
    return value;
  }

  const notThere = (e) => e && (e.status === 403 || e.status === 404 || e.status === 400 || e.code === 'not_found' || e.code === 'bad_input' || /Unknown report/i.test(String(e.message)));

  /**
   * Run a report -> { rows, truncated }. optional: a report the gateway doesn't have yet (or
   * this key can't use) answers null instead of failing the page, and isn't asked for again
   * for 10 minutes.
   */
  // ---- At most SLOTS reports at once; searches before background work.
  let running = 0;
  const waiting = { now: [], later: [] };
  function pump() {
    while (running < SLOTS) {
      const job = waiting.now.length ? waiting.now.shift() : running < BACKGROUND_SLOTS && waiting.later.length ? waiting.later.shift() : null;
      if (!job) return;
      running++;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => { running--; pump(); });
    }
  }
  const queued = (run, background) => new Promise((resolve, reject) => {
    (background ? waiting.later : waiting.now).push({ run, resolve, reject });
    pump();
  });
  const busy = () => ({ running, waiting: waiting.now.length, background: waiting.later.length });

  /** One report from the gateway, timed. The log has the report's name, time and row count only. */
  function runTimed(name, params, background) {
    return queued(() => {
      const t0 = now();
      return runReport(od, name, params).then((r) => {
        log({ time: new Date(now()).toISOString(), event: 'report', report: name, ms: now() - t0, rows: r.rows.length, truncated: Boolean(r.truncated), ...(background ? { background: true } : {}) });
        return r;
      }, (e) => {
        log({ time: new Date(now()).toISOString(), event: 'report_failed', report: name, ms: now() - t0, status: (e && e.status) || 0, code: (e && e.code) || '', ...(background ? { background: true } : {}) });
        throw e;
      });
    }, background);
  }

  function report(name, params = {}, { optional = false, background = false } = {}) {
    if (optional && missing.has(name) && now() - missing.get(name) < 10 * 60 * 1000) return Promise.resolve(null);
    let value = remember(`r ${name} ${JSON.stringify(params)}`, () => runTimed(name, params, background).then((r) => {
      const rows = name === 'recall_overdue' ? r.rows.map((x) => Object.fromEntries(RECALL_KEEP.map((k) => [k, x[k]]))) : r.rows;
      return { rows, truncated: Boolean(r.truncated) };
    }));
    if (optional) {
      value = value.then((r) => { missing.delete(name); return r; }, (e) => {
        if (notThere(e)) {
          // Say which report and why (no parameters, no patient data), so a missing permission shows in the log.
          if (!missing.has(name)) log({ time: new Date(now()).toISOString(), event: 'report_unavailable', report: name, status: e.status || 0, code: e.code || '' });
          missing.set(name, now());
          return null;
        }
        throw e;
      });
    }
    return value;
  }

  /** A report that takes a patient list, BATCH at a time. -> { rows, truncated } or null (optional and missing). */
  async function byPatients(name, pats, extra = {}, opts = {}) {
    if (!pats.length) return { rows: [], truncated: false };
    const sorted = [...pats].sort((a, b) => a - b); // same list, same cache key
    const parts = [];
    for (let i = 0; i < sorted.length; i += BATCH) parts.push(report(name, { ...extra, patients: sorted.slice(i, i + BATCH) }, opts));
    const got = await Promise.all(parts);
    if (got.some((g) => g === null)) return null;
    return { rows: got.flatMap((g) => g.rows), truncated: got.some((g) => g.truncated) };
  }

  /** Is finder_patients available to this key? (null = not yet known) */
  const hasFinderPatients = () => (missing.has('finder_patients') ? false : null);

  /** Providers for the dropdown: [{ provNum, abbr, name }] (staff, not patients). */
  function providers() {
    return remember('providers', async () => {
      const list = (await od.getAll('/providers', {}, { allRows: true })).rows; // every page (#11)
      return (Array.isArray(list) ? list : [])
        .filter((p) => !Number(p.IsHidden))
        .map((p) => ({ provNum: Number(p.ProvNum), abbr: String(p.Abbr || ''), name: [p.FName, p.LName].filter(Boolean).join(' ') + (p.Suffix ? `, ${p.Suffix}` : '') }));
    });
  }

  /** Insurance carriers for the dropdown: [{ carrierNum, name }]. */
  function carriers() {
    return remember('carriers', async () => {
      const list = (await od.getAll('/carriers', {}, { allRows: true })).rows; // every page: 297 at TDC (#11)
      return (Array.isArray(list) ? list : [])
        .map((c) => ({ carrierNum: Number(c.CarrierNum), name: String(c.CarrierName || '') }))
        .filter((c) => c.carrierNum > 0 && c.name)
        .sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  /**
   * One patient's phone numbers, read when a staff member taps that row. Only the phone fields
   * are kept; nothing is cached or logged.
   */
  async function phones(patNum) {
    if (!od) throw Object.assign(new Error('Switched off'), { code: 'off' });
    const p = await od.request('GET', `/patients/${Number(patNum)}`);
    const out = [];
    const add = (label, v) => { const s = String(v || '').trim(); if (s) out.push({ label, number: s }); };
    add('Mobile', p && p.WirelessPhone);
    add('Home', p && p.HmPhone);
    add('Work', p && p.WkPhone);
    return { patNum: Number(patNum), phones: out };
  }

  /** Keep any slow answer (a whole search) for CACHE_MS, like a report (#13). Cleared with the cache. */
  const memo = (key, make) => remember(`m ${key}`, make);

  /** CONTRACT §8 recheck: forget every cached Open Dental answer and check demo or real again. */
  async function recheck() {
    cache.clear();
    missing.clear();
    Object.assign(guard, { ok: false, reason: 'Re-checking Open Dental', checkedAt: 0, gateway: null });
    await checkNow();
  }

  const NOTE_MAX = 1000;
  const cleanNote = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, NOTE_MAX);
  const notAllowed = (e) => e && (e.status === 403 || e.code === 'forbidden');

  /** A patient's most recent commlogs (newest first, at most `max`): date, mode, note. */
  async function commlogs(patNum, max = 5) {
    if (!od) throw Object.assign(new Error('Switched off'), { code: 'off' });
    let list;
    // Open Dental returns commlogs oldest first, a page at a time: read them all, then take the newest.
    try { list = (await od.getAll('/commlogs', { PatNum: Number(patNum) }, { allRows: true })).rows; } catch (e) {
      if (notAllowed(e)) throw Object.assign(new Error('Not allowed yet'), { code: 'not_allowed', status: 403 });
      throw e;
    }
    return (Array.isArray(list) ? list : [])
      .sort((a, b) => String(b.CommDateTime).localeCompare(String(a.CommDateTime)))
      .slice(0, max)
      .map((c) => ({ at: String(c.CommDateTime || '').slice(0, 16), mode: String(c.Mode_ || ''), note: String(c.Note || '').replace(/\r\n?/g, '\n').slice(0, 500) }));
  }

  /**
   * Add a call note to the patient's commlog (after Confirm on the page). Shared core tool, so the
   * same checks and read-back as everywhere else. -> { commlogNum, text }
   */
  async function addCallNote(patNum, text, user) {
    if (!od) throw Object.assign(new Error('Switched off'), { code: 'off' });
    const note = cleanNote(text);
    if (!note) throw Object.assign(new Error('The note is empty.'), { code: 'bad_input' });
    const full = `Treatment Finder call (by ${String(user || 'staff').replace(/[^\w.@ -]/g, '').slice(0, 60)}): ${note}`;
    const tool = buildTools(od, { allowWrites: true }).find((t) => t.name === 'od_add_commlog');
    try {
      const r = await tool.run({ pat_num: Number(patNum), note: full, mode: 'Phone', sent_or_received: 'Sent' });
      return { commlogNum: Number(r && r.results && r.results.CommlogNum) || null, text: full };
    } catch (e) {
      if (notAllowed(e)) throw Object.assign(new Error('Not allowed yet'), { code: 'not_allowed', status: 403 });
      throw e;
    }
  }

  return {
    ready, checkNow, startChecks, recheck, memo, isOff, busy, setGatewayKey, report, byPatients, hasFinderPatients, providers, carriers, phones, commlogs, addCallNote, cleanNote,
    settings,
    fallbackOffice: () => ({ tz: settings.tz, days: [1, 2, 3, 4, 5], closed: new Set(), prov: {} }),
    status: () => ({ ...guard }),
  };
}

module.exports = { createData, settingsFrom, RECALL_KEEP };
