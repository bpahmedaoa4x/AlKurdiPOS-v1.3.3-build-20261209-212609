import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

// ipc.ts/preload.ts/backup.ts import 'electron' at top level; stub it so tests run headless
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
import { createSession, clearRateLimitsForTests, hashSecret } from '../electron/security';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-phaseA-'));
}

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function settingKeys(db: PharmacyDatabase): string[] {
  return ((db as any).db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map((r) => r.key);
}

function setSetting(db: PharmacyDatabase, key: string, value: string): void {
  (db as any).db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

function tableNames(db: PharmacyDatabase): string[] {
  return ((db as any).db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all() as Array<{ name: string }>).map((r) => r.name);
}

function columnNamesOf(db: PharmacyDatabase, table: string): string[] {
  return ((db as any).db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((r) => r.name);
}

function scalar(db: PharmacyDatabase, sql: string): number {
  const row = (db as any).db.prepare(sql).get() as Record<string, number>;
  return Number(Object.values(row)[0]);
}

/**
 * Raw better-sqlite3 legacy fixture (snake_case v1.0.x-style schema, user_version=0).
 * variants:
 *  - default:         legacy-only tables (rename path) + app_settings carrying adminPass* keys
 *  - bothTables:      legacy AND modern tables coexist for settings/audit_log/archives (merge path)
 *  - adminPassOnly:   modern settings table containing ONLY legacy adminPass* rows (promotion path)
 */
function buildLegacyFixture(dir: string, variant: 'default' | 'bothTables' | 'adminPassOnly' = 'default'): void {
  const dbPath = path.join(dir, 'alkurdi-pharmacy.sqlite');
  const raw = new Database(dbPath);
  const admin = hashSecret('Legacy#2026');
  const rec = hashSecret('KURDI-AAAA-BBBB-CCCC');

  if (variant === 'adminPassOnly') {
    raw.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const ins = raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    ins.run('adminPassSalt', admin.salt);
    ins.run('adminPassHash', admin.hash);
    ins.run('recoveryKeySalt', rec.salt);
    ins.run('recoveryKeyHash', rec.hash);
    raw.close();
    return;
  }

  raw.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_ar TEXT NOT NULL,
      name_normalized TEXT NOT NULL,
      barcode TEXT NOT NULL,
      price_box_sdg INTEGER NOT NULL,
      price_strip_sdg INTEGER NOT NULL,
      is_active INTEGER NOT NULL
    );
    CREATE TABLE product_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      batch_number TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      purchase_price_base_sdg INTEGER NOT NULL,
      quantity_base INTEGER NOT NULL,
      received_at TEXT NOT NULL
    );
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      name_normalized TEXT NOT NULL,
      phone TEXT NOT NULL,
      notes TEXT NOT NULL,
      credit_limit_sdg INTEGER NOT NULL,
      balance_sdg INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_no TEXT NOT NULL,
      created_at TEXT NOT NULL,
      cashier_name TEXT NOT NULL,
      final_total_sdg INTEGER NOT NULL
    );
    CREATE TABLE sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      product_name_ar TEXT NOT NULL,
      unit_tier TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      quantity_base INTEGER NOT NULL,
      unit_price_sdg INTEGER NOT NULL,
      discount_sdg INTEGER NOT NULL,
      line_total_sdg INTEGER NOT NULL,
      cost_total_sdg INTEGER NOT NULL,
      batch_allocations_json TEXT NOT NULL
    );
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      details TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );
    CREATE TABLE monthly_archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month_key TEXT NOT NULL,
      sales_count INTEGER NOT NULL,
      gross_revenue_sdg INTEGER NOT NULL,
      total_discount_sdg INTEGER NOT NULL,
      net_revenue_sdg INTEGER NOT NULL,
      total_cogs_sdg INTEGER NOT NULL,
      net_profit_sdg INTEGER NOT NULL,
      expenses_total_sdg INTEGER NOT NULL,
      archived_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);

  const insSetting = raw.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)');
  insSetting.run('pharmacyName', 'صيدلية الكردي القديمة');
  insSetting.run('adminPassSalt', admin.salt);
  insSetting.run('adminPassHash', admin.hash);
  insSetting.run('recoveryKeySalt', rec.salt);
  insSetting.run('recoveryKeyHash', rec.hash);

  raw
    .prepare(
      `INSERT INTO products (name_ar, name_normalized, barcode, price_box_sdg, price_strip_sdg, is_active)
       VALUES (?, ?, ?, ?, ?, 1)`
    )
    .run('بنادول', 'بنادول', '6291001', 100, 20);
  raw
    .prepare(
      `INSERT INTO product_batches (product_id, batch_number, expiry_date, purchase_price_base_sdg, quantity_base, received_at)
       VALUES (1, 'B1', '2027-06-30', 80, 30, ?)`
    )
    .run(new Date().toISOString());
  raw
    .prepare(
      `INSERT INTO customers (code, name, name_normalized, phone, notes, credit_limit_sdg, balance_sdg, created_at)
       VALUES ('CUST-0001', 'عميل تجريبي', 'عميل تجريبي', '0912345678', '', 500000, 500, ?)`
    )
    .run(new Date().toISOString());
  raw
    .prepare(`INSERT INTO sales (invoice_no, created_at, cashier_name, final_total_sdg) VALUES ('INV-001', ?, 'الكاشير', 250)`)
    .run(new Date().toISOString());
  raw
    .prepare(
      `INSERT INTO sale_items (sale_id, product_id, product_name_ar, unit_tier, quantity, quantity_base, unit_price_sdg, discount_sdg, line_total_sdg, cost_total_sdg, batch_allocations_json)
       VALUES (1, 1, 'بنادول', 'BOX', 1, 1, 250, 0, 250, 200, '[]')`
    )
    .run();

  // legacy sha256 audit chain (accepted by verifyAuditChain)
  const ts1 = '2026-01-01T00:00:00.000Z';
  const h1 = sha256(`${ts1}|SEED_ONE|المدير|سجل أول|GENESIS`);
  const ts2 = '2026-01-02T00:00:00.000Z';
  const h2 = sha256(`${ts2}|SEED_TWO|المدير|سجل ثانٍ|${h1}`);
  const insAudit = raw.prepare(
    'INSERT INTO audit_logs (timestamp, action, actor, details, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insAudit.run(ts1, 'SEED_ONE', 'المدير', 'سجل أول', 'GENESIS', h1);
  insAudit.run(ts2, 'SEED_TWO', 'المدير', 'سجل ثانٍ', h1, h2);

  // explicit id=2 so the merge variant has disjoint pks from the modern row (id=1) —
  // INSERT OR IGNORE keeps modern on conflict by design; non-conflicting legacy rows must survive.
  raw
    .prepare(
      `INSERT INTO monthly_archives (id, month_key, sales_count, gross_revenue_sdg, total_discount_sdg, net_revenue_sdg, total_cogs_sdg, net_profit_sdg, expenses_total_sdg, archived_at, payload_json)
       VALUES (2, '2025-12', 1, 250, 0, 250, 200, 50, 0, ?, '{}')`
    )
    .run(new Date().toISOString());

  if (variant === 'bothTables') {
    raw.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        details TEXT NOT NULL,
        prevHash TEXT NOT NULL,
        entryHash TEXT NOT NULL
      );
      CREATE TABLE archives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monthKey TEXT NOT NULL,
        salesCount INTEGER NOT NULL,
        grossRevenueSdg INTEGER NOT NULL,
        totalDiscountSdg INTEGER NOT NULL,
        netRevenueSdg INTEGER NOT NULL,
        totalCogsSdg INTEGER NOT NULL,
        netProfitSdg INTEGER NOT NULL,
        expensesTotalSdg INTEGER NOT NULL,
        archivedAt TEXT NOT NULL,
        payloadJson TEXT NOT NULL
      );
    `);
    const insModern = raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    insModern.run('pharmacyName', 'صيدلية الكردي الحديثة');
    insModern.run('lanMode', 'STANDALONE');
    raw
      .prepare(
        `INSERT INTO archives (monthKey, salesCount, grossRevenueSdg, totalDiscountSdg, netRevenueSdg, totalCogsSdg, netProfitSdg, expensesTotalSdg, archivedAt, payloadJson)
         VALUES ('2025-11', 1, 100, 0, 100, 60, 40, 0, ?, '{}')`
      )
      .run(new Date().toISOString());
    // audit_log modern stays EMPTY — legacy rows must be copied in whole
  }

  raw.close();
}

describe('Core database security, authentication and migration regressions', () => {
  let dir: string;
  let db: PharmacyDatabase;
  let backup: BackupManager;
  let lan: LanManager;

  beforeEach(() => {
    clearRateLimitsForTests();
    dir = tmp();
    db = new PharmacyDatabase(dir);
    backup = new BackupManager(db, dir);
    lan = new LanManager({ mode: 'OFF' } as any, async () => ({}));
  });

  afterEach(() => {
    vi.useRealTimers();
    try {
      db.closeForRestore();
    } catch {
      /* already closed */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ─── P0-04 (FIRST: before anything could seed localAdminUnlockedSessionToken) ───

  describe('Strict role-based access control', () => {
    it('rejects a non-PUBLIC channel with no session', () => {
      expect(() => executeChannelCommand(db, backup, lan, 'backup:list', [], undefined)).toThrow(/انتهت الجلسة/);
    });

    it('PUBLIC channels work without a session', () => {
      const products = executeChannelCommand(db, backup, lan, 'products:list', [''], undefined);
      expect(Array.isArray(products)).toBe(true);
      const settings = executeChannelCommand(db, backup, lan, 'settings:get', [], undefined) as Record<string, unknown>;
      expect(settings.pharmacyName).toBeTruthy();
    });

    it('MANAGER session can call backup:list; CASHIER is rejected', () => {
      const mgr = createSession({ id: 1, code: 'M1', name: 'مدير', role: 'MANAGER' });
      const list = executeChannelCommand(db, backup, lan, 'backup:list', [], mgr.token);
      expect(Array.isArray(list)).toBe(true);

      const cashier = createSession({ id: 2, code: 'C1', name: 'كاشير', role: 'CASHIER' });
      expect(() => executeChannelCommand(db, backup, lan, 'backup:list', [], cashier.token)).toThrow(
        /صلاحيات الحساب \(CASHIER\)/
      );
    });

    it('rejects an expired session after 13h', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const s = createSession({ id: 3, code: 'M2', name: 'مدير', role: 'MANAGER' });
      vi.setSystemTime(Date.now() + 13 * 60 * 60 * 1000);
      // no intermediate getValidSession with this token (it slides expiry)
      expect(() => executeChannelCommand(db, backup, lan, 'backup:list', [], s.token)).toThrow(/انتهت الجلسة/);
      vi.useRealTimers();
    });
  });

  // ─── P0-02 ───

  describe('Tamper-evident audit chain', () => {
    it('logAudit works and the chain stays valid across reopen', () => {
      expect(() => db.logAudit('TEST_ONE', 'سجل اختبار')).not.toThrow();
      db.logAudit('TEST_TWO', 'سجل اختبار ثانٍ');
      const v1 = db.verifyAuditChain();
      expect(v1.valid).toBe(true);
      expect(v1.totalChecked).toBeGreaterThanOrEqual(2);

      db.closeForRestore();
      db.reopen();
      db.logAudit('TEST_THREE', 'سجل بعد إعادة الفتح');
      const v2 = db.verifyAuditChain();
      expect(v2.valid).toBe(true);
      expect(v2.totalChecked).toBeGreaterThanOrEqual(3);
    });
  });

  // ─── P0-03 ───

  describe('Administrator authentication', () => {
    it('setup/change/recovery roundtrip with canonical keys and min-6 everywhere', () => {
      // min-6 on setup
      expect(() => db.setupInitialAdmin('1234')).toThrow(/6 خانات/);
      expect(db.isAdminInitialized()).toBe(false);

      const res = db.setupInitialAdmin('Manager#2026');
      expect(res.recoveryKey).toBeTruthy();
      expect(res.sessionToken).toBeTruthy();
      expect(db.isAdminInitialized()).toBe(true);
      expect(db.verifyAdminPassword('Manager#2026')).toBe(true);
      expect(db.verifyAdminPassword('wrong-pass')).toBe(false);

      // canonical keys present, legacy keys gone
      const keys = settingKeys(db);
      expect(keys).toContain('adminPasswordHash');
      expect(keys).toContain('adminPasswordSalt');
      expect(keys).not.toContain('adminPassHash');
      expect(keys).not.toContain('adminPassSalt');

      // setup twice rejected
      expect(() => db.setupInitialAdmin('Another#123')).toThrow(/مسبقاً/);

      // change: min-6 + verify first, canonical-only afterwards
      expect(() => db.changeAdminPassword('Manager#2026', '12345')).toThrow(/6 خانات/);
      db.changeAdminPassword('Manager#2026', 'Second#456');
      expect(db.verifyAdminPassword('Second#456')).toBe(true);
      expect(db.verifyAdminPassword('Manager#2026')).toBe(false);
      expect(settingKeys(db)).not.toContain('adminPassHash');

      // recovery roundtrip: rotates password AND recovery key
      const r = db.resetAdminByRecoveryKey(res.recoveryKey, 'Third#789');
      expect(r.ok).toBe(true);
      expect(r.newRecoveryKey).toBeTruthy();
      expect(r.newRecoveryKey).not.toBe(res.recoveryKey);
      expect(db.verifyAdminPassword('Third#789')).toBe(true);
      expect(db.verifyAdminPassword('Second#456')).toBe(false);

      // stale recovery key rejected
      expect(() => db.resetAdminByRecoveryKey(res.recoveryKey, 'Fourth#321')).toThrow(/مفتاح الاسترداد/);
      // min-6 on reset
      expect(() => db.resetAdminByRecoveryKey(r.newRecoveryKey!, '12345')).toThrow(/6 خانات/);
      // password unchanged by the failed attempts above
      expect(db.verifyAdminPassword('Third#789')).toBe(true);
    });

    it('legacy adminPass* promoted on reopen; state-B stale keys rejected and removed', () => {
      // seed legacy-only keys (pre-migration shape)
      const legacy = hashSecret('Legacy#2026');
      setSetting(db, 'adminPassSalt', legacy.salt);
      setSetting(db, 'adminPassHash', legacy.hash);
      db.closeForRestore();
      db = new PharmacyDatabase(dir);

      expect(db.isAdminInitialized()).toBe(true);
      expect(db.verifyAdminPassword('Legacy#2026')).toBe(true);
      let keys = settingKeys(db);
      expect(keys).toContain('adminPasswordHash');
      expect(keys).not.toContain('adminPassHash');

      // state B: canonical present + stale legacy pair → stale must lose and be deleted
      const current = hashSecret('Current#456');
      setSetting(db, 'adminPasswordSalt', current.salt);
      setSetting(db, 'adminPasswordHash', current.hash);
      const stale = hashSecret('Stale#999');
      setSetting(db, 'adminPassSalt', stale.salt);
      setSetting(db, 'adminPassHash', stale.hash);
      db.closeForRestore();
      db = new PharmacyDatabase(dir);

      expect(db.verifyAdminPassword('Current#456')).toBe(true);
      expect(db.verifyAdminPassword('Stale#999')).toBe(false);
      keys = settingKeys(db);
      expect(keys).not.toContain('adminPassHash');
      expect(keys).not.toContain('adminPassSalt');
    });
  });

  // ─── P0-05 ───

  describe('Analytics accounting correctness', () => {
    it('getAnalytics does not throw and sums balanceSdg as customer debt', () => {
      const an = db.getAnalytics({ fromDate: '', toDate: '' });
      expect(an).toBeTruthy();
      expect(typeof an.totalCustomerDebtSdg).toBe('number');
      expect(an.totalCustomerDebtSdg).toBe(0);

      db.saveCustomer({ name: 'عميل الاختبار', phone: '0912345678' });
      (db as any).db.prepare('UPDATE customers SET balanceSdg = 500').run();
      const an2 = db.getAnalytics({ fromDate: '', toDate: '' });
      expect(an2.totalCustomerDebtSdg).toBe(500);
    });
  });

  // ─── P0-01 raw legacy fixtures ───

  describe('Legacy database migration fixtures', () => {
    it('snake_case fixture: renames, user_version=2, PRE_MIGRATION backup, promotion, sums, chain', () => {
      const d = tmp();
      buildLegacyFixture(d, 'default');
      const fdb = new PharmacyDatabase(d);
      try {
        const names = tableNames(fdb);
        expect(names).toContain('settings');
        expect(names).not.toContain('app_settings');
        expect(names).toContain('audit_log');
        expect(names).not.toContain('audit_logs');
        expect(names).toContain('archives');
        expect(names).not.toContain('monthly_archives');

        const prodCols = columnNamesOf(fdb, 'products');
        expect(prodCols).toContain('nameAr');
        expect(prodCols).not.toContain('name_ar');
        const saleCols = columnNamesOf(fdb, 'sales');
        expect(saleCols).toContain('invoiceNumber');
        expect(saleCols).not.toContain('invoice_no');
        const inv = (fdb as any).db.prepare('SELECT invoiceNumber FROM sales').get() as { invoiceNumber: string };
        expect(inv.invoiceNumber).toBe('INV-001');

        expect(Number((fdb as any).db.pragma('user_version', { simple: true }))).toBe(2);

        const bakDir = path.join(d, 'backups');
        expect(fs.existsSync(bakDir)).toBe(true);
        expect(fs.readdirSync(bakDir).some((f) => f.startsWith('alkurdi-PRE_MIGRATION-'))).toBe(true);

        // promotion
        expect(fdb.isAdminInitialized()).toBe(true);
        expect(fdb.verifyAdminPassword('Legacy#2026')).toBe(true);
        expect(settingKeys(fdb)).not.toContain('adminPassHash');
        expect(settingKeys(fdb)).toContain('adminPasswordHash');

        // sums preserved
        expect(scalar(fdb, 'SELECT COALESCE(SUM(quantityBase), 0) AS s FROM product_batches')).toBe(30);
        expect(scalar(fdb, 'SELECT COALESCE(SUM(balanceSdg), 0) AS s FROM customers')).toBe(500);

        // chain valid after renames
        const v = fdb.verifyAuditChain();
        expect(v.valid).toBe(true);
        expect(v.totalChecked).toBeGreaterThanOrEqual(2);

        // analytics works on migrated data (P0-05 regression guard)
        expect(fdb.getAnalytics({ fromDate: '', toDate: '' }).totalCustomerDebtSdg).toBe(500);
      } finally {
        fdb.closeForRestore();
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('both-tables-exist merge: legacy wins settings, rows merged, legacy dropped', () => {
      const d = tmp();
      buildLegacyFixture(d, 'bothTables');
      const fdb = new PharmacyDatabase(d);
      try {
        const names = tableNames(fdb);
        expect(names).not.toContain('app_settings');
        expect(names).not.toContain('audit_logs');
        expect(names).not.toContain('monthly_archives');

        // settings: legacy-wins on conflict, modern-only key preserved
        const ph = (fdb as any).db.prepare("SELECT value FROM settings WHERE key = 'pharmacyName'").get() as {
          value: string;
        };
        expect(ph.value).toBe('صيدلية الكردي القديمة');
        const lanMode = (fdb as any).db.prepare("SELECT value FROM settings WHERE key = 'lanMode'").get() as {
          value: string;
        };
        expect(lanMode.value).toBe('STANDALONE');

        // audit: legacy rows copied into (empty) modern table, chain intact
        expect(scalar(fdb, 'SELECT COUNT(*) AS c FROM audit_log')).toBe(2);
        expect(fdb.verifyAuditChain().valid).toBe(true);

        // archives: both months present (legacy row merged alongside modern row)
        expect(scalar(fdb, 'SELECT COUNT(*) AS c FROM archives')).toBe(2);
        const months = ((fdb as any).db.prepare('SELECT monthKey FROM archives ORDER BY id').all() as Array<{
          monthKey: string;
        }>).map((r) => r.monthKey);
        expect(months).toContain('2025-11');
        expect(months).toContain('2025-12');

        // promotion from merged legacy keys
        expect(fdb.verifyAdminPassword('Legacy#2026')).toBe(true);
        expect(settingKeys(fdb)).not.toContain('adminPassHash');

        expect(Number((fdb as any).db.pragma('user_version', { simple: true }))).toBe(2);
        expect(fs.readdirSync(path.join(d, 'backups')).some((f) => f.startsWith('alkurdi-PRE_MIGRATION-'))).toBe(true);
      } finally {
        fdb.closeForRestore();
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('adminPass*-only fixture: promoted on open, legacy keys removed', () => {
      const d = tmp();
      buildLegacyFixture(d, 'adminPassOnly');
      const fdb = new PharmacyDatabase(d);
      try {
        expect(fdb.isAdminInitialized()).toBe(true);
        expect(fdb.verifyAdminPassword('Legacy#2026')).toBe(true);
        const keys = settingKeys(fdb);
        expect(keys).toContain('adminPasswordHash');
        expect(keys).not.toContain('adminPassHash');
        expect(keys).not.toContain('adminPassSalt');
        expect(Number((fdb as any).db.pragma('user_version', { simple: true }))).toBe(2);
      } finally {
        fdb.closeForRestore();
        fs.rmSync(d, { recursive: true, force: true });
      }
    });
  });
});
