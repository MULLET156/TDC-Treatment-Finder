'use strict';
// Saved searches: a name plus the filters (the page's query string), so staff can open the
// same search again any day and see who matches today. Kept in data/searches.json, never
// committed. Holds no Open Dental data at all: the results are always found fresh.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SEARCHES = 100;
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const cleanUser = (s) => String(s || '').replace(/[^\w.@-]/g, '').slice(0, 60);

function createSearches(dir) {
  const file = path.join(dir, 'searches.json');
  let state = null;

  function load() {
    if (state) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      state = { searches: Array.isArray(raw.searches) ? raw.searches : [] };
    } catch (e) {
      if (e.code !== 'ENOENT') { try { fs.renameSync(file, `${file}.bad-${Date.now()}`); } catch { /* ignore */ } }
      state = { searches: [] };
    }
    return state;
  }
  function save() {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const copy = (s) => ({ ...s });

  return {
    /** Oldest first, so the order people see doesn't jump around. */
    all: () => load().searches.map(copy),
    get: (id) => { const s = load().searches.find((x) => x.id === id); return s ? copy(s) : null; },
    /** Same filters as a saved search? (to show its name on the Find page) */
    byQuery: (query) => { const s = load().searches.find((x) => x.query === query); return s ? copy(s) : null; },
    create({ name, query, user }) {
      const st = load();
      query = String(query || '').slice(0, 1000);
      if (!query) throw Object.assign(new Error('Pick a filter first.'), { code: 'empty' });
      const same = st.searches.find((x) => x.query === query);
      if (same) { // saving the same filters again just renames it
        if (cleanName(name)) { same.name = cleanName(name); save(); }
        return copy(same);
      }
      if (st.searches.length >= MAX_SEARCHES) throw Object.assign(new Error(`There are already ${MAX_SEARCHES} saved searches.`), { code: 'full' });
      const s = { id: crypto.randomBytes(6).toString('hex'), name: cleanName(name) || 'Saved search', query, createdBy: cleanUser(user), createdAt: new Date().toISOString() };
      st.searches.push(s);
      save();
      return copy(s);
    },
    /** Rename it and/or keep a new sort order. */
    update(id, { name, query }) {
      const x = load().searches.find((y) => y.id === id);
      if (!x) return null;
      if (cleanName(name)) x.name = cleanName(name);
      if (query) x.query = String(query).slice(0, 1000);
      save();
      return copy(x);
    },
    remove(id) {
      const st = load();
      const i = st.searches.findIndex((x) => x.id === id);
      if (i < 0) return false;
      st.searches.splice(i, 1);
      save();
      return true;
    },
  };
}

module.exports = { createSearches, MAX_SEARCHES };
