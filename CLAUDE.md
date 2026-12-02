# TDC Treatment Finder — notes for agents

Read the shared plan first: **MULLET156/TDC-Office-Plan** (README, PLAN, CONTRACT, DESIGN, SITE-OUTLINE, STATUS) and the kickoff `prompts/4-treatment-finder.md`. Follow CONTRACT.md exactly; propose changes as an issue there titled `Contract change: ...` and wait for Ryan.

Module id `finder`, port 3102, **reads Open Dental, and adds call notes as commlogs** (manifest `opendental: "write"`; TDC-Office-Plan #248, approved by Ryan 2026-12-01; gateway preset: opendental-claude #65). Only through the shared core `od_add_commlog` (read-back), after Confirm on the page; never edits or deletes. Changes to that write path are tested live on PatNum 8133 before merging. Pages: Find patients (`/`, filters in the query string), Saved searches (`/searches`: filters kept under a name, always run fresh), Call lists (`/lists`, `/lists/<id>`), phone on tap (`/phone?patient=`, JSON), CSV (`/export.csv?<filters>`, `/lists/<id>/export.csv`; owner, admin, front). Tile: `/tiles/unscheduled`. Roles: everyone but assistants (SITE-OUTLINE.md).

## Rules
- Node.js 20+ built-ins only. No npm dependencies.
- Pull `main` and check open PRs first. Short branch → PR → **merge it yourself when CI is green and your checks pass** (Ryan, 2026-11-16). Never push to `main` directly (the first "Start the repo" commit was the only exception, to give PRs a base). A new `version` in package.json on `main` publishes a release and the image `ghcr.io/mullet156/tdc-treatment-finder`; the office copy installs it at 3 am and rolls back by itself if it doesn't start. Never runs on Hostinger.
- **No patient data** in code, tests, issues, logs or screenshots. Build on the shared demo Open Dental (`npm run demo` in opendental-claude prints the `finder` test key); check the office only with PatNum 8133 or totals. Unit tests use invented people (`test/helpers.js`).
- **Open Dental only through the gateway**, with this module's own key, via `vendor/opendental-core/` (`node scripts/sync-core.js <version>`, never edited). Reports: `unscheduled_treatment`, `no_future_appointment`, `insurance_remaining`, `xray_history`, `recall_overdue` (its phone/email columns are dropped in `lib/data.js`), and `finder_patients` (opendental-core ≥ 0.28.0; still optional, so an older gateway works: without it the age filter is greyed out, the provider filter needs another filter, last visit only covers patients with no future appointment, and Next appt says "Scheduled"/"None"). Plus GET `/providers`, `/carriers`, and `/patients/{n}` for one tapped row's phones. Need another? `Report request: <name>` issue in opendental-claude; only the Connector agent changes it.
- **Demo or real** (CONTRACT §1): `lib/demo.js`; `TDC_DEMO_ONLY=on` on laptops, tests and CI.
- **Settings from the Dashboard** (CONTRACT §8, §10): `lib/settings.js` (module.env), `scripts/runner.js` (update.json / version.json). Never log either value.
- **Keep Open Dental data off disk.** 60-second in-memory cache; phones never cached. `data/searches.json` holds only names, who saved them and filter queries (`lib/searches.js`); `data/lists.json` only list names, who made them, the filter query, PatNums, call statuses and when/by whom a call note was added (CommlogNum, never the text) (`lib/lists.js`). Lists are rebuilt from the search on the server, never from PatNums the browser sends.
- **Logs:** path only, no query strings, no names, no PatNums (the phone lookup logs only the user).
- **Caps:** reports run at limit 5000; at most 1,000 patients are checked in detail and 500 shown, exported or saved (`lib/finder.js`).
- **Look:** DESIGN.md and `/shared/tdc.css` classes only; `public/finder.css` is layout only (tokens, no colours of its own); no inline scripts (`public/finder.js`). Check 1400, 768 and 390 px and dark mode.
- Unscheduled treatment is never a red tile (plan item 5). Nothing practice-specific in code (plan item 6).
- Hygiene codes are left out by the gateway. Don't hard-code them here.
- License: all rights reserved (LICENSE, README section; package.json `UNLICENSED`). Suite logo at the top of the README.
- README and PR descriptions in plain language, Windows first, with "How to test".
- Update only the Treatment Finder row in TDC-Office-Plan/STATUS.md, by PR there.
- Before a PR: `npm test`, and `node scripts/check-module.js http://127.0.0.1:3102 --env <this repo>\.env` from the Dashboard repo against a running copy on the demo. CI runs both, plus `scripts/demo-check.js`.
