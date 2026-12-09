import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';

function createDb(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, db: new PharmacyDatabase(dir) };
}

function addPharmacist(db: PharmacyDatabase) {
  return db.savePharmacist({
    code: 'RET119',
    name: 'المدير',
    roleTitle: 'مدير',
    pin: '1234',
  })[0];
}

function addProduct(db: PharmacyDatabase, opts: { price: number; cost: number; quantity: number }) {
  const product = db.saveProduct({
    nameAr: 'صنف اختبار المرتجعات',
    genericName: 'Return test item',
    category: 'اختبار',
    barcode: `RET-${opts.price}-${opts.quantity}`,
    baseUnitNameAr: 'شريط',
    stripsPerBox: 1,
    allowStripSale: true,
    priceBoxSdg: opts.price,
    priceStripSdg: opts.price,
    reorderLevelBase: 1,
    initialBatchNumber: 'RET-BATCH',
    initialExpiryDate: '2028-12-31',
    initialQuantityBase: opts.quantity,
    initialPurchasePriceBaseSdg: opts.cost,
  })[0];
  return product;
}

const allDates = { fromDate: '', toDate: '' };

describe('Return analytics regression', () => {
  it('fully restocking a credit-only invoice returns all dashboard totals and profit metrics to zero', () => {
    const { dir, db } = createDb('alkurdi-119-credit-return-');
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db, { price: 9000, cost: 8750, quantity: 1 });
      const customer = db.saveCustomer({ name: 'عميل آجل للاختبار', phone: '0900000119' })[0];

      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        customerId: customer.id,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 } as any],
        payment: { cashSdg: 0, bankakSdg: 0, creditSdg: 9000, customerId: customer.id },
      });

      const before = db.getAnalytics(allDates);
      expect(before.grossSalesSdg).toBe(9000);
      expect(before.expectedProfitSdg).toBe(250);
      expect(before.actualProfitSdg).toBe(0);
      expect(before.profitLostToDiscountsSdg).toBe(250);

      db.processReturn({
        saleId: sale.id,
        productId: product.id,
        quantity: 1, unitTier: 'STRIP',
        condition: 'RESTOCK',
        reason: 'اختبار الاسترجاع الكامل',
      });

      const after = db.getAnalytics(allDates);
      expect(after.grossSalesSdg).toBe(0);
      expect(after.totalDiscountsSdg).toBe(0);
      expect(after.netSalesSdg).toBe(0);
      expect(after.totalCogsSdg).toBe(0);
      expect(after.expectedProfitSdg).toBe(0);
      expect(after.actualProfitSdg).toBe(0);
      expect(after.profitLostToDiscountsSdg).toBe(0);
      expect(db.listCustomers().find((c) => c.id === customer.id)?.balanceSdg).toBe(0);
      expect(db.listRecentSales(10).find((s) => s.id === sale.id)?.status).toBe('RETURNED');
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('partial and final returns proportionally reverse gross sales, discounts, cost, and profit without rounding drift', () => {
    const { dir, db } = createDb('alkurdi-119-partial-return-');
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db, { price: 1000, cost: 500, quantity: 9 });
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 9, discountSdg: 900 } as any],
        payment: { cashSdg: 8100, bankakSdg: 0, creditSdg: 0 },
      });

      db.processReturn({
        saleId: sale.id,
        productId: product.id,
        quantity: 1, unitTier: 'STRIP',
        condition: 'RESTOCK',
        reason: 'استرجاع جزئي أول',
      });

      const partial = db.getAnalytics(allDates);
      expect(partial.grossSalesSdg).toBe(8000);
      expect(partial.totalDiscountsSdg).toBe(800);
      expect(partial.netSalesSdg).toBe(7200);
      expect(partial.totalCogsSdg).toBe(4000);
      expect(partial.expectedProfitSdg).toBe(3200);
      expect(partial.actualProfitSdg).toBe(3200);

      db.processReturn({
        saleId: sale.id,
        productId: product.id,
        quantityBase: 8,
        condition: 'RESTOCK',
        reason: 'استرجاع بقية الفاتورة',
      });

      const complete = db.getAnalytics(allDates);
      expect(complete.grossSalesSdg).toBe(0);
      expect(complete.totalDiscountsSdg).toBe(0);
      expect(complete.netSalesSdg).toBe(0);
      expect(complete.totalCogsSdg).toBe(0);
      expect(complete.expectedProfitSdg).toBe(0);
      expect(complete.actualProfitSdg).toBe(0);
      expect(complete.profitLostToDiscountsSdg).toBe(0);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
