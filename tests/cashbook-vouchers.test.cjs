const assert = require('node:assert/strict');
const { test } = require('node:test');
require('ts-node/register/transpile-only');
const { Prisma } = require('@prisma/client');

const D = value => new Prisma.Decimal(value);
const bid = '11111111-1111-4111-8111-111111111111';
const uid = '22222222-2222-4222-8222-222222222222';

let vouchers = [];
let categories = [];
let recipients = [];
let listArgs;
let metaArgs;

const dbPath = require.resolve('../src/shared/infrastructure/database/prisma.client.ts');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    prisma: {
      cashVoucher: {
        findMany: async args => { listArgs = args; return vouchers; },
        count: async () => vouchers.length,
        create: async ({ data }) => {
          const row = { id: 'voucher-1', createdAt: new Date('2026-11-30T02:00:00.000Z'), ...data };
          vouchers.push(row);
          return row;
        },
      },
      cashVoucherCategory: {
        findMany: async args => { metaArgs = args; return categories; },
        create: async ({ data }) => {
          const row = { ...data, description: data.description ?? null };
          categories.push(row);
          return row;
        },
      },
      cashVoucherRecipient: {
        findMany: async args => { metaArgs = args; return recipients; },
        create: async ({ data }) => {
          const row = { ...data, phone: data.phone ?? null };
          recipients.push(row);
          return row;
        },
        upsert: async ({ create }) => {
          if (!recipients.some(item => item.name === create.name)) recipients.push(create);
          return create;
        },
      },
    },
  },
};

const { CashbookService } = require('../src/modules/cashbook/cashbook.service.ts');
const service = new CashbookService();

const reset = () => { vouchers = []; categories = []; recipients = []; listArgs = undefined; metaArgs = undefined; };

test('so quy: tao phieu ngan hang luu tien bang chuoi va cap nhat danh sach nguoi nhan', async () => {
  reset();
  const created = await service.createVoucher(bid, uid, {
    fundType: 'BANK',
    direction: 'OUT',
    category: 'CUSTOM-1',
    categoryDescription: 'Mua van phong pham',
    recipientOrPayer: 'Cong ty A',
    phone: '0912345678',
    amount: '1250.50',
    notes: 'Chi tien mat',
  });
  assert.equal(created.amount, '1250.50');
  assert.equal(created.createdAt, '2026-11-30T02:00:00.000Z');
  assert.match(created.code, /^PCNK\d{8}-\d{4}$/);
  assert.equal(vouchers[0].status, 'COMPLETED');
  assert.equal(vouchers[0].amount.toFixed(2), '1250.50');
  assert.equal(recipients.length, 1);
  assert.equal(recipients[0].name, 'Cong ty A');
  assert.equal(recipients[0].phone, '0912345678');
});

test('so quy: tu choi chieu phiếu, quỹ va so tien khong hop le', async () => {
  reset();
  const base = { fundType: 'CASH', direction: 'IN', category: 'OTHER_IN', amount: '100.00' };
  await assert.rejects(
    () => service.createVoucher(bid, uid, { ...base, direction: 'SIDE' }),
    /IN hoac OUT|IN hoặc OUT/,
  );
  await assert.rejects(
    () => service.createVoucher(bid, uid, { ...base, fundType: 'CRYPTO' }),
    /CASH hoac BANK|CASH hoặc BANK/,
  );
  await assert.rejects(
    () => service.createVoucher(bid, uid, { ...base, amount: '0' }),
    /lon hon 0|lớn hơn 0/,
  );
  assert.equal(vouchers.length, 0);
});

test('so quy: loc ngay theo UTC+7 va tra amount dang chuoi thap phan', async () => {
  reset();
  vouchers = [{
    id: 'v1',
    businessId: bid,
    fundType: 'CASH',
    direction: 'IN',
    code: 'PTTM20261130-0001',
    category: 'OTHER_IN',
    categoryDescription: null,
    recipientOrPayer: null,
    phone: null,
    amount: D('987654321.25'),
    notes: null,
    status: 'COMPLETED',
    createdBy: uid,
    createdAt: new Date('2026-11-29T17:30:00.000Z'),
  }];
  const result = await service.listVouchers(bid, { from: '2026-11-30', to: '2026-11-30', pageSize: '10' });
  assert.equal(listArgs.where.createdAt.gte.toISOString(), '2026-11-29T17:00:00.000Z');
  assert.equal(listArgs.where.createdAt.lt.toISOString(), '2026-11-30T17:00:00.000Z');
  assert.equal(result.items[0].amount, '987654321.25');
  assert.equal(result.items[0].createdAt, '2026-11-29T17:30:00.000Z');
  assert.equal(result.pagination.total, 1);
});

test('so quy: danh mục mặc định được gộp với danh mục tự thêm của cửa hàng', async () => {
  reset();
  categories = [{ direction: 'OUT', code: 'CUSTOM-1', name: 'Mua hang', description: 'Chi mua hang' }];
  recipients = [{ name: 'Cong ty A', phone: '0912345678' }];
  const meta = await service.listMeta(bid);
  assert.equal(metaArgs.where.businessId, bid);
  assert.equal(meta.categories.IN.length, 1);
  assert.equal(meta.categories.IN[0].code, 'OTHER_IN');
  assert.equal(meta.categories.OUT.length, 4);
  assert.ok(meta.categories.OUT.some(item => item.name === 'Mua hang'));
  assert.equal(meta.recipients[0].name, 'Cong ty A');
});
