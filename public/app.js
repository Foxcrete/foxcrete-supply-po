/* Foxcrete Supply — Purchase Order Request app (no payments) */
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const fmt = (n) => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PAGE = 40;

  let CATALOG = [], byId = new Map(), skuIdx = new Map(), gtinIdx = new Map();
  let cart = JSON.parse(localStorage.getItem('fx_cart') || '[]');
  let shown = PAGE, filtered = [];
  let photos = []; // data URLs
  let poCache = [], poStatusFilter = '', poQuery = '';
  const labelSel = new Set();
  const LS_POS = 'fx_pos';
  // Statuses the office can set, in workflow order. Older saved POs may still say Reviewed.
  const STATUSES = ['Pending', 'Staging', 'Billed', 'Paid'];
  let serverMode = false;

  function isArchived(po) {
    if (!po) return false;
    const value = po.archived;
    return value === true || value === 'true' || value === 1 || value === '1';
  }

  function readLocalPOs() {
    try {
      const list = JSON.parse(localStorage.getItem(LS_POS) || '[]');
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }
  function writeLocalPOs(list) {
    try { localStorage.setItem(LS_POS, JSON.stringify(list)); }
    catch { throw new Error('This browser is out of room for saved POs. Remove an older request or fewer photos, then try again.'); }
  }
  const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
  function nextPoId(list) {
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const prefix = `PO-${ymd}-`;
    const max = list.filter(p => p.id && String(p.id).startsWith(prefix)).reduce((m, p) => Math.max(m, parseInt(String(p.id).slice(prefix.length), 10) || 0), 0);
    return prefix + String(max + 1).padStart(3, '0');
  }
  function localStamp(iso) {
    const d = new Date(iso); const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
  }
  function csvEscape(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function buildCsv(list) {
    const head = ['PO Number', 'Date', 'Status', 'Employee', 'Job / Customer', 'Job Address / #', 'PO Ref', 'Line', 'Item', 'Variation', 'SKU', 'Qty', 'Unit Price', 'Line Total', 'Custom Item', 'PO Total', 'Notes', 'Photos'];
    const rows = [head.join(',')];
    for (const p of [...list].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      const items = p.items && p.items.length ? p.items : [{}];
      items.forEach((it, i) => rows.push([
        p.id, localStamp(p.createdAt), p.status, p.employeeName, p.jobName, p.jobAddress, p.poRef,
        i + 1, it.name, it.variation, it.sku, it.qty, it.price ?? '', it.lineTotal ?? '',
        it.custom ? 'Y' : '', p.total, p.notes, (p.photos || []).length,
      ].map(csvEscape).join(',')));
    }
    return '\uFEFF' + rows.join('\r\n');
  }
  function downloadCsv(text, filename) {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  let sheetUrl = '';
  let sheetConfigPromise = null;
  const SHEET_OUTBOX = 'fx_sheet_outbox';

  function formatSyncClock(date = new Date()) {
    const parts = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(date);
    const get = (type) => (parts.find(part => part.type === type) || {}).value || '';
    return `${get('hour')}:${get('minute')} ${get('dayPeriod')}`.replace(/\s+/g, ' ').trim();
  }
  function syncUpdatedText(date = new Date()) {
    return `Sync updated at ${formatSyncClock(date)}`;
  }
  function setSyncBanner(ok, when = new Date()) {
    const badge = $('#sheetBadge');
    if (!badge) return;
    badge.className = 'mode-note ' + (ok ? 'server' : 'local');
    badge.textContent = ok ? syncUpdatedText(when) : 'Sync unsuccessful';
  }
  function showModeNote() {
    const el = $('#modeNote');
    if (!el) return;
    if (serverMode) {
      el.classList.remove('hidden');
      el.className = 'mode-note server';
      el.textContent = 'Shared server — purchase orders are saved for the whole crew.';
    } else if (sheetUrl) {
      el.classList.add('hidden');
    } else {
      el.classList.remove('hidden');
      el.className = 'mode-note local';
      el.textContent = 'This device only — purchase orders stay in this browser and are not shared with the office.';
    }
  }
  function loadSheetConfig() {
    if (!sheetConfigPromise) {
      sheetConfigPromise = (async () => {
        try {
          const res = await fetch('./sheets-config.json', { cache: 'no-store' });
          if (!res.ok) return '';
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) return '';
          const data = await res.json();
          const url = String(data && data.webAppUrl || '').trim();
          sheetUrl = /^https:\/\/script\.google\.com\//.test(url) ? url : '';
        } catch { sheetUrl = ''; }
        return sheetUrl;
      })();
    }
    return sheetConfigPromise;
  }
  function readOutbox() {
    try {
      const list = JSON.parse(localStorage.getItem(SHEET_OUTBOX) || '[]');
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  }
  function writeOutbox(list) { localStorage.setItem(SHEET_OUTBOX, JSON.stringify(list)); }
  function queueSheetOrder(order) {
    const list = readOutbox().filter(item => item.id !== order.id);
    list.push(order);
    writeOutbox(list);
  }
  function dropQueuedSheetOrder(id) { writeOutbox(readOutbox().filter(item => item.id !== id)); }
  function emailStatusLabel(result) {
    if (!result || result.state === 'timeout') return '';
    if (result.state === 'sent') {
      if (result.emailStatus === 'Emailed' || result.emailStatus === 'Emailed without photos') return result.emailStatus;
      return result.withFiles ? 'Emailed' : 'Emailed without photos';
    }
    return 'Email failed';
  }
  function rememberEmailStatus(po, label) {
    if (!po || !label) return;
    po.emailStatus = label;
    try {
      const list = readLocalPOs();
      const saved = list.find(item => item.id === po.id);
      if (saved) {
        saved.emailStatus = label;
        writeLocalPOs(list);
      }
      const queued = readOutbox();
      const pending = queued.find(item => item.id === po.id);
      if (pending) {
        pending.emailStatus = label;
        writeOutbox(queued);
      }
    } catch { /* the receipt still shows the email result */ }
  }
  function compactSheetOrder(po, emailStatus) {
    const items = (po.items || []).map(it => ({
      name: String(it.name || '').slice(0, 300),
      variation: String(it.variation || '').slice(0, 200),
      sku: String(it.sku || '').slice(0, 64),
      qty: it.qty,
      price: it.price ?? null,
      lineTotal: it.lineTotal ?? null,
      custom: !!it.custom,
    }));
    const order = {
      id: po.id,
      createdAt: po.createdAt,
      status: po.status || 'Pending',
      employeeName: String(po.employeeName || '').slice(0, 120),
      jobName: String(po.jobName || '').slice(0, 200),
      jobAddress: String(po.jobAddress || '').slice(0, 300),
      poRef: String(po.poRef || '').slice(0, 100),
      notes: String(po.notes || '').slice(0, 4000),
      items,
      itemCount: po.itemCount || items.reduce((sum, it) => sum + (Number(it.qty) || 0), 0),
      total: po.total,
      hasUnpricedItems: !!po.hasUnpricedItems,
      photoCount: Array.isArray(po.photos) ? po.photos.length : Number(po.photoCount || 0),
      hasSignature: !!(po.signature || po.hasSignature),
      emailStatus: emailStatus || po.emailStatus || '',
      updatedAt: po.updatedAt || new Date().toISOString(),
      archived: isArchived(po),
      archivedAt: isArchived(po) ? String(po.archivedAt || '').slice(0, 80) : '',
    };
    let json = JSON.stringify(order);
    while (json.length > 45000 && order.items.length > 1) {
      order.items.pop();
      order.truncated = true;
      json = JSON.stringify(order);
    }
    if (json.length > 45000) {
      order.notes = order.notes.slice(0, 500);
      json = JSON.stringify(order);
    }
    if (json.length > 45000) order.notes = '';
    return order;
  }
  async function postJson(body, timeoutMs) {
    const url = await loadSheetConfig();
    if (!url) return { ok: false, skipped: true, message: '' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, error: text.slice(0, 180) || 'Sync did not answer.' }; }
      if (!res.ok || data.ok === false) {
        const message = data.error || data.message || (body && body.action === 'send_email' ? 'Email did not send.' : 'Sync did not save this PO.');
        return { ok: false, message, tooLarge: /attachments are too large/i.test(String(message)), data };
      }
      return { ok: true, data };
    } catch (e) {
      const timeout = e.name === 'AbortError';
      return { ok: false, timeout, message: timeout ? 'Sync timed out.' : (e.message || 'Network error') };
    } finally { clearTimeout(timer); }
  }
  async function postSheet(body) { return postJson(body, 20000); }
  async function backupToSheet(po, emailResult) {
    const label = emailResult ? emailStatusLabel(emailResult) : (po.emailStatus || '');
    const order = compactSheetOrder(po, label);
    const result = await postSheet({ action: 'create', order });
    if (result.skipped) return result;
    if (result.ok) dropQueuedSheetOrder(order.id);
    else queueSheetOrder(order);
    const list = readLocalPOs();
    const saved = list.find(item => item.id === po.id);
    if (saved) { saved.sheetSynced = !!result.ok; saved.emailStatus = order.emailStatus; writeLocalPOs(list); }
    return result;
  }
  async function pushSheetStatus(po) {
    const statusResult = await postSheet({ action: 'status', id: po.id, status: po.status });
    if (statusResult.ok || statusResult.skipped) return statusResult;
    if (/not found/i.test(statusResult.message || '')) return backupToSheet(po);
    return statusResult;
  }
  async function pushSheetArchive(po) {
    const result = await postSheet({ action: 'archive', id: po.id, archived: isArchived(po) });
    if (result.ok || result.skipped) return result;
    if (/not found/i.test(result.message || '')) return backupToSheet(po);
    return result;
  }
  async function parseCatalog(res) {
    if (!res || !res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return null;
    try {
      const data = await res.json();
      if (data && Array.isArray(data.items)) return data;
    } catch { /* GitHub Pages and other static hosts return HTML or empty bodies */ }
    return null;
  }
  function saveLocalPO(b) {
    const employeeName = String(b.employeeName || '').trim().slice(0, 120);
    const jobName = String(b.jobName || '').trim().slice(0, 200);
    const items = (Array.isArray(b.items) ? b.items.slice(0, 500) : []).map(it => {
      const qty = Math.max(1, Math.min(100000, Math.round(Number(it.qty) || 1)));
      const price = it.price == null || it.price === '' ? null : money(it.price);
      return {
        id: String(it.id || '').slice(0, 64),
        name: String(it.name || 'Item').trim().slice(0, 300) || 'Item',
        variation: String(it.variation || '').trim().slice(0, 200),
        sku: String(it.sku || '').trim().slice(0, 64),
        gtin: String(it.gtin || '').trim().slice(0, 64),
        qty, price,
        lineTotal: price == null ? null : money(price * qty),
        custom: !!it.custom,
      };
    });
    const list = readLocalPOs();
    const po = {
      id: nextPoId(list),
      createdAt: new Date().toISOString(),
      status: 'Pending',
      employeeName, jobName,
      jobAddress: String(b.jobAddress || '').trim().slice(0, 300),
      poRef: String(b.poRef || '').trim().slice(0, 100),
      notes: String(b.notes || '').trim().slice(0, 2000),
      items,
      itemCount: items.reduce((s, i) => s + i.qty, 0),
      total: money(items.reduce((s, i) => s + (i.lineTotal || 0), 0)),
      hasUnpricedItems: items.some(i => i.price == null),
      photos: (Array.isArray(b.photos) ? b.photos.slice(0, 10) : []).filter(p => typeof p === 'string' && p.startsWith('data:image/')),
      signature: (typeof b.signature === 'string' && b.signature.startsWith('data:image/')) ? b.signature : null,
    };
    list.push(po);
    writeLocalPOs(list);
    return po;
  }
  async function exportCsv() {
    const filename = `foxcrete-po-requests-${new Date().toISOString().slice(0, 10)}.csv`;
    try {
      if (serverMode) {
        const res = await fetch('/api/pos/export.csv');
        if (!res.ok) throw new Error('Export failed');
        downloadCsv(await res.text(), filename);
        return;
      }
      downloadCsv(buildCsv(readLocalPOs()), filename);
    } catch (ex) { toast(ex.message || 'Export failed', true); }
  }

  // ---------- toast ----------
  let toastT;
  function toast(msg, bad = false) {
    const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (bad ? ' bad' : '');
    clearTimeout(toastT); toastT = setTimeout(() => t.className = 'toast', 2200);
  }

  // ---------- catalog ----------
  const normCode = (c) => String(c || '').trim().toUpperCase();
  const stripZeros = (c) => c.replace(/^0+/, '');
  async function loadCatalog() {
    const data = await fetchCatalogData();
    showModeNote();
    installCatalog(data);
    await loadSyncNote();
    pullSharedPins().catch(() => {});
  }
  async function fetchCatalogData() {
    let data = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch('/api/catalog', { headers: { Accept: 'application/json' }, cache: 'no-store', signal: ctrl.signal });
      data = await parseCatalog(res);
    } catch { data = null; }
    finally { clearTimeout(timer); }
    if (data) { serverMode = true; return data; }
    serverMode = false;
    const res = await fetch('./catalog.json', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    data = await parseCatalog(res);
    if (!data) throw new Error('catalog unavailable');
    return data;
  }
  function installCatalog(data) {
    const keepCat = $('#catFilter') ? $('#catFilter').value : '';
    const keepLabel = $('#labelCat') ? $('#labelCat').value : '';
    CATALOG = data.items || [];
    byId.clear(); skuIdx.clear(); gtinIdx.clear();
    for (const it of CATALOG) {
      it._q = [it.name, it.variation, it.sku, it.gtin, it.vendor, it.category].join(' ').toLowerCase();
      byId.set(it.id, it);
      if (it.sku) skuIdx.set(normCode(it.sku), it);
      if (it.gtin) gtinIdx.set(stripZeros(normCode(it.gtin)), it);
    }
    const opts = `<option value="">All categories</option>` + (data.categories || []).map(c => `<option value="${esc(c.name)}">${esc(c.name)} (${c.count})</option>`).join('');
    if ($('#catFilter')) $('#catFilter').innerHTML = opts;
    if ($('#labelCat')) $('#labelCat').innerHTML = opts;
    if ($('#catFilter') && [...$('#catFilter').options].some(o => o.value === keepCat)) $('#catFilter').value = keepCat;
    if ($('#labelCat') && [...$('#labelCat').options].some(o => o.value === keepLabel)) $('#labelCat').value = keepLabel;
    applyFilter(); renderLabelPicker(); renderCart();
  }
  function formatSyncCT(iso) {
    const when = new Date(iso);
    if (Number.isNaN(when.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago',
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(when);
    const get = (type) => (parts.find(part => part.type === type) || {}).value || '';
    const stamp = `${get('month')} ${get('day')}, ${get('hour')}:${get('minute')} ${get('dayPeriod')}`.trim();
    return stamp.replace(/\s+/g, ' ');
  }
  let catalogSyncedAt = '';
  function showStockNote(meta, failed) {
    const el = $('#syncNote');
    if (!el) return;
    el.classList.remove('hidden');
    if (failed) {
      el.className = 'sync-note bad';
      el.textContent = 'Sync unsuccessful';
      return;
    }
    const stamp = formatSyncCT(meta && meta.syncedAt);
    if (!stamp) return;
    catalogSyncedAt = meta.syncedAt;
    el.className = 'sync-note';
    el.textContent = `Stock synced ${stamp} CT`;
  }
  async function fetchFreshJson(path) {
    const url = `${path}${path.includes('?') ? '&' : '?'}_=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return null;
    try { return await res.json(); } catch { return null; }
  }
  async function readCatalogMeta() {
    const meta = await fetchFreshJson('./catalog-meta.json');
    return meta && meta.syncedAt ? meta : null;
  }
  async function loadSyncNote() {
    try { showStockNote(await readCatalogMeta(), false); } catch { /* no stock file yet */ }
  }
  function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
  async function waitForNewerStock(previous) {
    const deadline = Date.now() + 90000;
    const previousMs = previous ? new Date(previous).getTime() : 0;
    while (Date.now() < deadline) {
      await sleep(5000);
      const meta = await readCatalogMeta();
      const nextMs = meta ? new Date(meta.syncedAt).getTime() : 0;
      if (meta && nextMs && (!previous || nextMs > previousMs)) return meta;
    }
    return null;
  }
  async function reloadPublicCatalog() {
    const data = await fetchFreshJson('./catalog.json');
    if (data && Array.isArray(data.items)) installCatalog(data);
    return data;
  }
  function lookupCode(raw) {
    let c = normCode(raw);
    if (!c) return null;
    // Shelf QR labels may encode "FOXCRETE:SKU" or a URL with ?sku=
    const m = /[?&]SKU=([^&]+)/i.exec(raw) || /^FOXCRETE:(.+)$/i.exec(c);
    if (m) c = normCode(decodeURIComponent(m[1]));
    return skuIdx.get(c) || gtinIdx.get(stripZeros(c)) || (/^\d+$/.test(c) && skuIdx.get(stripZeros(c))) || null;
  }

  const PIN_KEY = 'fx_pins';
  let pins = new Set();
  try { pins = new Set(JSON.parse(localStorage.getItem(PIN_KEY) || '[]')); } catch { pins = new Set(); }
  function pinKey(it) { const sku = String(it && it.sku || '').trim(); return sku || (it && it.id) || ''; }
  function isPinned(it) { return pins.has(pinKey(it)); }
  function savePins() { localStorage.setItem(PIN_KEY, JSON.stringify([...pins])); }
  function replacePins(list) {
    const next = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      const key = String(item || '').trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      next.push(key);
    }
    pins = new Set(next);
    savePins();
    applyFilter();
  }
  let pinPushGen = 0;
  async function fetchSharedPins() {
    const url = await loadSheetConfig();
    if (!url) return null;
    const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}type=pins`, { cache: 'no-store' });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { return null; }
    if (!res.ok || !data || data.ok !== true || !Array.isArray(data.pinned)) return null;
    return data;
  }
  async function pullSharedPins() {
    const data = await fetchSharedPins();
    if (!data) return false;
    replacePins(data.pinned);
    return true;
  }
  async function pushPins() {
    const gen = ++pinPushGen;
    const snapshot = [...pins];
    const result = await postSheet({ action: 'set_pins', pinned: snapshot });
    if (gen !== pinPushGen || result.skipped) return;
    if (!result.ok) toast('Sync unsuccessful', true);
  }
  function showSyncingStock() {
    const el = $('#syncNote');
    if (!el) return;
    el.classList.remove('hidden');
    el.className = 'sync-note';
    el.textContent = 'Syncing stock…';
  }
  async function syncCatalogNow() {
    const btn = $('#catalogSync');
    if (btn) btn.disabled = true;
    if (!catalogSyncedAt) {
      const current = await readCatalogMeta();
      if (current) catalogSyncedAt = current.syncedAt;
    }
    const previous = catalogSyncedAt;
    showSyncingStock();
    pullSharedPins().catch(() => {});
    const trigger = await postSheet({ action: 'sync_stock' });
    if (!trigger.ok) {
      try { await reloadPublicCatalog(); await readCatalogMeta(); } catch {}
      showStockNote(null, true);
      if (btn) btn.disabled = false;
      return;
    }
    const meta = await waitForNewerStock(previous);
    try { await reloadPublicCatalog(); } catch {}
    if (!meta) {
      try { await readCatalogMeta(); } catch {}
      showStockNote(null, true);
    } else {
      showStockNote(meta, false);
      toast('Stock synced');
    }
    if (btn) btn.disabled = false;
  }
  function togglePin(it) {
    const key = pinKey(it);
    if (!key) return;
    if (pins.has(key)) pins.delete(key); else pins.add(key);
    savePins();
    applyFilter();
    toast(pins.has(key) ? `Pinned ${it.name}` : `Unpinned ${it.name}`);
    pushPins();
  }
  function matches(it, terms, cat, stock) {
    if (cat && it.category !== cat) return false;
    if (stock && !(it.qty > 0)) return false;
    return terms.every(t => it._q.includes(t));
  }
  function applyFilter() {
    const q = $('#search').value.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const cat = $('#catFilter').value, stock = $('#inStock').checked;
    // exact code hit floats to the top of its group; pinned matches stay first
    const exact = q ? lookupCode(q) : null;
    filtered = CATALOG.filter(it => matches(it, terms, cat, stock));
    if (exact && !filtered.includes(exact)) filtered.unshift(exact);
    else if (exact) filtered = [exact, ...filtered.filter(i => i !== exact)];
    const pinned = [], rest = [];
    for (const it of filtered) (isPinned(it) ? pinned : rest).push(it);
    filtered = pinned.concat(rest);
    shown = PAGE; renderProducts();
  }
  function stockBadge(it) {
    if (it.qty == null) return '<span class="stock unk">Stock ?</span>';
    return it.qty > 0 ? `<span class="stock">${it.qty} in stock</span>` : '<span class="stock out">Out of stock</span>';
  }
  function cartQty(id) { const l = cart.find(c => c.id === id); return l ? l.qty : 0; }
  function pinButton(it) {
    const on = isPinned(it);
    return `<button type="button" class="pin-btn${on ? ' on' : ''}" data-pin="${esc(it.id)}" aria-pressed="${on ? 'true' : 'false'}" aria-label="${on ? 'Unpin' : 'Pin'} ${esc(it.name)}">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M9 3.5h6l-1.1 6.2 3.1 2.3H7l3.1-2.3L9 3.5z" class="pin-head-shape"/><path d="M12 12v8.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
    </button>`;
  }
  function cardHTML(it) {
    const q = cartQty(it.id);
    const ctl = q ? `<div class="qty" data-id="${it.id}"><button data-act="dec" aria-label="Decrease">−</button><input value="${q}" inputmode="numeric" data-act="set" aria-label="Quantity"><button data-act="inc" aria-label="Increase">+</button></div>`
                  : `<button class="add-btn" data-act="add" data-id="${it.id}">Add to Cart</button>`;
    return `<div class="card${isPinned(it) ? ' pinned' : ''}" data-card="${it.id}">
      <div class="card-top"><div class="cat">${esc(it.category)}</div>${pinButton(it)}</div>
      <div class="name">${esc(it.name)}</div>
      ${it.variation ? `<div class="var">${esc(it.variation)}</div>` : ''}
      <div class="meta"><span>SKU <b>${esc(it.sku || '—')}</b></span>${it.gtin ? `<span>UPC <b>${esc(it.gtin)}</b></span>` : ''}${it.vendor ? `<span>${esc(it.vendor)}</span>` : ''}</div>
      <div class="card-foot"><div>${it.price != null ? `<div class="price">${fmt(it.price)}</div>` : '<div class="price tbd">Price TBD</div>'}${stockBadge(it)}</div>${ctl}</div>
    </div>`;
  }
  function renderProducts() {
    const list = filtered.slice(0, shown);
    let html = '';
    if (!list.length) html = '<div class="empty">No items match. Try another search or add a custom item.</div>';
    else {
      let markedRest = false;
      list.forEach((it, i) => {
        const pinned = isPinned(it);
        if (i === 0 && pinned) html += '<div class="pin-head">Pinned</div>';
        if (!pinned && !markedRest && list.some(isPinned)) { html += '<div class="pin-head quiet">All items</div>'; markedRest = true; }
        html += cardHTML(it);
      });
    }
    $('#productList').innerHTML = html;
    const pinCount = filtered.filter(isPinned).length;
    $('#resultCount').textContent = `${filtered.length.toLocaleString()} of ${CATALOG.length.toLocaleString()} items${pinCount ? ` · ${pinCount} pinned` : ''}`;
    $('#loadMore').classList.toggle('hidden', shown >= filtered.length);
  }
  function refreshCard(id) {
    const el = $(`[data-card="${CSS.escape(id)}"]`);
    if (el && byId.has(id)) el.outerHTML = cardHTML(byId.get(id));
  }

  // ---------- cart ----------
  function saveCart() { localStorage.setItem('fx_cart', JSON.stringify(cart)); renderCart(); }
  function addToCart(it, n = 1) {
    let l = cart.find(c => c.id === it.id);
    if (l) l.qty += n; else cart.push({ id: it.id, name: it.name, variation: it.variation || '', sku: it.sku || '', gtin: it.gtin || '', price: it.price, qty: n, custom: !!it.custom });
    saveCart(); refreshCard(it.id);
    return cart.find(c => c.id === it.id).qty;
  }
  function setQty(id, q) {
    q = Math.max(0, Math.round(Number(q) || 0));
    if (q === 0) cart = cart.filter(c => c.id !== id); else { const l = cart.find(c => c.id === id); if (l) l.qty = q; }
    saveCart(); refreshCard(id);
  }
  const cartTotals = () => ({ count: cart.reduce((s, l) => s + l.qty, 0), total: cart.reduce((s, l) => s + (l.price != null ? l.price * l.qty : 0), 0), unpriced: cart.some(l => l.price == null) });
  function renderCart() {
    const t = cartTotals();
    $('#cartCount').textContent = t.count; $('#cartTotal').textContent = fmt(t.total);
    $('#cartBar').classList.toggle('hidden', !t.count);
    $('#navBadge').textContent = t.count; $('#navBadge').classList.toggle('hidden', !t.count);
    $('#drawerTotal').textContent = fmt(t.total);
    $('#unpricedNote').classList.toggle('hidden', !t.unpriced);
    $('#cartItems').innerHTML = cart.length ? cart.map(l => `<div class="cart-line">
        <div class="info"><div class="n">${esc(l.name)}${l.variation ? ' — ' + esc(l.variation) : ''}</div>
        <div class="s">${l.custom ? 'Custom item' : 'SKU ' + esc(l.sku)} · ${l.price != null ? fmt(l.price) + ' ea' : 'Price TBD'}</div>
        <button class="rm" data-rm="${esc(l.id)}">Remove</button></div>
        <div class="qty" data-id="${esc(l.id)}"><button data-act="dec">−</button><input value="${l.qty}" inputmode="numeric" data-act="set"><button data-act="inc">+</button></div>
        <div class="lt">${l.price != null ? fmt(l.price * l.qty) : 'TBD'}</div></div>`).join('')
      : '<div class="empty">Your cart is empty. Search or scan items to add them.</div>';
  }
  function qtyHandler(e) {
    const btn = e.target.closest('[data-act]'); if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'add') { const it = byId.get(btn.dataset.id); addToCart(it); toast(`Added ${it.name}`); return; }
    const box = btn.closest('.qty'); if (!box) return;
    const id = box.dataset.id, cur = cartQty(id);
    if (act === 'inc') setQty(id, cur + 1);
    if (act === 'dec') setQty(id, cur - 1);
  }
  function qtyInput(e) { if (e.target.dataset.act === 'set') setQty(e.target.closest('.qty').dataset.id, e.target.value); }

  // ---------- drawers/modals ----------
  function open(id) { $('#' + id).classList.add('open'); $('#' + id).setAttribute('aria-hidden', 'false'); }
  function close(id) { $('#' + id).classList.remove('open'); $('#' + id).setAttribute('aria-hidden', 'true'); if (id === 'scannerModal') stopScanner(); }
  document.addEventListener('click', e => {
    const c = e.target.closest('[data-close]'); if (c) close(c.dataset.close);
    if (e.target.classList.contains('drawer') || e.target.classList.contains('modal')) close(e.target.id);
  });
  function openCart() { renderCart(); open('cartDrawer'); setTimeout(sizeSig, 50); }

  // ---------- tabs ----------
  function showTab(name) {
    if (name === 'cart') { openCart(); return; }
    $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
    $$('.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    if (name === 'office') loadPOs();
    if (name === 'labels') renderLabelSheet();
    window.scrollTo(0, 0);
  }

  // ---------- scanner ----------
  let scanner = null, lastCode = '', lastAt = 0;
  function handleCode(code, source) {
    const now = Date.now();
    if (code === lastCode && now - lastAt < 2000) return; // debounce repeated frames
    lastCode = code; lastAt = now;
    const it = lookupCode(code);
    const st = $('#scanStatus');
    if (it) {
      const q = addToCart(it);
      st.className = 'scan-status ok'; st.textContent = `✔ ${it.name}${it.variation ? ' — ' + it.variation : ''} (qty ${q})`;
      toast(`✔ Added ${it.name} · qty ${q}`);
      if (navigator.vibrate) navigator.vibrate(80);
    } else {
      st.className = 'scan-status bad'; st.textContent = `No item found for “${code}”. Try the manual box or add a custom item.`;
      toast(`No match for ${code}`, true);
    }
  }
  async function startScanner() {
    open('scannerModal');
    $('#scanStatus').className = 'scan-status'; $('#scanStatus').textContent = 'Point the camera at a shelf QR label or product barcode.';
    if (!window.Html5Qrcode) { $('#scanStatus').textContent = 'Scanner library failed to load — use manual entry below.'; return; }
    try {
      const F = Html5QrcodeSupportedFormats;
      scanner = new Html5Qrcode('reader', { formatsToSupport: [F.QR_CODE, F.UPC_A, F.UPC_E, F.EAN_13, F.EAN_8, F.CODE_128, F.CODE_39], verbose: false });
      await scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: (w, h) => ({ width: Math.min(w * 0.85, 320), height: Math.min(h * 0.6, 200) }) },
        (text) => handleCode(text, 'camera'), () => {});
    } catch (err) {
      $('#scanStatus').className = 'scan-status bad';
      $('#scanStatus').textContent = 'Camera unavailable (' + (err && err.name || err) + '). Use manual SKU / barcode entry below.';
      scanner = null;
    }
  }
  async function stopScanner() { if (scanner) { try { await scanner.stop(); scanner.clear(); } catch {} scanner = null; } }

  // ---------- photos ----------
  function resizeImage(file, max = 1280) {
    return new Promise((resolve, reject) => {
      const img = new Image(), url = URL.createObjectURL(file);
      img.onload = () => {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = reject; img.src = url;
    });
  }
  function renderPhotos() {
    $('#photoPreview').innerHTML = photos.map((p, i) => `<div class="ph"><img src="${p}" alt="Photo ${i + 1}"><button type="button" data-rmphoto="${i}" aria-label="Remove">×</button></div>`).join('');
  }

  // ---------- signature ----------
  const sig = $('#sigPad'); const sctx = sig.getContext('2d'); let drawing = false, signed = false;
  function sizeSig() {
    const r = sig.getBoundingClientRect(); if (!r.width) return;
    const d = window.devicePixelRatio || 1;
    if (sig.width === Math.round(r.width * d)) return;
    sig.width = Math.round(r.width * d); sig.height = Math.round(r.height * d);
    sctx.scale(d, d); sctx.lineWidth = 2.5; sctx.lineCap = 'round'; sctx.lineJoin = 'round'; sctx.strokeStyle = '#111827'; signed = false;
  }
  const pt = (e) => { const r = sig.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  sig.addEventListener('pointerdown', e => { sizeSig(); drawing = true; sig.setPointerCapture(e.pointerId); const [x, y] = pt(e); sctx.beginPath(); sctx.moveTo(x, y); });
  sig.addEventListener('pointermove', e => { if (!drawing) return; const [x, y] = pt(e); sctx.lineTo(x, y); sctx.stroke(); signed = true; });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => sig.addEventListener(ev, () => drawing = false));
  $('#sigClear').onclick = () => { sctx.clearRect(0, 0, sig.width, sig.height); signed = false; };

  // ---------- email billing (Apps Script web app, same endpoint as the PO backup) ----------
  const BILLING = 'billing@foxcretesupply.com';
  // Decoded image bytes. Base64 makes the JSON larger. Gmail allows 25 MB of
  // attachments and Apps Script accepts about 50 MB in a POST; staying near
  // 3.5 MB keeps a phone request inside the 90s send timeout.
  const MAX_ATTACH_BYTES = Math.floor(3.5 * 1024 * 1024);
  const EMAIL_TIMEOUT_MS = 90000;

  function emailSubject(po) {
    const money = po.hasUnpricedItems ? `${fmt(po.total)} + TBD` : fmt(po.total);
    return `Foxcrete Supply PO Request ${po.id} — ${po.jobName} (${money})`;
  }
  function formatCT(iso) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago',
      year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
    }).format(new Date(iso));
  }
  function lineItemsText(po) {
    return (po.items || []).map((it, i) => {
      const name = [it.name, it.variation].filter(Boolean).join(' — ');
      const sku = it.custom ? 'Custom' : (it.sku || '—');
      const unit = it.price == null ? 'TBD' : fmt(it.price);
      const line = it.lineTotal == null ? 'TBD' : fmt(it.lineTotal);
      return `${i + 1}. SKU ${sku} | ${name} | Qty ${it.qty} | ${unit} | ${line}`;
    }).join('\n');
  }
  function dataUrlByteSize(dataUrl) {
    const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl || '');
    if (!m) return -1;
    const b64 = m[1].replace(/\s/g, '');
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
  }
  function recompressDataUrl(dataUrl, maxEdge, quality) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const edge = Math.max(img.width, img.height) || 1;
        const scale = Math.min(1, maxEdge / edge);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve('');
      img.src = dataUrl;
    });
  }
  async function fitImage(dataUrl, budget) {
    const size = dataUrlByteSize(dataUrl);
    if (size < 0) return '';
    if (size <= budget) return dataUrl;
    const steps = [[1280, 0.72], [1024, 0.64], [800, 0.58], [640, 0.5], [480, 0.45]];
    let current = dataUrl;
    for (const [edge, quality] of steps) {
      current = await recompressDataUrl(current, edge, quality);
      if (!current) break;
      const next = dataUrlByteSize(current);
      if (next >= 0 && next <= budget) return current;
    }
    return '';
  }
  async function collectEmailImages(po) {
    const photos = [];
    let used = 0;
    let omitted = false;
    const incoming = (Array.isArray(po.photos) ? po.photos : []).filter(url => typeof url === 'string' && url.startsWith('data:image/')).slice(0, 10);
    for (const url of incoming) {
      const room = MAX_ATTACH_BYTES - used;
      if (room < 256) { omitted = true; continue; }
      const fitted = await fitImage(url, room);
      const size = dataUrlByteSize(fitted);
      if (!fitted || size < 0 || size > room) { omitted = true; continue; }
      photos.push(fitted);
      used += size;
    }
    let signature = (typeof po.signature === 'string' && po.signature.startsWith('data:image/')) ? po.signature : null;
    if (signature) {
      const room = MAX_ATTACH_BYTES - used;
      const fitted = room >= 256 ? await fitImage(signature, room) : '';
      const size = dataUrlByteSize(fitted);
      if (!fitted || size < 0 || size > room) {
        signature = null;
        omitted = true;
      } else {
        signature = fitted;
        used += size;
      }
    }
    if (incoming.length > photos.length) omitted = true;
    return { photos, signature, omitted };
  }
  function attachmentNote(packed) {
    if (!packed.omitted) return '';
    if (packed.photos.length || packed.signature) return 'Some photos were left off to stay under the email size limit. They are still saved on this PO.';
    return 'Photo and signature files could not be attached. They are still saved on this PO.';
  }
  function emailOrder(po, packed, note) {
    return {
      id: po.id,
      createdAt: po.createdAt,
      employeeName: po.employeeName || '',
      jobName: po.jobName || '',
      jobAddress: po.jobAddress || '',
      poRef: po.poRef || '',
      notes: po.notes || '',
      items: (po.items || []).map(it => ({
        name: it.name || '',
        variation: it.variation || '',
        sku: it.sku || '',
        qty: it.qty,
        price: it.price ?? null,
        lineTotal: it.lineTotal ?? null,
        custom: !!it.custom,
      })),
      itemCount: po.itemCount,
      total: po.total,
      hasUnpricedItems: !!po.hasUnpricedItems,
      photos: packed.photos,
      signature: packed.signature || null,
      attachmentNote: note || '',
    };
  }
  function sentResult(result, packed) {
    const data = result.data || {};
    const photosAttached = data.photosAttached == null ? packed.photos.length : Number(data.photosAttached) || 0;
    return {
      state: 'sent',
      withFiles: photosAttached > 0,
      omitted: !!(packed.omitted || data.omitted || (packed.photos.length > 0 && photosAttached === 0)),
      emailStatus: data.emailStatus,
      rowUpdated: data.rowUpdated !== false,
    };
  }
  async function emailPO(po) {
    const url = await loadSheetConfig();
    if (!url) return { state: 'failed', message: 'Email is not set up yet. This PO is saved.' };
    const packed = await collectEmailImages(po);
    const first = await postJson({ action: 'send_email', order: emailOrder(po, packed, attachmentNote(packed)) }, EMAIL_TIMEOUT_MS);
    if (first.timeout) return { state: 'timeout', message: 'The email may still be sending.' };
    if (first.ok) return sentResult(first, packed);
    const hadFiles = packed.photos.length > 0 || !!packed.signature;
    if (first.tooLarge && hadFiles) {
      const bare = { photos: [], signature: null, omitted: true };
      const second = await postJson({
        action: 'send_email',
        order: emailOrder(po, bare, 'Photo and signature files could not be attached. They are still saved on this PO.'),
      }, EMAIL_TIMEOUT_MS);
      if (second.timeout) return { state: 'timeout', message: 'The email may still be sending.' };
      if (second.ok) return sentResult(second, bare);
      return { state: 'failed', message: second.message || first.message || 'Email did not send.' };
    }
    return { state: 'failed', message: first.message || 'Email did not send.' };
  }
  function mailtoHref(po) {
    const body = [
      `PO Number: ${po.id}`,
      `Date/Time (CT): ${formatCT(po.createdAt)}`,
      `Employee Name: ${po.employeeName || ''}`,
      `Job / Customer Name: ${po.jobName || ''}`,
      `Job Address / #: ${po.jobAddress || ''}`,
      `PO Reference #: ${po.poRef || ''}`,
      `Notes: ${po.notes || ''}`,
      '',
      lineItemsText(po),
      '',
      `Estimated Total: ${fmt(po.total)}${po.hasUnpricedItems ? ' (plus Price TBD items)' : ''}`,
      'No payment collected.',
    ].join('\n');
    return `mailto:${BILLING}?subject=${encodeURIComponent(emailSubject(po))}&body=${encodeURIComponent(body.slice(0, 1800))}`;
  }
  function bindEmailRetry(po) {
    const button = $('#retryEmail');
    if (!button) return;
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = 'Sending…';
      const next = await emailPO(po).catch(e => ({ state: 'failed', message: e.message || 'Email did not send.' }));
      const label = emailStatusLabel(next);
      if (label) rememberEmailStatus(po, label);
      paintEmailStatus(po, next);
      if (sheetUrl && label && (next.state !== 'sent' || next.rowUpdated === false)) {
        postSheet({ action: 'email_status', id: po.id, emailStatus: label });
      }
    };
  }
  function paintEmailStatus(po, result) {
    const el = $('#emailStatus');
    if (!el) return;
    if (result.state === 'sent') {
      el.className = 'email-status ok';
      const extra = result.withFiles && result.omitted
        ? '<div class="email-sub">Some photos were left off to stay under the email size limit. They stay saved on this PO.</div>'
        : (!result.withFiles && result.omitted
          ? '<div class="email-sub">Sent without photo attachments. Photos and the signature stay saved on this PO.</div>'
          : '');
      el.innerHTML = `Emailed to ${esc(BILLING)}${extra}`;
      return;
    }
    const warn = result.state === 'timeout'
      ? `This PO is saved. The email to ${esc(BILLING)} may still be sending. Use Retry Email if it does not arrive.`
      : `This PO is saved, but the email to ${esc(BILLING)} did not send. ${esc(result.message || 'Check the connection and try again.')}`;
    el.className = 'email-status warn';
    el.innerHTML = `<div>${warn}</div>
      <div class="email-actions">
        <button type="button" class="btn btn-amber" id="retryEmail">Retry Email</button>
        <a class="btn btn-ghost" id="openMail" href="${esc(mailtoHref(po))}">Open in Mail App</a>
      </div>`;
    bindEmailRetry(po);
  }
  function paintSheetStatus(po, result) {
    const el = $('#sheetStatus');
    if (!el) return;
    if (!result || result.skipped) { el.className = 'hidden'; el.innerHTML = ''; return; }
    if (result.ok) {
      el.className = 'email-status ok';
      el.textContent = syncUpdatedText();
      return;
    }
    el.className = 'email-status warn';
    el.innerHTML = `<div>Sync unsuccessful</div>
      <div class="email-actions"><button type="button" class="btn btn-amber" id="retrySheet">Retry Sync</button></div>`;
    $('#retrySheet').onclick = async () => {
      const b = $('#retrySheet');
      b.disabled = true; b.textContent = 'Saving…';
      const next = await backupToSheet(po).catch(e => ({ ok: false, message: e.message }));
      paintSheetStatus(po, next);
    };
  }

  // ---------- submit ----------
  async function submitPO(e) {
    e.preventDefault();
    const f = e.target, err = $('#formError');
    const data = Object.fromEntries(new FormData(f).entries());
    const missing = [];
    if (!cart.length) missing.push('add at least one item');
    if (!data.employeeName.trim()) missing.push('Employee Name');
    if (!data.jobName.trim()) missing.push('Job / Customer Name');
    if (missing.length) { err.textContent = 'Please fill in: ' + missing.join(', '); err.classList.remove('hidden'); return; }
    err.classList.add('hidden');
    const btn = $('#submitPO'); btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const body = { ...data, items: cart, photos, signature: signed ? sig.toDataURL('image/png') : null };
      let po;
      if (serverMode) {
        const res = await fetch('/api/pos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        po = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(po.error || 'Submit failed');
      } else {
        po = saveLocalPO(body);
      }
      localStorage.setItem('fx_employee', data.employeeName);
      const ids = cart.map(c => c.id);
      cart = []; saveCart(); ids.forEach(refreshCard);
      photos = []; renderPhotos(); sctx.clearRect(0, 0, sig.width, sig.height); signed = false;
      f.reset(); f.employeeName.value = data.employeeName;
      btn.textContent = 'Syncing…';
      // Express stores photos as /uploads paths. Keep the compressed data URLs so the email and Retry can attach them.
      const mailed = { ...po, photos: body.photos, signature: body.signature };
      const sheetResult = await backupToSheet(mailed).catch(e => ({ ok: false, message: e.message || 'Network error' }));
      btn.textContent = 'Emailing billing…';
      const emailResult = await emailPO(mailed).catch(e => ({ state: 'failed', message: e.message || 'Email did not send.' }));
      const label = emailStatusLabel(emailResult);
      if (label) {
        mailed.emailStatus = label;
        rememberEmailStatus(mailed, label);
        if (emailResult.state !== 'sent' || emailResult.rowUpdated === false) {
          await postSheet({ action: 'email_status', id: mailed.id, emailStatus: label });
        }
      }
      close('cartDrawer'); showReceipt(mailed, emailResult, sheetResult);
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    finally { btn.disabled = false; btn.textContent = 'Submit Purchase Order Request'; }
  }
  function showReceipt(po, emailResult, sheetResult) {
    $('#receiptBody').innerHTML = `<div class="drawer-head"><div><h2>PO Request Submitted</h2><div class="no-pay">No Payment Collected</div></div><button class="icon-btn" data-close="receiptModal">✕</button></div>
      <div class="drawer-body">
        <div style="text-align:center;margin:6px 0 14px"><div style="font-size:44px">✅</div><div class="po-id" style="font-size:24px">${esc(po.id)}</div>${statusBadge(po.status)}</div>
        <div class="po-sub"><b>${esc(po.employeeName)}</b> · ${esc(po.jobName)}${po.jobAddress ? ' · ' + esc(po.jobAddress) : ''}${po.poRef ? ' · Ref ' + esc(po.poRef) : ''}</div>
        <div class="po-sub">${new Date(po.createdAt).toLocaleString()}</div>
        ${poItemsTable(po)}
        <div id="emailStatus"></div>
        <div id="sheetStatus"></div>
        <button class="btn btn-amber wide big" data-close="receiptModal" style="margin-top:14px">Done</button>
      </div>`;
    paintEmailStatus(po, emailResult || { state: 'failed', message: 'Email did not send.' });
    paintSheetStatus(po, sheetResult);
    open('receiptModal');
  }

  // ---------- PO history ----------
  function statusBadge(status) {
    const label = String(status || '');
    const token = label.replace(/[^A-Za-z0-9_-]/g, '') || 'unknown';
    return `<span class="st st-${token}">${esc(label)}</span>`;
  }
  function poItemsTable(po) {
    const items = Array.isArray(po.items) ? po.items : [];
    return `<table style="margin-top:10px"><thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Total</th></tr></thead><tbody>
      ${items.map(i => `<tr><td>${esc(i.name)}${i.variation ? ' — ' + esc(i.variation) : ''}<div class="po-sub">${i.custom ? 'Custom' : 'SKU ' + esc(i.sku)} · ${i.price != null ? fmt(i.price) : 'TBD'}</div></td><td class="r">${i.qty}</td><td class="r">${i.lineTotal != null ? fmt(i.lineTotal) : 'TBD'}</td></tr>`).join('')}
      <tr><th colspan="2">Total${po.hasUnpricedItems ? ' (+ TBD items)' : ''}</th><th class="r">${fmt(po.total)}</th></tr></tbody></table>`;
  }
  function mergeSheetOrders(remote, local) {
    const localById = new Map(local.map(po => [po.id, po]));
    const seen = new Set();
    const merged = remote.map(order => {
      seen.add(order.id);
      const localPo = localById.get(order.id);
      return {
        ...order,
        photos: localPo && Array.isArray(localPo.photos) ? localPo.photos : [],
        signature: localPo && localPo.signature ? localPo.signature : null,
        sheetSynced: true,
      };
    });
    local.forEach(po => { if (!seen.has(po.id)) merged.push({ ...po, sheetSynced: false }); });
    merged.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return merged;
  }
  async function fetchSheetOrders() {
    const res = await fetch(sheetUrl, { cache: 'no-store' });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { throw new Error('Sync did not return purchase orders.'); }
    if (!res.ok || !data || data.ok !== true || !Array.isArray(data.orders)) throw new Error(data.error || 'Could not read synced purchase orders.');
    return data.orders;
  }
  async function loadPOs() {
    $('#poList').innerHTML = '<div class="empty">Loading…</div>';
    await loadSheetConfig();
    const useSheet = !!sheetUrl && !serverMode;
    $('#sheetBar')?.classList.toggle('hidden', !useSheet);
    showModeNote();
    try {
      if (serverMode) {
        const res = await fetch('/api/pos', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !Array.isArray(data)) throw new Error(data.error || 'Could not load purchase orders');
        poCache = data;
      } else if (useSheet) {
        const remote = await fetchSheetOrders();
        poCache = mergeSheetOrders(remote, readLocalPOs());
        setSyncBanner(true);
      } else {
        poCache = readLocalPOs().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      }
      renderPOs();
    } catch (ex) {
      if (useSheet) {
        poCache = readLocalPOs().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        renderPOs();
        setSyncBanner(false);
        return;
      }
      $('#poList').innerHTML = `<div class="empty">${esc(ex.message)}</div>`;
    }
  }
  function poSearchText(p) {
    const when = p.createdAt ? new Date(p.createdAt) : null;
    const bits = [
      p.id, p.status, p.employeeName, p.jobName, p.jobAddress, p.poRef, p.notes,
      p.emailStatus, p.createdAt, p.updatedAt, isArchived(p) ? 'archived' : '', p.archivedAt,
      when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : '',
    ];
    for (const it of p.items || []) bits.push(it.name, it.variation, it.sku, it.gtin, it.qty, it.price, it.lineTotal, it.price != null ? fmt(it.price) : '', it.lineTotal != null ? fmt(it.lineTotal) : '');
    return bits.filter(v => v != null && v !== '').join(' ').toLowerCase();
  }
  function setPoQuery(value) {
    poQuery = value;
    const clear = $('#poSearchClear');
    if (clear) clear.classList.toggle('hidden', !String(value || '').trim());
    if (poCache.length || $('#poList')) renderPOs();
  }
  function archiveButton(p, slot) {
    const archived = isArchived(p);
    const label = archived ? 'Unarchive' : 'Archive';
    return `<button type="button" class="po-archive" data-archive="${archived ? 'false' : 'true'}" data-archive-slot="${slot}">${label}</button>`;
  }
  function archiveStamp(p) {
    if (!isArchived(p) || !p.archivedAt) return '';
    const when = new Date(p.archivedAt);
    if (Number.isNaN(when.getTime())) return '';
    return `<div class="po-sub">Archived ${esc(when.toLocaleString())}</div>`;
  }
  function renderPOs() {
    const terms = poQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const archivedView = poStatusFilter === 'archive';
    const list = poCache.filter(p => {
      const archived = isArchived(p);
      if (archivedView ? !archived : archived) return false;
      if (!archivedView && poStatusFilter && p.status !== poStatusFilter) return false;
      return terms.every(term => poSearchText(p).includes(term));
    });
    const countEl = $('#poResultCount');
    if (countEl) {
      countEl.classList.toggle('hidden', !terms.length);
      countEl.textContent = terms.length ? `${list.length.toLocaleString()} matching purchase order${list.length === 1 ? '' : 's'}` : '';
    }
    const empty = terms.length ? 'No matching purchase orders' : (archivedView ? 'No archived purchase orders.' : 'No purchase order requests yet.');
    $('#poList').innerHTML = list.length ? list.map(p => `<div class="po" data-po="${esc(p.id)}">
      <div class="po-head"><div class="po-main"><div class="po-id">${esc(p.id)}</div><div class="po-sub">${esc(p.jobName)} · ${esc(p.employeeName)}</div><div class="po-sub">${new Date(p.createdAt).toLocaleString()}</div></div>
      <div class="po-side"><div class="po-total">${fmt(p.total)}</div><div>${statusBadge(p.status)}</div><div class="po-sub">${p.itemCount} items</div>${archiveButton(p, 'list')}</div></div>
      <div class="po-body">
        ${p.jobAddress ? `<div class="po-sub">Job: ${esc(p.jobAddress)}</div>` : ''}${p.poRef ? `<div class="po-sub">PO Ref: ${esc(p.poRef)}</div>` : ''}${p.notes ? `<div class="po-sub">Notes: ${esc(p.notes)}</div>` : ''}
        ${poItemsTable(p)}
        ${((p.photos && p.photos.length) || p.signature) ? `<div class="po-photos">${(p.photos || []).map(u => `<a href="${u}" target="_blank"><img src="${u}" alt="photo"></a>`).join('')}${p.signature ? `<img class="sig" src="${p.signature}" alt="signature">` : ''}</div>` : ''}
        ${(!p.photos || !p.photos.length) && (p.photoCount || p.hasSignature) ? `<div class="po-sub">${p.photoCount ? `${p.photoCount} photo${p.photoCount === 1 ? '' : 's'} on the original submission` : ''}${p.hasSignature ? `${p.photoCount ? ' · ' : ''}signature on file` : ''}</div>` : ''}
        ${archiveStamp(p)}
        ${sheetUrl && p.sheetSynced === false ? '<div class="po-sub">Not synced yet.</div>' : ''}
        <div class="seg">${STATUSES.map(s => `<button data-status="${s}" class="${p.status === s ? 'on' : ''}">${s}</button>`).join('')}</div>
        <div class="po-detail-archive">${archiveButton(p, 'detail')}</div>
      </div></div>`).join('') : `<div class="empty">${empty}</div>`;
  }
  async function setStatus(id, status) {
    if (!STATUSES.includes(status)) return toast('Update failed', true);
    let po;
    if (serverMode) {
      const res = await fetch('/api/pos/' + encodeURIComponent(id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) });
      if (!res.ok) return toast('Update failed', true);
      po = await res.json();
    } else {
      const list = readLocalPOs();
      po = list.find(p => p.id === id) || poCache.find(p => p.id === id);
      if (!po) return toast('Update failed', true);
      po.status = status;
      po.updatedAt = new Date().toISOString();
      if (list.some(item => item.id === id)) writeLocalPOs(list.map(item => item.id === id ? po : item));
    }
    const i = poCache.findIndex(p => p.id === id);
    if (i >= 0) poCache[i] = { ...poCache[i], ...po, status, updatedAt: po.updatedAt };
    renderPOs(); $(`[data-po="${CSS.escape(id)}"]`)?.classList.add('open');
    if (sheetUrl && !serverMode) {
      const sheetResult = await pushSheetStatus(poCache[i] || po);
      if (!sheetResult.ok && !sheetResult.skipped) {
        setSyncBanner(false);
        return toast('Sync unsuccessful', true);
      }
      setSyncBanner(true);
    } else if (sheetUrl) {
      postSheet({ action: 'status', id, status });
    }
    toast(`${id} → ${status}`);
  }
  async function setArchived(id, archived) {
    const want = !!archived;
    if (want && !window.confirm(`Archive ${id}? It keeps its current status and moves to Archive.`)) return;
    let po;
    if (serverMode) {
      const res = await fetch('/api/pos/' + encodeURIComponent(id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: want }) });
      if (!res.ok) return toast('Update failed', true);
      po = await res.json();
    } else {
      const list = readLocalPOs();
      po = list.find(p => p.id === id) || poCache.find(p => p.id === id);
      if (!po) return toast('Update failed', true);
      const now = new Date().toISOString();
      po.archived = want;
      po.archivedAt = want ? now : '';
      po.updatedAt = now;
      if (list.some(item => item.id === id)) writeLocalPOs(list.map(item => item.id === id ? po : item));
    }
    const i = poCache.findIndex(p => p.id === id);
    if (i >= 0) poCache[i] = { ...poCache[i], ...po, archived: isArchived(po), archivedAt: po.archivedAt || '', updatedAt: po.updatedAt };
    renderPOs();
    if (sheetUrl && !serverMode) {
      const sheetResult = await pushSheetArchive(i >= 0 ? poCache[i] : po);
      if (!sheetResult.ok && !sheetResult.skipped) {
        setSyncBanner(false);
        return toast('Sync unsuccessful', true);
      }
      setSyncBanner(true);
    } else if (sheetUrl) {
      postSheet({ action: 'archive', id, archived: want });
    }
    toast(want ? `${id} archived` : `${id} unarchived`);
  }

  // ---------- QR labels ----------
  let labelFiltered = [];
  function renderLabelPicker() {
    const terms = $('#labelSearch').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    labelFiltered = CATALOG.filter(it => it.sku && matches(it, terms, $('#labelCat').value, $('#labelInStock').checked));
    const max = 300;
    $('#labelPickList').innerHTML = labelFiltered.slice(0, max).map(it => `<label class="pick"><input type="checkbox" data-lbl="${it.id}" ${labelSel.has(it.id) ? 'checked' : ''}><div><div>${esc(it.name)}${it.variation ? ' — ' + esc(it.variation) : ''}</div><div class="s">SKU ${esc(it.sku)} · ${it.price != null ? fmt(it.price) : 'Price TBD'}</div></div></label>`).join('') || '<div class="empty">No items.</div>';
    $('#labelResultCount').textContent = `${labelFiltered.length} items${labelFiltered.length > max ? ` (showing first ${max})` : ''} · ${labelSel.size} selected`;
    $('#labelCount').textContent = labelSel.size;
  }
  function qrSVG(text) {
    const q = qrcode(0, 'M'); q.addData(text); q.make();
    return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }
  function renderLabelSheet() {
    const items = [...labelSel].map(id => byId.get(id)).filter(Boolean);
    $('#labelSheet').innerHTML = items.length ? items.map(it => `<div class="label"><div class="qr">${qrSVG(it.sku)}</div><div class="lt">
      <div class="lb">FOXCRETE SUPPLY</div><div class="ln">${esc(it.name)}</div>${it.variation ? `<div class="lv">${esc(it.variation)}</div>` : ''}
      <div class="lsku">SKU ${esc(it.sku)}</div><div class="lp">${it.price != null ? fmt(it.price) : 'Ask'}</div></div></div>`).join('')
      : '<div class="empty no-print">Select items above to build a printable label sheet.</div>';
    $('#labelCount').textContent = labelSel.size;
  }

  // ---------- events ----------
  let st; $('#search').addEventListener('input', () => { clearTimeout(st); st = setTimeout(applyFilter, 90); });
  $('#search').addEventListener('keydown', e => { if (e.key === 'Enter') { const it = lookupCode(e.target.value); if (it) { addToCart(it); toast(`✔ Added ${it.name}`); } } });
  $('#catFilter').onchange = applyFilter; $('#inStock').onchange = applyFilter;
  $('#loadMore').onclick = () => { shown += PAGE; renderProducts(); };
  $('#productList').addEventListener('click', e => {
    const pin = e.target.closest('[data-pin]');
    if (pin) { const it = byId.get(pin.dataset.pin); if (it) togglePin(it); return; }
    qtyHandler(e);
  });
  $('#productList').addEventListener('change', qtyInput);
  $('#cartItems').addEventListener('click', e => { const r = e.target.closest('[data-rm]'); if (r) return setQty(r.dataset.rm, 0); qtyHandler(e); });
  $('#cartItems').addEventListener('change', qtyInput);
  $('#openCart').onclick = openCart;
  $('#openScanner').onclick = startScanner; $('#openScanner2').onclick = startScanner;
  $('#catalogSync').onclick = () => syncCatalogNow();
  $('#manualForm').onsubmit = e => { e.preventDefault(); const v = $('#manualCode').value.trim(); if (v) { lastCode = ''; handleCode(v, 'manual'); $('#manualCode').value = ''; } };
  $('#addCustom').onclick = () => { $('#customForm').reset(); open('customModal'); };
  $('#customForm').onsubmit = e => {
    e.preventDefault(); const d = Object.fromEntries(new FormData(e.target).entries());
    if (!d.name.trim()) return;
    addToCart({ id: 'custom-' + Date.now(), name: d.name.trim(), price: d.price === '' ? null : Math.round(parseFloat(d.price) * 100) / 100, custom: true }, Math.max(1, parseInt(d.qty, 10) || 1));
    close('customModal'); toast(`Added custom item: ${d.name.trim()}`);
  };
  $('#photoInput').onchange = async e => {
    for (const f of [...e.target.files].slice(0, 10 - photos.length)) { try { photos.push(await resizeImage(f)); } catch {} }
    e.target.value = ''; renderPhotos();
  };
  $('#photoPreview').onclick = e => { const b = e.target.closest('[data-rmphoto]'); if (b) { photos.splice(+b.dataset.rmphoto, 1); renderPhotos(); } };
  $('#poForm').onsubmit = submitPO;
  $('#exportCsv').onclick = exportCsv;
  $('#sheetRefresh').onclick = () => loadPOs();
  $$('.bottom-nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
  $('#statusFilter').onclick = e => { const b = e.target.closest('[data-s]'); if (!b) return; poStatusFilter = b.dataset.s; $$('#statusFilter .chip').forEach(c => c.classList.toggle('active', c === b)); renderPOs(); };
  let poSearchTimer;
  $('#poSearch').addEventListener('input', () => { clearTimeout(poSearchTimer); poSearchTimer = setTimeout(() => setPoQuery($('#poSearch').value), 80); });
  $('#poSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(poSearchTimer); setPoQuery($('#poSearch').value); } });
  $('#poSearchGo').onclick = () => { clearTimeout(poSearchTimer); setPoQuery($('#poSearch').value); };
  $('#poSearchClear').onclick = () => { $('#poSearch').value = ''; setPoQuery(''); $('#poSearch').focus(); };
  $('#poList').onclick = e => {
    const po = e.target.closest('[data-po]');
    const archiveBtn = e.target.closest('[data-archive]');
    if (archiveBtn && po) return setArchived(po.dataset.po, archiveBtn.dataset.archive === 'true');
    const s = e.target.closest('[data-status]');
    if (s && po) return setStatus(po.dataset.po, s.dataset.status);
    if (e.target.closest('.po-head')) po.classList.toggle('open');
  };
  let lt; $('#labelSearch').addEventListener('input', () => { clearTimeout(lt); lt = setTimeout(renderLabelPicker, 120); });
  $('#labelCat').onchange = renderLabelPicker; $('#labelInStock').onchange = renderLabelPicker;
  $('#labelPickList').onchange = e => { const id = e.target.dataset.lbl; if (!id) return; e.target.checked ? labelSel.add(id) : labelSel.delete(id); renderLabelSheet(); $('#labelResultCount').textContent = $('#labelResultCount').textContent.replace(/\d+ selected/, labelSel.size + ' selected'); };
  $('#labelSelectAll').onclick = () => { labelFiltered.slice(0, 300).forEach(it => labelSel.add(it.id)); renderLabelPicker(); renderLabelSheet(); };
  $('#labelClear').onclick = () => { labelSel.clear(); renderLabelPicker(); renderLabelSheet(); };
  $('#labelPrint').onclick = () => { if (!labelSel.size) return toast('Select items first', true); renderLabelSheet(); window.print(); };
  window.addEventListener('resize', sizeSig);

  const emp = localStorage.getItem('fx_employee'); if (emp) $('#poForm').employeeName.value = emp;
  // Skip on localhost so dev reloads and automated tests are not stuck on a cached shell.
  // Registration is relative so the worker scope stays inside /foxcrete-supply-po/ on GitHub Pages.
  if ('serviceWorker' in navigator && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  window.FX = { lookupCode, addToCart, cart: () => cart, serverMode: () => serverMode, readLocalPOs, emailPO, compactSheetOrder, loadSheetConfig, emailTimeoutMs: EMAIL_TIMEOUT_MS }; // test hook
  loadCatalog().catch(e => { $('#productList').innerHTML = `<div class="empty">Failed to load catalog: ${esc(e.message)}</div>`; });
})();
