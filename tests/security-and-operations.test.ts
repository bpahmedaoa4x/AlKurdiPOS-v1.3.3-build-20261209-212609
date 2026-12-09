import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

// ipc.ts imports 'electron' at top level; stub it so tests run headless.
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
import { BackupManager } from '../electron/backup';
import { LanManager } from '../electron/lan';
import { executeChannelCommand } from '../electron/ipc';
import { createSession } from '../electron/security';
import { parseExcelPreview } from '../electron/excel';

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Security and operational safeguards', () => {
  it('P1-04: external backup requires a portable passphrase (AKBKP1 header)', () => {
    const tmpDir = makeTmp('alkurdi-b04-');
    const db = new PharmacyDatabase(tmpDir);
    const backup = new BackupManager(db, tmpDir);

    const target = path.join(tmpDir, 'exported-backup.sqlite');
    const info = backup.exportBackupToPath(target, true, 'Test#2026');
    expect(info.encrypted).toBe(true);
    const header = fs.readFileSync(target).subarray(0, 6).toString('utf8');
    expect(header).toBe('AKBKP1');

    db.closeForRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P1-14: empty Excel price cells fall back to derived prices (never silently 0)', () => {
    const tmpDir = makeTmp('alkurdi-b14-');
    const file = path.join(tmpDir, 'products.xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      [
        'الاسم التجاري',
        'الباركود',
        'سعر الصندوق',
        'سعر الشريط',
        'أشرطة بالصندوق',
        'الكمية بالشرائط',
        'تاريخ الصلاحية',
      ],
      ['صنف بأسعار صريحة', '6281112223', 1000, 50, 10, 0, ''],
      ['صنف بأسعار مشتقة', '', 800, '', 10, 0, ''],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'ورقة');
    XLSX.writeFile(wb, file);

    const preview = parseExcelPreview(file);
    expect(preview.errors).toEqual([]);
    expect(preview.validRows).toHaveLength(2);

    const explicit = preview.validRows[0];
    expect(explicit.priceStripSdg).toBe(50); // explicit value wins over derived
    expect(explicit.allowStripSale).toBe(true);

    const derivedRow = preview.validRows[1];
    // Empty strip prices are derived from the box price and strips-per-box count.
    expect(derivedRow.priceStripSdg).toBe(80); // 800 / 10
    expect(derivedRow.priceStripSdg).toBeGreaterThan(0)

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P1-11: getAnalytics aggregates past 2000 invoices (cashCollectedSdg stays exact)', () => {
    const tmpDir = makeTmp('alkurdi-b11-');
    const db = new PharmacyDatabase(tmpDir);
    const raw = (db as any).db;
    const insert = raw.prepare(
      `INSERT INTO sales
         (invoiceNumber, createdAt, pharmacistId, cashierName, grossTotalSdg, discountTotalSdg,
          finalTotalSdg, paidCashSdg, paidBankakSdg, creditSdg, totalCostSdg, expectedProfitSdg, actualProfitSdg)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertPayment = raw.prepare('INSERT INTO sale_payments (saleId, method, amountSdg, bankakRef, createdAt) VALUES (?, ?, ?, ?, ?)');
    const TOTAL = 2005;
    raw.transaction(() => {
      for (let i = 0; i < TOTAL; i++) {
        const saleInfo = insert.run(
          `INV-BULK-${i}`,
          `2026-01-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
          1,
          'كاشير الاختبار',
          10,
          0,
          10,
          10,
          0,
          0,
          5,
          5,
          5
        );
        insertPayment.run(Number(saleInfo.lastInsertRowid), 'CASH', 10, '', `2026-01-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`);
      }
    })();

    const analytics = db.getAnalytics({ fromDate: '', toDate: '' });
    expect(analytics.cashCollectedSdg).toBe(TOTAL * 10);
    expect(analytics.grossSalesSdg).toBe(TOTAL * 10);
    // Display cap only — aggregates above must not be limited by it.
    expect(analytics.filteredInvoices.length).toBe(2000);

    db.closeForRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P1-03: a custom LAN pairing key persists across restart and never leaks via settings:get', async () => {
    const tmpDir = makeTmp('alkurdi-b03-');
    let db = new PharmacyDatabase(tmpDir);
    const backup = new BackupManager(db, tmpDir);
    const lan = new LanManager(
      {
        mode: 'STANDALONE',
        deviceName: 'جهاز الاختبار',
        port: 4545,
        serverIp: '192.168.43.1',
        serverHost: '192.168.43.1',
        pairingKey: '',
      },
      async () => null
    );
    const token = createSession({ id: 1, code: 'MGR', name: 'مدير', role: 'MANAGER' }).token;

    await executeChannelCommand(
      db,
      backup,
      lan,
      'lan:apply',
      [
        {
          mode: 'STANDALONE',
          deviceName: 'جهاز الاختبار',
          port: 4555,
          pairingKey: 'MY-PAIRING-KEY-123',
          serverIp: '192.168.43.2',
        },
      ],
      token
    );
    expect(db.getLanConfig().pairingKey).toBe('MY-PAIRING-KEY-123');

    // Simulate an app restart: reopen the DB — the custom key must survive.
    db.closeForRestore();
    db = new PharmacyDatabase(tmpDir);
    expect(db.getLanConfig().pairingKey).toBe('MY-PAIRING-KEY-123');
    // settings:get must never expose the key.
    expect((db.getSettings() as any).lanPairingKey).toBeUndefined();

    db.closeForRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P2-01: main.ts CSP drops script unsafe-inline and allows dev HMR websockets', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'electron/main.ts'), 'utf8');
    expect(src).not.toMatch(/script-src 'self' 'unsafe-inline'/);
    expect(src).toMatch(/ws:\/\/localhost:\*/);
    expect(src).toMatch(/ws:\/\/127\.0\.0\.1:\*/);
  });
});
