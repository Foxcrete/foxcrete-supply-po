// Pull active Square items, categories, and in-stock counts into catalog.json.
// catalog.json keeps the shape app.js already reads. Sync time lives in catalog-meta.json.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQUARE_VERSION = '2025-01-23';
const SQUARE_ORIGIN = 'https://connect.squareup.com';
export const INVENTORY_BATCH = 100;

export function cleanText(value) {
  return String(value ?? '')
    .replace(/\\/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function pickLocation(locations, preferredId) {
  const list = Array.isArray(locations) ? locations : [];
  if (preferredId) {
    const chosen = list.find(loc => loc && loc.id === preferredId);
    if (chosen) return chosen;
    return { id: preferredId, name: preferredId, status: 'ACTIVE' };
  }
  const active = list.filter(loc => loc && loc.status === 'ACTIVE' && loc.id);
  const named = active.find(loc => /foxcrete supply/i.test(loc.name || ''));
  return named || active[0] || null;
}

function priceOf(variation) {
  if (!variation || variation.pricing_type === 'VARIABLE_PRICING') return null;
  const amount = variation.price_money && variation.price_money.amount;
  if (amount == null || amount === '') return null;
  const dollars = Math.round(Number(amount)) / 100;
  if (!Number.isFinite(dollars) || dollars <= 0) return null;
  return Math.round(dollars * 100) / 100;
}

function qtyOf(tracked, raw) {
  if (raw == null || raw === '') return tracked ? 0 : null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return tracked ? 0 : null;
  if (Number.isInteger(n)) return n;
  return Math.round(n * 100) / 100;
}

function gtinOf(variation) {
  let gtin = cleanText(variation.upc || variation.gtin || '');
  if (gtin.endsWith('.0')) gtin = gtin.slice(0, -2);
  return gtin;
}

function vendorOf(item) {
  const bags = [item.custom_attribute_values, item.item_data && item.item_data.custom_attribute_values];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    for (const [key, val] of Object.entries(bag)) {
      const label = `${key} ${val && val.name ? val.name : ''}`.toLowerCase();
      if (!label.includes('vendor') || !val) continue;
      const raw = val.string_value ?? val.number_value ?? '';
      return cleanText(raw);
    }
  }
  return '';
}

function visibilityOf(item) {
  return cleanText(String(item.item_data && item.item_data.ecom_visibility || '').toLowerCase());
}

function categoryPath(id, byId, seen = new Set()) {
  if (!id || seen.has(id) || !byId.has(id)) return '';
  seen.add(id);
  const cat = byId.get(id);
  const data = cat.category_data || {};
  const name = cleanText(data.name || '');
  const parent = (data.parent_category && data.parent_category.id) || data.parent_category_id || '';
  const parentPath = categoryPath(parent, byId, seen);
  if (!name || name === '(Uncategorized)') return parentPath;
  return parentPath ? `${parentPath} > ${name}` : name;
}

function categoryIds(itemData) {
  const ids = [];
  const push = (id) => { if (id && !ids.includes(id)) ids.push(id); };
  push(itemData.reporting_category && itemData.reporting_category.id);
  push(itemData.reporting_category_id);
  for (const cat of itemData.categories || []) push(cat && (cat.id || cat.category_id));
  push(itemData.category_id);
  return ids;
}

export function buildCatalog({ objects, counts, syncedAt }) {
  const byId = new Map();
  for (const obj of objects || []) {
    if (!obj || obj.is_deleted || !obj.id) continue;
    byId.set(obj.id, obj);
  }
  const stock = counts instanceof Map ? counts : new Map(Object.entries(counts || {}));
  const items = [];
  for (const obj of byId.values()) {
    if (obj.type !== 'ITEM' || !obj.item_data) continue;
    if (obj.item_data.is_archived) continue;
    const itemData = obj.item_data;
    const ids = categoryIds(itemData);
    const paths = ids.map(id => categoryPath(id, byId)).map(cleanText).filter(name => name && name !== '(Uncategorized)');
    const primary = paths[0] || 'Uncategorized';
    const topCategory = primary.split('>')[0].trim() || 'Uncategorized';
    const uniquePaths = [...new Set(paths)];
    const vendor = vendorOf(obj);
    const visibility = visibilityOf(obj);
    for (const variationObj of itemData.variations || []) {
      if (!variationObj || variationObj.is_deleted || variationObj.type && variationObj.type !== 'ITEM_VARIATION') continue;
      const variation = variationObj.item_variation_data || {};
      if (variationObj.is_deleted) continue;
      const name = cleanText(variation.name || '');
      const tracked = variation.track_inventory === true;
      const rawQty = stock.has(variationObj.id) ? stock.get(variationObj.id) : null;
      items.push({
        id: variationObj.id,
        name: cleanText(itemData.name || ''),
        variation: name.toLowerCase() === 'regular' ? '' : name,
        sku: cleanText(variation.sku || ''),
        gtin: gtinOf(variation),
        category: primary,
        topCategory,
        categories: uniquePaths.length ? uniquePaths : (primary === 'Uncategorized' ? [] : [primary]),
        price: priceOf(variation),
        qty: qtyOf(tracked, rawQty),
        vendor,
        visibility,
      });
    }
  }
  items.sort((a, b) => {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    const av = a.variation.toLowerCase();
    const bv = b.variation.toLowerCase();
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  });
  const categoryCounts = new Map();
  for (const item of items) categoryCounts.set(item.category, (categoryCounts.get(item.category) || 0) + 1);
  const categories = [...categoryCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name === 'Uncategorized') - (b.name === 'Uncategorized') || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const catalog = {
    generated: syncedAt,
    count: items.length,
    categories,
    items,
  };
  return catalog;
}

async function square(fetchImpl, token, pathname, { method = 'GET', body } = {}) {
  const res = await fetchImpl(`${SQUARE_ORIGIN}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Square-Version': SQUARE_VERSION,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text.slice(0, 300) }; }
  if (!res.ok) {
    const detail = (data.errors || []).map(e => e.detail || e.code).filter(Boolean).join('; ') || data.message || text.slice(0, 300);
    throw new Error(`Square ${method} ${pathname} failed (${res.status}): ${detail || 'request failed'}`);
  }
  return data;
}

async function searchCatalog(fetchImpl, token) {
  const objects = [];
  let cursor = '';
  do {
    const body = {
      object_types: ['ITEM', 'CATEGORY'],
      include_deleted_objects: false,
      include_related_objects: true,
      limit: 100,
    };
    if (cursor) body.cursor = cursor;
    const page = await square(fetchImpl, token, '/v2/catalog/search', { method: 'POST', body });
    for (const obj of page.objects || []) objects.push(obj);
    for (const obj of page.related_objects || []) objects.push(obj);
    cursor = page.cursor || '';
  } while (cursor);
  return objects;
}

async function retrieveCounts(fetchImpl, token, locationId, variationIds, batchSize) {
  const counts = new Map();
  const size = batchSize || INVENTORY_BATCH;
  for (let i = 0; i < variationIds.length; i += size) {
    const catalogObjectIds = variationIds.slice(i, i + size);
    let cursor = '';
    do {
      const body = {
        catalog_object_ids: catalogObjectIds,
        states: ['IN_STOCK'],
        ...(locationId ? { location_ids: [locationId] } : {}),
        ...(cursor ? { cursor } : {}),
      };
      const page = await square(fetchImpl, token, '/v2/inventory/counts/batch-retrieve', { method: 'POST', body });
      for (const count of page.counts || []) {
        if (count.state && count.state !== 'IN_STOCK') continue;
        const qty = Number(count.quantity);
        if (!Number.isFinite(qty)) continue;
        counts.set(count.catalog_object_id, (counts.get(count.catalog_object_id) || 0) + qty);
      }
      cursor = page.cursor || '';
    } while (cursor);
  }
  return counts;
}

function variationIdsOf(objects) {
  const ids = [];
  const seen = new Set();
  for (const obj of objects || []) {
    if (!obj || obj.is_deleted || obj.type !== 'ITEM' || !obj.item_data || obj.item_data.is_archived) continue;
    for (const variation of obj.item_data.variations || []) {
      if (!variation || variation.is_deleted || !variation.id || seen.has(variation.id)) continue;
      if (variation.type && variation.type !== 'ITEM_VARIATION') continue;
      seen.add(variation.id);
      ids.push(variation.id);
    }
  }
  return ids;
}

export async function syncSquareCatalog(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const token = options.token ?? process.env.SQUARE_ACCESS_TOKEN ?? '';
  if (!token) {
    const err = new Error('SQUARE_ACCESS_TOKEN is not set.');
    err.code = 'NO_TOKEN';
    throw err;
  }
  const preferredLocation = options.locationId ?? process.env.SQUARE_LOCATION_ID ?? '';
  let location = null;
  if (preferredLocation) {
    location = pickLocation([], preferredLocation);
    try {
      const data = await square(fetchImpl, token, '/v2/locations');
      location = pickLocation(data.locations, preferredLocation);
    } catch {
      location = pickLocation([], preferredLocation);
    }
  } else {
    const data = await square(fetchImpl, token, '/v2/locations');
    location = pickLocation(data.locations, '');
    if (!location) throw new Error('Square returned no active location.');
  }
  const objects = await searchCatalog(fetchImpl, token);
  const counts = await retrieveCounts(fetchImpl, token, location.id, variationIdsOf(objects), options.batchSize);
  const syncedAt = (options.now ? options.now() : new Date()).toISOString();
  const catalog = buildCatalog({ objects, counts, syncedAt });
  const meta = {
    syncedAt,
    itemCount: catalog.count,
    inStockCount: catalog.items.filter(item => item.qty > 0).length,
    locationName: location.name || location.id,
  };
  if (options.write !== false) {
    const root = options.root || ROOT;
    const dataFile = path.join(root, 'data', 'catalog.json');
    const publicFile = path.join(root, 'public', 'catalog.json');
    const metaFile = path.join(root, 'public', 'catalog-meta.json');
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.mkdirSync(path.dirname(publicFile), { recursive: true });
    const body = JSON.stringify(catalog);
    fs.writeFileSync(dataFile, body);
    fs.writeFileSync(publicFile, body);
    fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  }
  return { catalog, meta, location };
}

async function main() {
  try {
    const { catalog, meta } = await syncSquareCatalog();
    console.log(`Synced ${catalog.count} items (${meta.inStockCount} in stock) from ${meta.locationName} at ${meta.syncedAt}`);
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
