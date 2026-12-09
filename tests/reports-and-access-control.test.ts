import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PharmacyDatabase } from '../electron/db';
import { BackupManager } from '../electron/backup';
import { LanManager } from '../electron/lan';
import { executeChannelCommand } from '../electron/ipc';
import { LAN_FORWARDABLE_CHANNELS } from '../electron/channels';
import { getValidSession, mapRoleTitleToRole } from '../electron/security';
import { normalizeArabic } from '../src/shared/domain';

function createDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-v125-report-'));
  const db = new PharmacyDatabase(dir);
  const backup = new BackupManager(db, dir);
  const lan = new LanManager(db.getLanConfig(), async () => null);
  return { dir, db, backup, lan };
}

describe('Report-driven regressions', () => {
  it('does not infer manager role from a job-title substring and requires PIN length 4-8', () => {
    expect(mapRoleTitleToRole('مدير مناوب')).toBe('PHARMACIST');
    expect(mapRoleTitleToRole('مدير')).toBe('MANAGER');
    expect(mapRoleTitleToRole('مراجع')).toBe('AUDITOR');
    const { dir, db } = createDb();
    try {
      expect(() => db.savePharmacist({ code: 'SHORT', name: 'موظف', roleTitle: 'صيدلاني', pin: '111' })).toThrow(/4 إلى 8/);
      db.savePharmacist({ code: 'cash01', name: 'موظف', roleTitle: 'صيدلاني', pin: '1111' });
      expect(() => db.savePharmacist({ code: 'CASH01', name: 'مكرر', roleTitle: 'صيدلاني', pin: '2222' })).toThrow(/مستخدم بالفعل/);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restricts LAN RPC at the server allow-list and revokes a cashier session on remote logout', async () => {
    expect(LAN_FORWARDABLE_CHANNELS.has('auth:logout')).toBe(true);
    for (const blocked of ['auth:loginAdmin', 'auth:changePassword', 'backup:restore', 'analytics:get', 'sales:getById', 'lan:apply']) {
      expect(LAN_FORWARDABLE_CHANNELS.has(blocked)).toBe(false);
    }
    const { dir, db, backup, lan } = createDb();
    try {
      const employee = db.savePharmacist({ code: 'LAN01', name: 'صيدلي الشبكة', roleTitle: 'صيدلاني', pin: '1111' })[0];
      const loggedIn = db.loginPharmacist(employee.code, '1111');
      expect(getValidSession(loggedIn.sessionToken!)).not.toBeNull();
      executeChannelCommand(db, backup, lan, 'auth:logout', [], loggedIn.sessionToken, false);
      expect(getValidSession(loggedIn.sessionToken!)).toBeNull();
    } finally {
      await lan.stop();
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts purchase cost from pharmacist product lists and invalidates sessions for disabled employees', () => {
    const { dir, db, backup, lan } = createDb();
    try {
      const employee = db.savePharmacist({ code: 'COST01', name: 'صيدلي', roleTitle: 'صيدلاني', pin: '1111' })[0];
      const product = db.saveProduct({
        nameAr: 'صنف تكلفة سري', genericName: 'Cost visibility test', category: 'اختبار', barcode: `COST-${Date.now()}`,
        baseUnitNameAr: 'شريط', stripsPerBox: 1, allowStripSale: true, priceBoxSdg: 1000, priceStripSdg: 1000,
        reorderLevelBase: 1, initialBatchNumber: 'COST-B1', initialExpiryDate: '2028-12-31',
        initialQuantityBase: 2, initialPurchasePriceBaseSdg: 400,
      })[0];
      const login = db.loginPharmacist(employee.code, '1111');
      const visible = executeChannelCommand(db, backup, lan, 'products:listForSale', [''], login.sessionToken, false) as any[];
      const listed = visible.find((entry) => entry.id === product.id)!;
      expect(listed).toBeTruthy();
      expect(listed.latestPurchasePriceBaseSdg).toBeUndefined();
      expect(listed.batches[0].purchasePriceBaseSdg).toBeUndefined();
      db.savePharmacist({ id: employee.id, code: employee.code, name: employee.name, roleTitle: employee.roleTitle, isActive: false });
      expect(getValidSession(login.sessionToken!)).toBeNull();
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes Arabic-Indic and Persian numerals for consistent search', () => {
    expect(normalizeArabic('٥٠٠')).toBe('500');
    expect(normalizeArabic('۵۰۰')).toBe('500');
    expect(normalizeArabic('بـاراسيتامول')).toBe('باراسيتامول');
  });

  it('scopes held carts by pharmacist and applies an idle lock to the cashier screen', () => {
    const { dir, db } = createDb();
    try {
      const a = db.savePharmacist({ code: 'HOLD01', name: 'أحمد', roleTitle: 'صيدلاني', pin: '1111' })[0];
      const b = db.savePharmacist({ code: 'HOLD02', name: 'سارة', roleTitle: 'صيدلاني', pin: '2222' })[1];
      db.saveHeldCart({ pharmacistId: a.id, cashierName: a.name, customerLabel: 'عميل أحمد', lines: [] }, a.id);
      db.saveHeldCart({ pharmacistId: b.id, cashierName: b.name, customerLabel: 'عميل سارة', lines: [] }, b.id);
      expect(db.listHeldCarts(a.id).map((held) => held.cashierName)).toEqual([a.name]);
      const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/components/SalesScreen.tsx'), 'utf8');
      expect(source).toMatch(/CASHIER_IDLE_TIMEOUT_MS = 10 \* 60 \* 1000/);
      expect(source).toMatch(/pointerdown.*pointermove.*keydown.*input/s);
    } finally {
      db.closeForRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps removed supplier, purchase, expense and shift features inaccessible and removes their DB APIs', () => {
    const channels = fs.readFileSync(path.resolve(process.cwd(), 'electron/channels.ts'), 'utf8');
    const dbSource = fs.readFileSync(path.resolve(process.cwd(), 'electron/db.ts'), 'utf8');
    for (const channel of ['suppliers:list', 'suppliers:save', 'purchases:list', 'purchases:record', 'expenses:list', 'shifts:open']) {
      expect(channels).not.toContain(channel);
    }
    for (const method of ['public listSuppliers(', 'public saveSupplier(', 'public recordPurchase(', 'public listExpenses(', 'public addExpense(', 'public openShift(', 'public closeBlindShift(']) {
      expect(dbSource).not.toContain(method);
    }
  });
});
