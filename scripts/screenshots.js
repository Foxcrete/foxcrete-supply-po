// End-to-end UI check + mobile screenshots (390x844). Usage: node scripts/screenshots.js [baseUrl]
const { chromium } = require('playwright-core');
const path = require('path');
const BASE = process.argv[2] || 'http://127.0.0.1:3456';
const OUT = path.join(__dirname, '..', 'previews');
const shot = async (page, name) => { await page.evaluate(() => { const t = document.getElementById('toast'); t.className = 'toast'; }); await page.waitForTimeout(250); await page.screenshot({ path: path.join(OUT, name) }); };
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  // Never deliver a real message to billing@ or write a real PO row during this UI check.
  const emailCalls = [];
  let formsubmitHits = 0;
  await page.route('https://formsubmit.co/**', route => { formsubmitHits += 1; return route.abort(); });
  await page.route('https://script.google.com/**', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, orders: [], pinned: [] }) });
      return;
    }
    const raw = req.postData() || '';
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    emailCalls.push({ url: req.url(), method: req.method(), type: req.headers()['content-type'] || '', raw, body });
    if (body.action === 'send_email') {
      const order = body.order || {};
      const photos = Array.isArray(order.photos) ? order.photos.length : 0;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, emailStatus: photos ? 'Emailed' : 'Emailed without photos', photosAttached: photos, attached: photos + (order.signature ? 1 : 0), rowUpdated: true }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.goto(BASE); await page.waitForSelector('.card');
  ok((await page.textContent('#resultCount')).includes('1,756'), 'catalog loaded 1,756 items');
  ok((await page.textContent('#modeNote')).includes('Shared server'), 'shared-server mode note');
  ok(await page.evaluate(() => !!window.Html5Qrcode && typeof qrcode === 'function'), 'scanner + QR libs loaded');
  // search by name
  await page.fill('#search', 'trowel'); await page.waitForTimeout(300);
  const n = await page.textContent('#resultCount'); ok(!n.startsWith('0 '), 'name search "trowel": ' + n);
  // search by SKU
  await page.fill('#search', 'T656008'); await page.waitForTimeout(300);
  ok((await page.textContent('.card .name')).includes('Sledge'), 'SKU search T656008 -> Sledge Hammer');
  // GTIN search
  await page.fill('#search', '048796220301'); await page.waitForTimeout(300);
  ok((await page.textContent('.card .name')).includes('Deck Scrub'), 'GTIN search -> Deck Scrub');
  // in-stock toggle + category
  await page.fill('#search', ''); await page.check('#inStock'); await page.waitForTimeout(300);
  ok((await page.textContent('#resultCount')).startsWith('1,040'), 'in-stock filter: ' + await page.textContent('#resultCount'));
  await page.selectOption('#catFilter', 'Concrete Tools'); await page.waitForTimeout(200);
  console.log('     category+stock:', await page.textContent('#resultCount'));
  await page.selectOption('#catFilter', ''); await page.uncheck('#inStock'); await page.waitForTimeout(200);
  // add to cart via button + qty
  await page.click('.card .add-btn'); await page.click('.card .qty [data-act=inc]');
  ok((await page.inputValue('.card .qty input')) === '2', 'Add to Cart + qty increment');
  // scanner modal: manual SKU + GTIN (UPC-A in EAN-13 form w/ leading zero stripped)
  await page.click('#openScanner2'); await page.waitForTimeout(1200);
  await page.fill('#manualCode', 'T656008'); await page.click('#manualForm button');
  ok((await page.textContent('#scanStatus')).includes('Sledge'), 'scanner manual SKU match: ' + await page.textContent('#scanStatus'));
  await page.fill('#manualCode', '0035965331920'); await page.click('#manualForm button');
  ok((await page.textContent('#scanStatus')).includes('Handle'), 'scanner manual EAN-13 -> GTIN match');
  await page.fill('#manualCode', 'NOPE123'); await page.click('#manualForm button');
  ok((await page.textContent('#scanStatus')).includes('No item'), 'unknown code handled');
  await shot(page, 'scanner.png');
  await page.click('[data-close=scannerModal]');
  // custom item
  await page.click('#addCustom'); await page.fill('#customForm [name=name]', '2x4 Form Boards (yard)'); await page.fill('#customForm [name=qty]', '10'); await page.click('#customForm button');
  // storefront screenshot
  await page.fill('#search', ''); await page.check('#inStock'); await page.waitForTimeout(400);
  await shot(page, 'storefront.png'); await page.uncheck('#inStock');
  const totals = await page.evaluate(() => window.FX.cart());
  const expect = totals.reduce((s, l) => s + (l.price || 0) * l.qty, 0);
  ok((await page.textContent('#cartTotal')) === '$' + expect.toLocaleString('en-US', { minimumFractionDigits: 2 }), `cart total ${await page.textContent('#cartTotal')} (${totals.length} lines)`);
  // checkout
  await page.click('#openCart'); await page.waitForTimeout(300);
  await page.click('#submitPO');
  ok(!(await page.isHidden('#formError')), 'required-field validation shown');
  await page.fill('[name=employeeName]', 'TEST — Demo Employee'); await page.fill('[name=jobName]', 'TEST — Smith Patio'); await page.fill('[name=jobAddress]', 'Job #1042'); await page.fill('[name=poRef]', 'REF-TEST'); await page.fill('[name=notes]', 'Verification test PO');
  // photo upload (use app icon png)
  await page.setInputFiles('#photoInput', path.join(__dirname, '..', 'public', 'icons', 'icon-512.png')); await page.waitForTimeout(500);
  ok(await page.$$eval('#photoPreview img', a => a.length) === 1, 'photo resized + previewed');
  // signature
  const box = await (await page.$('#sigPad')).boundingBox(); await page.locator('#sigPad').scrollIntoViewIfNeeded();
  const b2 = await (await page.$('#sigPad')).boundingBox();
  await page.mouse.move(b2.x + 20, b2.y + 100); await page.mouse.down();
  for (let i = 0; i < 30; i++) await page.mouse.move(b2.x + 20 + i * 9, b2.y + 100 - Math.sin(i / 3) * 40);
  await page.mouse.up();
  await page.evaluate(() => document.querySelector('.drawer-body').scrollTop = 0);
  await shot(page, 'cart_checkout.png');
  await page.click('#submitPO'); await page.waitForSelector('#receiptModal.open');
  const rid = (await page.textContent('#receiptModal .po-id')).trim(); ok(/^PO-\d{8}-\d{3}$/.test(rid), 'receipt shown: ' + rid);
  ok((await page.textContent('#emailStatus')).includes('Emailed to billing@foxcretesupply.com'), 'receipt says the PO was emailed');
  const emails = emailCalls.filter(call => call.body.action === 'send_email');
  ok(formsubmitHits === 0, 'FormSubmit is not used');
  ok(emails.length === 1 && /script\.google\.com/.test(emails[0].url) && emails[0].method === 'POST', 'email posts once to the Apps Script web app');
  ok(/text\/plain/i.test(emails[0].type), 'email uses text/plain JSON');
  const mailed = emails[0].body.order;
  ok(mailed.id === rid && mailed.jobName.includes('Smith Patio') && typeof mailed.total === 'number', 'email payload has the PO number, job, and total');
  ok(Array.isArray(mailed.photos) && mailed.photos[0].startsWith('data:image/') && String(mailed.signature || '').startsWith('data:image/'), 'photo and signature are data URLs on the email');
  ok(['employeeName', 'jobAddress', 'poRef', 'notes', 'items', 'createdAt'].every(key => mailed[key] != null && mailed[key] !== ''), 'PO fields are included for the email');
  const creates = emailCalls.filter(call => call.body.action === 'create');
  ok(creates.length >= 1 && creates.every(call => !call.raw.includes('data:image')), 'the saved row has no photo bytes');
  await shot(page, 'po_receipt.png');
  await page.click('#receiptModal .btn.big');
  ok((await page.isHidden('#cartBar')), 'cart cleared after submit');
  // PO history
  await page.click('.bottom-nav [data-tab=office]'); await page.waitForSelector('.po');
  const filters = await page.$$eval('#statusFilter [data-s]', els => els.map(e => e.dataset.s).join(','));
  ok(filters === ',Pending,Staging,Billed,Paid,archive', 'status filters: ' + filters);
  ok(!(await page.textContent('#statusFilter')).includes('Reviewed'), 'Reviewed is not a filter chip');
  await page.click('.po-id');
  const segs = await page.$$eval('.po.open .seg [data-status]', els => els.map(e => e.dataset.status).join(','));
  ok(segs === 'Pending,Staging,Billed,Paid', 'status selector: ' + segs);
  await page.click('.po.open [data-status=Staging]'); await page.waitForTimeout(200);
  ok((await page.textContent('.po .st')).includes('Staging'), 'status toggle -> Staging');
  await page.click('.po.open [data-status=Billed]'); await page.waitForTimeout(200);
  ok((await page.textContent('.po .st')).includes('Billed'), 'status toggle -> Billed');
  await page.click('.po.open [data-status=Paid]'); await page.waitForTimeout(200);
  ok((await page.textContent('.po .st')).includes('Paid'), 'status toggle -> Paid');
  ok(await page.$eval('.po.open [data-status=Paid]', el => el.classList.contains('on')), 'Paid is the selected status');
  const paidStyle = await page.$eval('.po .st.st-Paid', el => getComputedStyle(el).backgroundColor);
  ok(paidStyle === 'rgb(42, 60, 109)', 'Paid badge uses navy: ' + paidStyle);
  ok(await page.$$eval('.po.open .po-photos img', a => a.length) === 2, 'photo + signature saved & shown');
  await shot(page, 'po_history.png');
  const archiveLabels = await page.$$eval('.po.open .po-archive', els => els.map(el => `${el.dataset.archiveSlot}:${el.textContent.trim()}`));
  ok(archiveLabels.join(',') === 'list:Archive,detail:Archive', 'list and detail both offer Archive: ' + archiveLabels.join(','));
  let cancelMessage = '';
  page.once('dialog', async (dialog) => {
    cancelMessage = dialog.message();
    await dialog.dismiss();
  });
  await page.click('.po.open .po-head .po-archive');
  ok(cancelMessage.includes(rid), 'confirm names the PO: ' + cancelMessage);
  ok((await page.textContent('#poList')).includes(rid), 'cancel keeps the PO in All');
  page.once('dialog', dialog => dialog.accept());
  await page.click('.po.open .po-body .po-archive');
  await page.waitForTimeout(300);
  ok(!(await page.textContent('#poList')).includes(rid), 'All hides the archived PO');
  await page.click('#statusFilter [data-s=Paid]');
  ok(!(await page.textContent('#poList')).includes(rid), 'Paid hides the archived PO');
  await page.click('#statusFilter [data-s=archive]');
  ok((await page.textContent('#poList')).includes(rid), 'Archive shows the archived PO');
  ok((await page.textContent(`[data-po="${rid}"] .st`)).includes('Paid'), 'archived PO keeps Paid');
  ok((await page.locator(`[data-po="${rid}"] .po-archive`).first().textContent()).includes('Unarchive'), 'archived PO offers Unarchive');
  const saved = await page.evaluate(async (id) => {
    const list = await fetch('/api/pos').then(r => r.json());
    return list.find(po => po.id === id);
  }, rid);
  ok(saved && saved.archived === true && saved.status === 'Paid' && !!saved.archivedAt, 'server stores the archive flag, timestamp, and status');
  await page.fill('#poSearch', 'Smith');
  await page.waitForTimeout(200);
  ok((await page.textContent('#poList')).includes(rid), 'Archive search finds the job');
  await page.fill('#poSearch', '');
  await page.waitForTimeout(200);
  await page.click(`[data-po="${rid}"] .po-archive`);
  await page.waitForTimeout(300);
  ok(!(await page.textContent('#poList')).includes(rid), 'unarchive leaves Archive');
  await page.click('#statusFilter [data-s=""]');
  ok((await page.textContent('#poList')).includes(rid), 'All shows the PO again');
  ok((await page.textContent('.po .st')).includes('Paid'), 'unarchive keeps Paid');
  const rejected = await page.evaluate(async () => {
    const res = await fetch('/api/pos/does-not-exist', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'Reviewed' }) });
    return res.status;
  });
  ok(rejected === 400, 'server rejects setting Reviewed: ' + rejected);
  const accepted = await page.evaluate(async () => {
    const res = await fetch('/api/pos/does-not-exist', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'Paid' }) });
    return res.status;
  });
  ok(accepted === 404, 'Paid passes status validation: ' + accepted);
  const badArchive = await page.evaluate(async () => {
    const res = await fetch('/api/pos/does-not-exist', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: 'maybe' }) });
    return res.status;
  });
  ok(badArchive === 400, 'archive flag must be true or false: ' + badArchive);
  const missingArchive = await page.evaluate(async () => {
    const res = await fetch('/api/pos/does-not-exist', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: true }) });
    return res.status;
  });
  ok(missingArchive === 404, 'archive on a missing PO is 404: ' + missingArchive);
  await page.route(/\/api\/pos$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const list = await res.json();
    list.push({
      id: 'PO-LEGACY-REVIEWED',
      createdAt: '2020-01-15T15:04:00.000Z',
      status: 'Reviewed',
      employeeName: 'Legacy Clerk',
      jobName: 'Reviewed Patio',
      notes: 'Saved before Paid replaced Reviewed',
      items: [{ name: 'Legacy board', variation: '', sku: 'LEG-1', qty: 1, price: 4, lineTotal: 4 }],
      itemCount: 1,
      total: 4,
      photos: [],
      signature: null,
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
  });
  await page.route(/\/api\/pos\/PO-LEGACY-REVIEWED$/, async (route) => {
    const body = route.request().postDataJSON() || {};
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'PO-LEGACY-REVIEWED',
        createdAt: '2020-01-15T15:04:00.000Z',
        status: body.status,
        updatedAt: new Date().toISOString(),
        employeeName: 'Legacy Clerk',
        jobName: 'Reviewed Patio',
        items: [{ name: 'Legacy board', qty: 1, price: 4, lineTotal: 4 }],
        itemCount: 1,
        total: 4,
        photos: [],
        signature: null,
      }),
    });
  });
  await page.click('.bottom-nav [data-tab=office]');
  await page.waitForSelector('[data-po="PO-LEGACY-REVIEWED"]');
  const legacyBadge = await page.$eval('[data-po="PO-LEGACY-REVIEWED"] .st', el => el.textContent + ' ' + el.className);
  ok(legacyBadge.includes('Reviewed') && legacyBadge.includes('st-Reviewed'), 'legacy Reviewed PO still renders: ' + legacyBadge);
  await page.click('#statusFilter [data-s=Paid]');
  ok(!(await page.textContent('#poList')).includes('PO-LEGACY-REVIEWED'), 'Paid filter hides legacy Reviewed');
  await page.click('#statusFilter [data-s=""]');
  ok((await page.textContent('#poList')).includes('Reviewed Patio'), 'All still lists the legacy Reviewed PO');
  await page.fill('#poSearch', 'Reviewed');
  await page.waitForTimeout(200);
  ok((await page.textContent('#poList')).includes('PO-LEGACY-REVIEWED'), 'search still finds Reviewed');
  await page.fill('#poSearch', '');
  await page.waitForTimeout(200);
  await page.click('[data-po="PO-LEGACY-REVIEWED"] .po-id');
  const legacySegs = await page.$$eval('[data-po="PO-LEGACY-REVIEWED"] .seg [data-status]', els => els.map(e => e.dataset.status).join(','));
  ok(legacySegs === 'Pending,Staging,Billed,Paid', 'legacy PO offers the current statuses');
  await page.click('[data-po="PO-LEGACY-REVIEWED"] [data-status=Paid]');
  await page.waitForTimeout(200);
  ok((await page.textContent('[data-po="PO-LEGACY-REVIEWED"] .st')).includes('Paid'), 'legacy Reviewed PO updates to Paid');
  await page.unroute(/\/api\/pos$/);
  await page.unroute(/\/api\/pos\/PO-LEGACY-REVIEWED$/);
  const csv = await page.evaluate(() => fetch('/api/pos/export.csv').then(r => r.text()));
  ok(csv.includes(rid) && csv.includes('2x4 Form Boards'), 'CSV export contains PO lines');
  // labels
  await page.click('.bottom-nav [data-tab=labels]');
  await page.selectOption('#labelCat', 'Trowel'); await page.waitForTimeout(300);
  const picks = await page.$$('#labelPickList input'); for (const p of picks.slice(0, 8)) await p.check();
  await page.waitForTimeout(200);
  ok(await page.$$eval('#labelSheet .label svg', a => a.length) === 8, '8 QR labels generated');
  // decode a generated QR with html5-qrcode to prove scannability
  const decoded = await page.evaluate(async () => {
    const svg = document.querySelector('#labelSheet .label svg').outerHTML;
    const img = new Image(); img.src = 'data:image/svg+xml;base64,' + btoa(svg); await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = 400; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 400); x.drawImage(img, 20, 20, 360, 360);
    const blob = await new Promise(r => c.toBlob(r)); const f = new File([blob], 'q.png', { type: 'image/png' });
    const d = document.createElement('div'); d.id = 'qrtest'; d.style.display = 'none'; document.body.appendChild(d);
    const s = new Html5Qrcode('qrtest'); return await s.scanFile(f, false);
  }).catch(e => 'ERR ' + e.message);
  const sku1 = await page.textContent('#labelSheet .lsku');
  ok(sku1.includes(decoded), `QR decodes to SKU "${decoded}" (${sku1})`);
  await page.evaluate(() => document.querySelector('.preview-title').scrollIntoView());
  await page.evaluate(() => window.scrollBy(0, -150));
  await shot(page, 'qr_labels.png');
  await page.emulateMedia({ media: 'print' });
  await page.pdf({ path: path.join(OUT, 'qr_labels_print.pdf'), format: 'Letter', printBackground: true }).catch(() => {});
  ok(errors.length === 0, 'no JS errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  console.log('TEST_PO=' + rid);
  await browser.close();
})();
