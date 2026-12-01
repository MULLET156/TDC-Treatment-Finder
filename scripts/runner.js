#!/usr/bin/env node
'use strict';
/**
 * Runs the Treatment Finder and keeps it up to date (used by the TrueNAS / Docker image).
 *
 *   node scripts/runner.js /config
 *
 * /config holds .env (standalone install) and, in the one-file install, the Dashboard's
 * folder at /config/shared (module.env, update.json, version.json; CONTRACT §8, §10).
 *
 * The runner starts server.js and restarts it if it stops. Once a day (UPDATE_HOUR,
 * local time) it checks GitHub for a newer REGULAR release (never a pre-release). A new
 * version is downloaded into /config/code/<version>, checked against the release's
 * SHA256SUMS, must accept these settings (`server.js --check`) and must answer /health
 * with its version within a minute; otherwise the runner goes back to the version that
 * was working and won't try that version again.
 *
 * Updates from the Dashboard (CONTRACT §10): every 30 seconds the runner reads
 * /config/shared/update.json:
 *   { "autoUpdate": true, "pin": null | "1.2.3", "request": null | "update-now" | "roll-back" }
 * A pin installs exactly that version (and stays there); "update-now" checks right away;
 * "roll-back" goes back to the previous version. It clears "request" once acted on and
 * writes /config/shared/version.json:
 *   { "running": "...", "previous": "...", "lastCheck": "...", "result": "..." }
 * AUTO_UPDATE or UPDATE_PIN set in the YAML win over update.json. AUTO_UPDATE=off means
 * the runner never downloads anything (no nightly check, no update-now, no pin).
 *
 * Adapted from opendental-claude gateway/runner.js (same owner, MIT), so the gateway and
 * the modules update the same way.
 *
 * Settings (environment, or /config/.env):
 *   AUTO_UPDATE   on or off. Not set: update.json decides (default on)
 *   UPDATE_PIN    a version (1.2.3) to stay on. Wins over update.json's pin
 *   UPDATE_HOUR   0-23, default 3 (3 am)
 *   UPDATE_REPO   default MULLET156/TDC-Treatment-Finder
 *   UPDATE_API    default https://api.github.com (tests point this elsewhere)
 *   TDC_SHARED    default /config/shared (the Dashboard's folder for this module)
 *   PORT          default 3102 (for the /health check)
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { untar, safeName } = require('../lib/tar');
const { loadEnv } = require('../lib/env');

const BAKED = path.resolve(__dirname, '..');
const NAME = 'tdc-treatment-finder';
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function log(msg) {
  console.log(`[runner ${new Date().toISOString()}] ${msg}`);
}

/** 1 if a > b, -1 if a < b, 0 if equal (x.y.z; anything else counts as older). */
function compareVersions(a, b) {
  const p = (v) => (VERSION_RE.test(String(v)) ? String(v).split('.').map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

const versionOf = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version; } catch { return null; }
};

const isSet = (v) => v !== undefined && v !== null && String(v).trim() !== '';

function createRunner({ configDir, env = process.env, fetchImpl = globalThis.fetch, nodeBin = process.execPath, startupMs = 60000, baked = BAKED, quiet = false, now = () => new Date() } = {}) {
  const say = quiet ? () => {} : log;
  const codeDir = path.join(configDir, 'code');
  const stateFile = path.join(codeDir, 'state.json');
  const sharedDir = env.TDC_SHARED || path.join(configDir, 'shared');
  const updateFile = path.join(sharedDir, 'update.json');
  const versionFile = path.join(sharedDir, 'version.json');
  const repo = env.UPDATE_REPO || 'MULLET156/TDC-Treatment-Finder';
  const api = (env.UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
  const childEnv = { ...env, TDC_CONFIG: configDir, TDC_PARENT_PID: String(process.pid) };
  const ua = { 'User-Agent': `${NAME}-runner` };
  const ownVersion = versionOf(baked);

  // ---------- state (in /config/code, ours alone) ----------

  const readState = () => {
    try { return { current: null, previous: null, bad: [], hold: false, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { return { current: null, previous: null, bad: [], hold: false }; }
  };
  const writeState = (s) => {
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(s, null, 2));
    fs.renameSync(stateFile + '.tmp', stateFile);
  };
  const patchState = (p) => { const s = { ...readState(), ...p }; writeState(s); return s; };

  /**
   * The folder to run: a downloaded version if it's newer than the image's own, or if we
   * were told to stay on it (a pin or a roll-back); else the image's own.
   */
  function activeDir() {
    const s = readState();
    if (s.current) {
      const dir = path.join(codeDir, s.current);
      if (versionOf(dir) === s.current && (s.hold || compareVersions(s.current, ownVersion) > 0)) return { dir, version: s.current };
    }
    return { dir: baked, version: ownVersion };
  }

  // ---------- the Dashboard's files (CONTRACT §10) ----------

  function readUpdate() {
    try {
      const st = fs.statSync(updateFile);
      const u = JSON.parse(fs.readFileSync(updateFile, 'utf8'));
      return u && typeof u === 'object' ? { ...u, mtimeMs: st.mtimeMs } : null;
    } catch { return null; }
  }

  /** What to do, with the YAML (environment) winning over update.json. */
  function policy(u = readUpdate()) {
    const envAuto = isSet(env.AUTO_UPDATE) ? String(env.AUTO_UPDATE).trim().toLowerCase() !== 'off' : null;
    const envPin = VERSION_RE.test(String(env.UPDATE_PIN || '').trim()) ? String(env.UPDATE_PIN).trim() : null;
    const filePin = u && VERSION_RE.test(String(u.pin || '').trim()) ? String(u.pin).trim() : null;
    return {
      downloadsAllowed: envAuto !== false, // AUTO_UPDATE=off in the YAML: never download
      nightly: envAuto !== null ? envAuto : !(u && u.autoUpdate === false),
      pin: envPin || filePin,
    };
  }

  let sharedWarned = false;
  function writeJsonShared(file, obj) {
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 2) + '\n');
      fs.renameSync(file + '.tmp', file);
      return true;
    } catch (e) {
      try { fs.rmSync(file + '.tmp', { force: true }); } catch {}
      if (!sharedWarned && fs.existsSync(sharedDir)) {
        sharedWarned = true;
        say(`can't write to ${sharedDir} (${e.code || e.message}); the Dashboard won't see version.json until that folder is writable`);
      }
      return false;
    }
  }

  function report(result) {
    const s = patchState({ lastCheck: now().toISOString(), result });
    writeJsonShared(versionFile, { running: activeDir().version, previous: s.previous || null, lastCheck: s.lastCheck, result });
    return result;
  }

  // ---------- GitHub ----------

  /** A regular release: the newest (version null) or that exact version. */
  async function findRelease(version) {
    const url = version ? `${api}/repos/${repo}/releases/tags/v${version}` : `${api}/repos/${repo}/releases/latest`;
    const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', ...ua }, signal: AbortSignal.timeout(30000) });
    if (res.status === 404 && version) throw new Error(`There is no release v${version}`);
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${version ? `v${version}` : 'the latest release'}`);
    const rel = await res.json();
    if (rel.prerelease || rel.draft) return null;
    const v = String(rel.tag_name || '').replace(/^v/, '');
    if (!VERSION_RE.test(v)) return null;
    const asset = (n) => (rel.assets || []).find((a) => a.name === n);
    const tarAsset = asset(`${NAME}-${v}.tar.gz`);
    const sums = asset('SHA256SUMS');
    if (!tarAsset || !sums) throw new Error(`Release v${v} has no ${NAME} download or SHA256SUMS`);
    return { version: v, tarUrl: tarAsset.browser_download_url, sumsUrl: sums.browser_download_url, tarName: tarAsset.name };
  }

  async function download(url) {
    const res = await fetchImpl(url, { headers: ua, signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Download, verify and unpack a release; check it accepts these settings. Returns the folder. */
  async function install(update) {
    const dest = path.join(codeDir, update.version);
    if (versionOf(dest) === update.version) return dest; // already here (an earlier version we can go back to)
    const [tgz, sums] = await Promise.all([download(update.tarUrl), download(update.sumsUrl)]);
    const want = String(sums).split(/\r?\n/).map((l) => l.trim().split(/\s+/))
      .find((p) => p[1] === update.tarName || p[1] === `*${update.tarName}`);
    const got = crypto.createHash('sha256').update(tgz).digest('hex');
    if (!want || want[0].toLowerCase() !== got) throw new Error(`Checksum mismatch for ${update.tarName}`);
    const tmp = dest + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of untar(zlib.gunzipSync(tgz))) {
      const rel = safeName(f.name);
      if (!rel) throw new Error(`Unsafe file name in download: ${f.name}`);
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), f.data);
    }
    if (versionOf(tmp) !== update.version) throw new Error("The download's version doesn't match the release");
    const check = spawnSync(nodeBin, [path.join(tmp, 'server.js'), '--check'], { env: childEnv, encoding: 'utf8', timeout: 30000 });
    if (check.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`v${update.version} doesn't accept these settings: ${(check.stderr || check.stdout).trim()}`);
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
    return dest;
  }

  // ---------- the Treatment Finder process ----------

  let child = null;
  let stopping = false;

  const healthUrl = () => `http://127.0.0.1:${Number(env.PORT || 3102)}/health`;

  function start() {
    const { dir, version } = activeDir();
    say(`starting Treatment Finder v${version}${dir === baked ? '' : ' (downloaded)'}`);
    const started = Date.now();
    const c = spawn(nodeBin, [path.join(dir, 'server.js')], { env: childEnv, stdio: quiet ? 'ignore' : 'inherit', windowsHide: true });
    child = { proc: c, version, started };
    c.on('exit', (code, signal) => {
      if (stopping || !child || child.proc !== c) return;
      const quick = Date.now() - started < startupMs;
      say(`Treatment Finder v${version} stopped (${signal || code})`);
      if (quick && autoRollBack(version)) return start();
      setTimeout(() => !stopping && start(), quick ? 10000 : 1000);
    });
    return c;
  }

  /** A version that didn't start: mark it bad and go back to the previous one. True if it switched. */
  function autoRollBack(version) {
    const s = readState();
    if (s.current !== version) return false;
    say(`v${version} didn't start properly; going back to ${s.previous ? `v${s.previous}` : 'the built-in version'}`);
    writeState({ ...s, current: s.previous, previous: null, hold: Boolean(s.previous), bad: [...new Set([...(s.bad || []), version])] });
    report(`rolled-back:${version}`);
    return true;
  }

  /** True once /health answers with this version (not an older one we fell back to). */
  async function waitHealthy(ms, version) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        const res = await fetchImpl(healthUrl(), { signal: AbortSignal.timeout(3000) });
        if (res.ok && (await res.json()).version === version) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  function stopChild() {
    return new Promise((resolve) => {
      if (!child || child.proc.exitCode !== null) { child = null; return resolve(); }
      const c = child.proc;
      child = null;
      c.once('exit', resolve);
      c.kill('SIGTERM');
      setTimeout(() => c.exitCode === null && c.kill('SIGKILL'), 10000).unref();
    });
  }

  function prune(keep) {
    for (const d of fs.readdirSync(codeDir)) {
      if (/^\d+\.\d+\.\d+(\.tmp)?$/.test(d) && !keep.has(d)) fs.rmSync(path.join(codeDir, d), { recursive: true, force: true });
    }
  }

  /**
   * Switch to a version (downloaded first unless it's the image's own), confirm it answers,
   * or go back. hold: stay on it even if it's older than the image (a pin or a roll-back).
   */
  async function switchTo(release, { hold = false, markBad = null } = {}) {
    const s = readState();
    const from = activeDir().version;
    const builtIn = release.version === ownVersion;
    if (!builtIn) await install(release);
    const bad = new Set(s.bad || []);
    if (markBad) bad.add(markBad);
    bad.delete(release.version);
    writeState({ ...s, current: builtIn ? null : release.version, previous: from === release.version ? s.previous : from, hold: !builtIn && hold, bad: [...bad] });
    await stopChild();
    start();
    if (await waitHealthy(startupMs, release.version)) {
      say(`v${release.version} is running`);
      const n = readState();
      prune(new Set([n.current, n.previous].filter(Boolean)));
      return true;
    }
    autoRollBack(release.version);
    await stopChild();
    start();
    return false;
  }

  // ---------- what to do ----------

  /** Nightly check, or "update now" (force). Returns what happened (also in version.json). */
  async function checkForUpdate({ force = false } = {}) {
    const p = policy();
    if (!p.downloadsAllowed) return report('off (AUTO_UPDATE=off in the YAML)');
    if (p.pin) return syncPin(p.pin);
    if (!force && !p.nightly) return report('off');
    const running = activeDir().version;
    const rel = await findRelease(null);
    if (!rel || compareVersions(rel.version, running) <= 0) return report('current');
    if ((readState().bad || []).includes(rel.version)) return report(`skipped:${rel.version} (it failed before)`);
    say(`installing v${rel.version} (running v${running})`);
    return report((await switchTo(rel)) ? `updated:${rel.version}` : `rolled-back:${rel.version}`);
  }

  /** Go to (and stay on) a pinned version. */
  async function syncPin(pin) {
    if (activeDir().version === pin) return report(`pinned:${pin}`);
    const rel = pin === ownVersion ? { version: pin } : await findRelease(pin);
    if (!rel) return report(`pin:${pin} is not a regular release`);
    say(`pinned to v${pin} (running v${activeDir().version})`);
    return report((await switchTo(rel, { hold: true })) ? `pinned:${pin}` : `rolled-back:${pin}`);
  }

  /** "roll-back" from the Dashboard: back to the previous version, and don't come back to this one. */
  async function rollBackNow() {
    const s = readState();
    const running = activeDir().version;
    if (!s.previous && !s.current) return report('nothing to roll back to');
    const target = s.previous || ownVersion;
    if (target === running) return report('nothing to roll back to');
    say(`rolling back from v${running} to v${target} (asked in the Dashboard)`);
    const rel = target === ownVersion || versionOf(path.join(codeDir, target)) === target ? { version: target } : await findRelease(target);
    if (!rel) return report(`can't roll back: v${target} isn't available`);
    return report((await switchTo(rel, { hold: true, markBad: running })) ? `rolled-back:${running}` : `roll-back failed:${target}`);
  }

  let busy = Promise.resolve();
  /** One thing at a time; a second ask waits for the first. */
  function serial(fn) {
    const run = busy.then(fn);
    busy = run.then(() => {}, () => {});
    return run;
  }
  const failed = (e) => report(`failed: ${e.message}`);

  /** Read update.json and act on it. Called every 30 seconds. */
  async function pollUpdateFile() {
    const u = readUpdate();
    const p = policy(u);
    const request = u && ['update-now', 'roll-back'].includes(u.request) ? u.request : null;
    if (request) {
      const tag = `${Math.round(u.mtimeMs / 1000)}:${request}`; // to the second: file times lose precision on some systems
      if (readState().handled === tag) return null; // done already (the folder may be read-only)
      patchState({ handled: tag });
      // Clear it first, so a restart halfway can't repeat it.
      const { mtimeMs, ...keep } = u;
      writeJsonShared(updateFile, { ...keep, request: null });
      if (!p.downloadsAllowed && request === 'update-now') return report('off (AUTO_UPDATE=off in the YAML)');
      return request === 'roll-back' ? rollBackNow() : checkForUpdate({ force: true });
    }
    if (p.pin && p.downloadsAllowed && activeDir().version !== p.pin && !(readState().bad || []).includes(p.pin)) return syncPin(p.pin);
    if (!p.pin && readState().hold && compareVersions(activeDir().version, ownVersion) < 0) {
      // Unpinned while on an older version: back to the image's own (or newer, at night).
      patchState({ hold: false });
      return report((await switchTo({ version: ownVersion })) ? `updated:${ownVersion}` : `rolled-back:${ownVersion}`);
    }
    return null;
  }

  let timers = [];
  let lastDay = null;
  function schedule() {
    const hour = Math.min(23, Math.max(0, Number(env.UPDATE_HOUR ?? 3) || 0));
    timers.push(setInterval(() => {
      const d = new Date();
      const day = d.toDateString();
      if (d.getHours() === hour && lastDay !== day) {
        lastDay = day;
        serial(() => checkForUpdate()).then((r) => r !== 'current' && say(`update check: ${r}`), (e) => { failed(e); say(`update check failed: ${e.message}`); });
      }
    }, 5 * 60000));
    timers.push(setInterval(() => serial(pollUpdateFile).catch((e) => { failed(e); say(`update from the Dashboard failed: ${e.message}`); }), 30000));
    for (const t of timers) t.unref();
  }

  async function stop() {
    stopping = true;
    for (const t of timers) clearInterval(t);
    timers = [];
    await stopChild();
  }

  return {
    start, stop, schedule, activeDir, readState, policy,
    checkForUpdate: (o) => serial(() => checkForUpdate(o)),
    pollUpdateFile: () => serial(pollUpdateFile),
    rollBackNow: () => serial(rollBackNow),
    report,
  };
}

if (require.main === module) {
  const configDir = path.resolve(process.argv[2] || '/config');
  loadEnv(path.join(configDir, '.env'));
  const r = createRunner({ configDir });
  r.start();
  r.report('started');
  r.schedule();
  const p = r.policy();
  if (!p.downloadsAllowed) log('automatic updates are off (AUTO_UPDATE=off)');
  // Also check a couple of minutes after starting, so a restart picks up a release.
  setTimeout(() => r.checkForUpdate().then((x) => log(`update check: ${x}`), (e) => log(`update check failed: ${e.message}`)), 120000).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => r.stop().then(() => process.exit(0)));
}

module.exports = { createRunner, compareVersions };
