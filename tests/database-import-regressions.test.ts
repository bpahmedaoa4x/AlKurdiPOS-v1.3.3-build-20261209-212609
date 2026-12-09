import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';
import { ALLOWED_CHANNELS } from '../electron/channels';

function createDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-124-audit-'));
  return { dir, db: new PharmacyDatabase(dir) };
}

describe('AlKurdiPOS current database and import regressions', () => {
  it('recognizes later debt instalments as cash collected and realized profit, idempotently', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = db.savePharmacist({ code: 'DEBT124', name: 'صيدلي اختبار', roleTitle: 'صيدلاني', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف اختبار سداد', genericName: 'Debt settlement test', category: 'اختبار', barcode: `DEBT124-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 1, allowStripSale: true, priceBoxSdg: 10000, priceStripSdg: 10000,
        reorderLevelBase: 1, initialBatchNumber: 'DEBT124-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 1, initialPurchasePriceBaseSdg: 8000,
      })[0];
      const customer = db.saveCustomer({ name: 'عميل سداد اختبار', phone: '0900000124' })[0];
      const sale = db.checkoutSale({ pharmacistId: pharmacist.id, cashierName: pharmacist.name, customerId: customer.id,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 }] as any,
        payment: { cashSdg: 0, bankakSdg: 0, creditSdg: 10000, customerId: customer.id } });

      expect(db.getAnalytics({ fromDate: '', toDate: '' }).cashCollectedSdg).toBe(0);
      expect(db.getAnalytics({ fromDate: '', toDate: '' }).actualProfitSdg).toBe(0);

      const first = db.payCustomerDebt({ idempotencyKey: 'DEBT124-PAY-1', customerId: customer.id, saleId: sale.id,
        pharmacistId: pharmacist.id, cashierName: pharmacist.name, cashSdg: 4000, bankakSdg: 0 });
      expect(first.totalPaidSdg).toBe(4000);
      expect(db.getAnalytics({ fromDate: '', toDate: '' }).cashCollectedSdg).toBe(4000);
      expect(db.getAnalytics({ fromDate: '', toDate: '' }).actualProfitSdg).toBe(800);
      expect(db.getAnalytics({ fromDate: '', toDate: '', paymentMethod: 'CASH' as any }).cashCollectedSdg).toBe(4000);

      db.payCustomerDebt({ idempotencyKey: 'DEBT124-PAY-1', customerId: customer.id, saleId: sale.id,
        pharmacistId: pharmacist.id, cashierName: pharmacist.name, cashSdg: 4000, bankakSdg: 0 });
      expect(db.getAnalytics({ fromDate: '', toDate: '' }).cashCollectedSdg).toBe(4000);

      db.payCustomerDebt({ idempotencyKey: 'DEBT124-PAY-2', customerId: customer.id, saleId: sale.id,
        pharmacistId: pharmacist.id, cashierName: pharmacist.name, cashSdg: 6000, bankakSdg: 0 });
      const analytics = db.getAnalytics({ fromDate: '', toDate: '' });
      expect(analytics.cashCollectedSdg).toBe(10000);
      expect(analytics.actualProfitSdg).toBe(2000);
      expect(db.listCustomers().find((c) => c.id === customer.id)?.balanceSdg).toBe(0);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps returns on the actual return date in analytics rather than backdating them to the invoice date', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = db.savePharmacist({ code: 'RET124', name: 'صيدلي اختبار', roleTitle: 'صيدلاني', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف اختبار تاريخ المرتجع', genericName: 'Return date report test', category: 'اختبار', barcode: `RET124-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 1, allowStripSale: true, priceBoxSdg: 10000, priceStripSdg: 10000,
        reorderLevelBase: 1, initialBatchNumber: 'RET124-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 1, initialPurchasePriceBaseSdg: 8000,
      })[0];
      const sale = db.checkoutSale({ pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'STRIP', quantity: 1, discountSdg: 0 }] as any,
        payment: { cashSdg: 10000, bankakSdg: 0, creditSdg: 0 } });

      const dbConn = (db as any).db;
      dbConn.prepare('UPDATE sales SET createdAt = ? WHERE id = ?').run('2026-01-10T12:00:00.000Z', sale.id);
      dbConn.prepare('UPDATE sale_payments SET createdAt = ? WHERE saleId = ?').run('2026-01-10T12:00:00.000Z', sale.id);
      db.processReturn({ saleId: sale.id, saleItemId: sale.items![0].id, productId: product.id,
        quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'اختبار تاريخ المرتجع' });
      dbConn.prepare('UPDATE returns SET createdAt = ? WHERE saleId = ?').run('2026-01-11T12:00:00.000Z', sale.id);

      const saleDay = db.getAnalytics({ fromDate: '2026-01-10', toDate: '2026-01-10' });
      expect(saleDay.netSalesSdg).toBe(10000);
      expect(saleDay.cashCollectedSdg).toBe(10000);
      expect(saleDay.actualProfitSdg).toBe(2000);

      const returnDay = db.getAnalytics({ fromDate: '2026-01-11', toDate: '2026-01-11' });
      expect(returnDay.netSalesSdg).toBe(-10000);
      expect(returnDay.cashCollectedSdg).toBe(-10000);
      expect(returnDay.actualProfitSdg).toBe(-2000);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the pharmacist invoice-price workflow while protecting manager-only catalog imports', () => {
    const { dir, db } = createDb();
    try {
      db.setupInitialAdmin('Admin#124');
      const pharmacist = db.savePharmacist({ code: 'PRICE124', name: 'صيدلي اختبار', roleTitle: 'صيدلاني', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف سعر الفاتورة', genericName: 'Invoice price item', category: 'اختبار', barcode: `PRICE124-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 2, allowStripSale: true, priceBoxSdg: 130000, priceStripSdg: 65000,
        reorderLevelBase: 1, initialBatchNumber: 'PRICE124-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 4, initialPurchasePriceBaseSdg: 25000,
      })[0];
      const sale = db.checkoutSale({ pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 130000, discountSdg: 0 }] as any,
        invoiceFinalOverrideSdg: 40000, adminOverridePassword: 'Admin#124',
        payment: { cashSdg: 40000, bankakSdg: 0, creditSdg: 0 } });
      expect(sale.finalTotalSdg).toBe(40000);
      expect(db.listProducts().find((item) => item.id === product.id)?.priceBoxSdg).toBe(130000);
      expect(ALLOWED_CHANNELS.has('excel:commitImport')).toBe(true);
      const priceAudit = db.listAuditLogs(30).find((entry) => entry.action === 'SALE_PRICE_ADJUSTED');
      expect(priceAudit?.details).toContain('130000');
      expect(priceAudit?.details).toContain('40000');

      const firstHalf = db.processReturn({ saleId: sale.id, saleItemId: sale.items![0].id,
        productId: product.id, quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'نصف الفاتورة' });
      expect(firstHalf[0].refundSdg).toBe(20000);
      expect(db.getSaleById(sale.id).finalTotalSdg).toBe(20000);
      expect(db.listProducts().find((item) => item.id === product.id)?.priceBoxSdg).toBe(130000);
      const secondHalf = db.processReturn({ saleId: sale.id, saleItemId: sale.items![0].id,
        productId: product.id, quantity: 1, unitTier: 'STRIP', condition: 'RESTOCK', reason: 'باقي الفاتورة' });
      expect(secondHalf[0].refundSdg).toBe(20000);
      expect(db.listProducts().find((item) => item.id === product.id)?.availableBase).toBe(4);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  it('rounds fractional discount inputs to whole SDG and keeps invoice/item totals equal', () => {
    const { dir, db } = createDb();
    try {
      const pharmacist = db.savePharmacist({ code: 'ROUND124', name: 'صيدلي اختبار', roleTitle: 'صيدلاني', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف اختبار التقريب', genericName: 'Rounding test item', category: 'اختبار', barcode: `ROUND124-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 1, allowStripSale: true, priceBoxSdg: 2000, priceStripSdg: 2000,
        reorderLevelBase: 1, initialBatchNumber: 'ROUND124-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 1, initialPurchasePriceBaseSdg: 1000,
      })[0];
      const sale = db.checkoutSale({ pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'STRIP', quantity: 1, discountSdg: 10.5 }] as any,
        payment: { cashSdg: 1989, bankakSdg: 0, creditSdg: 0 } });
      expect(sale.grossTotalSdg).toBe(2000);
      expect(sale.discountTotalSdg).toBe(11);
      expect(sale.finalTotalSdg).toBe(1989);
      expect(sale.items?.reduce((sum, item) => sum + item.lineTotalSdg, 0)).toBe(1989);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks changing the box strip factor while inventory exists', () => {
    const { dir, db } = createDb();
    try {
      const product = db.saveProduct({
        nameAr: 'صنف اختبار عامل التحويل', genericName: 'Box factor test', category: 'اختبار', barcode: `FACTOR124-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 2, allowStripSale: true, priceBoxSdg: 2000, priceStripSdg: 1000,
        reorderLevelBase: 1, initialBatchNumber: 'FACTOR124-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 10, initialPurchasePriceBaseSdg: 500,
      })[0];
      expect(() => db.saveProduct({
        id: product.id, nameAr: product.nameAr, genericName: product.genericName, category: product.category,
        barcode: product.barcode, baseUnitNameAr: 'شريط', stripsPerBox: 3, allowStripSale: true,
        priceBoxSdg: 2000, priceStripSdg: 1000, reorderLevelBase: 1,
      })).toThrow(/لا يمكن تغيير عدد الشرائط/);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not add duplicate inventory batches when the same Excel row is imported twice', () => {
    const { dir, db } = createDb();
    try {
      const row = {
        rowNumber: 2, nameAr: 'صنف استيراد مكرر', genericName: 'Duplicate import test', category: 'اختبار',
        barcode: `EXCEL124-${Date.now()}`, stripsPerBox: 2, priceBoxSdg: 5000, priceStripSdg: 2500,
        purchasePriceBaseSdg: 1000, reorderLevelBase: 1, batchNumber: 'EXCEL124-B1', expiryDate: '2028-12-31',
        initialQuantityBase: 10, initialPurchasePriceBaseSdg: 1000,
      };
      db.commitExcelImport([row]);
      const second = db.commitExcelImport([row]);
      expect(second.skippedBatches).toBe(1);
      expect(db.listProducts().find((product) => product.barcode === row.barcode)?.availableBase).toBe(10);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
