// Email payload and fallback checks. The Apps Script URL is intercepted, so billing@ is never contacted.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const BASE = process.argv[2] || 'http://127.0.0.1:3456';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };

const gs = fs.readFileSync(path.join(__dirname, 'google-apps-script.gs'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'appsscript.json'), 'utf8'));
ok(gs.includes("action === 'send_email'"), 'script accepts send_email');
ok(gs.includes('Foxcrete Supply PO Request '), 'script subject prefix');
ok(gs.includes("name: 'Foxcrete Supply PO'"), 'sender name is Foxcrete Supply PO');
ok(gs.includes("var FROM_EMAIL = 'office@foxcreteconstruction.com'"), 'from address is office@foxcreteconstruction.com');
ok(gs.includes('replyTo: FROM_EMAIL'), 'reply-to is office@');
ok(gs.includes('options.from = FROM_EMAIL'), 'a matching alias is passed as from');
ok(gs.includes('GmailApp.getAliases()'), 'script checks send-as aliases');
ok(gs.includes('is not a Send-mail-as alias'), 'a missing alias logs a warning and still sends');
ok(gs.includes('function authorizeEmail()'), 'authorizeEmail is a public editor function');
ok(gs.includes('GmailApp.sendEmail'), 'script sends with GmailApp');
const permAt = gs.indexOf('/permission/i.test(message)');
const genericAt = gs.indexOf("return 'Email did not send.'");
ok(permAt > 0 && genericAt > permAt, 'permission errors are handled before the generic hide');
ok(gs.includes('Email permission missing - authorize the script'), 'permission errors say to authorize the script');
ok(gs.includes('Utilities.newBlob'), 'attachments are built with Utilities.newBlob');
ok(!gs.includes('DriveApp'), 'script never uses Drive');
ok(gs.includes('Emailed without photos') && gs.includes("'Emailed'"), 'email status labels');
ok(gs.includes('Attachments are too large'), 'oversized attachments return a real error');
ok(gs.includes('GITHUB_SYNC_TOKEN') && gs.includes('FOXCRETE_PINNED_ITEMS'), 'existing script properties stay');
ok(gs.includes("STATUSES = ['Pending', 'Staging', 'Billed', 'Paid']"), 'statuses stay Pending, Staging, Billed, Paid');
ok(gs.includes('America/Chicago') && gs.includes('Date/Time (CT)'), 'email includes Central time');
ok(gs.includes('Refusing to store attachment bytes.'), 'sheet writes refuse data URLs');
ok(!/formsubmit/i.test(app), 'app no longer calls FormSubmit');
ok(app.includes('EMAIL_TIMEOUT_MS = 90000'), 'email timeout is 90 seconds');
ok(app.includes("state: 'timeout'") && app.includes('may still be sending'), 'timeout is a distinct result');
ok(sw.includes("const CACHE = 'foxcrete-po-v13'"), 'service worker cache is foxcrete-po-v13');
ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/gmail.send'), 'manifest has the Gmail send scope');
ok(manifest.oauthScopes.includes('https://mail.google.com/'), 'manifest has the Gmail scope getAliases needs');
ok(manifest.webapp && manifest.webapp.executeAs === 'USER_DEPLOYING' && manifest.webapp.access === 'ANYONE_ANONYMOUS', 'web app runs as the deployer for anyone');
ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/spreadsheets'), 'manifest keeps Sheets');
ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/script.external_request'), 'manifest keeps UrlFetch');
ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/script.storage'), 'manifest keeps Script Properties');
ok(!manifest.oauthScopes.some(scope => /drive/i.test(scope)), 'manifest does not request Drive');

function decode(req) {
  const raw = req.postData() || '';
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  const order = body.order || {};
  const hasFile = (Array.isArray(order.photos) && order.photos.some(photo => String(photo).startsWith('data:image/')))
    || (typeof order.signature === 'string' && order.signature.startsWith('data:image/'));
  return {
    url: req.url(),
    method: req.method(),
    type: req.headers()['content-type'] || '',
    raw,
    body,
    action: body.action || '',
    hasFile,
  };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const calls = [];
  const releaseHang = [];
  let mode = 'ok';
  let formsubmitHits = 0;

  async function arm(target) {
    await target.route('https://formsubmit.co/**', route => {
      formsubmitHits += 1;
      return route.abort();
    });
    await target.route('https://script.google.com/**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, orders: [], pinned: [] }) });
        return;
      }
      const info = decode(req);
      calls.push(info);
      if (info.action === 'send_email' && mode === 'timeout') {
        await new Promise((resolve) => releaseHang.push(resolve));
        try { await route.abort(); } catch { /* the page already aborted */ }
        return;
      }
      if (info.action !== 'send_email') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: info.body.order && info.body.order.id, rowUpdated: true }) });
        return;
      }
      const order = info.body.order || {};
      if (mode === 'too-large' && info.hasFile) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Attachments are too large' }) });
        return;
      }
      if (mode === 'all-fail') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'upstream down' }) });
        return;
      }
      const photos = Array.isArray(order.photos) ? order.photos.length : 0;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          emailStatus: photos ? 'Emailed' : 'Emailed without photos',
          photosAttached: photos,
          attached: photos + (order.signature ? 1 : 0),
          omitted: !photos && !!order.attachmentNote,
          rowUpdated: true,
        }),
      });
    });
  }

  await arm(page);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#addCustom');
  const timeoutMs = await page.evaluate(() => window.FX.emailTimeoutMs);
  ok(timeoutMs === 90000, 'page exposes the 90s email timeout');

  async function submitCustom(target, job) {
    await target.click('#addCustom');
    await target.fill('#customForm [name=name]', 'Email Test Boards');
    await target.fill('#customForm [name=qty]', '2');
    await target.fill('#customForm [name=price]', '4.50');
    await target.click('#customForm button');
    await target.click('#openCart');
    await target.fill('[name=employeeName]', 'Email Test');
    await target.fill('[name=jobName]', job);
    await target.fill('[name=jobAddress]', 'Job #9');
    await target.fill('[name=poRef]', 'REF-EMAIL');
    await target.fill('[name=notes]', 'Automated check — do not deliver');
    await target.setInputFiles('#photoInput', path.join(__dirname, '..', 'public', 'icons', 'icon-192.png'));
    await target.waitForFunction(() => document.querySelectorAll('#photoPreview img').length > 0);
    await target.locator('#sigPad').scrollIntoViewIfNeeded();
    const b = await (await target.$('#sigPad')).boundingBox();
    await target.mouse.move(b.x + 16, b.y + 36);
    await target.mouse.down();
    await target.mouse.move(b.x + 140, b.y + 70);
    await target.mouse.up();
    await target.click('#submitPO');
    await target.waitForSelector('#receiptModal.open #emailStatus');
  }
  async function closeReceipt(target) {
    await target.click('#receiptModal .btn.big');
    await target.waitForSelector('#receiptModal.open', { state: 'hidden' });
  }
  const mailCalls = (job) => calls.filter(call => call.action === 'send_email' && (!job || (call.body.order && call.body.order.jobName === job)));

  const before = calls.length;
  await submitCustom(page, 'Patio Email Job');
  const mailed = mailCalls('Patio Email Job');
  const created = calls.slice(before).filter(call => call.action === 'create');
  ok(mailed.length === 1, 'a normal PO sends one email (' + mailed.length + ' sends)');
  ok(created.length === 1 && !created[0].raw.includes('data:image'), 'the saved row is posted first and has no image bytes');
  ok(created[0].body.order.photoCount >= 1 && created[0].body.order.hasSignature === true, 'the saved row keeps a photo count and signature flag');
  ok(/text\/plain/i.test(mailed[0].type) && mailed[0].method === 'POST' && /script\.google\.com/.test(mailed[0].url), 'email is a text/plain POST to the web app');
  ok(mailed[0].body.action === 'send_email', 'action is send_email');
  const order = mailed[0].body.order;
  ok(order.employeeName === 'Email Test' && order.jobName === 'Patio Email Job' && order.jobAddress === 'Job #9', 'employee, job, and address are in the payload');
  ok(order.poRef === 'REF-EMAIL' && order.notes.includes('do not deliver'), 'reference and notes are in the payload');
  ok(order.items[0].name === 'Email Test Boards' && order.items[0].qty === 2 && order.items[0].custom === true, 'line item name, qty, and custom flag');
  ok(order.total === 9 && order.createdAt, 'total and timestamp are included so the script can build the subject');
  ok(order.photos[0].startsWith('data:image/') && order.signature.startsWith('data:image/'), 'photo and signature travel as data URLs');
  ok((await page.textContent('#emailStatus')).includes('Emailed to billing@foxcretesupply.com'), 'receipt confirms the email');
  ok(!(await page.textContent('#emailStatus')).includes('without photo'), 'receipt does not warn when the photo was attached');
  ok(!(await page.locator('body').innerText()).includes('Google Sheet'), 'the receipt does not say Google Sheet');
  const savedId = (await page.textContent('#receiptModal .po-id')).trim();
  ok(/^PO-\d{8}-\d{3}$/.test(savedId) && order.id === savedId, 'PO still saved: ' + savedId);
  await closeReceipt(page);

  mode = 'too-large';
  const largeAt = mailCalls().length;
  await submitCustom(page, 'Too Large Email Job');
  const large = mailCalls('Too Large Email Job');
  ok(large.length === 2 && largeAt + 2 === mailCalls().length, 'a too-large response sends once more without files (' + large.length + ')');
  ok(large[0].hasFile && !large[1].hasFile, 'the follow-up drops photo and signature');
  ok(large[1].body.order.attachmentNote.includes('could not be attached'), 'the follow-up explains the missing files');
  ok(large[1].body.order.jobName === 'Too Large Email Job' && large[1].body.order.total === 9, 'the follow-up still has the PO');
  ok((await page.textContent('#emailStatus')).includes('Emailed to billing@foxcretesupply.com'), 'receipt confirms the text email');
  ok((await page.textContent('#emailStatus')).includes('without photo attachments'), 'receipt notes that photos were not attached');
  await closeReceipt(page);

  mode = 'all-fail';
  const failAt = mailCalls().length;
  await submitCustom(page, 'Failed Email Job');
  const failed = mailCalls('Failed Email Job');
  ok(failed.length === 1 && mailCalls().length === failAt + 1, 'a real error does not send a second copy (' + failed.length + ')');
  ok(failed[0].hasFile, 'the failed attempt still included the files');
  const status = await page.textContent('#emailStatus');
  ok(status.includes('did not send') && status.includes('billing@foxcretesupply.com') && status.includes('upstream down'), 'warning names billing and the failure');
  ok(await page.isVisible('#retryEmail') && await page.isVisible('#openMail'), 'Retry Email and Open in Mail App are shown');
  const href = await page.getAttribute('#openMail', 'href');
  ok(href.startsWith('mailto:billing@foxcretesupply.com?') && decodeURIComponent(href).includes('Failed Email Job'), 'mailto fallback is addressed to billing with the job');
  ok(decodeURIComponent(href).includes('Foxcrete Supply PO Request'), 'mailto keeps the subject format');
  const retryAt = mailCalls().length;
  await page.click('#retryEmail');
  await page.waitForFunction(() => document.querySelector('#retryEmail') && document.querySelector('#retryEmail').textContent === 'Retry Email');
  ok(mailCalls().length === retryAt + 1, 'retry sends once and does not add a text-only duplicate');
  ok((await page.textContent('#emailStatus')).includes('did not send'), 'retry failure stays visible');
  const failedStatus = calls.filter(call => call.action === 'email_status' && call.body.emailStatus === 'Email failed');
  ok(failedStatus.length >= 1, 'a real failure is recorded as Email failed');
  await closeReceipt(page);

  mode = 'ok';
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
  const sizeCalls = mailCalls('Oversized Photo Job');
  ok(huge && huge.state === 'sent' && huge.withFiles === false, 'oversized photo is omitted instead of posted: ' + JSON.stringify(huge));
  ok(sizeCalls.length === 1 && !sizeCalls[0].hasFile, 'the 4MB photo is sent once, without the file');
  ok(sizeCalls[0] && !sizeCalls[0].raw.includes('data:image/jpeg;base64,AAAA'), 'the raw oversized bytes are not in the request');
  ok(sizeCalls[0] && sizeCalls[0].body.order.total === 10, 'size fallback still posts the PO total');

  const clock = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page2 = await clock.newPage();
  await page2.clock.install();
  await page2.clock.resume();
  mode = 'timeout';
  await arm(page2);
  await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page2.waitForSelector('#addCustom');
  const pending = submitCustom(page2, 'Timeout Email Job');
  const started = Date.now();
  while (!mailCalls('Timeout Email Job').length && Date.now() - started < 20000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  ok(mailCalls('Timeout Email Job').length === 1, 'timeout test started one send');
  await page2.clock.fastForward(95000);
  await pending;
  ok(mailCalls('Timeout Email Job').length === 1, 'a timeout does not trigger a second send');
  const timeoutText = await page2.textContent('#emailStatus');
  ok(timeoutText.includes('saved') && timeoutText.includes('may still be sending') && timeoutText.includes('billing@foxcretesupply.com'), 'timeout says the PO is saved and the email may still be sending');
  ok(!timeoutText.includes('did not send') && !timeoutText.includes('Email failed'), 'timeout is not marked as a failed email');
  ok(await page2.isVisible('#retryEmail') && await page2.isVisible('#openMail'), 'timeout still offers Retry Email');
  ok(!calls.some(call => call.action === 'email_status' && call.body && call.body.id && (call.body.order || call.raw.includes('Timeout Email Job')) && call.body.emailStatus === 'Email failed'), 'timeout does not write Email failed');
  const timeoutPo = mailCalls('Timeout Email Job')[0].body.order.id;
  ok(!calls.some(call => call.action === 'email_status' && call.body.id === timeoutPo && call.body.emailStatus === 'Email failed'), 'that PO is not marked Email failed after the timeout');
  await new Promise((resolve) => setTimeout(resolve, 300));
  ok(mailCalls('Timeout Email Job').length === 1, 'no delayed second send after the timeout');
  ok(formsubmitHits === 0, 'FormSubmit is not called');
  releaseHang.forEach((release) => release());
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (process.exitCode) process.exit(process.exitCode);
  console.log('email checks passed without contacting billing@foxcretesupply.com');
  await browser.close();
})().catch((err) => { console.error(err); process.exit(1); });
