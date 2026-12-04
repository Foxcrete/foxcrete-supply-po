/**
 * Foxcrete Supply — PURCHASE ORDER backup
 *
 * Paste this into the Foxcrete Admin Sheet Master spreadsheet:
 *   Extensions → Apps Script → replace the default code → Save.
 * Spreadsheet: Foxcrete Admin Sheet Master
 *   https://docs.google.com/spreadsheets/d/1JNgf_swcv5gWQY5OQpfcSdqAbn7NukDdIC8bg9sSxK8
 * Tab: PURCHASE ORDER
 *
 * Deploy: Deploy → New deployment → Web app
 *   Execute as: Me
 *   Who has access: Anyone
 * Copy the /exec URL into public/sheets-config.json as webAppUrl.
 * To update this script later without changing the URL:
 *   Deploy → Manage deployments → pencil → Version: New version → Deploy.
 *
 * Shared catalog pins live in Script Properties (FOXCRETE_PINNED_ITEMS),
 * not in a sheet tab.
 *
 * The browser posts JSON with Content-Type: text/plain so the request
 * is a simple CORS request (no preflight). Photos and signatures are
 * never stored here — only a count and a hasSignature flag.
 *
 * doPost action "send_email" emails billing@foxcretesupply.com from
 * office@foxcreteconstruction.com when that address is a Send-mail-as
 * alias on the deploying account (GmailApp). Reply-To is office@.
 * The display name stays "Foxcrete Supply PO". Photo and signature bytes
 * arrive as base64 data URLs, are attached with Utilities.newBlob, and
 * are then discarded. They are never written to Drive, this sheet, the
 * payload column, or Script Properties (a property value is only 9 KB).
 * Paste Code.gs and appsscript.json, run authorizeEmail, click Allow,
 * then Deploy → Manage deployments → pencil → Version: New version → Deploy.
 * Scopes live in scripts/appsscript.json. GmailApp.getAliases needs
 * https://mail.google.com/ — gmail.send alone is not enough.
 *
 * doPost action "archive" takes {id, archived: true|false}. It appends an
 * Archived column after the existing columns when that header is missing
 * (columns A–N stay put), writes the flag there, patches archived and
 * archivedAt in the payload JSON, and updates Updated At. Status is left
 * as it is, and the row is not deleted.
 */
var SPREADSHEET_ID = '1JNgf_swcv5gWQY5OQpfcSdqAbn7NukDdIC8bg9sSxK8';
var TAB_NAME = 'PURCHASE ORDER';
var HEADERS = [
  'PO #',
  'Submitted At',
  'Status',
  'Employee',
  'Job / Customer',
  'Job Address / #',
  'PO Ref',
  'Item Count',
  'Total',
  'Items Summary',
  'Notes',
  'Email Status',
  'Updated At',
  'Payload JSON'
];
// Statuses the office can set. Older rows may still say Reviewed; reads return that cell as stored.
var STATUSES = ['Pending', 'Staging', 'Billed', 'Paid'];
var CELL_LIMIT = 45000;
var PIN_PROP = 'FOXCRETE_PINNED_ITEMS';
var PIN_TIME_PROP = 'FOXCRETE_PINNED_UPDATED_AT';
var BILLING_EMAIL = 'billing@foxcretesupply.com';
var FROM_EMAIL = 'office@foxcreteconstruction.com';
// Gmail allows 25 MB of attachments. Reject before send, above the app's
// ~3.5 MB client cap, so a normal PO is mailed once and an oversized
// request can be retried without files.
var MAX_EMAIL_ATTACH_BYTES = 20 * 1024 * 1024;

/** Run this once from the editor (Run → authorizeEmail) and click Allow. */
function authorizeEmail() {
  GmailApp.getAliases();
}

function doGet(e) {
  try {
    var type = e && e.parameter ? String(e.parameter.type || '') : '';
    var pins = readPins_();
    if (type === 'pins') return json_({ ok: true, pinned: pins.pinned, updatedAt: pins.updatedAt });
    var orders = readOrders_().sort(function (a, b) {
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    return json_({ ok: true, orders: orders, pinned: pins.pinned, pinnedUpdatedAt: pins.updatedAt });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (parseErr) {
    return json_({ ok: false, error: 'Invalid JSON' });
  }
  var action = String(body.action || '');
  // Sending mail can take a while. Do it outside the sheet lock so a PO
  // email does not block status updates, and so attachment bytes are not
  // held while other requests wait.
  if (action === 'send_email') return sendPoEmail_(body);
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    if (action === 'create') return createOrder_(body.order || body.po || {});
    if (action === 'status') return updateStatus_(body.id, body.status);
    if (action === 'archive') return updateArchive_(body.id, body.archived);
    if (action === 'email_status') return updateEmailStatus_(body.id, body.emailStatus);
    if (action === 'set_pins') return setPins_(body.pinned);
    if (action === 'sync_stock') return syncStock_();
    return json_({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/**
 * Start the existing Square catalog workflow on GitHub.
 * Store a fine-grained PAT as script property GITHUB_SYNC_TOKEN
 * (Actions: Read and Write on Foxcrete/foxcrete-supply-po).
 * Never send that token to the browser.
 */
function syncStock_() {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_SYNC_TOKEN') || '';
  if (!token) return json_({ ok: false, error: 'Stock sync token not configured yet.' });
  var response = UrlFetchApp.fetch('https://api.github.com/repos/Foxcrete/foxcrete-supply-po/actions/workflows/sync-square.yml/dispatches', {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Foxcrete-Supply-PO'
    },
    payload: JSON.stringify({ ref: 'main' })
  });
  var code = response.getResponseCode();
  if (code === 204) return json_({ ok: true, dispatched: true });
  return json_({ ok: false, error: 'Stock sync was not accepted (' + code + ').' });
}

function readPins_() {
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty(PIN_PROP) || '[]';
  var updatedAt = props.getProperty(PIN_TIME_PROP) || '';
  var pinned = [];
  try { pinned = JSON.parse(raw); } catch (err) { pinned = []; }
  return { pinned: cleanPins_(pinned), updatedAt: updatedAt };
}

function setPins_(list) {
  var pinned = cleanPins_(list);
  var updatedAt = new Date().toISOString();
  var values = {};
  values[PIN_PROP] = JSON.stringify(pinned);
  values[PIN_TIME_PROP] = updatedAt;
  PropertiesService.getScriptProperties().setProperties(values);
  return json_({ ok: true, pinned: pinned, updatedAt: updatedAt });
}

function cleanPins_(list) {
  var seen = {};
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var key = String(list[i] == null ? '' : list[i]).trim();
    if (!key || seen[key]) continue;
    seen[key] = true;
    out.push(key.slice(0, 120));
    if (out.length >= 500) break;
  }
  return out;
}

function createOrder_(order) {
  if (!order || !order.id) return json_({ ok: false, error: 'PO # is required.' });
  var sh = sheet_();
  var row = rowFromOrder_(order);
  var existing = findRow_(sh, order.id);
  var rowIndex = existing;
  if (existing) sh.getRange(existing, 1, 1, HEADERS.length).setValues([row]);
  else {
    sh.appendRow(row);
    rowIndex = sh.getLastRow();
  }
  writeArchivedCell_(sh, rowIndex, isArchivedFlag_(order.archived));
  return json_({ ok: true, id: String(order.id) });
}

function updateStatus_(id, status) {
  id = String(id || '');
  status = String(status || '');
  if (!id) return json_({ ok: false, error: 'PO # is required.' });
  if (STATUSES.indexOf(status) === -1) return json_({ ok: false, error: 'Status must be Pending, Staging, Billed, or Paid.' });
  var sh = sheet_();
  var rowIndex = findRow_(sh, id);
  if (!rowIndex) return json_({ ok: false, error: 'Not found' });
  var updatedAt = new Date().toISOString();
  sh.getRange(rowIndex, 3).setValue(status);
  sh.getRange(rowIndex, 13).setValue(updatedAt);
  patchPayload_(sh, rowIndex, { status: status, updatedAt: updatedAt });
  return json_({ ok: true, id: id, status: status });
}

function updateArchive_(id, archived) {
  id = String(id || '');
  if (!id) return json_({ ok: false, error: 'PO # is required.' });
  var flag = archived === true || archived === 'true' ? true : (archived === false || archived === 'false' ? false : null);
  if (flag === null) return json_({ ok: false, error: 'archived must be true or false.' });
  var sh = sheet_();
  var rowIndex = findRow_(sh, id);
  if (!rowIndex) return json_({ ok: false, error: 'Not found' });
  var updatedAt = new Date().toISOString();
  var archivedAt = flag ? updatedAt : '';
  writeArchivedCell_(sh, rowIndex, flag);
  sh.getRange(rowIndex, 13).setValue(updatedAt);
  patchPayload_(sh, rowIndex, { archived: flag, archivedAt: archivedAt, updatedAt: updatedAt });
  return json_({ ok: true, id: id, archived: flag, archivedAt: archivedAt, updatedAt: updatedAt });
}

function updateEmailStatus_(id, emailStatus) {
  return json_(applyEmailStatus_(id, emailStatus));
}

function applyEmailStatus_(id, emailStatus) {
  id = String(id || '');
  emailStatus = scrubText_(emailStatus, 120);
  if (!id) return { ok: false, error: 'PO # is required.' };
  var sh = sheet_();
  var rowIndex = findRow_(sh, id);
  if (!rowIndex) return { ok: false, error: 'Not found' };
  var updatedAt = new Date().toISOString();
  sh.getRange(rowIndex, 12).setValue(emailStatus);
  sh.getRange(rowIndex, 13).setValue(updatedAt);
  patchPayload_(sh, rowIndex, { emailStatus: emailStatus, updatedAt: updatedAt });
  return { ok: true, id: id, emailStatus: emailStatus };
}

/**
 * Email the PO to billing. Attachment bytes live only in the blobs passed
 * to GmailApp.sendEmail. They are not saved to Drive, the sheet, or
 * Script Properties, and they are cleared off the order before the status
 * cell is updated.
 */
function sendPoEmail_(body) {
  var order = (body && (body.order || body.po)) || {};
  if (!order.id) return json_({ ok: false, error: 'PO # is required.' });
  var mail;
  try {
    mail = buildOutgoingMail_(order);
  } catch (err) {
    return json_({ ok: false, error: safeMailError_(err) });
  }
  if (mail.tooLarge) return json_({ ok: false, error: 'Attachments are too large' });
  // Drop the source data URLs before any sheet call. The blobs already
  // hold the files that Gmail will attach.
  order.photos = [];
  order.signature = '';
  try {
    var options = {
      htmlBody: mail.html,
      replyTo: FROM_EMAIL,
      name: 'Foxcrete Supply PO'
    };
    if (mail.attachments.length) options.attachments = mail.attachments;
    var aliases = GmailApp.getAliases() || [];
    var want = String(FROM_EMAIL).toLowerCase();
    var hasAlias = false;
    for (var i = 0; i < aliases.length; i++) {
      if (String(aliases[i] || '').toLowerCase() === want) { hasAlias = true; break; }
    }
    if (hasAlias) options.from = FROM_EMAIL;
    else Logger.log('Warning: ' + FROM_EMAIL + ' is not a Send-mail-as alias. Sending from the account that owns the deployment.');
    GmailApp.sendEmail(BILLING_EMAIL, mail.subject, mail.text, options);
  } catch (err) {
    return json_({ ok: false, error: safeMailError_(err) });
  }
  mail.attachments = [];
  var emailStatus = mail.photosAttached > 0 ? 'Emailed' : 'Emailed without photos';
  var rowUpdated = markEmailStatus_(String(order.id), emailStatus);
  return json_({
    ok: true,
    id: String(order.id),
    emailStatus: emailStatus,
    attached: mail.attachedCount,
    photosAttached: mail.photosAttached,
    omitted: !!mail.omitted,
    rowUpdated: rowUpdated
  });
}

function markEmailStatus_(id, emailStatus) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    lock.waitLock(20000);
    locked = true;
    var applied = applyEmailStatus_(id, emailStatus);
    return !!(applied && applied.ok);
  } catch (err) {
    return false;
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (ignore) {}
    }
  }
}

function buildOutgoingMail_(order) {
  var packed = collectMailBlobs_(order);
  if (packed.tooLarge) return { tooLarge: true };
  var fields = mailFields_(order);
  return {
    tooLarge: false,
    subject: emailSubject_(order),
    text: plainMail_(fields),
    html: htmlMail_(order, fields),
    attachments: packed.attachments,
    attachedCount: packed.attachments.length,
    photosAttached: packed.photosAttached,
    omitted: packed.omitted
  };
}

function collectMailBlobs_(order) {
  var attachments = [];
  var photosAttached = 0;
  var omitted = false;
  var total = 0;
  var photos = Array.isArray(order.photos) ? order.photos : [];
  var limit = Math.min(photos.length, 10);
  var i;
  for (i = 0; i < photos.length; i++) {
    if (i >= limit) { omitted = true; break; }
    var added = appendMailBlob_(attachments, photos[i], String(order.id) + '-photo-' + (i + 1), total);
    if (added.tooLarge) return { tooLarge: true };
    if (!added.blob) { omitted = true; continue; }
    total = added.total;
    photosAttached++;
  }
  if (order.signature) {
    var sig = appendMailBlob_(attachments, order.signature, String(order.id) + '-signature', total);
    if (sig.tooLarge) return { tooLarge: true };
    if (!sig.blob) omitted = true;
  }
  return { tooLarge: false, attachments: attachments, photosAttached: photosAttached, omitted: omitted };
}

function appendMailBlob_(attachments, dataUrl, filename, total) {
  if (dataUrlTooBig_(dataUrl)) return { tooLarge: true };
  var blob = blobFromDataUrl_(dataUrl, filename);
  if (!blob) return { blob: null, total: total };
  var size = blob.getBytes().length;
  if (size > MAX_EMAIL_ATTACH_BYTES || total + size > MAX_EMAIL_ATTACH_BYTES) return { tooLarge: true };
  attachments.push(blob);
  return { blob: blob, total: total + size };
}

function dataUrlTooBig_(dataUrl) {
  var text = String(dataUrl || '');
  var marker = text.indexOf('base64,');
  if (marker === -1) return false;
  return (text.length - marker - 7) > Math.ceil(MAX_EMAIL_ATTACH_BYTES * 4 / 3) + 16;
}

function blobFromDataUrl_(dataUrl, filename) {
  var match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  var type = match[1].toLowerCase();
  if (type === 'image/jpg') type = 'image/jpeg';
  var encoded = match[2].replace(/\s/g, '');
  if (!encoded) return null;
  var bytes;
  try { bytes = Utilities.base64Decode(encoded); } catch (err) { return null; }
  if (!bytes || !bytes.length) return null;
  var ext = type === 'image/png' ? 'png' : (type === 'image/webp' ? 'webp' : 'jpg');
  var name = String(filename || 'attachment');
  if (!/\.[a-z0-9]+$/i.test(name)) name = name + '.' + ext;
  return Utilities.newBlob(bytes, type, name);
}

function mailFields_(order) {
  var fields = [
    ['PO Number', String(order.id || '')],
    ['Date/Time (CT)', formatCentral_(order.createdAt)],
    ['Employee Name', oneLine_(order.employeeName, '—')],
    ['Job / Customer Name', oneLine_(order.jobName, '—')],
    ['Job Address / #', oneLine_(order.jobAddress, '—')],
    ['PO Reference #', oneLine_(order.poRef, '—')],
    ['Notes', order.notes ? String(order.notes) : '—'],
    ['Line Items', lineItemsText_(order)],
    ['Estimated Total', totalText_(order)],
    ['Payment', 'No payment collected']
  ];
  if (order.attachmentNote) fields.push(['Attachment Note', String(order.attachmentNote)]);
  return fields;
}

function emailSubject_(order) {
  var amount = formatMoney_(order.total);
  if (order.hasUnpricedItems) amount += ' + TBD';
  var job = String(order.jobName || '').replace(/[\r\n]+/g, ' ').trim();
  return 'Foxcrete Supply PO Request ' + String(order.id || '') + ' \u2014 ' + job + ' (' + amount + ')';
}

function plainMail_(fields) {
  var lines = [];
  for (var i = 0; i < fields.length; i++) lines.push(fields[i][0] + ': ' + fields[i][1]);
  return lines.join('\n');
}

function htmlMail_(order, fields) {
  var rows = '';
  for (var i = 0; i < fields.length; i++) {
    rows += '<tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f8fafc;font-weight:600;vertical-align:top;width:34%">'
      + htmlEscape_(fields[i][0])
      + '</td><td style="padding:8px 12px;border:1px solid #e5e7eb;vertical-align:top;white-space:pre-wrap">'
      + htmlEscape_(fields[i][1])
      + '</td></tr>';
  }
  return '<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:640px">'
    + '<div style="background:#2a3c6d;color:#ffffff;padding:14px 16px;border-radius:8px 8px 0 0">'
    + '<div style="font-size:18px;font-weight:700">Foxcrete Supply PO Request</div>'
    + '<div style="font-size:13px;opacity:0.9;margin-top:2px">' + htmlEscape_(emailSubject_(order)) + '</div>'
    + '</div>'
    + '<table style="border-collapse:collapse;width:100%;font-size:14px">' + rows + '</table>'
    + '<p style="color:#4b5563;font-size:12px">No payment collected. Photos and the signature are attached when they fit.</p>'
    + '</div>';
}

function lineItemsText_(order) {
  var items = Array.isArray(order.items) ? order.items : [];
  if (!items.length) return '—';
  var lines = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i] || {};
    var name = [it.name, it.variation].filter(Boolean).join(' \u2014 ');
    var sku = it.custom ? 'Custom' : (it.sku || '—');
    var unit = (it.price == null || it.price === '') ? 'TBD' : formatMoney_(it.price);
    var line = (it.lineTotal == null || it.lineTotal === '') ? 'TBD' : formatMoney_(it.lineTotal);
    lines.push((i + 1) + '. SKU ' + sku + ' | ' + name + ' | Qty ' + it.qty + ' | ' + unit + ' | ' + line);
  }
  return lines.join('\n');
}

function totalText_(order) {
  var text = formatMoney_(order.total);
  if (order.hasUnpricedItems) text += ' (plus items marked Price TBD)';
  return text;
}

function formatCentral_(iso) {
  var date = new Date(iso);
  if (isNaN(date.getTime())) date = new Date();
  return Utilities.formatDate(date, 'America/Chicago', 'MMM d, yyyy, h:mm a z');
}

function formatMoney_(n) {
  var value = Math.round((Number(n) || 0) * 100) / 100;
  var negative = value < 0;
  var parts = Math.abs(value).toFixed(2).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (negative ? '-$' : '$') + parts.join('.');
}

function oneLine_(value, fallback) {
  var text = String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
  return text || fallback || '';
}

function htmlEscape_(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeMailError_(err) {
  var message = String(err && err.message || err || '');
  if (/too large|attachments? size|attachment size|size limit|exceeds the maximum|payload size|entity too large|larger than/i.test(message)) {
    return 'Attachments are too large';
  }
  if (/permission/i.test(message)) return 'Email permission missing - authorize the script';
  if (!message || message.length > 180 || message.indexOf('base64') !== -1 || message.indexOf('data:image') !== -1) {
    return 'Email did not send.';
  }
  return message;
}

function sheet_() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var sh = ss.getSheetByName(TAB_NAME);
  if (!sh) sh = ss.insertSheet(TAB_NAME);
  if (sh.getLastRow() === 0 || !String(sh.getRange(1, 1).getValue() || '').trim()) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sh.setFrozenRows(1);
  }
  ensureArchivedHeader_(sh);
  return sh;
}

/** Append Archived after the last existing header. Never insert it earlier. */
function ensureArchivedHeader_(sh) {
  var lastCol = Math.max(sh.getLastColumn(), HEADERS.length);
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var i;
  for (i = 0; i < headers.length; i++) {
    if (String(headers[i] || '').trim() === 'Archived') return i + 1;
  }
  var col = HEADERS.length + 1;
  for (i = headers.length - 1; i >= 0; i--) {
    if (String(headers[i] || '').trim()) {
      col = i + 2;
      break;
    }
  }
  sh.getRange(1, col).setValue('Archived');
  return col;
}

function writeArchivedCell_(sh, rowIndex, flag) {
  if (!rowIndex) return;
  sh.getRange(rowIndex, ensureArchivedHeader_(sh)).setValue(!!flag);
}

function isArchivedFlag_(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value == null || value === '') return false;
  var text = String(value).trim().toLowerCase();
  return text === 'true' || text === 'yes' || text === '1' || text === 'y';
}

function archivedFromCell_(cell, payloadFlag) {
  if (cell === '' || cell == null) return isArchivedFlag_(payloadFlag);
  return isArchivedFlag_(cell);
}

function findRow_(sh, id) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  var want = String(id);
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === want) return i + 2;
  }
  return 0;
}

function readOrders_() {
  var sh = sheet_();
  var last = sh.getLastRow();
  if (last < 2) return [];
  var archivedCol = ensureArchivedHeader_(sh);
  var width = Math.max(HEADERS.length, archivedCol);
  var values = sh.getRange(2, 1, last - 1, width).getValues();
  var orders = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!String(row[0] || '').trim()) continue;
    var payload = {};
    try { payload = JSON.parse(String(row[13] || '{}')); } catch (err) { payload = {}; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
    // Live cells win for the fields the office may edit in the sheet.
    var status = cellText_(row[2]) || payload.status || 'Pending';
    var emailStatus = cellText_(row[11]) || payload.emailStatus || '';
    var updatedAt = cellText_(row[12]) || payload.updatedAt || '';
    var archived = archivedFromCell_(row[archivedCol - 1], payload.archived);
    orders.push({
      id: cellText_(row[0]),
      createdAt: cellText_(row[1]) || payload.createdAt || '',
      status: status,
      employeeName: cellText_(row[3]) || payload.employeeName || '',
      jobName: cellText_(row[4]) || payload.jobName || '',
      jobAddress: cellText_(row[5]) || payload.jobAddress || '',
      poRef: cellText_(row[6]) || payload.poRef || '',
      itemCount: numberOr_(row[7], payload.itemCount || 0),
      total: numberOr_(row[8], payload.total || 0),
      notes: cellText_(row[10]) || payload.notes || '',
      emailStatus: emailStatus,
      updatedAt: updatedAt,
      archived: archived,
      archivedAt: archived ? scrubText_(payload.archivedAt, 80) : '',
      items: Array.isArray(payload.items) ? payload.items : [],
      hasUnpricedItems: !!payload.hasUnpricedItems,
      photoCount: Number(payload.photoCount || 0),
      hasSignature: !!payload.hasSignature,
      photos: [],
      signature: null
    });
  }
  return orders;
}

function rowFromOrder_(order) {
  var payloadObject = compactPayload_(order);
  var payload = sheetJson_(payloadObject);
  return [
    String(payloadObject.id || ''),
    String(payloadObject.createdAt || ''),
    String(payloadObject.status || 'Pending'),
    String(payloadObject.employeeName || ''),
    String(payloadObject.jobName || ''),
    String(payloadObject.jobAddress || ''),
    String(payloadObject.poRef || ''),
    Number(payloadObject.itemCount || 0),
    Number(payloadObject.total || 0),
    clip_(itemsSummary_(payloadObject), CELL_LIMIT),
    scrubText_(payloadObject.notes, CELL_LIMIT),
    String(payloadObject.emailStatus || ''),
    String(payloadObject.updatedAt || payloadObject.createdAt || ''),
    payload
  ];
}

function patchPayload_(sh, rowIndex, changes) {
  var current = {};
  try { current = JSON.parse(String(sh.getRange(rowIndex, 14).getValue() || '{}')); } catch (err) { current = {}; }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  Object.keys(changes).forEach(function (key) { current[key] = changes[key]; });
  sh.getRange(rowIndex, 14).setValue(sheetJson_(compactPayload_(current)));
}

/** Drop photo bytes and keep the JSON under the Sheets cell limit. */
function compactPayload_(order) {
  var photos = order && order.photos;
  var photoCount = Array.isArray(photos) ? photos.length : Number(order && order.photoCount || 0);
  var hasSignature = !!(order && (order.hasSignature || (order.signature && String(order.signature).length)));
  var items = Array.isArray(order && order.items) ? order.items.map(function (it) {
    return {
      name: scrubText_(it && it.name, 300),
      variation: scrubText_(it && it.variation, 200),
      sku: scrubText_(it && it.sku, 64),
      qty: it && it.qty,
      price: it && it.price != null ? it.price : null,
      lineTotal: it && it.lineTotal != null ? it.lineTotal : null,
      custom: !!(it && it.custom)
    };
  }) : [];
  var compact = {
    id: scrubText_(order && order.id, 80),
    createdAt: scrubText_(order && order.createdAt, 80),
    status: scrubText_(order && order.status, 40) || 'Pending',
    employeeName: scrubText_(order && order.employeeName, 120),
    jobName: scrubText_(order && order.jobName, 200),
    jobAddress: scrubText_(order && order.jobAddress, 300),
    poRef: scrubText_(order && order.poRef, 100),
    notes: scrubText_(order && order.notes, 4000),
    items: items,
    itemCount: Number(order && order.itemCount || items.reduce(function (sum, it) { return sum + (Number(it.qty) || 0); }, 0)),
    total: Number(order && order.total || 0),
    hasUnpricedItems: !!(order && order.hasUnpricedItems),
    photoCount: photoCount,
    hasSignature: hasSignature,
    emailStatus: scrubText_(order && order.emailStatus, 120),
    updatedAt: scrubText_(order && order.updatedAt, 80),
    archived: isArchivedFlag_(order && order.archived),
    archivedAt: isArchivedFlag_(order && order.archived) ? scrubText_(order && order.archivedAt, 80) : ''
  };
  var json = JSON.stringify(compact);
  while (json.length > CELL_LIMIT && compact.items.length > 1) {
    compact.items.pop();
    compact.truncated = true;
    json = JSON.stringify(compact);
  }
  if (json.length > CELL_LIMIT) {
    compact.notes = clip_(compact.notes, 500);
    json = JSON.stringify(compact);
  }
  if (json.length > CELL_LIMIT) {
    compact.notes = '';
    compact.items = compact.items.slice(0, 1);
    json = JSON.stringify(compact);
  }
  return compact;
}

function itemsSummary_(order) {
  var items = order.items || [];
  if (!items.length) return '';
  return items.map(function (it, i) {
    var name = [it.name, it.variation].filter(Boolean).join(' — ');
    var sku = it.custom ? 'Custom' : (it.sku || '—');
    var line = it.lineTotal == null ? 'TBD' : it.lineTotal;
    return (i + 1) + '. ' + sku + ' | ' + name + ' | Qty ' + it.qty + ' | ' + line;
  }).join('\n');
}

function cellText_(value) {
  if (value instanceof Date) return value.toISOString();
  return value == null ? '' : String(value);
}

function numberOr_(value, fallback) {
  var n = Number(value);
  return isFinite(n) ? n : Number(fallback || 0);
}

function clip_(value, max) {
  var text = value == null ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

/** Never persist a photo or signature data URL in a sheet cell. */
function scrubText_(value, max) {
  var text = clip_(value, max);
  if (text.indexOf('data:image') !== -1 || text.indexOf(';base64,') !== -1) return '';
  return text;
}

function sheetJson_(compact) {
  delete compact.photos;
  delete compact.signature;
  delete compact.attachments;
  var payload = JSON.stringify(compact);
  if (payload.indexOf('data:image') !== -1 || payload.indexOf(';base64,') !== -1) {
    throw new Error('Refusing to store attachment bytes.');
  }
  return payload;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
