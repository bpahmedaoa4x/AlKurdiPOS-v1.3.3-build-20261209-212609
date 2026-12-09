import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';
import { BackupManager } from '../electron/backup';

describe('Database lifecycle, migration, multi-batch returns and backup', () => {
  it('executes full lifecycle: setup, multi-batch FEFO sale, exact-batch RESTOCK return, audit HMAC & encrypted backup', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-e2e-'));
    const db = new PharmacyDatabase(tmpDir);
    const backupSvc = new BackupManager(db, tmpDir);

    // 1. Setup admin & verify audit chain
    const setupRes = db.setupInitialAdmin('Manager#2026');
    expect(setupRes.recoveryKey).toMatch(/^KURDI-/);
    expect(setupRes.sessionToken).toBeTruthy();

    // Pharmacist account (checkoutSale requires a pharmacistId)
    const pharmacists = db.savePharmacist({
      code: 'PH-E2E',
      name: 'المدير',
      roleTitle: 'مدير',
      pin: '1234',
    });
    const pharmacistId = pharmacists[0].id;

    // 2. Save product & receive two batches with different expiry & cost
    const prods = db.saveProduct({
      nameAr: 'أوجمنتين 1 جرام',
      genericName: 'Amoxicillin/Clavulanate',
      category: 'مضادات حيوية',
      barcode: '6281009991',
      baseUnitNameAr: 'شريط',
      stripsPerBox: 14,
      allowStripSale: true,
      priceBoxSdg: 14000,
      reorderLevelBase: 14,
    });
    const prod = prods[0];
    expect(prod).toBeTruthy();

    db.addBatch({
      productId: prod.id,
      batchNumber: 'BATCH-A',
      expiryDate: '2027-03-01',
      quantityBase: 10,
      purchasePriceBaseSdg: 700,
    });
    db.addBatch({
      productId: prod.id,
      batchNumber: 'BATCH-B',
      expiryDate: '2027-09-01',
      quantityBase: 20,
      purchasePriceBaseSdg: 800,
    });

    // 3. Sell 1 BOX (14 strips) -> FEFO takes 10 from BATCH-A + 4 from BATCH-B
    const sale = db.checkoutSale({
      pharmacistId,
      cashierName: 'المدير',
      lines: [{ productId: prod.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 } as any],
      invoiceDiscountSdg: 0,
      payment: { cashSdg: 14000, bankakSdg: 0, creditSdg: 0 },
      idempotencyKey: 'SALE-E2E-1',
    });
    expect(sale.finalTotalSdg).toBe(14000);
    expect(sale.totalCostSdg).toBe(10 * 700 + 4 * 800);

    // 4. Partial RESTOCK return of 6 strips -> LIFO reversal: 4 back to BATCH-B, 2 to BATCH-A
    const saleItem = sale.items![0];
    expect(saleItem).toBeTruthy();
    db.processReturn({
      saleId: sale.id,
      saleItemId: saleItem.id,
      productId: prod.id,
      quantityBase: 6,
      condition: 'RESTOCK',
      reason: 'استرجاع جزئي سليم',
      idempotencyKey: 'RET-E2E-1',
    });

    const afterRestock = db.listProducts('6281009991')[0];
    const batchA = afterRestock.batches.find((b) => b.batchNumber === 'BATCH-A')!;
    const batchB = afterRestock.batches.find((b) => b.batchNumber === 'BATCH-B')!;
    expect(batchA.quantityBase).toBe(2);
    expect(batchB.quantityBase).toBe(20);

    // 5. Encrypted Backup & Audit Chain Verification
    const bk = backupSvc.createSnapshot('MANUAL');
    expect(fs.existsSync(bk.filePath)).toBe(true);
    expect(bk.encrypted).toBe(true);
    const auditCheck = db.verifyAuditChain();
    expect(auditCheck.valid).toBe(true);

    db.closeForRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
