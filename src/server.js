// Foxcrete Supply — Purchase Order Request app server (no payments collected)
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const POS_FILE = path.join(DATA, 'pos.json');
const CATALOG_FILE = path.join(DATA, 'catalog.json');
const PORT = Number(process.env.PORT || 3456);
const WEBHOOK = process.env.PO_WEBHOOK_URL || '';
const STATUSES = ['Pending', 'Staging', 'Billed', 'Paid'];

fs.mkdirSync(UPLOADS, { recursive: true });
if (!fs.existsSync(POS_FILE)) fs.writeFileSync(POS_FILE, '[]');

const readPOs = () => { try { return JSON.parse(fs.readFileSync(POS_FILE, 'utf8')); } catch { return []; } };
const writePOs = (list) => {
  const tmp = POS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, POS_FILE);
};
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const parseArchived = (value) => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return null;
};
const withArchiveFlag = (po) => {
  const archived = po.archived === true || po.archived === 'true' || po.archived === 1;
  return { ...po, archived, archivedAt: po.archivedAt || '' };
};
const localStamp = (iso) => { const d = new Date(iso); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

function nextId(list) {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const prefix = `PO-${ymd}-`;
  const max = list.filter(p => p.id.startsWith(prefix)).reduce((m, p) => Math.max(m, parseInt(p.id.slice(prefix.length), 10) || 0), 0);
  return prefix + String(max + 1).padStart(3, '0');
}

function saveDataUrl(dataUrl, poId, idx) {
  const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(dataUrl || '');
  if (!m) return null;
  const ext = m[1].toLowerCase().replace('jpeg', 'jpg');
  const name = `${poId}-${idx}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS, name), Buffer.from(m[2], 'base64'));
  return `/uploads/${name}`;
}

const app = express();
app.use(express.json({ limit: '40mb' }));
app.use('/uploads', express.static(UPLOADS, { maxAge: '7d' }));
app.get('/catalog.json', (req, res) => res.sendFile(CATALOG_FILE));
app.get('/api/catalog', (req, res) => res.sendFile(CATALOG_FILE));

app.get('/api/pos', (req, res) => res.json(readPOs().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(withArchiveFlag)));

app.get('/api/pos/export.csv', (req, res) => {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['PO Number', 'Date', 'Status', 'Employee', 'Job / Customer', 'Job Address / #', 'PO Ref', 'Line', 'Item', 'Variation', 'SKU', 'Qty', 'Unit Price', 'Line Total', 'Custom Item', 'PO Total', 'Notes', 'Photos'];
  const rows = [head.join(',')];
  for (const p of readPOs().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const items = p.items.length ? p.items : [{}];
    items.forEach((it, i) => rows.push([p.id, localStamp(p.createdAt), p.status, p.employeeName, p.jobName, p.jobAddress, p.poRef, i + 1, it.name, it.variation, it.sku, it.qty, it.price ?? '', it.lineTotal ?? '', it.custom ? 'Y' : '', p.total, p.notes, (p.photos || []).length].map(esc).join(',')));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="foxcrete-po-requests-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\uFEFF' + rows.join('\r\n'));
});

app.post('/api/pos', async (req, res) => {
  const b = req.body || {};
  const employeeName = str(b.employeeName, 120), jobName = str(b.jobName, 200);
  if (!employeeName || !jobName) return res.status(400).json({ error: 'Employee Name and Job / Customer Name are required.' });
  if (!Array.isArray(b.items) || !b.items.length) return res.status(400).json({ error: 'Cart is empty.' });
  const items = b.items.slice(0, 500).map(it => {
    const qty = Math.max(1, Math.min(100000, Math.round(Number(it.qty) || 1)));
    const price = it.price == null || it.price === '' ? null : money(it.price);
    return { id: str(it.id, 64), name: str(it.name, 300) || 'Item', variation: str(it.variation, 200), sku: str(it.sku, 64), gtin: str(it.gtin, 64), qty, price, lineTotal: price == null ? null : money(price * qty), custom: !!it.custom };
  });
  const list = readPOs();
  const id = nextId(list);
  const photos = (Array.isArray(b.photos) ? b.photos.slice(0, 10) : []).map((d, i) => saveDataUrl(d, id, i + 1)).filter(Boolean);
  const signature = saveDataUrl(b.signature, id, 'sig');
  const po = {
    id, createdAt: new Date().toISOString(), status: 'Pending',
    employeeName, jobName, jobAddress: str(b.jobAddress, 300), poRef: str(b.poRef, 100), notes: str(b.notes, 2000),
    items, itemCount: items.reduce((s, i) => s + i.qty, 0),
    total: money(items.reduce((s, i) => s + (i.lineTotal || 0), 0)),
    hasUnpricedItems: items.some(i => i.price == null),
    photos, signature,
    archived: false,
    archivedAt: '',
  };
  list.push(po); writePOs(list);
  if (WEBHOOK) {
    fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(po) })
      .then(r => console.log(`[webhook] ${po.id} -> ${r.status}`)).catch(e => console.error('[webhook] failed', e.message));
  }
  res.status(201).json(po);
});

app.patch('/api/pos/:id', (req, res) => {
  const body = req.body || {};
  const touchesStatus = Object.prototype.hasOwnProperty.call(body, 'status');
  const touchesArchived = Object.prototype.hasOwnProperty.call(body, 'archived');
  if (!touchesStatus && !touchesArchived) return res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')}` });
  let status;
  if (touchesStatus) {
    status = str(body.status, 20);
    if (!STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')}` });
  }
  const archived = touchesArchived ? parseArchived(body.archived) : null;
  if (touchesArchived && archived === null) return res.status(400).json({ error: 'archived must be true or false' });
  const list = readPOs();
  const po = list.find(p => p.id === req.params.id);
  if (!po) return res.status(404).json({ error: 'Not found' });
  const now = new Date().toISOString();
  if (touchesStatus) po.status = status;
  if (touchesArchived) {
    po.archived = archived;
    po.archivedAt = archived ? now : '';
  }
  po.updatedAt = now;
  writePOs(list);
  res.json(withArchiveFlag(po));
});

app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));
app.listen(PORT, '0.0.0.0', () => console.log(`Foxcrete Supply PO app on http://localhost:${PORT}${WEBHOOK ? ' (webhook on)' : ''}`));
