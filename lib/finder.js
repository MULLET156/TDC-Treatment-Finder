'use strict';
// The Treatment Finder's filters: read them from the page's query string, run the reports
// they need through lib/data.js, and combine the answers. Every filter that's on must match
// (AND). Result lists are capped (CAP_CANDIDATES, CAP_SHOWN) so a broad search stays quick.
//
// Two kinds of filter:
//   "Who" filters find patients:    planned treatment, no future appointment, insurance
//                                   (carrier / benefits left), recall overdue, and (once the
//                                   finder_patients report exists) provider, age, last visit.
//   Narrowing filters check them:   x-rays due.
// Provider means "treatment planned by" when the planned-treatment filter is on, otherwise
// the patient's primary provider.

const { parseDate, addMonths } = require('./dates');

const CAP_CANDIDATES = 1000; // patients looked up in detail
const CAP_SHOWN = 500; // rows on the page, in the CSV and in a saved list
const BIG = 5000; // report row limit (the gateway's maximum)
const INS_BY_PATIENTS = 2000; // above this, insurance is read for the whole office instead

// CDT categories, by code. Hygiene codes are already left out by the report.
const CATEGORIES = [
  { id: 'diagnostic', label: 'Diagnostic (D0)', prefixes: ['D0'], test: (c) => /^D0/.test(c) },
  { id: 'preventive', label: 'Preventive (D1)', prefixes: ['D1'], test: (c) => /^D1/.test(c) },
  { id: 'restorative', label: 'Restorative (D2)', prefixes: ['D2'], test: (c) => /^D2/.test(c) },
  { id: 'endo', label: 'Endodontics (D3)', prefixes: ['D3'], test: (c) => /^D3/.test(c) },
  { id: 'perio', label: 'Periodontics (D4)', prefixes: ['D4'], test: (c) => /^D4/.test(c) },
  { id: 'removable', label: 'Dentures and partials (D5)', prefixes: ['D5'], test: (c) => /^D5/.test(c) },
  { id: 'implant', label: 'Implants (D6000–D6199)', prefixes: ['D60', 'D61'], test: (c) => /^D6[01]\d\d/.test(c) },
  { id: 'fixed', label: 'Bridges (D6200–D6999)', prefixes: ['D62', 'D63', 'D64', 'D65', 'D66', 'D67', 'D68', 'D69'], test: (c) => /^D6[2-9]\d\d/.test(c) },
  { id: 'surgery', label: 'Oral surgery (D7)', prefixes: ['D7'], test: (c) => /^D7/.test(c) },
  { id: 'ortho', label: 'Orthodontics (D8)', prefixes: ['D8'], test: (c) => /^D8/.test(c) },
  { id: 'other', label: 'Other (D9)', prefixes: ['D9'], test: (c) => /^D9/.test(c) },
];

const XRAY = {
  any: { label: 'Bitewings or full mouth', cats: ['BWX', 'FMX'] },
  bwx: { label: 'Bitewings (BWX)', cats: ['BWX'] },
  fmx: { label: 'Full mouth (FMX)', cats: ['FMX'] },
  pano: { label: 'Panoramic (PANO)', cats: ['PANO'] },
};

const SORTS = {
  name: { label: 'Patient', dir: 'asc' },
  planned: { label: 'Planned', dir: 'desc' },
  benefits: { label: 'Benefits left', dir: 'desc' },
  last: { label: 'Last visit', dir: 'asc' },
  next: { label: 'Next appointment', dir: 'asc' },
};

// Quick picks shown as status tiles above the filters (DESIGN.md §5).
const PRESETS = [
  { id: 'planned', label: 'Unscheduled treatment', icon: 'dollar', query: 'planned=1' },
  { id: 'nofuture', label: 'No future appointment', icon: 'calendar', query: 'nofuture=1' },
  { id: 'recall', label: 'Recall overdue', icon: 'clock', query: 'recall=1' },
  { id: 'benefits', label: 'Benefits left', icon: 'shield', query: 'benefits=1' },
];

// ---------------------------------------------------------------- reading the filters

const money = (v) => { const s = String(v ?? '').replace(/[$,\s]/g, ''); return /^\d{1,7}(\.\d{1,2})?$/.test(s) ? Number(s) : null; };
const int = (v, lo, hi) => { const s = String(v ?? '').trim(); if (!/^\d{1,4}$/.test(s)) return null; const n = Number(s); return n >= lo && n <= hi ? n : null; };
const id = (v) => { const s = String(v ?? '').trim(); return /^\d{1,10}$/.test(s) && Number(s) > 0 ? Number(s) : null; };
const on = (v) => v === '1' || v === 'on' || v === 'true';

function parseCodes(v) {
  return [...new Set(String(v || '').toUpperCase().split(/[\s,;]+/).map((c) => c.trim()).filter((c) => /^[A-Z0-9.\-]{1,15}$/.test(c)))].slice(0, 50);
}

/** URLSearchParams -> filters (anything invalid is dropped). */
function parseFilters(q) {
  const g = (k) => q.get(k);
  const f = {
    planned: on(g('planned')),
    codes: parseCodes(g('codes')),
    cat: CATEGORIES.some((c) => c.id === g('cat')) ? g('cat') : '',
    minPlanned: money(g('min')),
    noFuture: on(g('nofuture')),
    neverSeen: on(g('never')),
    seenAfter: parseDate(g('seen_after')),
    seenBefore: parseDate(g('seen_before')),
    carrier: id(g('carrier')),
    minBenefits: money(g('benefits_min')),
    xray: XRAY[g('xray')] ? g('xray') : '',
    recall: on(g('recall')),
    prov: id(g('prov')),
    ageMin: int(g('age_min'), 0, 120),
    ageMax: int(g('age_max'), 0, 120),
    sort: SORTS[g('sort')] ? g('sort') : '',
    dir: g('dir') === 'asc' || g('dir') === 'desc' ? g('dir') : '',
  };
  // "Benefits left" quick pick: anyone with something left.
  if (on(g('benefits')) && f.minBenefits === null) f.minBenefits = 1;
  // Codes, a category or a minimum only make sense with planned treatment.
  if (f.codes.length || f.cat || f.minPlanned !== null) f.planned = true;
  if (f.neverSeen) f.noFuture = true;
  if (f.ageMin !== null && f.ageMax !== null && f.ageMin > f.ageMax) [f.ageMin, f.ageMax] = [f.ageMax, f.ageMin];
  return f;
}

/** filters -> a query string (same filters, same order), without sorting unless asked. */
function toQuery(f, { sort = true, extra = {} } = {}) {
  const q = new URLSearchParams();
  if (f.planned) q.set('planned', '1');
  if (f.codes.length) q.set('codes', f.codes.join(','));
  if (f.cat) q.set('cat', f.cat);
  if (f.minPlanned !== null) q.set('min', String(f.minPlanned));
  if (f.noFuture) q.set('nofuture', '1');
  if (f.neverSeen) q.set('never', '1');
  if (f.seenAfter) q.set('seen_after', f.seenAfter);
  if (f.seenBefore) q.set('seen_before', f.seenBefore);
  if (f.carrier) q.set('carrier', String(f.carrier));
  if (f.minBenefits !== null) q.set('benefits_min', String(f.minBenefits));
  if (f.xray) q.set('xray', f.xray);
  if (f.recall) q.set('recall', '1');
  if (f.prov) q.set('prov', String(f.prov));
  if (f.ageMin !== null) q.set('age_min', String(f.ageMin));
  if (f.ageMax !== null) q.set('age_max', String(f.ageMax));
  if (sort && f.sort) q.set('sort', f.sort);
  if (sort && f.dir) q.set('dir', f.dir);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return q.toString();
}

const anyFilter = (f) => Boolean(f.planned || f.noFuture || f.seenAfter || f.seenBefore || f.carrier || f.minBenefits !== null || f.xray || f.recall || f.prov || f.ageMin !== null || f.ageMax !== null);

/** Which quick pick (if any) these filters are exactly. */
function presetOf(f) {
  const q = toQuery({ ...f, sort: '', dir: '' });
  if (q === 'planned=1') return 'planned';
  if (q === 'nofuture=1') return 'nofuture';
  if (q === 'recall=1') return 'recall';
  if (q === 'benefits_min=1') return 'benefits';
  return '';
}

// ---------------------------------------------------------------- pieces

/** Planned rows -> Map PatNum -> { total, count, oldest, codes, name } for rows matching codes/category. */
function plannedByPatient(rows, f = {}) {
  const cat = f.cat ? CATEGORIES.find((c) => c.id === f.cat) : null;
  const codes = f.codes && f.codes.length ? new Set(f.codes) : null;
  const out = new Map();
  for (const r of rows) {
    const code = String(r.ProcCode || '').toUpperCase();
    if (codes && !codes.has(code)) continue;
    if (cat && !cat.test(code)) continue;
    const n = Number(r.PatNum);
    const p = out.get(n) || { total: 0, count: 0, oldest: null, codes: [], name: nameOf(r) };
    p.total = Math.round((p.total + Number(r.Fee || 0)) * 100) / 100;
    p.count += 1;
    if (r.DateTP && (!p.oldest || r.DateTP < p.oldest)) p.oldest = r.DateTP;
    if (code && !p.codes.includes(code)) p.codes.push(code);
    out.set(n, p);
  }
  if (f.minPlanned !== null && f.minPlanned !== undefined) for (const [n, p] of out) if (p.total < f.minPlanned) out.delete(n);
  return out;
}

const nameOf = (r) => ({ LName: String(r.LName || ''), FName: String(r.FName || '') });

/** unscheduled_by_patient rows (one per patient) -> the same Map shape as plannedByPatient. */
function plannedFromByPatient(rows) {
  const out = new Map();
  for (const r of rows) {
    out.set(Number(r.PatNum), { total: Number(r.Total) || 0, count: Number(r.Procedures) || 0, oldest: r.OldestDateTP || null, codes: Array.isArray(r.Codes) ? r.Codes : [], name: nameOf(r) });
  }
  return out;
}

/**
 * Planned treatment per patient for the whole office (opendental-claude #66): one row per patient
 * from unscheduled_by_patient, so nobody is cut off by the per-procedure row limit. A category
 * needs each procedure's fee, so it reads the procedures of just the patients who have one.
 * An older gateway without unscheduled_by_patient: the per-procedure report, as before.
 * -> { map, truncated }
 */
async function plannedPatients(data, f, extra = {}) {
  const base = { ...(f.codes && f.codes.length ? { codes: f.codes } : {}), ...(f.prov ? { provider: f.prov } : {}), ...extra };
  const byPat = await data.report('unscheduled_by_patient', { ...base, ...(!f.cat && f.minPlanned !== null && f.minPlanned !== undefined ? { min_total: f.minPlanned } : {}), limit: BIG }, { optional: true });
  if (!byPat) { // older gateway
    const r = await data.report('unscheduled_treatment', { ...base, limit: BIG });
    return { map: plannedByPatient(r.rows, f), truncated: r.truncated };
  }
  if (!f.cat) return { map: plannedFromByPatient(byPat.rows), truncated: byPat.truncated };
  const cat = CATEGORIES.find((c) => c.id === f.cat);
  // Category in SQL (opendental-claude #73, gateway 0.34.0+): one row per patient, only that category counted.
  try {
    const r = await data.report('unscheduled_by_patient', { ...base, code_prefixes: cat.prefixes, ...(f.minPlanned !== null && f.minPlanned !== undefined ? { min_total: f.minPlanned } : {}), limit: BIG });
    return { map: plannedFromByPatient(r.rows), truncated: r.truncated };
  } catch (e) {
    if (!(e && (e.status === 400 || e.code === 'bad_input'))) throw e;
    // An older gateway without code_prefixes: read the procedures of just the patients who have one.
  }
  const pats = byPat.rows.filter((r) => (r.Codes || []).some((c) => cat.test(String(c).toUpperCase()))).map((r) => Number(r.PatNum));
  const r = await data.byPatients('unscheduled_treatment', pats, { ...base, limit: BIG });
  return { map: plannedByPatient(r.rows, f), truncated: byPat.truncated || r.truncated };
}

/**
 * X-ray rows for one patient -> list of due categories among `want`. Due = never taken, or
 * the last one is older than the office's interval (BWX also counts an FMX in that time),
 * and the plan doesn't say it isn't covered yet (no insurance or no limit: interval only).
 */
function xrayDue(rows, want, today, settings) {
  const by = Object.fromEntries(rows.map((r) => [r.Category, r]));
  const months = { BWX: settings.bwxMonths, FMX: settings.fmxMonths, PANO: settings.panoMonths };
  const older = (d, m) => !d || d <= addMonths(today, -m);
  const due = [];
  for (const cat of want) {
    const r = by[cat] || {};
    let need = older(r.LastDate, months[cat]);
    if (cat === 'BWX' && by.FMX && !older(by.FMX.LastDate, months.BWX)) need = false;
    if (need && r.CoveredNow === false) need = false; // the plan won't pay yet
    if (need) due.push(cat);
  }
  return due;
}

function intersect(maps) {
  if (!maps.length) return new Map();
  const [first, ...rest] = [...maps].sort((a, b) => a.size - b.size);
  const out = new Map();
  for (const [k, v] of first) if (rest.every((m) => m.has(k))) out.set(k, v);
  return out;
}

const byNum = (rows) => { const m = new Map(); for (const r of rows) if (!m.has(Number(r.PatNum))) m.set(Number(r.PatNum), r); return m; };

// ---------------------------------------------------------------- the search

/**
 * Run the filters. -> {
 *   rows: [...] (all matches, sorted; at most CAP_CANDIDATES), total, shown (≤ CAP_SHOWN),
 *   plannedTotal, notes: [text], partial: bool (a report hit its row limit), needFilter: bool,
 *   finderPatients: bool|null (is the finder_patients report available)
 * }
 */
/**
 * The slow part of a search: run the filters' reports and combine them. Kept for 60 s per filter
 * set (data.memo), so sorting, paging, the CSV and "Save as call list" don't run it again (#13).
 * -> { pats (sorted by PatNum), facts, xr, notes, partial, needFilter, fpOk }
 */
async function collect(data, f, { today, settings }) {
  const notes = [];
  let partial = false;
  const took = (r) => { if (r && r.truncated) partial = true; return r; };
  const sources = []; // Maps PatNum -> row
  const facts = { planned: null, ins: null, nofuture: null, recall: null, fp: null };

  const wantFp = f.ageMin !== null || f.ageMax !== null || (f.prov && !f.planned && !f.noFuture) || ((f.seenAfter || f.seenBefore) && !f.noFuture);
  let fpOk = null;
  if (wantFp) {
    const fp = took(await data.report('finder_patients', {
      ...(f.prov && !f.planned && !f.noFuture ? { provider: f.prov } : {}),
      ...(f.ageMin !== null ? { min_age: f.ageMin } : {}),
      ...(f.ageMax !== null ? { max_age: f.ageMax } : {}),
      ...(!f.noFuture && f.seenAfter ? { last_visit_after: f.seenAfter } : {}),
      ...(!f.noFuture && f.seenBefore ? { last_visit_before: f.seenBefore } : {}),
      limit: BIG,
    }, { optional: true }));
    fpOk = Boolean(fp);
    if (fp) { facts.fp = byNum(fp.rows); sources.push(facts.fp); }
    else {
      if (f.ageMin !== null || f.ageMax !== null) notes.push('The age filter isn’t available yet: it needs a new Open Dental report (finder_patients). It was left out.');
      if (f.prov && !f.planned && !f.noFuture) notes.push('On its own, the provider filter needs a new Open Dental report (finder_patients). Add “Has planned treatment” or “No future appointment” to use it now.');
    }
  }

  const tasks = [];
  if (f.planned) {
    tasks.push(plannedPatients(data, f).then((r) => {
      if (r.truncated) partial = true;
      facts.planned = r.map;
      sources.push(facts.planned);
    }));
  }
  const seenOnNoFuture = (f.seenAfter || f.seenBefore) && (f.noFuture || fpOk === false);
  if (f.noFuture || seenOnNoFuture) {
    if (!f.noFuture) notes.push('Until the finder_patients report is ready, “Last visit” only finds patients with no future appointment.');
    tasks.push(data.report('no_future_appointment', {
      include_never_seen: f.neverSeen && !f.seenAfter && !f.seenBefore ? 'true' : 'false',
      ...(f.prov && !f.planned ? { provider: f.prov } : {}),
      ...(f.seenAfter ? { last_visit_after: f.seenAfter } : {}),
      ...(f.seenBefore ? { last_visit_before: f.seenBefore } : {}),
      limit: BIG,
    }).then((r) => { took(r); facts.nofuture = byNum(r.rows); sources.push(facts.nofuture); }));
  }
  if (f.recall) {
    tasks.push(data.report('recall_overdue', { limit: BIG }).then((r) => { took(r); facts.recall = byNum(r.rows); sources.push(facts.recall); }));
  }
  await Promise.all(tasks);

  // Carrier / benefits left: the whole-office insurance report is the slowest one, so with other
  // filters it's run for the patients they found only (up to INS_BY_PATIENTS of them).
  if (f.carrier || f.minBenefits !== null) {
    const insParams = { ...(f.carrier ? { carrier: f.carrier } : {}), ...(f.minBenefits !== null ? { min_remaining: f.minBenefits } : {}), limit: BIG };
    const found = sources.length ? [...intersect(sources).keys()] : null;
    const r = took(found && found.length <= INS_BY_PATIENTS
      ? await data.byPatients('insurance_remaining', found, insParams)
      : await data.report('insurance_remaining', insParams));
    facts.ins = byNum(r.rows);
    sources.push(facts.ins);
  }

  if (!sources.length && f.xray) {
    // X-rays due on its own: look at patients with insurance on file (coverage needs a plan).
    const r = took(await data.report('insurance_remaining', { limit: BIG }));
    facts.ins = byNum(r.rows);
    sources.push(facts.ins);
    notes.push('“X-rays due” on its own checks patients with insurance on file. Add another filter to check others.');
  }
  if (!sources.length) return { pats: [], facts, xr: new Map(), notes, partial, needFilter: true, fpOk };

  let matched = intersect(sources);
  let pats = [...matched.keys()].sort((a, b) => a - b);
  if (pats.length > CAP_CANDIDATES) {
    notes.push(`More than ${CAP_CANDIDATES.toLocaleString('en-US')} patients match, so only the first ${CAP_CANDIDATES.toLocaleString('en-US')} were checked. Add a filter to narrow the list.`);
    partial = true;
    pats = pats.slice(0, CAP_CANDIDATES);
  }

  // Narrowing: x-rays due.
  const xr = new Map();
  if (f.xray && pats.length) {
    const r = took(await data.byPatients('xray_history', pats, { limit: BIG }));
    const rowsBy = new Map();
    for (const row of r.rows) { const n = Number(row.PatNum); if (!rowsBy.has(n)) rowsBy.set(n, []); rowsBy.get(n).push(row); }
    pats = pats.filter((n) => {
      const due = xrayDue(rowsBy.get(n) || [], XRAY[f.xray].cats, today, settings);
      if (due.length) xr.set(n, due);
      return due.length > 0;
    });
  }

  return { pats, facts, xr, notes, partial, needFilter: false, fpOk };
}

const PAGE = 100; // rows per page on screen (#13: only these get their columns filled in)

/**
 * Run a search -> {
 *   rows: this page's rows, filled in and sorted; total (all matches); page, pages, pageSize,
 *   plannedTotal (null when not known for all), notes, partial, needFilter, finderPatients
 * }
 * Only one page of rows gets its columns read (#13). Sorting by a column the filters didn't
 * already read (for example Benefits left without an insurance filter) reads that one column
 * for every match first.
 */
async function find(data, f, { today, settings, countOnly = false, page = 0, pageSize = PAGE }) {
  const key = toQuery({ ...f, sort: '', dir: '' });
  const base = await (data.memo ? data.memo(`find ${today} ${key}`, () => collect(data, f, { today, settings })) : collect(data, f, { today, settings }));
  const out = { notes: [...base.notes], partial: base.partial, needFilter: base.needFilter, finderPatients: base.fpOk };
  if (base.needFilter) return { ...out, rows: [], total: 0, page: 0, pages: 0, pageSize, plannedTotal: 0 };
  if (countOnly) return { ...out, rows: [], total: base.pats.length, page: 0, pages: 0, pageSize, plannedTotal: null };

  const facts = { ...base.facts };
  const pats = base.pats;
  const { sort } = sortKey(f);
  const memo = (k, fn) => (data.memo ? data.memo(`${k} ${today} ${key}`, fn) : fn());
  // The sort column for every match, when the filters didn't already read it.
  if (sort === 'planned' && !facts.planned) {
    facts.planned = await memo('col-planned', () => data.byPatients('unscheduled_by_patient', pats, { limit: BIG }, { optional: true })
      .then((r) => r ? plannedFromByPatient(r.rows) : data.byPatients('unscheduled_treatment', pats, { limit: BIG }).then((x) => plannedByPatient(x.rows))));
  }
  if (sort === 'benefits' && !facts.ins) {
    facts.ins = await memo('col-ins', () => data.byPatients('insurance_remaining', pats, { limit: BIG }).then((r) => byNum(r.rows)));
  }
  if ((sort === 'last' || sort === 'next') && !facts.fp && base.fpOk !== false && !(sort === 'last' && facts.nofuture)) {
    const fp = await memo('col-fp', () => data.byPatients('finder_patients', pats, { limit: BIG }, { optional: true }).then((r) => (r ? byNum(r.rows) : null)));
    if (fp) facts.fp = fp;
  }
  const pre = pats.map((n) => preRow(n, facts, base.xr));
  sortRows(pre, f);
  const pages = Math.max(1, Math.ceil(pre.length / pageSize));
  const pg = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const slice = pre.slice(pg * pageSize, (pg + 1) * pageSize).map((r) => r.patNum);
  const d = await details(data, slice, { facts, xr: base.xr, fpOk: base.fpOk, f });
  const byPat = new Map(d.rows.map((r) => [r.patNum, r]));
  const plannedTotal = facts.planned ? Math.round(pats.reduce((s, n) => s + ((facts.planned.get(n) || {}).total || 0), 0) * 100) / 100 : null;
  return { ...out, partial: out.partial || d.partial, finderPatients: d.fpOk, rows: slice.map((n) => byPat.get(n)), total: pats.length, page: pg, pages, pageSize, plannedTotal };
}

/** What the sort needs for one match, from what the filters already read. */
function preRow(n, facts, xr) {
  const p = facts.planned && facts.planned.get(n);
  const i = facts.ins && facts.ins.get(n);
  const x = facts.fp && facts.fp.get(n);
  const nf = facts.nofuture && facts.nofuture.get(n);
  const src = [x, nf, i, facts.recall && facts.recall.get(n), p && p.name].find((o) => o && o.LName) || {};
  return {
    patNum: n,
    name: nameOf(src),
    planned: p ? p.total : 0,
    benefits: i && i.Remaining !== null && i.Remaining !== undefined ? Number(i.Remaining) : null,
    lastVisit: x ? x.LastVisit || null : nf ? nf.LastVisit || null : null,
    nextVisit: x ? x.NextVisit || 'none' : nf ? 'none' : null,
    xrayDue: xr.get(n) || [],
  };
}

/**
 * The table's columns for these patients: name, planned $ (hygiene left out), benefits left,
 * last and next visit. facts: what the "who" filters already found (reused, not asked again).
 * Used by the search and by saved lists (which keep only PatNums).
 */
async function details(data, pats, { facts = {}, xr = new Map(), fpOk = null, f = null } = {}) {
  let partial = false;
  const took = (r) => { if (r && r.truncated) partial = true; return r; };
  const [planned, ins, fp] = await Promise.all([
    // A "who" filter's own answer already covers every matched patient.
    facts.planned ? facts.planned : data.byPatients('unscheduled_by_patient', pats, { limit: BIG }, { optional: true })
      .then((r) => r ? (took(r), plannedFromByPatient(r.rows)) : data.byPatients('unscheduled_treatment', pats, { limit: BIG }).then((x) => { took(x); return plannedByPatient(x.rows); })),
    facts.ins ? facts.ins : data.byPatients('insurance_remaining', pats, { limit: BIG }).then((r) => { took(r); return byNum(r.rows); }),
    facts.fp ? facts.fp : fpOk === false ? null : data.byPatients('finder_patients', pats, { limit: BIG }, { optional: true }).then((r) => { if (r) took(r); return r ? byNum(r.rows) : null; }),
  ]);
  // Without finder_patients: who has no future appointment (and their last visit).
  const reuseNf = facts.nofuture && f && f.neverSeen && !f.seenAfter && !f.seenBefore;
  const nofutureAll = fp ? null : reuseNf ? facts.nofuture
    : byNum(took(await data.report('no_future_appointment', { include_never_seen: 'true', limit: BIG })).rows);

  const rows = pats.map((n) => {
    const p = planned.get(n);
    const i = ins.get(n);
    const x = fp && fp.get(n);
    const nf = nofutureAll && nofutureAll.get(n);
    const rc = facts.recall && facts.recall.get(n);
    const src = [x, facts.nofuture && facts.nofuture.get(n), nf, i, rc, p && p.name].find((o) => o && o.LName) || {};
    return {
      patNum: n,
      name: nameOf(src),
      planned: p ? p.total : 0,
      plannedCount: p ? p.count : 0,
      plannedCodes: p ? p.codes.slice(0, 6) : [],
      oldestPlan: p ? p.oldest : null,
      benefits: i ? (i.Remaining === null || i.Remaining === undefined ? null : Number(i.Remaining)) : null,
      carrier: i ? i.Carrier || '' : '',
      benefitsMax: i && i.AnnualMax !== null && i.AnnualMax !== undefined && Number(i.AnnualMax) > 0 ? Number(i.AnnualMax) : null,
      insured: Boolean(i),
      lastVisit: x ? x.LastVisit || null : nf ? nf.LastVisit || null : null,
      // a date, 'none', or 'booked' (has one; the date needs finder_patients)
      nextVisit: x ? x.NextVisit || 'none' : nofutureAll ? (nf ? 'none' : 'booked') : null,
      age: x && x.Age !== undefined && x.Age !== null ? Number(x.Age) : null,
      provider: x ? x.Provider || '' : '',
      recallDue: rc ? rc.DateDue || null : null,
      recallType: rc ? rc.RecallType || '' : '',
      xrayDue: xr.get(n) || [],
    };
  });
  // Anyone still without a name (a saved list's patient with nothing planned, no insurance and
  // a future appointment): xray_history returns a row for every patient it's given.
  const nameless = rows.filter((r) => !r.name.LName).map((r) => r.patNum);
  if (nameless.length) {
    const r = await data.byPatients('xray_history', nameless, { limit: BIG });
    const names = byNum(r ? r.rows : []);
    for (const row of rows) if (!row.name.LName && names.has(row.patNum)) row.name = nameOf(names.get(row.patNum));
  }
  return { rows, partial, fpOk: fpOk === null ? Boolean(fp) : fpOk };
}

function sortKey(f) {
  const sort = f.sort || (f.planned ? 'planned' : f.recall ? 'last' : f.minBenefits !== null || f.carrier ? 'benefits' : f.noFuture ? 'last' : 'name');
  return { sort, dir: f.dir || SORTS[sort].dir };
}

function sortRows(rows, f) {
  const { sort, dir } = sortKey(f);
  const name = (r) => `${r.name.LName}, ${r.name.FName}`.toLowerCase();
  const nextVal = (r) => (r.nextVisit === 'none' ? '' : r.nextVisit === 'booked' ? '9998' : r.nextVisit || '9999');
  const val = {
    name: (r) => name(r),
    planned: (r) => r.planned,
    benefits: (r) => (r.benefits === null ? -1 : r.benefits),
    last: (r) => r.lastVisit || '',
    next: nextVal,
  }[sort];
  const sign = dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const x = val(a); const y = val(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c * sign || name(a).localeCompare(name(b)) || a.patNum - b.patNum;
  });
  return rows;
}

// ---------------------------------------------------------------- in words

/** The filters in plain words, for a saved search: ["Planned treatment: Restorative, $500+", ...]. */
function describe(f, { providers = [], carriers = [] } = {}) {
  const money = (n) => '$' + Number(n).toLocaleString('en-US');
  const out = [];
  if (f.planned) {
    const bits = [f.cat ? CATEGORIES.find((c) => c.id === f.cat).label : '', f.codes.length ? f.codes.join(', ') : '', f.minPlanned !== null ? `${money(f.minPlanned)}+` : ''].filter(Boolean);
    out.push(`Planned treatment${bits.length ? ': ' + bits.join(', ') : ''}`);
  }
  if (f.noFuture) out.push(f.neverSeen ? 'No future appointment (incl. never seen)' : 'No future appointment');
  if (f.seenAfter) out.push(`Last visit after ${f.seenAfter}`);
  if (f.seenBefore) out.push(`Last visit before ${f.seenBefore}`);
  if (f.carrier) { const c = carriers.find((x) => x.carrierNum === f.carrier); out.push(`Carrier: ${c ? c.name : '#' + f.carrier}`); }
  if (f.minBenefits !== null) out.push(f.minBenefits <= 1 ? 'Benefits left' : `Benefits left ${money(f.minBenefits)}+`);
  if (f.xray) out.push(`X-rays due: ${XRAY[f.xray].label}`);
  if (f.recall) out.push('Recall overdue');
  if (f.prov) { const p = providers.find((x) => x.provNum === f.prov); out.push(`Provider: ${p ? p.abbr : '#' + f.prov}`); }
  if (f.ageMin !== null || f.ageMax !== null) out.push(f.ageMin !== null && f.ageMax !== null ? `Age ${f.ageMin}–${f.ageMax}` : f.ageMin !== null ? `Age ${f.ageMin}+` : `Age up to ${f.ageMax}`);
  return out;
}

// ---------------------------------------------------------------- quick-pick counts

/** Counts for the quick-pick tiles, from the same (cached) reports the searches use. */
async function presetCounts(data, { background = false, skip = new Set() } = {}) {
  // A count that hit the report's limit is shown as "5,000+", never as if it were the total (#9).
  const n = (p) => p.then((r) => (r.truncated ? `${r.rows.length.toLocaleString('en-US')}+` : r.rows.length), () => null);
  const o = { background };
  const one = (id, make) => (skip.has(id) ? Promise.resolve(null) : make());
  // finder_counts (opendental-claude #87): the three counts in one small answer, no lists.
  // An older gateway: count the lists, as before.
  const fc = await data.report('finder_counts', {}, { optional: true, background }).catch(() => null);
  const c = fc && fc.rows[0];
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const [planned, nofuture, recall, benefits] = await Promise.all([
    one('planned', () => unscheduledSummary(data, o).then((s) => (s.partial ? `${s.patients.toLocaleString('en-US')}+` : s.patients), () => null)),
    c ? num(c.NoFuture) : one('nofuture', () => n(data.report('no_future_appointment', { include_never_seen: 'false', limit: BIG }, o))),
    c ? num(c.RecallOverdue) : one('recall', () => n(data.report('recall_overdue', { limit: BIG }, o))),
    c ? num(c.BenefitsLeft) : one('benefits', () => n(data.report('insurance_remaining', { min_remaining: 1, limit: BIG }, o))),
  ]);
  return { planned, nofuture, recall, benefits };
}

// ---------------------------------------------------------------- the tile

/**
 * Unscheduled treatment figures for the tile and the quick pick:
 * { total, patients, top: [{ patNum, name, total }], partial }. Totals from unscheduled_totals
 * (never cut off, opendental-claude #66); the top patients from unscheduled_by_patient.
 * An older gateway: the per-procedure report, marked partial when it was cut off.
 */
async function unscheduledSummary(data, { background = false } = {}) {
  const [totals, byPat] = await Promise.all([
    data.report('unscheduled_totals', {}, { optional: true, background }),
    data.report('unscheduled_by_patient', { limit: BIG }, { optional: true, background }),
  ]);
  if (totals && byPat) {
    const t = totals.rows[0] || {};
    const top = byPat.rows.map((r) => ({ patNum: Number(r.PatNum), name: nameOf(r), total: Number(r.Total) || 0 })).sort((a, b) => b.total - a.total || a.patNum - b.patNum).slice(0, 8);
    return { total: Math.round((Number(t.Total) || 0) * 100) / 100, patients: Number(t.Patients) || 0, procedures: Number(t.Procedures) || 0, top, partial: false };
  }
  const r = await data.report('unscheduled_treatment', { limit: BIG }, { background });
  const by = plannedByPatient(r.rows);
  const list = [...by.entries()].map(([patNum, p]) => ({ patNum, name: p.name, total: p.total })).sort((a, b) => b.total - a.total || a.patNum - b.patNum);
  return { total: Math.round(list.reduce((s, x) => s + x.total, 0) * 100) / 100, patients: list.length, top: list.slice(0, 8), partial: r.truncated };
}

module.exports = {
  CATEGORIES, XRAY, SORTS, PRESETS, CAP_CANDIDATES, CAP_SHOWN,
  parseFilters, toQuery, anyFilter, presetOf, parseCodes, describe,
  plannedByPatient, plannedFromByPatient, plannedPatients, xrayDue, intersect, find, collect, details, presetCounts, sortRows, PAGE, sortKey, unscheduledSummary,
};
