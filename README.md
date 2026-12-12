> **Moved (2026-12-12):** this repo is now the folder [`modules/finder/`](https://github.com/MULLET156/dental-office-suite/tree/main/modules/finder) in **[MULLET156/dental-office-suite](https://github.com/MULLET156/dental-office-suite)**, with its full history. This repo is archived (read-only); its issues stay readable here. New work, issues and releases go there.

<p><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MULLET156/TDC-Office-Plan/main/brand/suite/logo-horizontal-dark.svg"><img src="https://raw.githubusercontent.com/MULLET156/TDC-Office-Plan/main/brand/suite/logo-horizontal.svg" alt="Dental Office Suite" height="56"></picture></p>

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
- **Saved searches**: keep a set of filters under a name (for example "Crowns $500+, not booked") and open it again any day. It always finds who matches **today**, so the list stays up to date by itself. They show as buttons above the filters and on the Saved searches page, with how many patients match now.
- **Call lists**: keep today's patients from a search, then mark each one **Called**, **Scheduled** or **Declined**. Everyone sees the same lists.
- **Call notes** on a call list: tap **Call notes** under a patient to see their latest notes from Open Dental, type a note (or tap a quick phrase like "Left voicemail"), tap **Add to Open Dental**, check it, then **Confirm**. It's saved in the patient's commlog as "Treatment Finder call (by <your login>): …", and read back to make sure it's there.
- **Export CSV** of a search or a call list (owner, admin and front desk only). The CSV has no phone numbers.
- Dashboard tile **Unscheduled treatment**: the $ total and how many patients.

It **reads** Open Dental through the office's Open Dental gateway. The one thing it adds is **call notes**: on a call list, a note you confirm goes into the patient's communication log (commlog) in Open Dental as a phone call. It never edits or deletes anything there.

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
7. Clear the filters, type **Age from** 18 **to** 40 and tick **No future appointment**, then Find. Each patient shows an "age" chip in that range, and **Next appt** shows "None". Tick off No future appointment and Find again: patients with a booking show its date.
8. Type a name like "Crowns, not booked" in the box under the filters and tap **Save search**. The banner now shows that name and a **Saved:** button for it appears above the filters. Open **Saved searches**: it's there with its filters in words and how many patients match now. Tap **Open** and you get the same search with today's patients.
9. Back on a search, tap **Save as call list**. You land on the list. Tap **Call notes** under the first patient, tap **Left voicemail**, then **Add to Open Dental** and **Confirm**: "Note added to Open Dental" shows, and the note appears under "Latest in Open Dental". (Needs opendental-claude with the Finder allowed to add commlogs.) Mark one patient **Called** and another **Scheduled**: the stripe on the left changes colour and a message says "saved". Tap the **Called** tile at the top to see just those.
10. Tap **Export CSV**. A spreadsheet downloads with names, amounts and statuses, and no phone numbers.
11. Go to **Call lists**: your list shows "2/… done". Open it and tap **Delete list**.
12. Log in as a staff member with only the **assistant** role: the Treatment Finder says "Not allowed". As **doctor**, there's no Export CSV button.
13. Open the Dashboard home: the **Unscheduled treatment** tile shows the $ total and patient count.

On real data in the office, check only totals (for example, that the Unscheduled treatment total looks like Open Dental's own report), or look up the test patient **Ryan A. Millet (PatNum 8133)**.

## Age, provider and next appointment

These use the `finder_patients` report (opendental-claude 0.28.0 or newer, in the gateway's `finder` key). With an older gateway the module still works: the age boxes are greyed out, provider needs "Has planned treatment" or "No future appointment" with it, last visit finds only patients with no future appointment, and Next appt says "Scheduled" or "None".

## Settings

Everything is set in the Dashboard. On a test PC, `.env` holds (see `.env.example`): `PORT` (3102), `MODULE_SECRET`, `GATEWAY_URL`, `GATEWAY_KEY`, `TDC_DEMO_ONLY`, and when x-rays count as due: `XRAY_BWX_MONTHS` (12), `XRAY_FMX_MONTHS` (60), `XRAY_PANO_MONTHS` (60), and `INSURANCE_LOW` (500): benefits left below it show amber, at or above it green, same as the Daysheet. The office time zone comes from the Dashboard (Settings → Office). Hygiene codes are set once in the gateway and never counted in planned treatment.

## What it keeps

- Open Dental answers stay in memory for up to a minute, never on disk. Phone numbers aren't kept at all.
- `data/searches.json` (on the server: `/config/data`): each saved search's name, who saved it and when, and its filters. No patients at all.
- Call notes are **not** kept here: they're in Open Dental. The list only remembers that a note was added, by whom and when.
- `data/lists.json`: each call list's name, who made it and when, the filters, and per patient only the patient number and call status. No names, phones or treatment.
- Logs: one line per request (time, user, page, result). No patient names, numbers or phone numbers.

## For developers

- `npm test` runs the tests (invented data, no network). CI also runs the module against the shared demo Open Dental and the Dashboard's contract checker (`.github/workflows/test.yml`).
- Before a pull request, with the demo running: `node <Dashboard repo>\scripts\check-module.js http://127.0.0.1:3102 --env .env`.
- Layout: `server.js` starts it; `lib/app.js` pages and routes; `lib/finder.js` filters; `lib/data.js` gateway reads; `lib/searches.js` saved searches; `lib/lists.js` call lists; `lib/render.js` HTML and CSV; `public/` page script and layout CSS; `scripts/runner.js` the self-updater in the Docker image.
- Agents: read [CLAUDE.md](CLAUDE.md).

## License

Copyright © 2026 Ryan A. Millet. **All rights reserved.** The code is public so it can be read, but it may not be copied, changed, sold or used without written permission. See [LICENSE](LICENSE).
