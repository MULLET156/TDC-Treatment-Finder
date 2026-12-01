#!/usr/bin/env node
'use strict';
/**
 * Builds the office download used by the TrueNAS updater:
 *   dist/tdc-treatment-finder-<version>.tar.gz   package.json, server.js, lib/, public/, vendor/, scripts/runner.js, scripts/init.js
 *   dist/SHA256SUMS                             its checksum
 * No tests, docs or fake data. Reproducible: fixed times and order.
 *   node scripts/build.js
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { tar } = require('../lib/tar');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, base));
    else if (e.isFile()) out.push({ name: path.relative(base, full).split(path.sep).join('/'), data: fs.readFileSync(full) });
  }
  return out;
}

const version = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const tarName = () => `tdc-treatment-finder-${version()}.tar.gz`;

function buildTar() {
  const file = (n) => ({ name: n, data: fs.readFileSync(path.join(ROOT, n)) });
  const tree = (d) => walk(path.join(ROOT, d)).map((e) => ({ name: `${d}/${e.name}`, data: e.data }));
  const entries = [
    file('package.json'), file('server.js'), file('scripts/runner.js'), file('scripts/init.js'),
    ...tree('lib'), ...tree('public'), ...tree('vendor'),
  ].sort((a, b) => a.name.localeCompare(b.name));
  return { data: zlib.gzipSync(tar(entries), { level: 9 }), names: entries.map((e) => e.name) };
}

if (require.main === module) {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  const { data } = buildTar();
  const name = tarName();
  fs.writeFileSync(path.join(DIST, name), data);
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS'), `${crypto.createHash('sha256').update(data).digest('hex')}  ${name}\n`);
  console.log(`dist/${name}  ${(data.length / 1024).toFixed(1)} KB\ndist/SHA256SUMS`);
}

module.exports = { buildTar, tarName };
