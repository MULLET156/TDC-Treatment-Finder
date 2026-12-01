# Treatment Finder on the office server

**Install it with the suite: [INSTALL.md](https://github.com/MULLET156/TDC-Office-Installer/blob/main/INSTALL.md)** (the one-file install `tdc-office.yaml`). Then switch it on in **Dashboard → Settings → Modules**. Nothing else to set: the Dashboard and the gateway write its keys.

What it needs, for whoever looks after the install:

| | |
|---|---|
| Image | `ghcr.io/mullet156/tdc-treatment-finder` (`:latest` or a version) |
| Listens on | `127.0.0.1:3102` only. Staff reach it through the Dashboard. **Never point a tunnel or port forward at 3102.** |
| User | `568:568` |
| `/config` | `${TDC_DATA}/finder`: its saved lists (`data/lists.json`: PatNums and call statuses only) and downloaded updates |
| `/config/shared` | `${TDC_DATA}/module-settings/finder`: `module.env` from the Dashboard and gateway; `update.json` / `version.json` |
| Gateway key | the `finder` preset (read only) |

To run it alone while testing, `truenas/compose.yaml` uses the same folders, so the one-file install takes over later without moving anything.

Back up `${TDC_DATA}/finder` with the rest of the data folder ([BACKUP.md](https://github.com/MULLET156/TDC-Office-Installer/blob/main/BACKUP.md)). It holds no Open Dental data.
