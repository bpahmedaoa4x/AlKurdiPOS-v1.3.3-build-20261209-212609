import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { PharmacyDatabase } from '../electron/db';
import { parseExcelPreview } from '../electron/excel';

describe('Flexible catalog and sale readiness', () => {
  it('accepts Excel rows with missing sale price, batch number, expiry and purchase cost', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v131-excel-'));
    const file = path.join(dir, 'incomplete-products.xlsx');
    try {
      const sheet = XLSX.utils.json_to_sheet([
        { 'الاسم التجاري': 'Amoxicillin', 'أشرطة بالعلبة': 3, 'سعر الصندوق': 3000, 'الكمية بالشرائط': 6 },
        { 'الاسم التجاري': '.', 'الكمية بالشرائط': 2 },
      ]);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, 'Products');
      XLSX.writeFile(workbook, file);

      const preview = parseExcelPreview(file);
      expect(preview.errors).toHaveLength(0);
      expect(preview.validRows).toHaveLength(2);
      expect(preview.validRows[0].priceStripSdg).toBe(1000);
      expect(preview.validRows[0].batchNumber).toBe('');
      expect(preview.validRows[0].expiryDate).toBe('');
      expect(preview.validRows[0].initialPurchasePriceBaseSdg).toBe(0);
      expect(preview.validRows[1].nameAr).toBe('.');
      expect(preview.validRows[1].priceBoxSdg).toBe(0);
      expect(preview.validRows[1].priceStripSdg).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores stock with unknown cost and no batch/expiry, but never treats that sale as known profit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v131-db-'));
    const db = new PharmacyDatabase(dir);
    try {
      const pharmacist = db.savePharmacist({ code: 'V131', name: 'اختبار v1.3.1', roleTitle: 'صيدلاني', pin: '1234' })[0];
      const product = db.saveProduct({
        nameAr: '.', genericName: '', category: '', barcode: '', baseUnitNameAr: 'شريط',
        stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 0, priceStripSdg: 0,
        reorderLevelBase: 1, initialQuantityBase: 6, initialBatchNumber: '', initialExpiryDate: '',
        initialPurchasePriceBaseSdg: 0,
      })[0];

      expect(product.nameAr).toBe('.');
      expect(product.availableBase).toBe(6);
      expect(product.expiredBase).toBe(0);
      expect(product.nearestExpiry).toBeNull();
      expect(product.batches[0].batchNumber).toBe('');
      expect(product.batches[0].expiryDate).toBe('');
      expect(product.latestPurchasePriceBaseSdg).toBe(0);

      expect(() => db.checkoutSale({
        pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 }],
        payment: { cashSdg: 0, bankakSdg: 0, creditSdg: 0 },
      } as any)).toThrow(/سعر البيع غير مسجل/);

      const sale = db.checkoutSale({
        pharmacistId: pharmacist.id, cashierName: pharmacist.name,
        lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, unitPriceSdg: 1000, discountSdg: 0 }],
        payment: { cashSdg: 1000, bankakSdg: 0, creditSdg: 0 },
      } as any);
      expect(sale.expectedProfitSdg).toBe(0);
      expect(sale.actualProfitSdg).toBe(0);
      expect(db.listProducts()[0].priceBoxSdg).toBe(0);
      expect(db.listProducts()[0].priceStripSdg).toBe(0);
      expect(db.listProducts()[0].availableBase).toBe(3);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('keeps calculated unit prices linked to their manual source but preserves two manual prices', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v131-price-source-'));
    const db = new PharmacyDatabase(dir);
    try {
      const created = db.saveProduct({
        nameAr: 'سعر محسوب', genericName: '', category: '', barcode: '', baseUnitNameAr: 'شريط',
        stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 3000, priceStripSdg: 0,
        reorderLevelBase: 1,
      }).find((p) => p.nameAr === 'سعر محسوب')!;
      expect(created.priceStripSdg).toBe(1000);

      const boxChanged = db.saveProduct({
        id: created.id, nameAr: 'سعر محسوب', genericName: '', category: '', barcode: created.barcode, baseUnitNameAr: 'شريط',
        stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 3300, priceStripSdg: 1000,
        reorderLevelBase: 1,
      }).find((p) => p.id === created.id)!;
      expect(boxChanged.priceStripSdg).toBe(1100);

      const bothManual = db.saveProduct({
        id: created.id, nameAr: 'سعر محسوب', genericName: '', category: '', barcode: created.barcode, baseUnitNameAr: 'شريط',
        stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 3300, priceStripSdg: 1200,
        reorderLevelBase: 1,
      }).find((p) => p.id === created.id)!;
      expect(bothManual.priceBoxSdg).toBe(3300);
      expect(bothManual.priceStripSdg).toBe(1200);

      const manualStripPreserved = db.saveProduct({
        id: created.id, nameAr: 'سعر محسوب', genericName: '', category: '', barcode: created.barcode, baseUnitNameAr: 'شريط',
        stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 3600, priceStripSdg: 1200,
        reorderLevelBase: 1,
      }).find((p) => p.id === created.id)!;
      expect(manualStripPreserved.priceBoxSdg).toBe(3600);
      expect(manualStripPreserved.priceStripSdg).toBe(1200);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

});
