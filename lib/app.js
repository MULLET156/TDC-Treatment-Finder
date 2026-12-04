'use strict';
// The Treatment Finder module's web server (CONTRACT.md version 1).
//   GET /health                      no signature (§8)
//   everything else                  signed by the Dashboard (§3), else 401
//   /manifest.json                   §4
//   /tiles/unscheduled               §5 (JSON only, under 3 seconds)
//   /                                filter builder + results
//   /phone?patient=                  one patient's phone numbers (JSON), when a row is tapped
//   /export.csv?<filters>            CSV of the results (owner, admin, front)
//   /searches                        saved searches (filters kept to run again); POST to save, delete
//   /lists, /lists/<id>              call lists; POST to save, mark a call status, delete
//   POST /lists/<id>/note            a call note -> Confirm -> the patient's commlog in Open Dental
//   /commlogs?patient=               a patient's recent commlogs (JSON), when their note box opens
//   /lists/<id>/export.csv           CSV of a saved list (owner, admin, front)
// Open Dental is read, plus one write: call notes become commlogs, after Confirm, read back
// (TDC-Office-Plan #248, approved by Ryan). Its own records (data/) are saved searches and call lists.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { verifyTdcRequest, hasRole } = require('./tdc-verify');
const { officeToday } = require('./dates');
const { officeFromHeaders } = require('./office');
const F = require('./finder');
const { STATUS_LABEL } = require('./lists');
const R = require('./render');

const VERSION = require('../package.json').version;
// SITE-OUTLINE.md "Roles": everyone but assistants.
const PAGE_ROLES = ['owner', 'admin', 'doctor', 'hygienist', 'front'];
const EXPORT_ROLES = ['owner', 'admin', 'front'];
const LIST_ADMIN_ROLES = ['owner', 'admin'];
const TILE_MS = 2500; // answer tiles in under 3 s (§5), even if the gateway is slow
const MAX_BODY = 16 * 1024;

const MANIFEST = {
  contract: 1,
  id: 'finder',
  name: 'Treatment Finder',
  version: VERSION,
  description: 'Find patients with work to schedule: planned treatment, no future appointment, benefits left, x-rays due, recall',
  icon: 'search',
  roles: PAGE_ROLES,
  nav: [
    { label: 'Find patients', path: '/' },
    { label: 'Saved searches', path: '/searches' },
    { label: 'Call lists', path: '/lists' },
  ],
  tiles: [
    { id: 'unscheduled', title: 'Unscheduled treatment', path: '/tiles/unscheduled', roles: PAGE_ROLES, refreshSeconds: 300 },
  ],
  opendental: 'write', // CONTRACT §4: reads, and adds call notes as commlogs (#248); never edits or deletes
};

const STATIC = {
  '/static/finder.js': ['finder.js', 'text/javascript; charset=utf-8'],
  '/static/finder.css': ['finder.css', 'text/css; charset=utf-8'],
};

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...HEADERS, ...extra });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
/** CONTRACT §2: a redirect to /x becomes /m/finder/x at the Dashboard. 303 so the browser GETs it. */
const redirect = (res, to) => { res.writeHead(303, { Location: to, ...HEADERS }); res.end(); };
const wantsJson = (req) => /application\/json/.test(String(req.headers.accept || ''));

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function createApp({ secret, data, lists, searches, log = (o) => console.log(JSON.stringify(o)), today: todayIn = (tz) => officeToday(new Date(), tz) }) {
  // secret: a string (laptops, tests), or a function when the Dashboard manages it
  // (/config/shared/module.env, CONTRACT §8).
  const goodSecret = (s) => typeof s === 'string' && s.length >= 64;
  if (typeof secret !== 'function' && !goodSecret(secret)) throw new Error('MODULE_SECRET must be at least 64 hex characters (32 random bytes).');
  const secretNow = typeof secret === 'function' ? () => { const s = secret(); return goodSecret(s) ? s : null; } : () => secret;
  let lastTile = null; // last good tile answer (totals and names only)

  // ---------- Tile ----------

  // #15: the tile answers at once from the last good answer and refreshes it in the background.
  // The value comes from unscheduled_totals (one quick row); the top patients follow from
  // unscheduled_by_patient when they're ready. Only totals and names, kept in memory.
  let tileRefresh = null;
  const TILE_FRESH_MS = 60 * 1000;
  function refreshTile() {
    if (tileRefresh) return tileRefresh;
    tileRefresh = (async () => {
      const title = MANIFEST.tiles[0].title;
      const t = await data.report('unscheduled_totals', {}, { optional: true });
      if (!t) { // older gateway: the whole summary
        const s = await F.unscheduledSummary(data);
        return { title, value: `${s.partial ? 'At least ' : ''}${R.money(s.total)} · ${s.patients} ${s.patients === 1 ? 'patient' : 'patients'}`, status: 'ok', items: s.top.map((p) => ({ text: `${R.fullName(p.name)} — ${R.money(p.total)}`, href: '/?planned=1' })), link: '/?planned=1', updated: new Date().toISOString() };
      }
      const row = t.rows[0] || {};
      const n = Number(row.Patients) || 0;
      const out = {
        title,
        value: `${R.money(Number(row.Total) || 0)} · ${n.toLocaleString('en-US')} ${n === 1 ? 'patient' : 'patients'}`,
        // DESIGN.md (plan item 5): unscheduled treatment is worth a look, never "needs you today".
        status: 'ok',
        items: lastTile && lastTile.items ? lastTile.items : [],
        link: '/?planned=1',
        updated: new Date().toISOString(),
      };
      lastTile = { ...out, at: Date.now() };
      // The top patients, when they come (not waited for).
      data.report('unscheduled_by_patient', { limit: 5000 }, { optional: true }).then((r) => {
        if (!r || !lastTile) return;
        const top = r.rows.map((x) => ({ name: { LName: x.LName, FName: x.FName }, total: Number(x.Total) || 0, n: Number(x.PatNum) })).sort((x, y) => y.total - x.total || x.n - y.n).slice(0, 8);
        lastTile.items = top.map((p) => ({ text: `${R.fullName(p.name)} — ${R.money(p.total)}`, href: '/?planned=1' }));
      }).catch(() => {});
      return out;
    })().then((out) => { lastTile = { ...out, items: (lastTile && lastTile.items) || out.items, at: Date.now() }; return lastTile; })
      .finally(() => { tileRefresh = null; });
    return tileRefresh;
  }
  const tileBody = (t) => { const { at, ...rest } = t; void at; return rest; };

  async function tileUnscheduled(res) {
    const title = MANIFEST.tiles[0].title;
    const base = { title, items: [], link: '/', updated: new Date().toISOString() };
    if (data.isOff()) { lastTile = null; return json(res, 200, { ...base, value: 'Switched off', status: 'warn' }); }
    const g = await data.ready();
    if (!g.ok) return json(res, 200, { ...base, value: 'Paused', status: 'warn', items: [{ text: 'Open Dental gateway not available', href: '/' }] });
    if (lastTile) {
      if (Date.now() - lastTile.at > TILE_FRESH_MS) refreshTile().catch((e) => log({ time: new Date().toISOString(), event: 'tile_error', tile: 'unscheduled', code: e.code || 'error' }));
      return json(res, 200, tileBody(lastTile)); // at once (#15)
    }
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), TILE_MS); });
    try {
      const t = await Promise.race([refreshTile(), timeout]);
      return json(res, 200, t ? tileBody(t) : { ...base, value: 'Loading…', status: 'ok' });
    } catch (e) {
      log({ time: new Date().toISOString(), event: 'tile_error', tile: 'unscheduled', code: e.code || 'error' });
      return json(res, 200, { ...base, value: 'Not available', status: 'warn' });
    } finally { clearTimeout(timer); }
  }

  // ---------- Pages ----------

  const offPage = (who, current) => R.problemPage({ base: who.base, title: 'Switched off', current, heading: 'This module is switched off in the Dashboard.', text: 'To use the Treatment Finder, switch it on in Dashboard → Settings → Modules.', status: 'info', icon: 'settings', more: 'Once it is switched on, this page works within a minute. No restart needed.' });

  /** Open Dental must be ready (demo/real check, CONTRACT §1) before any patient page. */
  async function guarded(res, who, current, fn, { asJson = false } = {}) {
    if (data.isOff()) return asJson ? json(res, 503, { error: 'Switched off' }) : send(res, 200, offPage(who, current));
    const g = await data.ready();
    if (!g.ok) return asJson ? json(res, 503, { error: 'Paused' }) : send(res, 503, R.problemPage({ base: who.base, title: 'Paused', current, heading: 'Open Dental is not available here right now.', text: g.reason }));
    try { return await fn(); } catch (e) {
      log({ time: new Date().toISOString(), event: 'page_error', code: e.code || 'error', status: e.status || 0 });
      if (asJson) return json(res, 502, { error: 'Could not load from Open Dental' });
      // #13: a slow Open Dental is not a missing gateway: say so, and what to do.
      // opendental-claude #88: the gateway answers "busy" when every Open Dental slot is in use.
      if (e.code === 'busy' || e.status === 503) return send(res, 503, R.problemPage({ base: who.base, title: 'Open Dental is busy', current, heading: 'Open Dental is busy right now.', text: 'Other pages are reading from Open Dental at the same moment. Try again in a minute.', status: 'warn', more: 'Nothing was changed.' }));
      const slow = e.status === 504 || /timed out|timeout/i.test(String(e.message || ''));
      if (slow) return send(res, 504, R.problemPage({ base: who.base, title: 'Taking too long', current, heading: 'Open Dental is taking too long.', text: 'Try fewer filters, or try again in a minute.', status: 'warn', more: 'Nothing was changed. The same search is quicker the second time within a minute.' }));
      const msg = e.status === 403 ? 'This module’s gateway key isn’t allowed to read that. Ask the Connector agent to check the finder key.' : e.code === 'unreachable' ? 'The gateway did not answer. Check that it is running.' : 'The gateway returned an error.';
      return send(res, 502, R.problemPage({ base: who.base, title: 'Error', current, heading: 'Could not load from Open Dental.', text: msg }));
    }
  }

  const optional = (p) => p.catch(() => []);
  // Saved searches and call lists: the person who made one, an owner or an admin may delete it.
  const mayDelete = (who, x) => hasRole(who, LIST_ADMIN_ROLES) || Boolean(x.createdBy && x.createdBy === who.user);
  // Quick-pick counts: worked out in the background (data.report background), kept COUNTS_MS and
  // shared by everyone, so opening Find patients never waits on whole-office reports. A count
  // that fails or is slow (Open Dental timing out) is left out for COUNTS_SKIP_MS.
  const COUNTS_MS = 10 * 60 * 1000;
  const COUNTS_SKIP_MS = 60 * 60 * 1000;
  const COUNTS_WAIT_MS = 3000;
  const counts = { values: {}, at: 0, running: null, skipUntil: new Map() };
  function refreshCounts() {
    if (counts.running) return counts.running;
    const t = Date.now();
    const skip = new Set([...counts.skipUntil].filter(([, until]) => until > t).map(([id]) => id));
    counts.running = F.presetCounts(data, { background: true, skip }).then((v) => {
      for (const [id, val] of Object.entries(v)) {
        if (val === null && !skip.has(id)) counts.skipUntil.set(id, Date.now() + COUNTS_SKIP_MS);
        if (val !== null) { counts.skipUntil.delete(id); counts.values[id] = val; }
      }
      counts.at = Date.now();
    }, () => {}).finally(() => { counts.running = null; });
    return counts.running;
  }
  const quickCounts = async () => {
    if (!counts.at || Date.now() - counts.at > COUNTS_MS) {
      const r = refreshCounts();
      await Promise.race([r, new Promise((ok) => setTimeout(ok, COUNTS_WAIT_MS).unref())]);
    }
    return { ...counts.values };
  };

  const flashFrom = (q) => {
    const m = q.get('saved') ? { status: 'ok', heading: 'Call list saved.', text: 'Mark each patient as you call. It’s under Call lists.' }
      : q.get('search_saved') ? { status: 'ok', heading: 'Search saved.', text: 'Open it any day from Saved searches (or the Saved buttons above) to see who matches then.' }
        : q.get('search_deleted') ? { status: 'ok', heading: 'Search deleted.' }
          : q.get('noted') ? { status: 'ok', heading: 'Call note added to Open Dental.', text: 'It’s in the patient’s communication log.' }
            : q.get('note_error') === 'not_allowed' ? { status: 'warn', heading: 'Call notes aren’t switched on yet.', text: 'The Open Dental gateway doesn’t let the Treatment Finder add commlogs yet (opendental-claude #65). Nothing was saved.' }
              : q.get('note_error') ? { status: 'alert', heading: 'The note wasn’t saved.', text: 'Open Dental didn’t accept it. Try again, or add it in Open Dental.' }
      : q.get('deleted') ? { status: 'ok', heading: 'List deleted.' }
        : q.get('error') === 'empty' ? { status: 'warn', heading: 'Nothing to save.', text: 'The search found no patients.' }
          : q.get('error') === 'full' ? { status: 'warn', heading: 'Too many saved.', text: 'Delete an old one first.' }
            : null;
    return m;
  };

  async function handle(req, res, who) {
    const url = new URL(req.url, 'http://module');
    const p = url.pathname;
    const q = url.searchParams;
    const office = officeFromHeaders(req, data.fallbackOffice());
    const today = todayIn(office.tz);

    if (p === '/manifest.json' && req.method === 'GET') return json(res, 200, MANIFEST);

    if (STATIC[p] && req.method === 'GET') {
      const [file, type] = STATIC[p];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(path.join(__dirname, '..', 'public', file)));
    }

    if (!hasRole(who, PAGE_ROLES)) {
      req.resume();
      if (p.startsWith('/tiles/') || p === '/phone' || wantsJson(req)) return json(res, 403, { error: 'Not allowed' });
      return send(res, 403, R.page({ base: who.base, title: 'Not allowed', current: '', body: '<div class="tdc-empty"><p>Not allowed</p>Your role can’t open the Treatment Finder. Ask the office manager.</div>' }));
    }
    const canExport = hasRole(who, EXPORT_ROLES);

    // ---- Changes to this module's own saved lists (never Open Dental). The Dashboard checks Origin (§3).
    if (req.method === 'POST') return handlePost(req, res, who, p, today);
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Not allowed.', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD, POST' });

    if (p === '/tiles/unscheduled') return tileUnscheduled(res);

    if (p === '/') {
      const preset = F.PRESETS.find((x) => x.id === q.get('p'));
      const f = F.parseFilters(preset ? new URLSearchParams(preset.query) : q);
      return guarded(res, who, 'find', async () => {
        // The quick-pick counts load after the page (GET /counts from finder.js), so it shows at once (#9).
        const counts = {};
        const [providers, carriers, result] = await Promise.all([
          optional(data.providers()),
          optional(data.carriers()),
          F.anyFilter(f) ? F.find(data, f, { today, settings: data.settings, page: Math.max(0, (Number(q.get('page')) || 1) - 1) }) : null,
        ]);
        const all = searches.all();
        const mine = F.toQuery(f, { sort: false });
        const saved = mine ? all.find((x) => F.toQuery(F.parseFilters(new URLSearchParams(x.query)), { sort: false }) === mine) || null : null;
        return send(res, 200, R.findPage({ base: who.base, f, result, counts, providers, carriers, today, canExport, flash: flashFrom(q), saved, searches: all, low: data.settings.insuranceLow }));
      });
    }

    if (p === '/counts') {
      return guarded(res, who, '', async () => json(res, 200, await quickCounts()), { asJson: true });
    }

    if (p === '/phone') {
      const n = Number(q.get('patient'));
      if (!/^\d{1,10}$/.test(q.get('patient') || '') || !n) return json(res, 400, { error: 'No patient' });
      return guarded(res, who, '', async () => {
        const d = await data.phones(n);
        // Who looked up a phone number (login name only: no PatNum or number in the log, CONTRACT §8).
        log({ time: new Date().toISOString(), event: 'phone_shown', user: who.user });
        return json(res, 200, d);
      }, { asJson: true });
    }

    if (p === '/commlogs') {
      const n = Number(q.get('patient'));
      if (!/^\d{1,10}$/.test(q.get('patient') || '') || !n) return json(res, 400, { error: 'No patient' });
      return guarded(res, who, '', async () => {
        try { return json(res, 200, { patNum: n, notes: await data.commlogs(n) }); } catch (e) {
          if (e.code === 'not_allowed') return json(res, 200, { patNum: n, notes: [], notAllowed: true });
          throw e;
        }
      }, { asJson: true });
    }

    if (p === '/export.csv') {
      if (!canExport) return send(res, 403, 'Your role can’t export lists.', 'text/plain; charset=utf-8');
      const f = F.parseFilters(q);
      if (!F.anyFilter(f)) return send(res, 400, 'Pick a filter first.', 'text/plain; charset=utf-8');
      return guarded(res, who, 'find', async () => {
        const r = await F.find(data, f, { today, settings: data.settings, pageSize: F.CAP_SHOWN });
        log({ time: new Date().toISOString(), event: 'export', user: who.user, rows: Math.min(r.total, F.CAP_SHOWN) });
        return send(res, 200, R.csv(r.rows.slice(0, F.CAP_SHOWN)), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="treatment-finder-${today}.csv"` });
      });
    }

    if (p === '/searches') {
      const all = searches.all();
      if (!all.length || data.isOff()) return send(res, 200, R.searchesPage({ base: who.base, items: all.map((x) => ({ ...x, words: F.describe(F.parseFilters(new URLSearchParams(x.query))), count: null, mayDelete: mayDelete(who, x) })), today, flash: flashFrom(q) }));
      return guarded(res, who, 'searches', async () => {
        const [providers, carriers] = await Promise.all([optional(data.providers()), optional(data.carriers())]);
        const items = [];
        for (const x of all) { // one at a time: they share the same cached reports
          const f = F.parseFilters(new URLSearchParams(x.query));
          let count = null;
          try { count = (await F.find(data, f, { today, settings: data.settings, countOnly: true })).total; } catch { /* shown as – */ }
          items.push({ ...x, words: F.describe(f, { providers, carriers }), count, mayDelete: mayDelete(who, x) });
        }
        return send(res, 200, R.searchesPage({ base: who.base, items, today, flash: flashFrom(q) }));
      });
    }

    if (p === '/lists') {
      return send(res, 200, R.listsPage({ base: who.base, lists: lists.all(), today, flash: flashFrom(q) }));
    }

    const m = p.match(/^\/lists\/([0-9a-f]{12})(\/export\.csv)?$/);
    if (m) {
      const list = lists.get(m[1]);
      if (!list) return send(res, 404, R.page({ base: who.base, title: 'Not found', current: 'lists', body: '<div class="tdc-empty"><p>List not found</p>It may have been deleted.</div>' }));
      if (m[2] && !canExport) return send(res, 403, 'Your role can’t export lists.', 'text/plain; charset=utf-8');
      return guarded(res, who, 'lists', async () => {
        const d = await F.details(data, list.patients.map((x) => x.patNum));
        if (m[2]) {
          const statuses = new Map(list.patients.map((x) => [x.patNum, x]));
          const order = new Map(list.patients.map((x, i) => [x.patNum, i]));
          const rows = [...d.rows].sort((a, b) => order.get(a.patNum) - order.get(b.patNum));
          log({ time: new Date().toISOString(), event: 'export', user: who.user, rows: rows.length });
          const name = list.name.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'list';
          return send(res, 200, R.csv(rows, { statuses }), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="${name}-${today}.csv"` });
        }
        const show = ['tocall', 'called', 'scheduled', 'declined'].includes(q.get('show')) ? q.get('show') : 'all';
        const canDelete = hasRole(who, LIST_ADMIN_ROLES) || (list.createdBy && list.createdBy === who.user);
        return send(res, 200, R.listPage({ base: who.base, list, rows: d.rows, show, today, canExport, canDelete, partial: d.partial, low: data.settings.insuranceLow, flash: flashFrom(q) }));
      });
    }

    return send(res, 404, R.page({ base: who.base, title: 'Not found', current: '', body: '<div class="tdc-empty"><p>Page not found</p>Use the buttons above.</div>' }));
  }

  async function handlePost(req, res, who, p, today) {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, e.status || 400, 'Bad request', 'text/plain; charset=utf-8'); }

    if (p === '/lists') {
      const f = F.parseFilters(new URLSearchParams(body.get('q') || ''));
      if (!F.anyFilter(f)) return redirect(res, '/?error=empty');
      return guarded(res, who, 'find', async () => {
        // Run the search again here: the list is what the filters find now, never PatNums from the browser.
        const r = await F.find(data, f, { today, settings: data.settings, pageSize: F.CAP_SHOWN });
        const pats = r.rows.slice(0, F.CAP_SHOWN).map((x) => x.patNum);
        if (!pats.length) return redirect(res, `/?${F.toQuery(f)}&error=empty`);
        try {
          const l = lists.create({ name: body.get('name'), query: F.toQuery(f, { sort: false }), patNums: pats, user: who.user });
          log({ time: new Date().toISOString(), event: 'list_saved', user: who.user, list: l.id, size: l.size });
          return redirect(res, `/lists/${l.id}?saved=1`);
        } catch (e) {
          return redirect(res, `/?${F.toQuery(f)}&error=${e.code === 'full' ? 'full' : 'empty'}`);
        }
      });
    }

    if (p === '/searches') {
      const f = F.parseFilters(new URLSearchParams(body.get('q') || ''));
      if (!F.anyFilter(f)) return redirect(res, '/?error=empty');
      try {
        // The same filters saved again (in any order or sort): rename that one, don't add another.
        const plain = F.toQuery(f, { sort: false });
        const same = searches.all().find((y) => F.toQuery(F.parseFilters(new URLSearchParams(y.query)), { sort: false }) === plain);
        const x = same ? searches.update(same.id, { name: body.get('name'), query: F.toQuery(f) }) : searches.create({ name: body.get('name'), query: F.toQuery(f), user: who.user });
        log({ time: new Date().toISOString(), event: 'search_saved', user: who.user, search: x.id });
        return redirect(res, `/?${x.query}&search_saved=1`);
      } catch (e) {
        return redirect(res, `/?${F.toQuery(f)}&error=${e.code === 'full' ? 'full' : 'empty'}`);
      }
    }
    const ms = p.match(/^\/searches\/([0-9a-f]{12})\/delete$/);
    if (ms) {
      const x = searches.get(ms[1]);
      if (!x) return redirect(res, '/searches');
      if (!mayDelete(who, x)) return send(res, 403, 'Only the person who saved this search, an owner or an admin can delete it.', 'text/plain; charset=utf-8');
      searches.remove(x.id);
      log({ time: new Date().toISOString(), event: 'search_deleted', user: who.user, search: x.id });
      return redirect(res, '/searches?search_deleted=1');
    }

    const mn = p.match(/^\/lists\/([0-9a-f]{12})\/note$/);
    if (mn) {
      const list = lists.get(mn[1]);
      const pat = Number(body.get('patient'));
      const entry = list && list.patients.find((x) => x.patNum === pat);
      if (!entry) return wantsJson(req) ? json(res, 404, { error: 'Not on this list' }) : redirect(res, list ? `/lists/${list.id}` : '/lists');
      const text = data.cleanNote(body.get('note'));
      const show = ['tocall', 'called', 'scheduled', 'declined'].includes(body.get('show')) ? body.get('show') : '';
      const back = (extra) => `/lists/${list.id}?${show ? 'show=' + show + '&' : ''}${extra}`;
      if (!text) return wantsJson(req) ? json(res, 400, { error: 'The note is empty.' }) : redirect(res, `/lists/${list.id}`);
      // Writes go through Confirm first (PLAN.md). Without the page script, Confirm is its own page.
      if (body.get('confirm') !== '1') {
        return guarded(res, who, 'lists', async () => {
          const d = await F.details(data, [pat]);
          return send(res, 200, R.noteConfirmPage({ base: who.base, list, patNum: pat, name: d.rows[0] ? d.rows[0].name : {}, text, show }));
        });
      }
      return guarded(res, who, 'lists', async () => {
        try {
          const r = await data.addCallNote(pat, text, who.user);
          lists.noteAdded(list.id, pat, { by: who.user, commlogNum: r.commlogNum });
          log({ time: new Date().toISOString(), event: 'call_note_added', user: who.user });
          const tz = officeFromHeaders(req, data.fallbackOffice()).tz;
          const at = new Date().toLocaleString('sv-SE', { timeZone: tz }).slice(0, 16); // office time, like Open Dental's
          return wantsJson(req) ? json(res, 200, { ok: true, text: r.text, at }) : redirect(res, back('noted=1'));
        } catch (e) {
          const code = e.code === 'not_allowed' ? 'not_allowed' : 'failed';
          log({ time: new Date().toISOString(), event: 'call_note_failed', user: who.user, code: e.code || 'error' });
          return wantsJson(req) ? json(res, code === 'not_allowed' ? 403 : 502, { error: code }) : redirect(res, back(`note_error=${code}`));
        }
      }, { asJson: wantsJson(req) });
    }

    const m = p.match(/^\/lists\/([0-9a-f]{12})\/(status|delete)$/);
    if (m) {
      const list = lists.get(m[1]);
      if (!list) return wantsJson(req) ? json(res, 404, { error: 'List not found' }) : redirect(res, '/lists');
      if (m[2] === 'delete') {
        const may = hasRole(who, LIST_ADMIN_ROLES) || (list.createdBy && list.createdBy === who.user);
        if (!may) return send(res, 403, 'Only the person who made this list, an owner or an admin can delete it.', 'text/plain; charset=utf-8');
        lists.remove(list.id);
        log({ time: new Date().toISOString(), event: 'list_deleted', user: who.user, list: list.id });
        return redirect(res, '/lists?deleted=1');
      }
      const status = body.get('status') || '';
      const pat = Number(body.get('patient'));
      if (!Object.prototype.hasOwnProperty.call(STATUS_LABEL, status) || !Number.isSafeInteger(pat)) return send(res, 400, 'Bad request', 'text/plain; charset=utf-8');
      const r = lists.setStatus(list.id, pat, status, who.user);
      if (!r) return wantsJson(req) ? json(res, 404, { error: 'Not on this list' }) : redirect(res, `/lists/${list.id}`);
      if (wantsJson(req)) return json(res, 200, { patient: pat, status: r.status, label: STATUS_LABEL[r.status] });
      const show = ['tocall', 'called', 'scheduled', 'declined'].includes(body.get('show')) ? body.get('show') : '';
      return redirect(res, `/lists/${list.id}${show ? '?show=' + show : ''}`);
    }
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  }

  const server = http.createServer((req, res) => {
    const start = Date.now();
    let user = '-';
    res.on('finish', () => {
      // CONTRACT §8: one JSON line per request. Path only: no query string (it can hold a PatNum), no bodies.
      log({ time: new Date().toISOString(), user, method: req.method, path: req.url.split('?')[0], status: res.statusCode, ms: Date.now() - start });
    });

    if (req.method === 'GET' && req.url === '/health') {
      return json(res, 200, { ok: true, version: VERSION, contract: 1 });
    }
    const key = secretNow();
    if (!key) { req.resume(); return send(res, 503, 'The Treatment Finder is waiting for its settings from the Dashboard (Settings → Modules).', 'text/plain; charset=utf-8'); }
    const who = verifyTdcRequest(key, req);
    if (!who) { req.resume(); return send(res, 401, 'Unauthorized', 'text/plain; charset=utf-8'); }
    user = who.user;
    handle(req, res, who).catch((err) => {
      if (!res.headersSent) send(res, 500, 'Error', 'text/plain; charset=utf-8'); else res.destroy();
      log({ time: new Date().toISOString(), event: 'error', code: (err && err.code) || 'error' });
    });
    return undefined;
  });
  /** After a database switch (CONTRACT §8 recheck): forget the last tile answer too. */
  server.clearCache = () => { lastTile = null; counts.values = {}; counts.at = 0; counts.skipUntil.clear(); };
  return server;
}

module.exports = { createApp, MANIFEST, VERSION, PAGE_ROLES, EXPORT_ROLES };
