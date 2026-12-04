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
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    var body = {};
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (parseErr) {
      return json_({ ok: false, error: 'Invalid JSON' });
    }
    var action = String(body.action || '');
    if (action === 'create') return createOrder_(body.order || body.po || {});
    if (action === 'status') return updateStatus_(body.id, body.status);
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
  if (existing) sh.getRange(existing, 1, 1, HEADERS.length).setValues([row]);
  else sh.appendRow(row);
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

function updateEmailStatus_(id, emailStatus) {
  id = String(id || '');
  emailStatus = String(emailStatus || '').slice(0, 120);
  if (!id) return json_({ ok: false, error: 'PO # is required.' });
  var sh = sheet_();
  var rowIndex = findRow_(sh, id);
  if (!rowIndex) return json_({ ok: false, error: 'Not found' });
  var updatedAt = new Date().toISOString();
  sh.getRange(rowIndex, 12).setValue(emailStatus);
  sh.getRange(rowIndex, 13).setValue(updatedAt);
  patchPayload_(sh, rowIndex, { emailStatus: emailStatus, updatedAt: updatedAt });
  return json_({ ok: true, id: id, emailStatus: emailStatus });
}

function sheet_() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var sh = ss.getSheetByName(TAB_NAME);
  if (!sh) sh = ss.insertSheet(TAB_NAME);
  if (sh.getLastRow() === 0 || !String(sh.getRange(1, 1).getValue() || '').trim()) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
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
  var values = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var orders = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!String(row[0] || '').trim()) continue;
    var payload = {};
    try { payload = JSON.parse(String(row[13] || '{}')); } catch (err) { payload = {}; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
    // Live cells win for the three fields the office may edit in the sheet.
    var status = cellText_(row[2]) || payload.status || 'Pending';
    var emailStatus = cellText_(row[11]) || payload.emailStatus || '';
    var updatedAt = cellText_(row[12]) || payload.updatedAt || '';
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
  var payload = JSON.stringify(payloadObject);
  return [
    String(order.id || ''),
    String(order.createdAt || payloadObject.createdAt || ''),
    String(order.status || 'Pending'),
    String(order.employeeName || ''),
    String(order.jobName || ''),
    String(order.jobAddress || ''),
    String(order.poRef || ''),
    Number(order.itemCount || payloadObject.itemCount || 0),
    Number(order.total || 0),
    clip_(itemsSummary_(payloadObject), CELL_LIMIT),
    clip_(String(order.notes || ''), CELL_LIMIT),
    String(order.emailStatus || ''),
    String(order.updatedAt || order.createdAt || ''),
    payload
  ];
}

function patchPayload_(sh, rowIndex, changes) {
  var current = {};
  try { current = JSON.parse(String(sh.getRange(rowIndex, 14).getValue() || '{}')); } catch (err) { current = {}; }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = {};
  Object.keys(changes).forEach(function (key) { current[key] = changes[key]; });
  var payload = JSON.stringify(compactPayload_(current));
  sh.getRange(rowIndex, 14).setValue(payload);
}

/** Drop photo bytes and keep the JSON under the Sheets cell limit. */
function compactPayload_(order) {
  var photos = order && order.photos;
  var photoCount = Array.isArray(photos) ? photos.length : Number(order && order.photoCount || 0);
  var hasSignature = !!(order && (order.hasSignature || (order.signature && String(order.signature).length)));
  var items = Array.isArray(order && order.items) ? order.items.map(function (it) {
    return {
      name: clip_(it && it.name, 300),
      variation: clip_(it && it.variation, 200),
      sku: clip_(it && it.sku, 64),
      qty: it && it.qty,
      price: it && it.price != null ? it.price : null,
      lineTotal: it && it.lineTotal != null ? it.lineTotal : null,
      custom: !!(it && it.custom)
    };
  }) : [];
  var compact = {
    id: String(order && order.id || ''),
    createdAt: String(order && order.createdAt || ''),
    status: String(order && order.status || 'Pending'),
    employeeName: clip_(order && order.employeeName, 120),
    jobName: clip_(order && order.jobName, 200),
    jobAddress: clip_(order && order.jobAddress, 300),
    poRef: clip_(order && order.poRef, 100),
    notes: clip_(order && order.notes, 4000),
    items: items,
    itemCount: Number(order && order.itemCount || items.reduce(function (sum, it) { return sum + (Number(it.qty) || 0); }, 0)),
    total: Number(order && order.total || 0),
    hasUnpricedItems: !!(order && order.hasUnpricedItems),
    photoCount: photoCount,
    hasSignature: hasSignature,
    emailStatus: clip_(order && order.emailStatus, 120),
    updatedAt: String(order && order.updatedAt || '')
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

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
