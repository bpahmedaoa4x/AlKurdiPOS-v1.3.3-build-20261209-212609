import { describe, expect, it } from 'vitest';
import { ALLOWED_CHANNELS } from '../electron/channels';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';

describe('Active feature policy', () => {
  it('keeps inventory and cashier units limited to boxes and strips', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v122-unit-policy-'));
    const db = new PharmacyDatabase(dir);
    try {
      const pharmacist = db.savePharmacist({ code: 'V122', name: 'اختبار', roleTitle: 'صيدلي', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف اختبار وحدات البيع', genericName: 'Unit policy test item', category: 'اختبار',
        barcode: 'V122-UNIT-001', baseUnitNameAr: 'شريط', stripsPerBox: 2,
        allowStripSale: true, priceBoxSdg: 2000, priceStripSdg: 1000, reorderLevelBase: 1,
        initialBatchNumber: 'V122-BATCH', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 40, initialPurchasePriceBaseSdg: 50,
      })[0];
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 }],
        payment: { cashSdg: 2000, bankakSdg: 0, creditSdg: 0 },
      });
      expect(sale.items?.[0].unitTier).toBe('BOX');
      expect(sale.items?.[0].quantityBase).toBe(2);
      expect(db.listProducts().find((p) => p.id === product.id)?.availableBase).toBe(38);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('does not expose supplier and purchase IPC operations', () => {
    for (const channel of [
      'suppliers:list',
      'suppliers:save',
      'suppliers:pay',
      'purchases:list',
      'purchases:record',
    ]) {
      expect(ALLOWED_CHANNELS.has(channel)).toBe(false);
    }
  });

  it('does not expose expense and shift IPC operations', () => {
    for (const channel of [
      'expenses:list',
      'expenses:add',
      'shifts:list',
      'shifts:open',
      'shifts:closeBlind',
    ]) {
      expect(ALLOWED_CHANNELS.has(channel)).toBe(false);
    }
  });

  it('keeps unrelated debt, returns, stocktake, audit, and backup operations available', () => {
    for (const channel of [
      'customers:ledger',
      'returns:list',
      'returns:process',
      'stocktake:apply',
      'audit:list',
      'backup:create',
    ]) {
      expect(ALLOWED_CHANNELS.has(channel)).toBe(true);
    }
  });
});
