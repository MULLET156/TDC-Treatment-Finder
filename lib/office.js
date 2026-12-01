'use strict';
// Office settings (CONTRACT §3, X-TDC-Office): clinic days, closed dates and
// time zone, set once in Dashboard → Settings → Office and sent with every
// request. This module's own .env settings are only the fallback.
//
//   X-TDC-Office: tz=America/Los_Angeles;days=1,2,3,4;closed=2026-12-24,2026-12-25;prov=1:blue,2:teal
//
// prov (issue #87): each provider's colour from Dashboard → Settings → Providers, one of
// the six DESIGN.md §2 names. Used with var(--tdc-prov-<name>) / var(--tdc-prov-<name>-tint).

const { addDays } = require('./dates');

const PROV_COLOURS = ['blue', 'teal', 'purple', 'magenta', 'brown', 'slate'];

function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** -> { tz, days, closed:Set, prov, fromDashboard } ; any missing part uses the fallback. prov: { ProvNum: colour } ({} when none). */
function officeFromHeaders(req, fallback) {
  const raw = String((req && req.headers && req.headers['x-tdc-office']) || '');
  const parts = {};
  for (const p of raw.split(';')) {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
  }
  const tz = parts.tz && validTz(parts.tz) ? parts.tz : fallback.tz;
  const days = parts.days
    ? [...new Set(parts.days.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))]
    : null;
  const closed = parts.closed
    ? parts.closed.split(',').map((x) => x.trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60)
    : [];
  const prov = {};
  for (const pair of (parts.prov || '').split(',')) {
    const m = /^(\d{1,10}):([a-z]+)$/.exec(pair.trim());
    if (m && PROV_COLOURS.includes(m[2])) prov[Number(m[1])] = m[2];
  }
  return {
    tz,
    days: days && days.length ? days : fallback.days,
    closed: new Set(closed),
    prov,
    fromDashboard: Boolean(raw),
  };
}

function dow(d) { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd)).getUTCDay(); }

/** Is the office open on this date? */
const isClinicDay = (office, d) => office.days.includes(dow(d)) && !office.closed.has(d);

/** This date, or the next day the office is open (looks ahead up to 60 days). */
function nextClinicDay(office, d) {
  let x = d;
  for (let i = 0; i < 60 && !isClinicDay(office, x); i++) x = addDays(x, 1);
  return x;
}

/**
 * Colours for one day's providers (DESIGN.md §2): each provider's Dashboard colour, but two
 * providers never share one on the same day if it can be avoided (the later one gets the
 * first unused colour). names: provider abbreviations in display order; numByName: { abbr: ProvNum };
 * prov: { ProvNum: colour } from X-TDC-Office. Providers without a Dashboard colour get none.
 */
function dayColours(names, numByName = {}, prov = {}) {
  const out = {};
  const used = new Set();
  const want = [...new Set(names)].map((n) => [n, prov[numByName[n]]]).filter(([, c]) => c);
  for (const [n, c] of want) if (!used.has(c)) { out[n] = c; used.add(c); }
  for (const [n, c] of want) {
    if (out[n]) continue;
    const free = PROV_COLOURS.find((x) => !used.has(x));
    out[n] = free || c;
    if (free) used.add(free);
  }
  return out;
}

module.exports = { officeFromHeaders, isClinicDay, nextClinicDay, dayColours, PROV_COLOURS };
