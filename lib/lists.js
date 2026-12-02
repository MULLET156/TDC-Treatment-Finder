'use strict';
// Saved lists (SITE-OUTLINE.md: "Save as list: mark each patient as called / scheduled /
// declined"). Kept in data/lists.json, which is never committed (CONTRACT §8 "Data files").
//
// A list holds only this module's own records: its name, who made it and when, the filters it
// came from, and for each patient the PatNum plus a call status. No names, phone numbers or
// other Open Dental data are ever written here; the list page reads those live. Call notes go
// to Open Dental's commlog (TDC-Office-Plan #248): here we keep only when one was added, by
// whom, and its CommlogNum, never the note text.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATUSES = ['', 'called', 'scheduled', 'declined']; // '' = still to call
const STATUS_LABEL = { '': 'To call', called: 'Called', scheduled: 'Scheduled', declined: 'Declined' };
const MAX_LISTS = 200;
const MAX_PATIENTS = 500;

const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const cleanUser = (s) => String(s || '').replace(/[^\w.@-]/g, '').slice(0, 60);

function createLists(dir) {
  const file = path.join(dir, 'lists.json');
  let state = null;

  function load() {
    if (state) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      state = { lists: Array.isArray(raw.lists) ? raw.lists : [] };
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Keep the unreadable file for a person to look at; start a fresh one.
        try { fs.renameSync(file, `${file}.bad-${Date.now()}`); } catch { /* ignore */ }
      }
      state = { lists: [] };
    }
    return state;
  }

  function save() {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file); // all or nothing
  }

  const summary = (l) => {
    const counts = { '': 0, called: 0, scheduled: 0, declined: 0 };
    for (const p of l.patients) counts[p.status || ''] += 1;
    return { id: l.id, name: l.name, createdBy: l.createdBy, createdAt: l.createdAt, updatedAt: l.updatedAt, query: l.query, size: l.patients.length, counts };
  };

  return {
    STATUSES,
    all: () => load().lists.map(summary).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
    get(id) {
      const l = load().lists.find((x) => x.id === id);
      return l ? { ...summary(l), patients: l.patients.map((p) => ({ ...p, notes: Array.isArray(p.notes) ? p.notes.map((n) => ({ ...n })) : [] })) } : null;
    },
    create({ name, query, patNums, user }) {
      const s = load();
      if (s.lists.length >= MAX_LISTS) throw Object.assign(new Error(`There are already ${MAX_LISTS} saved lists. Delete an old one first.`), { code: 'full' });
      const pats = [...new Set(patNums.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_PATIENTS);
      if (!pats.length) throw Object.assign(new Error('No patients to save.'), { code: 'empty' });
      const at = new Date().toISOString();
      const l = {
        id: crypto.randomBytes(6).toString('hex'),
        name: cleanName(name) || `List of ${at.slice(0, 10)}`,
        createdBy: cleanUser(user),
        createdAt: at,
        updatedAt: at,
        query: String(query || '').slice(0, 1000),
        patients: pats.map((patNum) => ({ patNum, status: '', by: '', at: '' })),
      };
      s.lists.push(l);
      save();
      return summary(l);
    },
    setStatus(id, patNum, status, user) {
      if (!STATUSES.includes(status)) throw Object.assign(new Error('Unknown status.'), { code: 'bad' });
      const l = load().lists.find((x) => x.id === id);
      if (!l) return null;
      const p = l.patients.find((x) => x.patNum === Number(patNum));
      if (!p) return null;
      p.status = status; p.by = status ? cleanUser(user) : ''; p.at = status ? new Date().toISOString() : '';
      l.updatedAt = new Date().toISOString();
      save();
      return { ...p };
    },
    /** Record that a call note went to Open Dental (no text). */
    noteAdded(id, patNum, { by, commlogNum }) {
      const l = load().lists.find((x) => x.id === id);
      if (!l) return null;
      const p = l.patients.find((x) => x.patNum === Number(patNum));
      if (!p) return null;
      if (!Array.isArray(p.notes)) p.notes = [];
      p.notes.push({ at: new Date().toISOString(), by: cleanUser(by), commlogNum: Number(commlogNum) || null });
      if (p.notes.length > 50) p.notes = p.notes.slice(-50);
      l.updatedAt = new Date().toISOString();
      save();
      return { ...p, notes: p.notes.map((n) => ({ ...n })) };
    },
    rename(id, name) {
      const l = load().lists.find((x) => x.id === id);
      if (!l || !cleanName(name)) return null;
      l.name = cleanName(name); l.updatedAt = new Date().toISOString();
      save();
      return summary(l);
    },
    remove(id) {
      const s = load();
      const i = s.lists.findIndex((x) => x.id === id);
      if (i < 0) return false;
      s.lists.splice(i, 1);
      save();
      return true;
    },
  };
}

module.exports = { createLists, STATUSES, STATUS_LABEL, MAX_PATIENTS };
