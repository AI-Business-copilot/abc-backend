const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
require('ts-node/register/transpile-only');

let queries, catalogRows;
const matchingRows = where => catalogRows?.filter(row => !where.basePrice || row.basePrice > where.basePrice.gt);
const categories = [{ id: 'category', name: 'Đồ uống', count: 10 }];
const dbPath = require.resolve('../src/shared/infrastructure/database/prisma.client.ts');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { prisma: {
  productVariant: {
    findMany: async args => { queries.push(['rows', args]); return matchingRows(args.where)?.slice(0, args.take) ?? []; },
    count: async args => { queries.push(['count', args]); return matchingRows(args.where)?.length ?? 10; },
  },
  category: { findFirst: async ({ where }) => { queries.push(['category', where]); return { id: where.id, children: [{ id: 'child' }] }; } },
  $queryRaw: async (...args) => { queries.push(['categories', args]); return categories; },
} } };
const { inventoryService } = require('../src/modules/inventory/inventory.service.ts');
const businessId = '11111111-1111-4111-8111-111111111111';
beforeEach(() => { queries = []; catalogRows = undefined; });

test('inventory search retains category metadata by default for existing callers', async () => {
  const result = await inventoryService.searchVariants(businessId, { search: 'nước', limit: 100 });
  assert.deepEqual(result.categories, categories);
  assert.equal(result.total, 10);
  const rows = queries.find(([name]) => name === 'rows')[1];
  assert.equal(rows.where.businessId, businessId);
  assert.equal(rows.where.basePrice, undefined);
  assert.equal(rows.take, 60);
  assert.equal(rows.where.OR[0].sku.contains, 'nước');
  assert.equal(queries.filter(([name]) => name === 'categories').length, 1);
});

test('POS searches skip the full category aggregate and still query current inventory and totals', async () => {
  const result = await inventoryService.searchVariants(businessId, { search: '893', categoryId: 'parent', includeCategories: false });
  assert.deepEqual(result.categories, []);
  assert.equal(result.total, 10);
  assert.deepEqual(queries.map(([name]) => name), ['category', 'rows', 'count']);
  const rows = queries.find(([name]) => name === 'rows')[1];
  assert.equal(rows.where.businessId, businessId);
  assert.deepEqual(rows.where.template.categoryId.in, ['parent', 'child']);
  assert.ok(rows.include.inventoryBalances);
});

test('POS excludes unpriced SKUs before limiting results and counts only priced SKUs', async () => {
  const variant = (sku, basePrice) => ({ id: sku, sku, basePrice, costPrice: 0, inventoryBalances: [], variantAttributeValues: [] });
  catalogRows = [
    ...Array.from({ length: 65 }, (_, i) => variant(`A-${i}`, 0)),
    variant('B-PRICED', 25000), variant('C-CENT', 0.01),
  ];
  const result = await inventoryService.searchVariants(businessId, { pricedOnly: true, limit: 60 });
  assert.deepEqual(result.items.map(item => item.sku), ['B-PRICED', 'C-CENT']);
  assert.equal(result.total, 2);
  for (const name of ['rows', 'count']) {
    const { where } = queries.find(([key]) => key === name)[1];
    assert.deepEqual(where.basePrice, { gt: 0 });
    assert.equal(where.businessId, businessId);
  }
  const categoryQuery = queries.find(([name]) => name === 'categories')[1];
  assert.match(categoryQuery[0].join('?'), /v\.base_price > 0/);
  assert.ok(categoryQuery.includes(true));
});

test('a SKU appears in POS searches after its listed price is updated while inventory can still find it unpriced', async () => {
  catalogRows = [{ id: 'sku', sku: 'NEW', basePrice: 0, costPrice: 0, inventoryBalances: [], variantAttributeValues: [] }];
  const search = { search: 'NEW', pricedOnly: true, includeCategories: false };
  assert.equal((await inventoryService.searchVariants(businessId, search)).total, 0);
  assert.equal((await inventoryService.searchVariants(businessId, { search: 'NEW' })).items.length, 1);
  catalogRows[0].basePrice = 30000;
  const updated = await inventoryService.searchVariants(businessId, search);
  assert.equal(updated.total, 1);
  assert.equal(updated.items[0].basePrice, 30000);
});
