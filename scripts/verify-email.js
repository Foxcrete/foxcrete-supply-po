// Email payload and fallback checks. FormSubmit is intercepted, so billing@ is never contacted.
const { chromium } = require('playwright-core');
const path = require('path');
const BASE = process.argv[2] || 'http://127.0.0.1:3456';
const ENDPOINT = 'https://formsubmit.co/ajax/billing@foxcretesupply.com';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const fields = ['PO Number', 'Date/Time (CT)', 'Employee Name', 'Job / Customer Name', 'Job Address / #', 'PO Reference #', 'Notes', 'Line Items', 'Estimated Total'];

function decode(req) {
  const buf = req.postDataBuffer();
  const raw = buf ? buf.toString('latin1') : '';
  return { url: req.url(), method: req.method(), raw, hasFile: /filename=/.test(raw) };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const calls = [];
  let mode = 'attach-fail';
  await page.route('https://formsubmit.co/**', async (route) => {
    const info = decode(route.request());
    calls.push({ ...info, mode });
    if (mode === 'activation') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: 'false', message: "This form needs Activation. We've sent you an email containing an Activate Form link." }) });
      return;
    }
    if (mode === 'all-fail') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: 'false', message: 'upstream down' }) });
      return;
    }
    if (info.hasFile) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: 'false', message: 'attachment rejected' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: 'true', message: 'Mocked text-only. No email was sent.' }) });
  });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#addCustom');

  async function submitCustom(job) {
    await page.click('#addCustom');
    await page.fill('#customForm [name=name]', 'Email Test Boards');
    await page.fill('#customForm [name=qty]', '2');
    await page.fill('#customForm [name=price]', '4.50');
    await page.click('#customForm button');
    await page.click('#openCart');
    await page.fill('[name=employeeName]', 'Email Test');
    await page.fill('[name=jobName]', job);
    await page.fill('[name=jobAddress]', 'Job #9');
    await page.fill('[name=poRef]', 'REF-EMAIL');
    await page.fill('[name=notes]', 'Automated check — do not deliver');
    await page.setInputFiles('#photoInput', path.join(__dirname, '..', 'public', 'icons', 'icon-192.png'));
    await page.waitForTimeout(400);
    await page.locator('#sigPad').scrollIntoViewIfNeeded();
    const b = await (await page.$('#sigPad')).boundingBox();
    await page.mouse.move(b.x + 16, b.y + 36);
    await page.mouse.down();
    await page.mouse.move(b.x + 140, b.y + 70);
    await page.mouse.up();
    await page.click('#submitPO');
    await page.waitForSelector('#receiptModal.open #emailStatus');
  }
  async function closeReceipt() {
    await page.click('#receiptModal .btn.big');
    await page.waitForSelector('#receiptModal.open', { state: 'hidden' });
  }

  const before = calls.length;
  await submitCustom('Patio Email Job');
  const batch = calls.slice(before);
  ok(batch.length === 2, 'attachment failure falls back to one text-only send (' + batch.length + ' calls)');
  ok(batch.every(c => c.url === ENDPOINT && c.method === 'POST'), 'both calls hit the billing FormSubmit endpoint');
  ok(batch[0].hasFile && batch[0].raw.includes('filename=') && batch[0].raw.includes('-photo-1.jpg') && batch[0].raw.includes('-signature.png'), 'first call attaches photo and signature');
  ok(!batch[1].hasFile, 'fallback call has no file parts');
  const text = batch[1].raw;
  ok(text.includes('name="_subject"') && text.includes('Patio Email Job') && text.includes('($9.00)'), 'subject is PO — job ($total): ' + (text.match(/Foxcrete Supply PO Request[^\r\n]*/)?.[0] || 'missing'));
  ok(text.includes('name="_template"') && text.includes('table') && text.includes('name="_captcha"') && text.includes('false'), 'table template and captcha false');
  ok(fields.every(f => text.includes(`name="${f}"`)), 'structured fields on the text fallback');
  ok(text.includes('Email Test Boards') && text.includes('Qty 2') && text.includes('SKU Custom'), 'line items include name, qty, and custom SKU');
  ok(text.includes('name="Date/Time (CT)"') && (text.includes('CST') || text.includes('CDT')), 'Central Time stamp included');
  ok((await page.textContent('#emailStatus')).includes('Emailed to billing@foxcretesupply.com'), 'receipt confirms the text email');
  ok((await page.textContent('#emailStatus')).includes('without photo attachments'), 'receipt notes that photos were not attached');
  const savedId = (await page.textContent('#receiptModal .po-id')).trim();
  ok(/^PO-\d{8}-\d{3}$/.test(savedId), 'PO still saved: ' + savedId);
  await closeReceipt();

  mode = 'all-fail';
  const failAt = calls.length;
  await submitCustom('Failed Email Job');
  const failed = calls.slice(failAt);
  ok(failed.length === 2 && failed[0].hasFile && !failed[1].hasFile, 'total failure tries files, then text, then stops');
  const status = await page.textContent('#emailStatus');
  ok(status.includes('did not send') && status.includes('billing@foxcretesupply.com'), 'warning names billing and the failure');
  ok(await page.isVisible('#retryEmail') && await page.isVisible('#openMail'), 'Retry Email and Open in Mail App are shown');
  const href = await page.getAttribute('#openMail', 'href');
  ok(href.startsWith('mailto:billing@foxcretesupply.com?') && decodeURIComponent(href).includes('Failed Email Job'), 'mailto fallback is addressed to billing with the job');
  const retryAt = calls.length;
  await page.click('#retryEmail');
  await page.waitForFunction(() => document.querySelector('#retryEmail') && document.querySelector('#retryEmail').textContent === 'Retry Email');
  ok(calls.length === retryAt + 2, 'retry attempts files and then text again');
  ok((await page.textContent('#emailStatus')).includes('did not send'), 'retry failure stays visible');
  await closeReceipt();

  mode = 'activation';
  const actAt = calls.length;
  await submitCustom('Activation Email Job');
  ok(calls.length === actAt + 1 && calls[actAt].hasFile, 'activation response does not send a second email');
  const act = await page.textContent('#emailStatus');
  ok(act.includes('one-time activation') && act.includes('billing@foxcretesupply.com'), 'activation warning is explicit');
  ok(await page.isVisible('#retryEmail') && await page.isVisible('#openMail'), 'activation still offers retry and mail app');
  await closeReceipt();

  mode = 'attach-fail';
  const huge = await page.evaluate(async () => {
    let n = Math.ceil(3.6 * 1024 * 1024 * 4 / 3);
    n += (4 - (n % 4)) % 4;
    const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(n);
    const po = {
      id: 'PO-20990101-999', createdAt: new Date().toISOString(), status: 'Pending',
      employeeName: 'Size Test', jobName: 'Oversized Photo Job', jobAddress: '', poRef: '', notes: '',
      items: [{ name: 'Bag of Mix', variation: '', sku: 'SKU1', qty: 1, price: 10, lineTotal: 10, custom: false }],
      itemCount: 1, total: 10, hasUnpricedItems: false,
      photos: [dataUrl], signature: null,
    };
    return window.FX.emailPO(po);
  });
  const sizeCalls = calls.filter(c => c.raw.includes('Oversized Photo Job'));
  ok(huge && huge.state === 'sent' && huge.withFiles === false, 'oversized photo falls back to a text email: ' + JSON.stringify(huge));
  ok(sizeCalls.length === 1 && !sizeCalls[0].hasFile, 'the 4MB photo is not posted to FormSubmit');
  ok(sizeCalls[0] && sizeCalls[0].url === ENDPOINT && sizeCalls[0].raw.includes('($10.00)'), 'size fallback still posts the PO total');

  if (process.exitCode) process.exit(process.exitCode);
  console.log('email checks passed without contacting billing@foxcretesupply.com');
  await browser.close();
})().catch((err) => { console.error(err); process.exit(1); });
