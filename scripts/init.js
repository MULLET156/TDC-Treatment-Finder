#!/usr/bin/env node
'use strict';
/**
 * Makes the Treatment Finder's settings file for the office server (TrueNAS).
 *
 *   node scripts/init.js /config            writes /config/.env (office: demo or real)
 *   node scripts/init.js /config --force    replaces an existing one
 *
 * It fills in a new random MODULE_SECRET; enter the same secret in the Dashboard
 * (Settings -> Modules -> finder) so the two match. GATEWAY_KEY is left for you
 * to paste from the gateway's module-keys.txt. Nothing is printed except the
 * file's path. See docs/truenas.md.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function settingsText(secret) {
  return `# Treatment Finder settings on the office server. Only the owner can read this file.
# Never paste its values into GitHub, email or chat.
# Demo or real comes from the gateway (CONTRACT §1). TDC_DEMO_ONLY=on only for test copies.
PORT=3102

# The gateway on this NAS, and the "finder" key from its module-keys.txt.
GATEWAY_URL=http://127.0.0.1:8787
GATEWAY_KEY=

# Shared with the Dashboard (Settings -> Modules -> finder -> Secret). Made for you.
MODULE_SECRET=${secret}

# Fallback if the Dashboard doesn't send its office settings (Settings -> Office).
OFFICE_TZ=America/Los_Angeles

# When x-rays count as due (months since the last one).
XRAY_BWX_MONTHS=12
XRAY_FMX_MONTHS=60
XRAY_PANO_MONTHS=60
`;
}

function init(dir, { force = false } = {}) {
  const file = path.join(dir, '.env');
  if (fs.existsSync(file) && !force) throw new Error(`${file} already exists. Add --force to replace it (this makes a new MODULE_SECRET).`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, settingsText(crypto.randomBytes(32).toString('hex')), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  if (!dir) { console.error('Usage: node scripts/init.js <config folder> [--force]'); process.exit(1); }
  try {
    const file = init(path.resolve(dir), { force: args.includes('--force') });
    console.log(`Wrote ${file}. Next: paste the finder GATEWAY_KEY into it (see docs/truenas.md).`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { init, settingsText };
