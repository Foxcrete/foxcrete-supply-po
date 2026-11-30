import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanText, pickLocation, syncSquareCatalog } from './sync_square_catalog.mjs';

test('cleanText strips stray backslashes the way the CSV builder does', () => {
  assert.equal(cleanText('Curb\\'), 'Curb');
  assert.equal(cleanText('  Curb\\   Forms  '), 'Curb Forms');
});

test('pickLocation prefers a Foxcrete Supply name, then the first active location', () => {
  const locations = [
    { id: 'OLD', name: 'Closed shop', status: 'INACTIVE' },
    { id: 'WH', name: 'Warehouse', status: 'ACTIVE' },
    { id: 'FX', name: 'Foxcrete Supply Yard', status: 'ACTIVE' },
  ];
  assert.equal(pickLocation(locations, '').id, 'FX');
  assert.equal(pickLocation(locations.filter(loc => loc.id !== 'FX'), '').id, 'WH');
  assert.equal(pickLocation(locations, 'WH').id, 'WH');
  assert.equal(pickLocation([], 'CUSTOM').name, 'CUSTOM');
});

test('sync maps pages, categories, inventory, and skips archived or deleted items', async () => {
  const calls = [];
  const catalogPages = [
    {
      cursor: 'c2',
      objects: [
        {
          type: 'CATEGORY',
          id: 'CAT_TOOLS',
          category_data: { name: 'Concrete Tools' },
        },
        {
          type: 'ITEM',
          id: 'ITEM_SLEDGE',
          custom_attribute_values: { vendor_name: { name: 'Vendor', string_value: 'Marshalltown' } },
          item_data: {
            name: 'Sledge Hammer',
            ecom_visibility: 'VISIBLE',
            reporting_category: { id: 'CAT_TOOLS' },
            categories: [{ id: 'CAT_TOOLS' }],
            variations: [
              {
                type: 'ITEM_VARIATION',
                id: 'VAR_REG',
                item_variation_data: { name: 'Regular', sku: 'T656008', upc: '048796220301', pricing_type: 'FIXED_PRICING', price_money: { amount: 5520, currency: 'USD' }, track_inventory: true },
              },
              {
                type: 'ITEM_VARIATION',
                id: 'VAR_GREEN',
                item_variation_data: { name: '72" Green', sku: '2408314', upc: '035965331920.0', pricing_type: 'FIXED_PRICING', price_money: { amount: 3382, currency: 'USD' }, track_inventory: true },
              },
              {
                type: 'ITEM_VARIATION',
                id: 'VAR_DELETED',
                is_deleted: true,
                item_variation_data: { name: 'Gone', sku: 'NOPE', track_inventory: true, price_money: { amount: 100, currency: 'USD' } },
              },
            ],
          },
        },
        {
          type: 'ITEM',
          id: 'ITEM_ARCHIVED',
          is_deleted: false,
          item_data: {
            name: 'Old Archived',
            is_archived: true,
            variations: [
              { type: 'ITEM_VARIATION', id: 'VAR_ARCHIVED', item_variation_data: { name: 'Regular', sku: 'ARCH', price_money: { amount: 500, currency: 'USD' }, track_inventory: true } },
            ],
          },
        },
      ],
    },
    {
      objects: [
        {
          type: 'CATEGORY',
          id: 'CAT_CURB',
          category_data: { name: 'Curb\\', parent_category: { id: 'CAT_TOOLS' } },
        },
        {
          type: 'ITEM',
          id: 'ITEM_DELETED',
          is_deleted: true,
          item_data: { name: 'Deleted', variations: [{ type: 'ITEM_VARIATION', id: 'VAR_GONE', item_variation_data: { name: 'Regular', sku: 'X' } }] },
        },
        {
          type: 'ITEM',
          id: 'ITEM_CURB',
          item_data: {
            name: 'Curb Stop',
            ecom_visibility: 'HIDDEN',
            categories: [{ id: 'CAT_CURB' }],
            variations: [
              { type: 'ITEM_VARIATION', id: 'VAR_CURB', item_variation_data: { name: 'Regular', sku: 'CURB1', pricing_type: 'VARIABLE_PRICING', track_inventory: false } },
            ],
          },
        },
        {
          type: 'ITEM',
          id: 'ITEM_ZERO',
          item_data: {
            name: 'Untracked Bin',
            variations: [
              { type: 'ITEM_VARIATION', id: 'VAR_ZERO', item_variation_data: { name: 'Regular', sku: 'ZERO1', pricing_type: 'FIXED_PRICING', price_money: { amount: 0, currency: 'USD' }, track_inventory: true } },
            ],
          },
        },
      ],
      related_objects: [],
    },
  ];

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || 'GET', body, auth: (init.headers || {}).Authorization, version: (init.headers || {})['Square-Version'] });
    if (url.endsWith('/v2/locations')) {
      return json({ locations: [
        { id: 'OLD', name: 'Closed shop', status: 'INACTIVE' },
        { id: 'WH', name: 'Warehouse', status: 'ACTIVE' },
        { id: 'FX', name: 'Foxcrete Supply Yard', status: 'ACTIVE' },
      ] });
    }
    if (url.endsWith('/v2/catalog/search')) {
      const page = body && body.cursor === 'c2' ? catalogPages[1] : catalogPages[0];
      return json(page);
    }
    if (url.endsWith('/v2/inventory/counts/batch-retrieve')) {
      if (body.cursor === 'ic') {
        return json({ counts: [{ catalog_object_id: 'VAR_GREEN', state: 'IN_STOCK', quantity: '1.5', location_id: 'FX' }] });
      }
      if ((body.catalog_object_ids || []).includes('VAR_REG')) {
        return json({
          cursor: 'ic',
          counts: [{ catalog_object_id: 'VAR_REG', state: 'IN_STOCK', quantity: '6', location_id: 'FX' }],
        });
      }
      return json({ counts: [] });
    }
    return json({}, 404);
  };

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-sync-'));
  const { catalog, meta } = await syncSquareCatalog({
    token: 'test-token',
    fetchImpl,
    batchSize: 2,
    root,
    now: () => new Date('2026-11-30T22:30:00.000Z'),
  });
  const dataCatalog = fs.readFileSync(path.join(root, 'data', 'catalog.json'), 'utf8');
  const publicCatalog = fs.readFileSync(path.join(root, 'public', 'catalog.json'), 'utf8');
  assert.equal(dataCatalog, publicCatalog);
  assert.deepEqual(JSON.parse(publicCatalog).items.map(item => item.id), ['VAR_CURB', 'VAR_REG', 'VAR_GREEN', 'VAR_ZERO']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'public', 'catalog-meta.json'), 'utf8')), {
    syncedAt: '2026-11-30T22:30:00.000Z',
    itemCount: 4,
    inStockCount: 2,
    locationName: 'Foxcrete Supply Yard',
  });

  assert.equal(calls[0].url, 'https://connect.squareup.com/v2/locations');
  assert.equal(calls[0].auth, 'Bearer test-token');
  assert.equal(calls[0].version, '2025-01-23');
  assert.deepEqual(calls.filter(call => call.url.endsWith('/v2/catalog/search')).map(call => call.body.cursor || ''), ['', 'c2']);
  const inventory = calls.filter(call => call.url.endsWith('/v2/inventory/counts/batch-retrieve'));
  assert.deepEqual(inventory.map(call => call.body.catalog_object_ids), [
    ['VAR_REG', 'VAR_GREEN'],
    ['VAR_REG', 'VAR_GREEN'],
    ['VAR_CURB', 'VAR_ZERO'],
  ]);
  assert.equal(inventory[0].body.cursor, undefined);
  assert.equal(inventory[1].body.cursor, 'ic');
  assert.deepEqual(inventory[0].body.states, ['IN_STOCK']);
  assert.deepEqual(inventory[0].body.location_ids, ['FX']);
  assert.equal(inventory.some(call => JSON.stringify(call.body).includes('VAR_ARCHIVED') || JSON.stringify(call.body).includes('VAR_DELETED') || JSON.stringify(call.body).includes('VAR_GONE')), false);

  assert.deepEqual(Object.keys(catalog), ['generated', 'count', 'categories', 'items']);
  assert.equal(catalog.count, 4);
  assert.deepEqual(catalog.categories, [
    { name: 'Concrete Tools', count: 2 },
    { name: 'Concrete Tools > Curb', count: 1 },
    { name: 'Uncategorized', count: 1 },
  ]);
  assert.deepEqual(catalog.items.map(item => item.id), ['VAR_CURB', 'VAR_REG', 'VAR_GREEN', 'VAR_ZERO']);
  const [curb, regular, green, zero] = catalog.items;
  assert.deepEqual(Object.keys(regular), ['id', 'name', 'variation', 'sku', 'gtin', 'category', 'topCategory', 'categories', 'price', 'qty', 'vendor', 'visibility']);
  assert.equal(regular.variation, '');
  assert.equal(regular.sku, 'T656008');
  assert.equal(regular.gtin, '048796220301');
  assert.equal(regular.price, 55.2);
  assert.equal(regular.qty, 6);
  assert.equal(regular.vendor, 'Marshalltown');
  assert.equal(regular.visibility, 'visible');
  assert.equal(regular.category, 'Concrete Tools');
  assert.deepEqual(regular.categories, ['Concrete Tools']);
  assert.equal(green.variation, '72" Green');
  assert.equal(green.gtin, '035965331920');
  assert.equal(green.price, 33.82);
  assert.equal(green.qty, 1.5);
  assert.equal(curb.category, 'Concrete Tools > Curb');
  assert.equal(curb.topCategory, 'Concrete Tools');
  assert.equal(curb.price, null);
  assert.equal(curb.qty, null);
  assert.equal(curb.visibility, 'hidden');
  assert.equal(curb.sku, 'CURB1');
  assert.equal(zero.category, 'Uncategorized');
  assert.deepEqual(zero.categories, []);
  assert.equal(zero.qty, 0);
  assert.equal(zero.price, null);
  assert.equal(catalog.items.some(item => item.name === 'Old Archived' || item.name === 'Deleted'), false);

  assert.deepEqual(meta, {
    syncedAt: '2026-11-30T22:30:00.000Z',
    itemCount: 4,
    inStockCount: 2,
    locationName: 'Foxcrete Supply Yard',
  });
});

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(body); },
  };
}
