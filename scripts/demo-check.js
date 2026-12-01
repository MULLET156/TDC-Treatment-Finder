'use strict';
// CI only: call the running Treatment Finder (on the demo Open Dental) the way the Dashboard
// does, and check that every page, the tile, the phone tap, a saved list and the CSV work.
//   node scripts/demo-check.js 3102        (MODULE_SECRET from .env)
const http = require('node:http');
const fs = require('node:fs');
const { tdcSignature } = require('../lib/tdc-verify');

const port = Number(process.argv[2] || 3102);
const secret = fs.readFileSync('.env', 'utf8').match(/^MODULE_SECRET=(.*)$/m)[1].trim();

function call(method, p, { roles = 'front', body = null, accept = '' } = {}) {
  return new Promise((resolve, reject) => {
    const t = String(Date.now());
    const headers = { 'x-tdc-user': 'ci', 'x-tdc-roles': roles, 'x-tdc-base': '/m/finder', 'x-tdc-time': t, 'x-tdc-sig': tdcSignature(secret, t, method, p, 'ci', roles, '/m/finder') };
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (accept) headers.accept = accept;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

(async () => {
  let bad = 0;
  const check = (label, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); if (!ok) bad++; };
  for (const p of ['/', '/?planned=1', '/?nofuture=1', '/?recall=1', '/?benefits=1', '/?planned=1&xray=any', '/?planned=1&cat=restorative&min=500', '/lists']) {
    const r = await call('GET', p);
    check(`${p} ${r.status}`, r.status === 200 && !/Paused|Could not load/.test(r.b));
  }
  const found = await call('GET', '/?planned=1');
  const pat = (found.b.match(/data-phone="(\d+)"/) || [])[1];
  check('results have rows', Boolean(pat));
  check('no phone numbers in the page', !/\(\d{3}\) \d{3}-\d{4}/.test(found.b));
  const tile = JSON.parse((await call('GET', '/tiles/unscheduled')).b);
  check(`tile: ${tile.value}`, /\$[\d,]+ · \d+ patients?/.test(tile.value) && tile.items.length > 0);
  if (pat) {
    const ph = await call('GET', `/phone?patient=${pat}`, { accept: 'application/json' });
    check('phone on tap', ph.status === 200 && Array.isArray(JSON.parse(ph.b).phones));
  }
  const save = await call('POST', '/lists', { body: 'q=planned%3D1&name=CI+list' });
  const id = ((save.headers.location || '').match(/\/lists\/([0-9a-f]{12})/) || [])[1];
  check('list saved', save.status === 303 && Boolean(id));
  if (id) {
    check('list page', (await call('GET', `/lists/${id}`)).status === 200);
    const csv = await call('GET', `/lists/${id}/export.csv`);
    check('list CSV', csv.status === 200 && /Last name,First name/.test(csv.b));
    check('list deleted', (await call('POST', `/lists/${id}/delete`, { roles: 'owner' })).status === 303);
  }
  const ss = await call('POST', '/searches', { body: 'q=planned%3D1%26nofuture%3D1&name=CI+search' });
  check('search saved', ss.status === 303 && /search_saved=1/.test(ss.headers.location || ''));
  const sp = await call('GET', '/searches');
  const sid = (sp.b.match(/\/searches\/([0-9a-f]{12})\/delete/) || [])[1];
  check('saved searches page with a count', sp.status === 200 && /patients? now/.test(sp.b) && Boolean(sid));
  if (sid) check('search deleted', (await call('POST', `/searches/${sid}/delete`, { roles: 'owner' })).status === 303);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
