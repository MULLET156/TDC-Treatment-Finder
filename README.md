# Treatment Finder

Part of the TDC Office suite (Dental Office Suite). The Treatment Finder helps the front desk find patients with work to schedule, then keep track of the calls.

- **Find patients** with any mix of filters (every filter that's on must match):
  - planned treatment that isn't scheduled (by category, procedure codes, or a minimum $)
  - no future appointment (optionally including patients never seen), last visit before or after a date
  - insurance carrier, benefits left at least $
  - x-rays due (bitewings, full mouth or panoramic: due by the office's interval and covered by the plan today)
  - recall overdue
  - provider, age range
- **Results table** you can sort: patient, planned $, benefits left, last visit, next appointment. Tap a row (or its **Phone** button) to see that patient's phone number. Numbers are never shown in the list itself.
- **Save as list**, then mark each patient **Called**, **Scheduled** or **Declined**. Everyone sees the same lists.
- **Export CSV** of a search or a list (owner, admin and front desk only). The CSV has no phone numbers.
- Dashboard tile **Unscheduled treatment**: the $ total and how many patients.

It only **reads** Open Dental, through the office's Open Dental gateway. It never changes a chart.

Who can open it: owner, admin, doctor, hygienist, front desk (not assistants).

## Installing it in the office

Use the suite's one-file install: **[INSTALL.md](https://github.com/MULLET156/TDC-Office-Installer/blob/main/INSTALL.md)**. Then in the Dashboard go to **Settings → Modules** and switch **Treatment Finder** on. The keys are set for you. Details for whoever looks after the server: [docs/truenas.md](docs/truenas.md).

## Trying it on a Windows PC (demo data, no real patients)

You need **Node.js 20 or newer** (nodejs.org, the "LTS" button) and **Git for Windows**.

1. **Start the demo Open Dental and the gateway.** In a Command Prompt:
   ```
   git clone https://github.com/MULLET156/opendental-claude
   cd opendental-claude
   npm run demo
   ```
   Leave that window open. It prints test keys; the one for this module starts with `odg_test_finder`.
2. **Get the Treatment Finder.** In a second Command Prompt:
   ```
   git clone https://github.com/MULLET156/TDC-Treatment-Finder
   cd TDC-Treatment-Finder
   copy .env.example .env
   notepad .env
   ```
3. In Notepad fill in:
   - `GATEWAY_KEY=` the `finder` test key from step 1.
   - `MODULE_SECRET=` 64 random characters. Easiest: in the Dashboard, **Settings → Modules → Add a module**, id `finder`, address `http://127.0.0.1:3102`, and copy the secret it shows. (Without a Dashboard, run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` and paste the result.)
   - Leave `TDC_DEMO_ONLY=on`. With it, this copy refuses to show anything if it's ever pointed at a real Open Dental.
   Save and close.
4. Double-click **start.cmd** (or run `npm start`). It says `listening on http://127.0.0.1:3102/`.
5. Open the Dashboard and click **Treatment Finder** in the Apps menu. (The Treatment Finder only answers pages the Dashboard has signed, so opening 127.0.0.1:3102 directly just says "Unauthorized". That's correct.)

## How to test

With the demo running (steps above), logged in to the Dashboard as an owner:

1. Open **Treatment Finder**. Four quick picks show at the top with counts: Unscheduled treatment, No future appointment, Recall overdue, Benefits left.
2. Tap **Unscheduled treatment**. You see a table of invented patients, biggest planned $ first, and the banner shows the patient count and $ total.
3. Tap the **Planned** or **Patient** column heading. The table sorts; tap again to reverse.
4. Tap a patient's row. Their (invented) phone number appears in place of the **Phone** button. On a phone or tablet, tap it to call.
5. In **Filters**, tick **No future appointment** too and tap **Find patients**. The list gets shorter: only people with planned treatment **and** nothing booked.
6. Pick **X-rays due → Bitewings or full mouth** and Find. Each patient left has a "BWX due" or "FMX due" chip.
7. Tap **Save as list**. You land on the list. Mark one patient **Called** and another **Scheduled**: the stripe on the left changes colour and a message says "saved". Tap the **Called** tile at the top to see just those.
8. Tap **Export CSV**. A spreadsheet downloads with names, amounts and statuses, and no phone numbers.
9. Go to **Saved lists**: your list shows "2/… done". Open it and tap **Delete list**.
10. Log in as a staff member with only the **assistant** role: the Treatment Finder says "Not allowed". As **doctor**, there's no Export CSV button.
11. Open the Dashboard home: the **Unscheduled treatment** tile shows the $ total and patient count.

On real data in the office, check only totals (for example, that the Unscheduled treatment total looks like Open Dental's own report), or look up the test patient **Ryan A. Millet (PatNum 8133)**.

## Waiting for

- **`finder_patients`** report from the Connector ([opendental-claude#51](https://github.com/MULLET156/opendental-claude/issues/51)): age, primary provider, last and next visit for any patient. Until it's released:
  - the **age** boxes are greyed out;
  - **provider** works together with "Has planned treatment" (who planned it) or "No future appointment" (primary provider), not on its own;
  - **last visit** finds only patients with no future appointment;
  - **Next appt** says "Scheduled" or "None" instead of a date.

  Nothing needs changing here when it arrives: the module notices the report and uses it.

## Settings

Everything is set in the Dashboard. On a test PC, `.env` holds (see `.env.example`): `PORT` (3102), `MODULE_SECRET`, `GATEWAY_URL`, `GATEWAY_KEY`, `TDC_DEMO_ONLY`, and when x-rays count as due: `XRAY_BWX_MONTHS` (12), `XRAY_FMX_MONTHS` (60), `XRAY_PANO_MONTHS` (60). The office time zone comes from the Dashboard (Settings → Office). Hygiene codes are set once in the gateway and never counted in planned treatment.

## What it keeps

- Open Dental answers stay in memory for up to a minute, never on disk. Phone numbers aren't kept at all.
- `data/lists.json` (on the server: `/config/data`): each saved list's name, who made it and when, the filters, and per patient only the patient number and call status. No names, phones or treatment.
- Logs: one line per request (time, user, page, result). No patient names, numbers or phone numbers.

## For developers

- `npm test` runs the tests (invented data, no network). CI also runs the module against the shared demo Open Dental and the Dashboard's contract checker (`.github/workflows/test.yml`).
- Before a pull request, with the demo running: `node <Dashboard repo>\scripts\check-module.js http://127.0.0.1:3102 --env .env`.
- Layout: `server.js` starts it; `lib/app.js` pages and routes; `lib/finder.js` filters; `lib/data.js` gateway reads; `lib/lists.js` saved lists; `lib/render.js` HTML and CSV; `public/` page script and layout CSS; `scripts/runner.js` the self-updater in the Docker image.
- Agents: read [CLAUDE.md](CLAUDE.md).

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).
