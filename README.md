# Foxcrete Supply — Purchase Order Request

Shopping-cart ordering for crews. **No payment is collected.** Submitting creates a PO Request (`PO-YYYYMMDD-NNN`).

The same `public/` app runs two ways:

| Mode | Where | Catalog | Saved POs |
| --- | --- | --- | --- |
| **This device only** | GitHub Pages (`https://foxcrete.github.io/foxcrete-supply-po/`) | `./catalog.json` | This browser's `localStorage` (photos, signature, line items, totals, status, archive flag) |
| **Shared server** | Node/Express (`npm start`, Render, Railway) | `GET /api/catalog` | `data/pos.json` on the server, shared by the crew |

PO History shows which mode is active.

## GitHub Pages (phone testing)

Assets use relative URLs (`./styles.css`, `./app.js`, `./catalog.json`, …) so the site works under `/foxcrete-supply-po/`.

1. Merge this project to `main`.
2. On GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The workflow [`.github/workflows/pages.yml`](.github/workflows/pages.yml) publishes the `public/` folder. The site is [https://foxcrete.github.io/foxcrete-supply-po/](https://foxcrete.github.io/foxcrete-supply-po/).

On Pages there is no shared API. The app tries `/api/catalog`, and when that is missing or not JSON it loads `./catalog.json` and keeps PO Requests on the device. **Export CSV** downloads a file built in the browser. Requests are not visible on another phone or to the office.

Every submit, on Pages and on the Express server, also emails `billing@foxcretesupply.com` from `office@foxcreteconstruction.com` through the Google Apps Script web app in `public/sheets-config.json`. Reply-To is office@. The display name stays Foxcrete Supply PO. The browser posts `text/plain` JSON (`action: "send_email"`) to that same `/exec` URL, with a 90 second timeout. The script builds the message itself: subject `Foxcrete Supply PO Request <PO#> — <job> ($total)`, a plain-text body, and an HTML table with the PO number, Central Time stamp, employee, job, address, reference, notes, line items, total, and a note that no payment was collected. Material photos and the signature are attached when they fit. The phone keeps those files under about 3.5 MB and downscales or compresses them first. The script does not save photo or signature bytes to Drive, the sheet, or Script Properties.

The receipt says when billing was emailed. If the script responds that the attachments are too large, the app sends that PO once more without the files. If the request times out, the app does **not** send again. The receipt says the PO is saved and the email may still be sending, and **Retry Email** and **Open in Mail App** stay available. Any other error leaves the PO saved and offers those same actions.

Phone cameras need **HTTPS** (GitHub Pages provides it) or `localhost`. Manual SKU / barcode entry works anywhere.

## Shared server (office)

```bash
npm install
npm start            # http://localhost:3456   (PORT=xxxx to change)
PO_WEBHOOK_URL=https://hooks.example.com/po npm start   # optional: POST each new PO as JSON
```

`npm start` listens on `0.0.0.0` and `PORT` (default `3456`), which is what Render and Railway set.

### Render

[`render.yaml`](render.yaml) is a Blueprint for the shared-backend app. In the Render dashboard: **New → Blueprint**, point it at this repo, and deploy. Set `PO_WEBHOOK_URL` only if you want a webhook. Render's disk is ephemeral unless you add one, so `data/pos.json` and uploaded photos reset on a new deploy. The catalog itself ships in the repo.

## Layout

- `src/server.js` — Express server + API. Creates `data/pos.json` as `[]` if it is missing.
- `public/` — PWA (`index.html`, `app.js`, `styles.css`, `manifest.json`, `sw.js`, `catalog.json`, `icons/`, `vendor/`)
- `data/catalog.json` — 1,756 active Square items (source for the API)
- `public/catalog.json` — same file, for static hosting
- `data/pos.json` — submitted PO Requests (gitignored; created at runtime)
- `data/uploads/` — photos and signatures on the server (gitignored)
- `scripts/build_catalog.py` — Square CSV → both catalog files
- `scripts/screenshots.js` — Express UI check + 390×844 screenshots (`npm run screenshots`)

Rebuild the catalog from a Square CSV (writes `data/catalog.json` and copies it to `public/catalog.json`):

```bash
npm run build:catalog -- path/to/catalog_clean_active.csv
```

Or refresh it from the live Square account:

```bash
SQUARE_ACCESS_TOKEN=... npm run sync:square
# optional: SQUARE_LOCATION_ID=...  (otherwise the location named "Foxcrete Supply" is used)
```

`npm run sync:square` writes the same `catalog.json` shape the app already reads, plus `public/catalog-meta.json` (`syncedAt`, `itemCount`, `inStockCount`, `locationName`). The storefront shows that time as “Stock synced … CT” when the file is present.

GitHub Actions workflow [`.github/workflows/sync-square.yml`](.github/workflows/sync-square.yml) runs every 30 minutes from 7:30 AM through 5:00 PM Central Standard Time (13:30–23:00 UTC; during daylight time that is 8:30 AM through 6:00 PM Central) and from the **Run workflow** button. Add `SQUARE_ACCESS_TOKEN` (and optionally `SQUARE_LOCATION_ID`) under **Settings → Secrets and variables → Actions**. If the token secret is missing, the run stops with a notice instead of failing. When the catalog changes, the workflow commits it to `main` and deploys `public/` to GitHub Pages in the same run, because a commit made with the default GitHub token does not start the push-triggered Pages workflow.

## Google Sheet backup

`scripts/google-apps-script.gs` is ready to paste into **Foxcrete Admin Sheet Master** (`1JNgf_swcv5gWQY5OQpfcSdqAbn7NukDdIC8bg9sSxK8`), tab **PURCHASE ORDER**.

1. Open the spreadsheet → **Extensions → Apps Script**. Replace `Code.gs` with [`scripts/google-apps-script.gs`](scripts/google-apps-script.gs). In **Project Settings**, check **Show "appsscript.json" manifest file in editor**, and replace that manifest with [`scripts/appsscript.json`](scripts/appsscript.json). Save both.
2. Select the function **authorizeEmail** and run it. Click **Allow**. `GmailApp.getAliases` needs `https://mail.google.com/`. The `gmail.send` scope alone returns “Specified permissions are not sufficient.” Do not add a Drive scope.
3. **Deploy → New deployment → Web app**. Execute as **Me** (`USER_DEPLOYING`). Who has access: **Anyone** (`ANYONE_ANONYMOUS`). The manifest already sets those two.
4. Copy the `/exec` URL into `public/sheets-config.json` as `webAppUrl`.
5. After later edits, paste `Code.gs` and `appsscript.json` again, run **authorizeEmail** if Google asks, then **Deploy → Manage deployments → pencil → Version: New version → Deploy**. That keeps the same `/exec` URL. One new version covers the billing email and Archive. The shared catalog pins are stored in the script’s properties, not in another sheet tab. Pinning an item sends the list back.
6. `office@foxcreteconstruction.com` must be a **Send mail as** alias on the Gmail account that owns the deployment (Gmail → Settings → Accounts and Import → Send mail as). The script sends each purchase order from that address to `billing@foxcretesupply.com`, sets Reply-To to office@, and keeps the display name **Foxcrete Supply PO**. If the alias is not on the account, the message still sends from the deploying account and the script logs a warning. Photo and signature bytes are attached to the email and then discarded; they are never written to Drive, the sheet, the payload column, or Script Properties.
7. Catalog **Sync Stock** asks that web app to start the Square workflow. In the Apps Script editor, open **Project Settings → Script properties** and add `GITHUB_SYNC_TOKEN`: a fine-grained GitHub token with Actions read and write on this repo. The token stays in Apps Script and is never put in the web app.

Until that URL is set, purchase orders still save on the device or the shared server, and the receipt offers **Open in Mail App**. After it is set, each PO is written to the sheet without the photo files, then the web app emails billing and sets that row’s Email Status to **Emailed** when a photo was attached, or **Emailed without photos** when there were none or they were left off. On GitHub Pages, PO History loads from the sheet (newest first), shows **Sync updated at** with the phone’s local time, and status changes post back so every phone stays in sync. If that refresh fails, the banner says **Sync unsuccessful** and Refresh stays available. Edits to Status, Email Status, Updated At, or Archived made in the sheet itself show up on the next refresh. Statuses are Pending, Staging, Billed, and Paid. A purchase order still marked Reviewed stays in PO History and can be changed to one of those four.

PO History has an **Archive** filter beside All, Pending, Staging, Billed, and Paid. Each purchase order has an Archive button on the list row and again in the detail. Archive asks for confirmation, then posts `{action: "archive", id, archived: true}`. Unarchive posts `archived: false` and does not ask. The status stays whatever it was (Paid stays Paid). The script appends an **Archived** column after the existing columns when that header is missing, so the current column positions do not move, writes the flag in that cell, patches `archived` and `archivedAt` in the payload JSON, and updates Updated At. The row is not deleted. Archived purchase orders are hidden from All and from every status filter. They stay in the shared list and show only under Archive, where search still works. A failed or offline archive is handled like a failed status change: the phone updates immediately, and the banner says **Sync unsuccessful** when the shared copy did not save. After this script change, deploy a **New version** on the existing web app (Deploy → Manage deployments → pencil → Version: New version → Deploy) before Archive will sync. That keeps the same `/exec` URL.

Gmail’s Apps Script limits apply to each send. The deploying account can email about 100 recipients a day on a consumer Gmail account, or about 1,500 a day on Google Workspace (2,000 to addresses in the same domain). Quotas reset 24 hours after the first send. Each message can carry 25 MB of attachments, and the message body must stay under 200 KB on a consumer account or 400 KB on Workspace. The app keeps photo and signature bytes near 3.5 MB so the JSON request stays far under Apps Script’s 50 MB POST limit and under Gmail’s attachment cap. A timeout at 90 seconds does not send a second copy; the script can still finish and mark the row **Emailed**.

## API (Express only)

- `GET /api/catalog` and `GET /catalog.json`
- `GET /api/pos` · `POST /api/pos` · `PATCH /api/pos/:id` `{status: Pending|Staging|Billed|Paid}` or `{archived: true|false}` (archive keeps the current status and sets `archivedAt`)
- `GET /api/pos/export.csv` — one row per line item, for QuickBooks / accounting

## Notes

- Shelf QR labels encode the plain SKU. Product UPC/EAN barcodes match the `GTIN` field (leading zeros ignored).
- Items with no price in Square show as "Price TBD" and are excluded from totals so the office can price them.
- The service worker uses paths relative to `sw.js` and does not intercept camera access (`getUserMedia`) or `/api/` and `/uploads/` requests. It is not registered on `localhost` / `127.0.0.1`, so local testing always loads the current files.
