// PO backup checks. The Apps Script URL is intercepted, including the email action.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const BASE = process.argv[2] || 'http://127.0.0.1:8765/foxcrete-supply-po/';
const SHEET = 'https://script.google.com/macros/s/TEST/exec';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };

const gs = fs.readFileSync(path.join(__dirname, 'google-apps-script.gs'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const headerMatch = gs.match(/var HEADERS = \[([\s\S]*?)\];/);
const headers = headerMatch ? [...headerMatch[1].matchAll(/'([^']+)'/g)].map(match => match[1]) : [];
ok(!!headerMatch, 'HEADERS block exists');
ok(headers[headers.length - 1] === 'Payload JSON', 'payload column stays last in the original headers: ' + headers.join(' | '));
ok(!headers.includes('Archived'), 'Archived is not inserted among the original columns');
ok(headers[2] === 'Status' && headers[11] === 'Email Status' && headers[12] === 'Updated At', 'status, email, and updated columns stay put');
ok(gs.includes("if (action === 'archive') return updateArchive_(body.id, body.archived);"), 'script accepts archive');
ok(gs.includes("setValue('Archived')"), 'missing Archived header is appended');
ok(gs.includes('archivedAt'), 'script stores archivedAt');
ok(gs.includes("action === 'create'") && gs.includes("action === 'status'") && gs.includes("action === 'email_status'"), 'create, status, and email_status stay');
ok(gs.includes("action === 'send_email'") && gs.includes("action === 'set_pins'") && gs.includes("action === 'sync_stock'"), 'send_email, pins, and stock sync stay');
ok(gs.includes("STATUSES = ['Pending', 'Staging', 'Billed', 'Paid']"), 'statuses stay Pending, Staging, Billed, Paid');
ok(gs.includes('FOXCRETE_PINNED_ITEMS') && gs.includes('GITHUB_SYNC_TOKEN'), 'script properties stay');
ok(appJs.includes("action: 'archive'") && appJs.includes("poStatusFilter === 'archive'"), 'client posts archive and filters on it');
ok(appJs.includes('Archive ${id}? It keeps its current status'), 'archive asks for confirmation');
ok(!appJs.includes('Google Sheet') && !html.includes('Google Sheet'), 'UI copy does not say Google Sheet');
ok(html.includes('data-s="archive"') && html.includes('>Archive<'), 'Archive chip sits with the status filters');
ok(sw.includes("const CACHE = 'foxcrete-po-v13'"), 'service worker cache is foxcrete-po-v13');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  const posts = [];
  let sheetMode = 'ok';
  let missNextArchive = false;
  const orders = [];

  await page.route('**/sheets-config.json', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ webAppUrl: SHEET }),
  }));
  let formsubmitHits = 0;
  await page.route('https://formsubmit.co/**', route => {
    formsubmitHits += 1;
    return route.abort();
  });
  await page.route(SHEET + '**', async route => {
    const req = route.request();
    if (req.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, orders }) });
      return;
    }
    const raw = req.postData() || '';
    const body = JSON.parse(raw);
    posts.push({ type: req.headers()['content-type'] || '', body, raw });
    if (body.action === 'send_email') {
      const order = body.order || {};
      const photos = Array.isArray(order.photos) ? order.photos.length : 0;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          emailStatus: photos ? 'Emailed' : 'Emailed without photos',
          photosAttached: photos,
          attached: photos + (order.signature ? 1 : 0),
          rowUpdated: sheetMode !== 'fail',
        }),
      });
      return;
    }
    if (sheetMode === 'fail') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'sheet down' }) });
      return;
    }
    if (body.action === 'create') {
      const existing = orders.findIndex(order => order.id === body.order.id);
      const stored = { ...body.order, photos: [], signature: null };
      if (existing >= 0) orders[existing] = stored; else orders.unshift(stored);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: body.order.id }) });
      return;
    }
    if (body.action === 'status') {
      const order = orders.find(item => item.id === body.id);
      if (!order) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Not found' }) });
        return;
      }
      order.status = body.status;
      order.updatedAt = new Date().toISOString();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: body.id, status: body.status }) });
      return;
    }
    if (body.action === 'archive') {
      if (missNextArchive) {
        missNextArchive = false;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Not found' }) });
        return;
      }
      const order = orders.find(item => item.id === body.id);
      if (!order) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Not found' }) });
        return;
      }
      order.archived = body.archived === true;
      order.archivedAt = order.archived ? new Date().toISOString() : '';
      order.updatedAt = new Date().toISOString();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: body.id, archived: order.archived, archivedAt: order.archivedAt }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#addCustom');

  const compact = await page.evaluate(() => window.FX.compactSheetOrder({
    id: 'PO-20990101-001',
    createdAt: new Date().toISOString(),
    status: 'Pending',
    employeeName: 'Size',
    jobName: 'Big note',
    notes: 'N'.repeat(60000),
    items: [{ name: 'Mix', sku: 'A', qty: 1, price: 1, lineTotal: 1 }],
    itemCount: 1,
    total: 1,
    photos: ['data:image/jpeg;base64,' + 'A'.repeat(8000)],
    signature: 'data:image/png;base64,' + 'B'.repeat(4000),
  }, 'Emailed'));
  const compactJson = JSON.stringify(compact);
  ok(compactJson.length < 50000, 'payload stays under the Sheets cell limit (' + compactJson.length + ')');
  ok(!compactJson.includes('data:image') && !compact.photos && !compact.signature, 'payload has no photo or signature bytes');
  ok(compact.photoCount === 1 && compact.hasSignature === true, 'payload keeps photo count and signature flag');
  const flagged = await page.evaluate(() => window.FX.compactSheetOrder({
    id: 'PO-A', createdAt: new Date().toISOString(), status: 'Paid', employeeName: 'A', jobName: 'B',
    notes: '', items: [], itemCount: 0, total: 0, photos: [], signature: null, archived: true, archivedAt: '2026-12-04T12:00:00.000Z',
  }, ''));
  ok(flagged.archived === true && flagged.archivedAt === '2026-12-04T12:00:00.000Z' && flagged.status === 'Paid', 'compact payload keeps the archive flag, timestamp, and status');
  const bulky = await page.evaluate(() => {
    const items = Array.from({ length: 200 }, (_, i) => ({ name: 'Item ' + i + ' ' + 'x'.repeat(280), sku: 'SKU' + i, qty: 2, price: 3, lineTotal: 6 }));
    const order = window.FX.compactSheetOrder({ id: 'PO-1', createdAt: new Date().toISOString(), status: 'Pending', employeeName: 'A', jobName: 'B', notes: 'n'.repeat(5000), items, itemCount: 400, total: 1, photos: [], signature: null }, '');
    return { length: JSON.stringify(order).length, items: order.items.length, truncated: !!order.truncated };
  });
  ok(bulky.length <= 45000 && bulky.items < 200 && bulky.truncated, 'long orders are trimmed before they reach Sheets (' + bulky.length + ' chars, ' + bulky.items + ' items)');

  sheetMode = 'fail';
  await page.click('#addCustom');
  await page.fill('#customForm [name=name]', 'Sheet Boards');
  await page.fill('#customForm [name=qty]', '2');
  await page.fill('#customForm [name=price]', '4.5');
  await page.click('#customForm button');
  await page.click('#openCart');
  await page.fill('[name=employeeName]', 'Sheet Test');
  await page.fill('[name=jobName]', 'Shared Patio');
  await page.fill('[name=notes]', 'Sheet backup check');
  await page.setInputFiles('#photoInput', path.join(__dirname, '..', 'public', 'icons', 'icon-192.png'));
  await page.waitForTimeout(300);
  await page.locator('#sigPad').scrollIntoViewIfNeeded();
  const box = await (await page.$('#sigPad')).boundingBox();
  await page.mouse.move(box.x + 16, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 60);
  await page.mouse.up();
  await page.click('#submitPO');
  await page.waitForSelector('#sheetStatus');
  ok((await page.locator('#sheetStatus').innerText()).includes('Sync unsuccessful'), 'failed sync says Sync unsuccessful: ' + (await page.locator('#sheetStatus').innerText()));
  ok((await page.textContent('#retrySheet')) === 'Retry Sync', 'retry button is Retry Sync');
  ok((await page.textContent('#emailStatus')).includes('Emailed to billing@foxcretesupply.com'), 'billing email still sends');
  ok(formsubmitHits === 0, 'FormSubmit is not called');
  const mailed = posts.find(call => call.body.action === 'send_email');
  ok(!!mailed && /text\/plain/i.test(mailed.type), 'email posts text/plain JSON to the web app');
  ok(!!mailed && Array.isArray(mailed.body.order.photos) && String(mailed.body.order.photos[0] || '').startsWith('data:image/'), 'email payload carries the photo data URL');

  sheetMode = 'ok';
  const beforeRetry = posts.length;
  await page.click('#retrySheet');
  await page.waitForFunction(() => /^Sync updated at \d{1,2}:\d{2} [AP]M$/.test(((document.querySelector('#sheetStatus') || {}).textContent || '').trim()));
  const created = posts.slice(beforeRetry).find(call => call.body.action === 'create');
  ok(!!created, 'retry posts a create action');
  ok(/text\/plain/i.test(created.type), 'create uses text/plain (' + created.type + ')');
  ok(created.body.order.jobName === 'Shared Patio' && created.body.order.photoCount >= 1 && created.body.order.hasSignature === true, 'create row has job, photo count, and signature flag');
  ok(!created.raw.includes('data:image'), 'create body has no image data URLs');
  const poId = created.body.order.id;
  await page.click('#receiptModal .btn.big');

  await page.click('.bottom-nav [data-tab=office]');
  await page.waitForSelector('.po');
  ok(/^Sync updated at \d{1,2}:\d{2} [AP]M$/.test((await page.textContent('#sheetBadge')).trim()), 'history shows Sync updated at local time: ' + (await page.textContent('#sheetBadge')).trim());
  ok(!(await page.textContent('#tab-office')).includes('Google Sheet'), 'history does not mention Google Sheet');
  ok(await page.isVisible('#sheetRefresh'), 'Refresh is available');
  await page.click('.po-id');
  await page.click('.po.open [data-status=Staging]');
  await page.waitForTimeout(400);
  const statusCall = posts.find(call => call.body.action === 'status' && call.body.id === poId);
  ok(statusCall && statusCall.body.status === 'Staging', 'status change posts to the sheet');
  ok((await page.textContent('.po .st')).includes('Staging'), 'status updates on screen immediately');
  ok(/text\/plain/i.test(statusCall.type), 'status post uses text/plain');

  await page.click('#sheetRefresh');
  await page.waitForSelector('.po');
  ok((await page.textContent('#poList')).includes('Staging'), 'refresh keeps the sheet status');
  await page.click('.po-id');
  await page.click('.po.open [data-status=Paid]');
  await page.waitForTimeout(400);
  const paidCall = posts.find(call => call.body.action === 'status' && call.body.id === poId && call.body.status === 'Paid');
  ok(!!paidCall, 'paid status posts to the sheet');
  ok((await page.textContent('.po .st')).includes('Paid'), 'status updates to Paid');

  orders.push({
    id: 'PO-KEEP-002',
    createdAt: '2026-01-02T15:00:00.000Z',
    status: 'Billed',
    employeeName: 'Keep',
    jobName: 'Stay Visible',
    notes: '',
    items: [],
    itemCount: 1,
    total: 12,
    archived: false,
    archivedAt: '',
  });
  await page.click('#sheetRefresh');
  await page.waitForSelector('[data-po="PO-KEEP-002"]');
  const filters = await page.$$eval('#statusFilter [data-s]', els => els.map(el => el.dataset.s).join(','));
  ok(filters === ',Pending,Staging,Billed,Paid,archive', 'Archive sits beside the status filters: ' + filters);
  await page.click(`[data-po="${poId}"] .po-id`);
  const archiveLabels = await page.$$eval(`[data-po="${poId}"] .po-archive`, els => els.map(el => `${el.dataset.archiveSlot}:${el.textContent.trim()}`));
  ok(archiveLabels.join(',') === 'list:Archive,detail:Archive', 'list and detail both offer Archive: ' + archiveLabels.join(','));

  const beforeCancel = posts.length;
  let cancelMessage = '';
  page.once('dialog', async (dialog) => {
    cancelMessage = dialog.message();
    await dialog.dismiss();
  });
  await page.click(`[data-po="${poId}"] .po-head .po-archive`);
  await page.waitForTimeout(200);
  ok(cancelMessage.includes(poId) && cancelMessage.includes('status'), 'confirm names the PO and says the status stays: ' + cancelMessage);
  ok(!posts.slice(beforeCancel).some(call => call.body.action === 'archive'), 'canceling does not post');
  ok((await page.textContent('#poList')).includes(poId), 'cancel keeps the PO in All');

  const beforeArchive = posts.length;
  page.once('dialog', dialog => dialog.accept());
  await page.click(`[data-po="${poId}"] .po-body .po-archive`);
  await page.waitForTimeout(400);
  const archiveCall = posts.slice(beforeArchive).find(call => call.body.action === 'archive');
  ok(!!archiveCall && archiveCall.body.id === poId && archiveCall.body.archived === true, 'archive posts id and archived true');
  ok(/text\/plain/i.test(archiveCall.type), 'archive post uses text/plain');
  ok(!(await page.textContent('#poList')).includes(poId), 'All hides the archived PO');
  ok((await page.textContent('#poList')).includes('PO-KEEP-002'), 'All still shows purchase orders that are not archived');
  await page.click('#statusFilter [data-s=Paid]');
  ok(!(await page.textContent('#poList')).includes(poId), 'Paid hides the archived PO');
  await page.click('#statusFilter [data-s=archive]');
  ok((await page.textContent('#poList')).includes(poId), 'Archive shows the archived PO');
  ok((await page.textContent(`[data-po="${poId}"] .st`)).includes('Paid'), 'archived PO keeps Paid');
  ok((await page.textContent(`[data-po="${poId}"] .po-archive`)).includes('Unarchive'), 'archived PO offers Unarchive');
  await page.fill('#poSearch', 'Shared Patio');
  await page.waitForTimeout(200);
  ok((await page.textContent('#poList')).includes(poId), 'Archive search still finds the job');
  await page.fill('#poSearch', '');
  await page.waitForTimeout(200);
  const stored = orders.find(order => order.id === poId);
  ok(stored && stored.archived === true && stored.status === 'Paid', 'shared row keeps Paid and the archive flag');

  await page.click('#sheetRefresh');
  await page.waitForSelector(`[data-po="${poId}"]`);
  ok((await page.textContent('#statusFilter .chip.active')).trim() === 'Archive', 'refresh stays on Archive');
  ok((await page.textContent(`[data-po="${poId}"] .st`)).includes('Paid'), 'refresh keeps the archived PO under Archive');

  const beforeUnarchive = posts.length;
  await page.click(`[data-po="${poId}"] .po-archive`);
  await page.waitForTimeout(400);
  const unarchiveCall = posts.slice(beforeUnarchive).find(call => call.body.action === 'archive');
  ok(!!unarchiveCall && unarchiveCall.body.archived === false, 'unarchive posts archived false');
  ok(!(await page.textContent('#poList')).includes(poId), 'unarchive leaves the Archive filter');
  await page.click('#statusFilter [data-s=""]');
  ok((await page.textContent('#poList')).includes(poId), 'All shows the PO again');
  ok((await page.textContent(`[data-po="${poId}"] .st`)).includes('Paid'), 'unarchive keeps Paid');

  sheetMode = 'fail';
  await page.click(`[data-po="${poId}"] .po-id`);
  page.once('dialog', dialog => dialog.accept());
  await page.click(`[data-po="${poId}"] .po-head .po-archive`);
  await page.waitForTimeout(400);
  ok((await page.textContent('#sheetBadge')).includes('Sync unsuccessful'), 'failed archive says Sync unsuccessful');
  await page.click('#statusFilter [data-s=archive]');
  ok((await page.textContent('#poList')).includes(poId), 'failed archive still moves it on this phone');
  ok((await page.textContent(`[data-po="${poId}"] .st`)).includes('Paid'), 'failed archive keeps Paid');
  sheetMode = 'ok';
  await page.click('#sheetRefresh');
  await page.waitForFunction(() => /^Sync updated at /.test(((document.querySelector('#sheetBadge') || {}).textContent || '')));
  await page.click('#statusFilter [data-s=""]');
  ok((await page.textContent('#poList')).includes(poId), 'refresh after a failed archive shows the shared copy');

  missNextArchive = true;
  await page.click(`[data-po="${poId}"] .po-id`);
  const beforeMiss = posts.length;
  page.once('dialog', dialog => dialog.accept());
  await page.click(`[data-po="${poId}"] .po-body .po-archive`);
  await page.waitForTimeout(500);
  const missed = posts.slice(beforeMiss);
  ok(missed.some(call => call.body.action === 'archive' && call.body.archived === true), 'missing row still tries archive');
  const fallback = missed.find(call => call.body.action === 'create');
  ok(!!fallback && fallback.body.order.archived === true && fallback.body.order.status === 'Paid', 'not-found archive saves the full PO with the flag and status');
  await page.click('#statusFilter [data-s=archive]');
  ok((await page.textContent('#poList')).includes(poId) && (await page.textContent(`[data-po="${poId}"] .st`)).includes('Paid'), 'fallback archive is visible under Archive as Paid');
  ok(!(await page.textContent('#tab-office')).includes('Google Sheet'), 'archive UI does not mention Google Sheet');

  if (process.exitCode) process.exit(process.exitCode);
  console.log('sheet backup checks passed without contacting Google or billing@');
  await browser.close();
})().catch((err) => { console.error(err); process.exit(1); });
