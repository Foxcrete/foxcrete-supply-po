# Foxcrete Supply — Purchase Order Request

Shopping-cart ordering for crews. **No payment is collected.** Submitting creates a PO Request (`PO-YYYYMMDD-NNN`).

The same `public/` app runs two ways:

| Mode | Where | Catalog | Saved POs |
| --- | --- | --- | --- |
| **This device only** | GitHub Pages (`https://foxcrete.github.io/foxcrete-supply-po/`) | `./catalog.json` | This browser's `localStorage` (photos, signature, line items, totals, status) |
| **Shared server** | Node/Express (`npm start`, Render, Railway) | `GET /api/catalog` | `data/pos.json` on the server, shared by the crew |

PO History shows which mode is active.

## GitHub Pages (phone testing)

Assets use relative URLs (`./styles.css`, `./app.js`, `./catalog.json`, …) so the site works under `/foxcrete-supply-po/`.

1. Merge this project to `main`.
2. On GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The workflow [`.github/workflows/pages.yml`](.github/workflows/pages.yml) publishes the `public/` folder. The site is [https://foxcrete.github.io/foxcrete-supply-po/](https://foxcrete.github.io/foxcrete-supply-po/).

On Pages there is no shared API. The app tries `/api/catalog`, and when that is missing or not JSON it loads `./catalog.json` and keeps PO Requests on the device. **Export CSV** downloads a file built in the browser. Requests are not visible on another phone or to the office.

Every submit, on Pages and on the Express server, also emails `billing@foxcretesupply.com` through [FormSubmit](https://formsubmit.co/ajax/billing@foxcretesupply.com) (no API key). The message is a table with the PO number, Central Time stamp, crew and job fields, line items, and total, plus the material photos and signature when they fit. If the attachment request fails, the app sends the same PO as text so the email is not dropped. The receipt says when billing was emailed. If the network fails, or FormSubmit still needs its one-time activation click in that inbox, the receipt shows **Retry Email** and **Open in Mail App**. The PO is still saved locally or on the server either way.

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

1. Open the spreadsheet → **Extensions → Apps Script**, replace the sample code with that file, and save.
2. **Deploy → New deployment → Web app**. Execute as **Me**. Who has access: **Anyone**.
3. Copy the `/exec` URL into `public/sheets-config.json` as `webAppUrl`.
4. After later edits to `scripts/google-apps-script.gs`, open **Deploy → Manage deployments → pencil → Version: New version → Deploy**. That keeps the same `/exec` URL. The shared catalog pins are stored in the script’s properties, not in another sheet tab. Pinning an item sends the list back.
5. Catalog **Sync Stock** asks that web app to start the Square workflow. In the Apps Script editor, open **Project Settings → Script properties** and add `GITHUB_SYNC_TOKEN`: a fine-grained GitHub token with Actions read and write on this repo. The token stays in Apps Script and is never put in the web app.

Until that URL is set, the app keeps working as it does now. After it is set, each PO is still emailed to billing with its photos, and a copy without the photo files is written to the sheet. On GitHub Pages, PO History loads from the sheet (newest first), shows **Sync updated at** with the phone’s local time, and status changes post back so every phone stays in sync. If that refresh fails, the banner says **Sync unsuccessful** and Refresh stays available. Edits to Status, Email Status, or Updated At made in the sheet itself show up on the next refresh. Statuses are Pending, Staging, Billed, and Paid. A purchase order still marked Reviewed stays in PO History and can be changed to one of those four.

## API (Express only)

- `GET /api/catalog` and `GET /catalog.json`
- `GET /api/pos` · `POST /api/pos` · `PATCH /api/pos/:id` `{status: Pending|Staging|Billed|Paid}`
- `GET /api/pos/export.csv` — one row per line item, for QuickBooks / accounting

## Notes

- Shelf QR labels encode the plain SKU. Product UPC/EAN barcodes match the `GTIN` field (leading zeros ignored).
- Items with no price in Square show as "Price TBD" and are excluded from totals so the office can price them.
- The service worker uses paths relative to `sw.js` and does not intercept camera access (`getUserMedia`) or `/api/` and `/uploads/` requests. It is not registered on `localhost` / `127.0.0.1`, so local testing always loads the current files.
