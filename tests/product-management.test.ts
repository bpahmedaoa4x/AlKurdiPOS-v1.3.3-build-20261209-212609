import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), send: vi.fn() },
  contextBridge: { exposeInMainWorld: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn() },
  app: { getPath: vi.fn(), getName: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}));

import { PharmacyDatabase } from '../electron/db';
import { executeChannelCommand } from '../electron/ipc';
import { BackupManager } from '../electron/backup';
import { LanManager } from '../electron/lan';
import { createSession, clearRateLimitsForTests } from '../electron/security';
import { recordSecretTap, sortCashierProducts } from '../src/shared/domain';
import { ALLOWED_CHANNELS } from '../electron/channels';

let dir: string;
let db: PharmacyDatabase;
let backup: BackupManager;
let lan: LanManager;

function addProduct(suffix = '001') {
  db.saveProduct({
    nameAr: `صنف اختبار 118 ${suffix}`,
    genericName: 'Test 118',
    category: 'اختبار',
    barcode: `TEST-118-${suffix}`,
    baseUnitNameAr: 'شريط',
    stripsPerBox: 2,
    allowStripSale: true,
    priceBoxSdg: 2000,
    priceStripSdg: 1000,
    reorderLevelBase: 10,
    initialBatchNumber: 'T-118',
    initialExpiryDate: '2028-12-31',
    initialQuantityBase: 40,
    initialPurchasePriceBaseSdg: 50,
  });
  return db.listProducts().find((p) => p.barcode === `TEST-118-${suffix}`)!;
}

describe('Product visibility regressions', () => {
  it('allows the manager sale-detail action through the preload channel allow-list', () => {
    expect(ALLOWED_CHANNELS.has('sales:getById')).toBe(true);
  });

  it('triggers the hidden control only on the fifth rapid tap and resets after a long gap', () => {
    let state = { count: 0, lastAt: 0 };
    for (let tap = 1; tap <= 4; tap += 1) {
      const next = recordSecretTap(state, tap * 500);
      state = { count: next.count, lastAt: next.lastAt };
      expect(next.triggered).toBe(false);
    }
    const fifth = recordSecretTap(state, 2500);
    expect(fifth.triggered).toBe(true);
    const delayed = recordSecretTap({ count: 4, lastAt: 1000 }, 1800);
    expect(delayed).toEqual({ count: 1, lastAt: 1800, triggered: false });
  });

  it('keeps hidden products at the end of one complete cashier list, including beyond the first 60', () => {
    const products = Array.from({ length: 75 }, (_, index) => ({
      id: index + 1,
      nameAr: `صنف ${String(index + 1).padStart(3, '0')}`,
      isHidden: index >= 65,
    }));
    const ordered = sortCashierProducts(products);
    expect(ordered).toHaveLength(75);
    expect(ordered.slice(0, 65).every((product) => !product.isHidden)).toBe(true);
    expect(ordered.slice(65).every((product) => product.isHidden)).toBe(true);
  });
});

describe('Product management permissions and lifecycle', () => {
  beforeEach(() => {
    clearRateLimitsForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v118-'));
    db = new PharmacyDatabase(dir);
    backup = new BackupManager(db, dir);
    lan = new LanManager({ mode: 'OFF' } as any, async () => ({}));
  });

  afterEach(() => {
    try { db.closeForRestore(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('hides products from manager and directory lists but keeps them available in POS search', () => {
    const product = addProduct();
    const manager = createSession({ id: 1, code: 'M118', name: 'مدير', role: 'MANAGER' });

    executeChannelCommand(db, backup, lan, 'products:setHidden', [{ id: product.id, hidden: true }], manager.token);

    expect(db.listProducts().some((p) => p.id === product.id)).toBe(false);
    expect(db.listHiddenProducts().some((p) => p.id === product.id)).toBe(true);
    const saleList = executeChannelCommand(db, backup, lan, 'products:listForSale', ['اختبار'], manager.token) as any[];
    expect(saleList.some((p: any) => p.id === product.id)).toBe(true);
    expect(saleList.find((p: any) => p.id === product.id)?.isHidden).toBe(true);

    // Hidden is an administrative-list flag only: the cashier transaction remains normal.
    const pharmacist = db.savePharmacist({ code: 'HIDSALE', name: 'كاشير اختبار', roleTitle: 'صيدلاني', pin: '1234' })[0];
    const cashierSession = createSession({ id: pharmacist.id, code: pharmacist.code, name: pharmacist.name, role: 'PHARMACIST' });
    const sale = executeChannelCommand(db, backup, lan, 'sales:checkout', [{
      lines: [{ productId: product.id, unitTier: 'BOX', quantity: 1, discountSdg: 0 }],
      invoiceDiscountSdg: 0,
      payment: { cashSdg: 2000, bankakSdg: 0, creditSdg: 0 },
      idempotencyKey: 'HIDDEN-PRODUCT-SALE-118',
    }], cashierSession.token) as any;
    expect(sale.finalTotalSdg).toBe(2000);
    expect(db.listProducts('', true).find((p) => p.id === product.id)?.availableBase).toBe(38);
    const saleDetails = executeChannelCommand(db, backup, lan, 'sales:getById', [sale.id], manager.token) as any;
    expect(saleDetails.id).toBe(sale.id);

    executeChannelCommand(db, backup, lan, 'products:setHidden', [{ id: product.id, hidden: false }], manager.token);
    expect(db.listProducts().some((p) => p.id === product.id)).toBe(true);
  });

  it('keeps one unified cashier list and places hidden products after all visible products', () => {
    const visible = addProduct('VISIBLE');
    const hidden = addProduct('HIDDEN');
    const manager = createSession({ id: 11, code: 'M130', name: 'مدير', role: 'MANAGER' });

    executeChannelCommand(db, backup, lan, 'products:setHidden', [{ id: hidden.id, hidden: true }], manager.token);

    const managerList = db.listProducts();
    expect(managerList.some((p) => p.id === hidden.id)).toBe(false);

    const cashierList = executeChannelCommand(db, backup, lan, 'products:listForSale', [''], undefined) as any[];
    expect(cashierList.map((p) => p.id)).toEqual([visible.id, hidden.id]);
    expect(cashierList.filter((p) => p.isHidden)).toHaveLength(1);
    expect(cashierList.some((p) => p.id === hidden.id)).toBe(true);
  });

  it('restricts editing and hiding/deleting to managers', () => {
    const product = addProduct();
    const pharmacist = createSession({ id: 2, code: 'P118', name: 'موظف', role: 'PHARMACIST' });
    expect(() => executeChannelCommand(db, backup, lan, 'products:update', [{ id: product.id, nameAr: 'اسم معدل' }], pharmacist.token))
      .toThrow(/صلاحيات الحساب/);
    expect(() => executeChannelCommand(db, backup, lan, 'products:softDelete', [product.id], pharmacist.token))
      .toThrow(/صلاحيات الحساب/);
  });

  it('soft-deletes a product without deleting its batches or stock history', () => {
    const product = addProduct();
    const manager = createSession({ id: 3, code: 'M119', name: 'مدير', role: 'MANAGER' });
    executeChannelCommand(db, backup, lan, 'products:softDelete', [product.id], manager.token);

    const raw = (db as any).db;
    expect(raw.prepare('SELECT isActive FROM products WHERE id = ?').get(product.id).isActive).toBe(0);
    expect(raw.prepare('SELECT COUNT(*) AS c FROM product_batches WHERE productId = ?').get(product.id).c).toBe(1);
    expect(raw.prepare('SELECT quantityBase FROM product_batches WHERE productId = ?').get(product.id).quantityBase).toBe(40);
    expect(db.listProducts().some((p) => p.id === product.id)).toBe(false);
  });
});
