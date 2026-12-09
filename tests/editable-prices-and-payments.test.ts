import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';

function createDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-121-editable-prices-'));
  return { dir, db: new PharmacyDatabase(dir) };
}

function addPharmacist(db: PharmacyDatabase) {
  return db.savePharmacist({
    code: 'OVP121',
    name: 'المدير',
    roleTitle: 'مدير',
    pin: '1234',
  })[0];
}

function addProduct(db: PharmacyDatabase) {
  return db.saveProduct({
    nameAr: 'صنف اختبار تعديل سعر البيع',
    genericName: 'Editable sale price test item',
    category: 'اختبار',
    barcode: `OVP-121-${Date.now()}`,
    baseUnitNameAr: 'شريط',
    stripsPerBox: 1,
    allowStripSale: true,
    priceBoxSdg: 33000,
    priceStripSdg: 33000,
    reorderLevelBase: 1,
    initialBatchNumber: 'OVP121-BATCH',
    initialExpiryDate: '2028-12-31',
    initialQuantityBase: 2,
    initialPurchasePriceBaseSdg: 10000,
  })[0];
}

const allDates = { fromDate: '', toDate: '' };

describe('Editable sale prices and invoice totals', () => {
  it('uses the edited medicine price as the sold price without changing the catalog price, and refunds that exact price', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db);
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 40000, discountSdg: 0 } as any],
        payment: { cashSdg: 40000, bankakSdg: 0, creditSdg: 0 },
      });

      expect(sale.grossTotalSdg).toBe(40000);
      expect(sale.finalTotalSdg).toBe(40000);
      expect(sale.paidCashSdg).toBe(40000);
      expect(sale.invoiceAdjustmentSdg).toBe(0);
      expect(sale.items?.[0].unitPriceSdg).toBe(40000);
      expect(sale.creditSdg).toBe(0);
      expect(sale.remainingDebtSdg).toBe(0);
      expect(sale.actualProfitSdg).toBe(sale.expectedProfitSdg);

      const analytics = db.getAnalytics(allDates);
      expect(analytics.cashCollectedSdg).toBe(40000);
      expect(analytics.netSalesSdg).toBe(40000);
      expect(analytics.actualProfitSdg).toBe(analytics.expectedProfitSdg);

      db.processReturn({
        saleId: sale.id,
        productId: product.id,
        quantity: 1, unitTier: 'STRIP',
        condition: 'RESTOCK',
        reason: 'اختبار استرجاع السعر المعدّل للصنف',
      });
      const returnedSale = db.getSaleById(sale.id);
      expect(returnedSale.paidCashSdg).toBe(0);
      expect(returnedSale.finalTotalSdg).toBe(0);
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(0);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adds an invoice-wide increase to gross revenue and returns its proportional share when one item is returned', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db);
      const secondBarcode = `OVP-121-B-${Date.now()}`;
      const second = db.saveProduct({
        nameAr: 'صنف ثانٍ لاختبار تعديل الفاتورة', genericName: 'Second invoice item', category: 'اختبار',
        barcode: secondBarcode, baseUnitNameAr: 'شريط', stripsPerBox: 1,
        allowStripSale: true, priceBoxSdg: 7000, priceStripSdg: 7000,
        reorderLevelBase: 1, initialBatchNumber: 'OVP121-BATCH-B', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 2, initialPurchasePriceBaseSdg: 2000,
      }).find((candidate) => candidate.barcode === secondBarcode);
      if (!second) throw new Error('تعذر العثور على الصنف الثاني الذي أُضيف للاختبار.');
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        lines: [
          { productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 33000, discountSdg: 0 },
          { productId: second.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 7000, discountSdg: 0 },
        ] as any,
        invoiceFinalOverrideSdg: 50000,
        payment: { cashSdg: 50000, bankakSdg: 0, creditSdg: 0 },
      });

      expect(sale.grossTotalSdg).toBe(50000);
      expect(sale.discountTotalSdg).toBe(0);
      expect(sale.finalTotalSdg).toBe(50000);
      expect(sale.invoiceAdjustmentSdg).toBe(10000);
      expect(sale.items?.reduce((sum, item) => sum + (item.invoiceAdjustmentShareSdg || 0), 0)).toBe(10000);
      expect(sale.items?.reduce((sum, item) => sum + item.lineTotalSdg, 0)).toBe(50000);
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(50000);

      db.processReturn({ saleId: sale.id, productId: second.id, quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'استرجاع صنف بعد تعديل إجمالي الفاتورة' });
      const remaining = db.getSaleById(sale.id);
      expect(remaining.finalTotalSdg).toBe(41250);
      expect(remaining.grossTotalSdg).toBe(41250);
      expect(remaining.invoiceAdjustmentSdg).toBe(8250);
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(41250);

      db.processReturn({ saleId: sale.id, productId: product.id, quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'استرجاع بقية الفاتورة المعدلة' });
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(0);
      expect(db.getAnalytics(allDates).grossSalesSdg).toBe(0);
      expect(db.getSaleById(sale.id).invoiceAdjustmentSdg).toBe(0);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a lower manual invoice total as an invoice discount and fully reverses it on return', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db);
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 33000, discountSdg: 0 }] as any,
        invoiceFinalOverrideSdg: 30000,
        payment: { cashSdg: 30000, bankakSdg: 0, creditSdg: 0 },
      });
      expect(sale.grossTotalSdg).toBe(33000);
      expect(sale.discountTotalSdg).toBe(3000);
      expect(sale.finalTotalSdg).toBe(30000);
      expect(sale.invoiceAdjustmentSdg).toBe(-3000);
      expect(sale.items?.[0].invoiceAdjustmentShareSdg).toBe(-3000);
      expect(sale.items?.[0].lineTotalSdg).toBe(30000);

      db.processReturn({ saleId: sale.id, productId: product.id, quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'استرجاع فاتورة بعد تخفيض الإجمالي' });
      const after = db.getAnalytics(allDates);
      expect(after.grossSalesSdg).toBe(0);
      expect(after.totalDiscountsSdg).toBe(0);
      expect(after.netSalesSdg).toBe(0);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  it('allows pharmacist to adjust a 130,000 invoice to 40,000 without changing catalog price, then refunds proportionally from 40,000', () => {
    const { dir, db } = createDb();
    try {
      db.setupInitialAdmin('Admin#121');
      const pharmacist = addPharmacist(db);
      const product = db.saveProduct({
        nameAr: 'دواء لاختبار تعديل الإجمالي',
        genericName: 'Invoice total adjustment test',
        category: 'اختبار',
        barcode: `OVP-124-${Date.now()}`,
        baseUnitNameAr: 'شريط',
        stripsPerBox: 2,
        allowStripSale: true,
        priceBoxSdg: 130000,
        priceStripSdg: 65000,
        reorderLevelBase: 1,
        initialBatchNumber: 'OVP124-BATCH',
        initialExpiryDate: '2028-12-31',
        initialQuantityBase: 2,
        initialPurchasePriceBaseSdg: 25000,
      })[0];

      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 130000, discountSdg: 0 }] as any,
        invoiceFinalOverrideSdg: 40000,
        adminOverridePassword: 'Admin#121',
        payment: { cashSdg: 40000, bankakSdg: 0, creditSdg: 0 },
      });

      expect(sale.grossTotalSdg).toBe(130000);
      expect(sale.discountTotalSdg).toBe(90000);
      expect(sale.finalTotalSdg).toBe(40000);
      expect(db.listProducts().find((item) => item.id === product.id)?.priceBoxSdg).toBe(130000);
      expect(db.getAnalytics(allDates).cashCollectedSdg).toBe(40000);

      db.processReturn({ saleId: sale.id, saleItemId: sale.items![0].id, productId: product.id,
        quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'استرجاع نصف الفاتورة المعدلة' });
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(20000);
      expect(db.getAnalytics(allDates).actualProfitSdg).toBe(-5000);
      expect(db.listRecentSales(10).find((item) => item.id === sale.id)?.finalTotalSdg).toBe(20000);

      db.processReturn({ saleId: sale.id, saleItemId: sale.items![0].id, productId: product.id,
        quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'استرجاع بقية الفاتورة المعدلة' });
      expect(db.getAnalytics(allDates).netSalesSdg).toBe(0);
      expect(db.getAnalytics(allDates).cashCollectedSdg).toBe(0);
      expect(db.getAnalytics(allDates).actualProfitSdg).toBe(0);
      expect(db.listProducts().find((item) => item.id === product.id)?.priceBoxSdg).toBe(130000);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a partial payment debt equal to the actual unpaid invoice balance', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = addPharmacist(db);
      const product = addProduct(db);
      const customer = db.saveCustomer({ name: 'عميل اختبار آجل', phone: '0900000120' })[0];
      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id,
        cashierName: 'المدير',
        customerId: customer.id,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 33000, discountSdg: 0 } as any],
        payment: {
          cashSdg: 25000,
          bankakSdg: 5000,
          bankakRef: 'OVP121-BANKAK-TEST-001',
          creditSdg: 3000,
          customerId: customer.id,
        },
      });

      expect(sale.finalTotalSdg).toBe(33000);
      expect(sale.paidCashSdg + sale.paidBankakSdg).toBe(30000);
      expect(sale.creditSdg).toBe(3000);
      expect(sale.remainingDebtSdg).toBe(3000);
      expect(db.listCustomers().find((c) => c.id === customer.id)?.balanceSdg).toBe(3000);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
