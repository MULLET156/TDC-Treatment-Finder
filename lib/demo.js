'use strict';
/**
 * Demo or real Open Dental (CONTRACT §1, Ryan 2026-11-30), with the shared check from core
 * (opendental-core 0.25: checkDemoOnly, demoOnlyFromEnv, openDentalOf).
 *
 * The gateway's /health says "opendental": "demo" | "real" | "not-set" (detected by the
 * gateway, never typed); core also reads the older "stage"/"fake".
 *
 * TDC_DEMO_ONLY=on (laptops, tests, CI): anything but "demo" stops patient pages. Unset (the
 * office): demo or real both work; the Dashboard's header shows the Demo data badge, not the
 * Treatment Finder. The retired TDC_STAGE is still accepted: design = on, live = unset.
 * The Treatment Finder adds one thing: "not-set" shows a plain message instead of failing reports.
 */
const core = require('../vendor/opendental-core/gateway-client');

/** true when this copy must only ever see the demo Open Dental. Throws on a bad value. */
const demoOnlyFrom = (env = process.env) => core.demoOnlyFromEnv(env);

/** What the gateway is connected to: "demo", "real" or "not-set". */
const openDentalKind = (h) => core.openDentalOf(h || {});

/** Ask the gateway; throw (code "config") when this copy mustn't serve patient pages. */
async function checkOpenDental(client, demoOnly) {
  const h = await core.checkDemoOnly(client, demoOnly ? { TDC_DEMO_ONLY: 'on' } : {});
  if (h.opendental === 'not-set') {
    throw Object.assign(new Error('The gateway is not connected to an Open Dental yet (Dashboard → Settings → Connections).'), { code: 'config' });
  }
  return { health: h, kind: h.opendental };
}

module.exports = { demoOnlyFrom, openDentalKind, checkOpenDental };
