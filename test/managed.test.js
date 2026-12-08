'use strict';
// Settings from the Dashboard (CONTRACT §8): /config/shared/module.env, re-read while running,
// and the "switched off" answer when it has no gateway key. Fake gateway, invented people.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModuleSettings } = require('../lib/settings');
const { createData } = require('../lib/data');
const { createApp } = require('../lib/app');
const { createLists } = require('../lib/lists');
const { createSearches } = require('../lib/searches');
const { SECRET, KEY, TODAY, startFakeGateway, call, close, tmpDir: tmpLists } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'finder-managed-'));

test('module.env wins over .env, and changes are picked up', () => {
  const dir = tmp();
  const file = path.join(dir, 'module.env');
  const changes = [];
  const s = createModuleSettings({ env: { MODULE_SECRET: 'e'.repeat(64), GATEWAY_KEY: 'odg_from_env_key_000000001' }, file, onChange: (v) => changes.push(v) });
  // No file yet: .env values.
  assert.equal(s.gatewayKey(), 'odg_from_env_key_000000001');
  assert.equal(s.get().fromFile, false);
  // The Dashboard writes the secret, the gateway hasn't added a key yet: switched off.
  fs.writeFileSync(file, `MODULE_SECRET=${'f'.repeat(64)}\n`);
  assert.equal(s.refresh(), true);
  assert.equal(s.secret(), 'f'.repeat(64));
  assert.equal(s.gatewayKey(), '', 'no key in module.env means switched off, even if .env has one');
  // The key arrives.
  fs.writeFileSync(file, `MODULE_SECRET=${'f'.repeat(64)}\nGATEWAY_KEY=${KEY}\n`);
  assert.equal(s.refresh(), true);
  assert.equal(s.gatewayKey(), KEY);
  assert.equal(s.refresh(), false, 'same file: nothing changed');
  assert.equal(changes.length, 2);
  // Removed again (switched off in the Dashboard).
  fs.writeFileSync(file, `MODULE_SECRET=${'f'.repeat(64)}\n`);
  s.refresh();
  assert.equal(s.gatewayKey(), '');
});

test('switched off: friendly page and tile, no Open Dental calls; switching on works without a restart', async () => {
  const gateway = await startFakeGateway();
  const data = createData({ gatewayUrl: `http://127.0.0.1:${gateway.address().port}`, gatewayKey: '', demoOnly: true });
  const app = createApp({ secret: () => SECRET, data, lists: createLists(tmpLists()), searches: createSearches(tmpLists()), log: () => {}, today: () => TODAY });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  try {
    assert.equal(data.isOff(), true);
    const page = await call(port, 'GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /switched off in the Dashboard/);
    assert.doesNotMatch(page.text, /<script>/);
    const tile = await call(port, 'GET', '/tiles/unscheduled');
    assert.equal(tile.json.value, 'Switched off');
    assert.deepEqual(tile.json.items, []);
    assert.equal(gateway.calls.length, 0, 'no reports asked for');

    assert.equal(data.setGatewayKey(KEY), true);
    const on = await call(port, 'GET', '/');
    assert.equal(on.status, 200);
    assert.doesNotMatch(on.text, /switched off/);
  } finally {
    await close(app);
    await close(gateway);
  }
});

test('no secret from the Dashboard yet: signed pages wait, /health answers', async () => {
  let secret = '';
  const data = createData({ gatewayUrl: 'http://127.0.0.1:9', gatewayKey: '', demoOnly: true });
  const app = createApp({ secret: () => secret, data, lists: createLists(tmpLists()), searches: createSearches(tmpLists()), log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  try {
    assert.equal((await call(port, 'GET', '/health')).status, 200);
    const waiting = await call(port, 'GET', '/');
    assert.equal(waiting.status, 503);
    assert.match(waiting.text, /waiting for its settings/);
    secret = SECRET; // the Dashboard wrote module.env
    assert.equal((await call(port, 'GET', '/')).status, 200);
    assert.equal((await call(port, 'GET', '/', { sign: false })).status, 401);
  } finally {
    await close(app);
  }
});

test('recheck file (CONTRACT §8): cache cleared, demo/real checked again, file deleted', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { createModuleSettings } = require('../lib/settings');
  const dir = tmpLists();
  const file = path.join(dir, 'module.env');
  fs.writeFileSync(file, `MODULE_SECRET=${SECRET}\nGATEWAY_KEY=${KEY}\n`);
  let ran = 0;
  const s = createModuleSettings({ env: {}, file, onRecheck: async () => { ran++; } });
  fs.writeFileSync(path.join(dir, 'recheck'), '');
  await s.checkRecheck();
  assert.equal(ran, 1);
  assert.equal(fs.existsSync(path.join(dir, 'recheck')), false, 'deleted once done');
  await s.checkRecheck();
  assert.equal(ran, 1, 'nothing to do without the file');

  // A failed re-check keeps the file for the next try.
  const s2 = createModuleSettings({ env: {}, file, onRecheck: async () => { throw new Error('gateway down'); } });
  fs.writeFileSync(path.join(dir, 'recheck'), '');
  await s2.checkRecheck();
  assert.equal(fs.existsSync(path.join(dir, 'recheck')), true);
});

test('data.recheck forgets cached answers and checks the gateway again', async () => {
  const gw = await startFakeGateway();
  try {
    const data = createData({ gatewayUrl: `http://127.0.0.1:${gw.address().port}`, gatewayKey: KEY, demoOnly: true });
    await data.ready();
    await data.report('recall_overdue', { limit: 10 });
    const before = gw.calls.filter((c) => c === 'recall_overdue').length;
    await data.report('recall_overdue', { limit: 10 });
    assert.equal(gw.calls.filter((c) => c === 'recall_overdue').length, before, 'cached');
    gw.opendental = 'real';
    await data.recheck();
    assert.equal(data.status().ok, false, 'demo-only module now refuses the real Open Dental');
    gw.opendental = 'demo';
    await data.recheck();
    await data.report('recall_overdue', { limit: 10 });
    assert.equal(gw.calls.filter((c) => c === 'recall_overdue').length, before + 1, 'asked again after the recheck');
  } finally { await close(gw); }
});

// ---- #21: the suite starts every part at once; the gateway may come up a few seconds later.

test('#21: a gateway that comes up late is picked up within seconds, with no failure logged', async () => {
  const gw = await startFakeGateway();
  const port = gw.address().port;
  await new Promise((r) => gw.close(r)); // not listening yet, like a gateway still starting
  const lines = [];
  const data = createData({ gatewayUrl: `http://127.0.0.1:${port}`, gatewayKey: KEY, demoOnly: true, log: (x) => lines.push(x), fastMs: 50, fastWindowMs: 5000 });
  let ok = 0; let failed = 0;
  const stop = data.startChecks({ onOk: () => ok++, onFailLasting: () => failed++ });
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(ok, 0);
    await new Promise((r) => gw.listen(port, '127.0.0.1', r)); // the gateway is up now
    for (let i = 0; i < 40 && !ok; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(ok, 1, 'checked again within a fraction of the window');
    assert.equal((await data.ready()).ok, true);
    assert.equal(failed, 0);
    assert.equal(lines.some((l) => l.event === 'opendental_check_failed'), false, 'a short failure at startup is not logged');
  } finally { stop(); await close(gw); }
});

test('#21: a gateway that stays down is logged once, after the quick-retry window', async () => {
  const gw = await startFakeGateway();
  const port = gw.address().port;
  await new Promise((r) => gw.close(r));
  const lines = [];
  const data = createData({ gatewayUrl: `http://127.0.0.1:${port}`, gatewayKey: KEY, demoOnly: true, log: (x) => lines.push(x), fastMs: 30, fastWindowMs: 200 });
  let failed = 0;
  const stop = data.startChecks({ onFailLasting: () => failed++ });
  try {
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(failed, 1);
    assert.equal(lines.filter((l) => l.event === 'opendental_check_failed').length, 1);
    assert.equal((await data.ready()).ok, false);
  } finally { stop(); }
});
