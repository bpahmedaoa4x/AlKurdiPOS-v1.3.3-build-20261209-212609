import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {
  hashSecret,
  verifySecret,
  generateRecoveryKey,
  generatePairingKey,
  createSession,
  checkRateLimit,
  recordAuthResult,
  mapRoleTitleToRole,
  redactSensitiveDetails,
  computeAuditHmac,
  ensureSystemSecrets,
  encryptBufferAesGcm,
  decryptBufferAesGcm,
  revokeSessionsForUser,
} from './security';
import { EXPECTED_COLUMNS, COLUMN_RENAMES, TABLE_RENAMES, snakeCase, type ExpectedColumn } from './schemaExpected';
import {
  normalizeArabic,
  resolveTrackedUnitPrices,
  unitMultiplierBase,
  roundSdg,
  validateSplitPayment,
  allocateFefoBatches,
  getLocalDateString,
  getLocalMonthString,
  isValidCalendarDate,
} from '../src/shared/domain';
import path from 'node:path';
import fs from 'node:fs';
import type {
  AnalyticsFilter,
  AnalyticsPayload,
  ArchiveSummary,
  AuditEntry,
  AuditVerificationResult,
  CheckoutInput,
  CustomerLedgerDetail,
  CustomerRecord,
  DebtPaymentInput,
  DebtPaymentReceiptData,
  ExcelImportRow,
  HeldCartRecord,
  LanConfig,
  PharmacistAccount,
  PharmacySettings,
  ProductBatch,
  BatchRecord,
  ProductWithStock,
  ReturnRecord,
  SaleItemRecord,
  SaleRecord,
  StocktakeItemResult,
} from '../src/shared/types';

export class PharmacyDatabase {
  private db!: Database.Database;
  private hmacKey!: Buffer;
  private backupKey!: Buffer;
  private readonly dbPath: string;
  private readonly userDataDir: string;
  private auditLegacyImportPending = false;

  constructor(userDataDir: string) {
    fs.mkdirSync(userDataDir, { recursive: true });
    this.userDataDir = userDataDir;
    this.dbPath = path.join(userDataDir, 'alkurdi-pharmacy.sqlite');
    this.openAndInit();
  }

  public getDbPath(): string {
    return this.dbPath;
  }

  public vacuumInto(targetPath: string): void {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  public checkpointWal(): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  public closeForRestore(): void {
    if (this.db && this.db.open) {
      this.db.close();
    }
  }

  public reopen(): void {
    this.openAndInit();
  }

  private openAndInit(): void {
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');

    const integrity = this.db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`فشل فحص سلامة قاعدة البيانات SQLite: ${String(integrity)}`);
    }

    // P0-02: load the per-installation HMAC key BEFORE any audit logging can occur.
    const secrets = ensureSystemSecrets(this.userDataDir);
    if (!Buffer.isBuffer(secrets.hmacKey) || secrets.hmacKey.length !== 32) {
      throw new Error('مفتاح HMAC غير صالح في ملف المفاتيح النظامي (يجب أن يكون 32 بايت).');
    }
    this.hmacKey = secrets.hmacKey;
    this.backupKey = secrets.backupKey;

    // P0-01: legacy schema detection + verified raw backup BEFORE any DDL.
    this.migrateLegacySchema();

    this.createSchema();
    // P0-03: converge admin password setting keys before any auth check.
    this.migrateAdminKeys();
    this.ensureExpectedColumns();
    this.runNumberedMigrations();
    this.ensureDefaultSettingsOnly();
    if (this.auditLegacyImportPending) this.resealImportedLegacyAuditChain();
  }

  private tableExists(name: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    return Boolean(row);
  }

  private columnNames(table: string): string[] {
    const rows = this.db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  private hasAnyUserTable(): boolean {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .get() as { c: number };
    return row.c > 0;
  }

  // P0-01: verified raw backup taken BEFORE any DDL. Never swallowed — failure aborts the migration (Arabic).
  private takeRawPreMigrationBackup(): string {
    const bakDir = path.join(path.dirname(this.dbPath), 'backups');
    fs.mkdirSync(bakDir, { recursive: true });
    const snapPath = path.join(bakDir, `alkurdi-PRE_MIGRATION-${Date.now()}.enc`);
    const rawTempPath = `${snapPath}.tmp.sqlite`;
    this.checkpointWal();
    try {
      fs.copyFileSync(this.dbPath, rawTempPath);
      const verify = new Database(rawTempPath, { readonly: true, fileMustExist: true });
      try {
        const ok = verify.pragma('integrity_check', { simple: true });
        if (ok !== 'ok') throw new Error(`integrity_check=${String(ok)}`);
      } finally {
        verify.close();
      }
      const encrypted = encryptBufferAesGcm(fs.readFileSync(rawTempPath), this.backupKey);
      const fd = fs.openSync(snapPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, encrypted); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return snapPath;
    } catch (err) {
      try { if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath); } catch {}
      throw new Error(`فشل التحقق من نسخة ما قبل الترحيل المشفرة: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try { if (fs.existsSync(rawTempPath)) fs.unlinkSync(rawTempPath); } catch {}
    }
  }

  private restoreRawBackup(backupPath: string): void {
    try {
      this.closeForRestore();
      const encrypted = fs.readFileSync(backupPath);
      const plain = decryptBufferAesGcm(encrypted, this.backupKey);
      fs.writeFileSync(this.dbPath, plain, { mode: 0o600 });
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.unlinkSync(this.dbPath + suffix);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* best effort — original migration error is rethrown by caller */
    }
  }

  private captureDataSnapshot(): Record<string, number> {
    const snap: Record<string, number> = {};
    const fixedTables = [
      'products',
      'product_batches',
      'sales',
      'sale_items',
      'customers',
      'suppliers',
      'purchases',
      'pharmacists',
      'expenses',
      'shifts',
      'returns',
      'debt_payments',
      'sale_payments',
      'held_carts',
    ];
    for (const table of fixedTables) {
      if (!this.tableExists(table)) continue;
      const row = this.db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number };
      snap[`count:${table}`] = row.c;
    }
    const sums: Array<[string, string, string]> = [
      ['product_batches', 'quantityBase', 'quantity_base'],
      ['customers', 'balanceSdg', 'balance_sdg'],
      ['sales', 'finalTotalSdg', 'final_total_sdg'],
      ['expenses', 'amountSdg', 'amount_sdg'],
      ['debt_payments', 'totalPaidSdg', 'total_paid_sdg'],
    ];
    for (const [table, modernCol, legacyCol] of sums) {
      if (!this.tableExists(table)) continue;
      const cols = this.columnNames(table);
      const col = cols.includes(modernCol) ? modernCol : cols.includes(legacyCol) ? legacyCol : null;
      if (!col) continue;
      const row = this.db.prepare(`SELECT COALESCE(SUM("${col}"), 0) AS s FROM "${table}"`).get() as { s: number };
      snap[`sum:${table}.${modernCol}`] = Number(row.s);
    }
    return snap;
  }

  private mergeLegacyTable(legacy: string, modern: string): void {
    const modernCols = this.columnNames(modern);
    const legacyCols = new Set(this.columnNames(legacy));
    const colList = modernCols.map((c) => `"${c}"`).join(', ');
    const selectParts = modernCols.map((c) => {
      if (legacyCols.has(c)) return `src."${c}"`;
      const spec = (EXPECTED_COLUMNS[modern] ?? []).find((e: ExpectedColumn) => e.name === c);
      if (spec && spec.default !== null) return spec.default;
      if (spec && spec.notNull) return spec.type === 'TEXT' ? "''" : '0';
      return 'NULL';
    });
    const selectList = selectParts.join(', ');

    if (modern === 'settings') {
      // legacy-wins: upsert legacy value over modern on key conflict
      this.db.exec(
        `INSERT INTO "${modern}" (${colList}) SELECT ${selectList} FROM "${legacy}" src WHERE 1=1 ` +
          `ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`
      );
    } else {
      this.db.exec(`INSERT OR IGNORE INTO "${modern}" (${colList}) SELECT ${selectList} FROM "${legacy}" src`);
    }

    // assert every legacy row exists in modern (by primary key) before dropping legacy
    const pk = (EXPECTED_COLUMNS[modern] ?? []).find((e: ExpectedColumn) => e.isPrimaryKey)?.name;
    if (pk) {
      const missing = (
        this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM "${legacy}" src WHERE NOT EXISTS (SELECT 1 FROM "${modern}" m WHERE m."${pk}" = src."${pk}")`
          )
          .get() as { c: number }
      ).c;
      if (missing > 0) {
        throw new Error(`${missing} سجل لم ينتقل من ${legacy} إلى ${modern} — أُلغي الترحيل`);
      }
    }
    this.db.exec(`DROP TABLE "${legacy}"`);
  }

  private applyLegacyMigration(
    tableRenames: Array<[string, string]>,
    tableMerges: Array<[string, string]>,
    columnRenames: Array<{ table: string; from: string; to: string }>
  ): void {
    const tx = this.db.transaction(() => {
      const before = this.captureDataSnapshot();

      // 1) column renames FIRST (physical tables may still be legacy-named)
      for (const op of columnRenames) {
        this.db.exec(`ALTER TABLE "${op.table}" RENAME COLUMN "${op.from}" TO "${op.to}"`);
      }

      // 2) table renames (legacy only) then merges (both exist)
      for (const [legacy, modern] of tableRenames) {
        this.db.exec(`ALTER TABLE "${legacy}" RENAME TO "${modern}"`);
      }
      for (const [legacy, modern] of tableMerges) {
        this.mergeLegacyTable(legacy, modern);
      }

      // 3) fixed-table counts + sums must be preserved (alias tables excluded — row-existence covers them)
      const after = this.captureDataSnapshot();
      const mismatches: string[] = [];
      for (const key of Object.keys(before)) {
        if (after[key] !== before[key]) mismatches.push(`${key}: ${before[key]} → ${after[key]}`);
      }
      if (mismatches.length > 0) {
        throw new Error(`عدم تطابق السجلات والأرصدة أثناء الترحيل (${mismatches.join('، ')})`);
      }
    });
    tx();
  }

  private migrateLegacySchema(): void {
    // Legacy audit_logs used an unkeyed SHA-256 chain. When imported, its content
    // is explicitly re-sealed under this installation's HMAC key after migration;
    // verifyAuditChain never accepts forgeable SHA-only entries at runtime.
    this.auditLegacyImportPending = this.tableExists('audit_logs');
    // --- detect table ops: legacy present → rename; both present → merge ---
    const tableRenames: Array<[string, string]> = [];
    const tableMerges: Array<[string, string]> = [];
    for (const [legacy, modern] of TABLE_RENAMES) {
      const hasLegacy = this.tableExists(legacy);
      const hasModern = this.tableExists(modern);
      if (hasLegacy && hasModern) tableMerges.push([legacy, modern]);
      else if (hasLegacy) tableRenames.push([legacy, modern]);
    }

    // --- detect column ops on physical tables (legacy name if present, else modern) ---
    const reverseRenames = new Map<string, string>();
    for (const [legacy, modern] of Object.entries(COLUMN_RENAMES)) reverseRenames.set(modern, legacy);
    const modernToLegacyTable = new Map<string, string>();
    for (const [legacy, modern] of TABLE_RENAMES) modernToLegacyTable.set(modern, legacy);

    const columnRenames: Array<{ table: string; from: string; to: string }> = [];
    let missingCols = 0;
    for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
      const legacyAlias = modernToLegacyTable.get(table);
      let physical: string | null = null;
      if (legacyAlias && this.tableExists(legacyAlias)) physical = legacyAlias;
      else if (this.tableExists(table)) physical = table;
      else continue; // table absent — createSchema builds it modern
      const actual = new Set(this.columnNames(physical));
      for (const col of expected) {
        if (col.isPrimaryKey || actual.has(col.name)) continue;
        const source = reverseRenames.get(col.name) ?? snakeCase(col.name);
        if (source !== col.name && actual.has(source)) {
          columnRenames.push({ table: physical, from: source, to: col.name });
        } else {
          missingCols++;
        }
      }
    }

    const userVersion = Number(this.db.pragma('user_version', { simple: true }) || 0);
    const legacyOps = tableRenames.length > 0 || tableMerges.length > 0 || columnRenames.length > 0;
    const needsDdl = legacyOps || userVersion < 2 || missingCols > 0;
    if (!needsDdl) return;

    const hadTables = this.hasAnyUserTable();
    let backupPath: string | null = null;
    if (hadTables) backupPath = this.takeRawPreMigrationBackup();

    if (legacyOps) {
      try {
        this.applyLegacyMigration(tableRenames, tableMerges, columnRenames);
      } catch (err) {
        if (backupPath) this.restoreRawBackup(backupPath);
        throw new Error(
          `فشل ترحيل المخطط القديم إلى البنية الحديثة: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private ensureExpectedColumns(): void {
    const tx = this.db.transaction(() => {
      for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
        if (!this.tableExists(table)) continue; // createSchema builds missing tables fresh
        const actual = new Set(this.columnNames(table));
        for (const col of expected) {
          if (col.isPrimaryKey || actual.has(col.name)) continue;
          let defaultSql = '';
          if (col.default !== null) defaultSql = ` DEFAULT ${col.default}`;
          else if (col.notNull) defaultSql = col.type === 'TEXT' ? ` DEFAULT ''` : ` DEFAULT 0`;
          const notNullSql = col.notNull ? ' NOT NULL' : '';
          this.db.exec(`ALTER TABLE "${table}" ADD COLUMN "${col.name}" ${col.type}${notNullSql}${defaultSql}`);
          // When upgrading a v1.3.0 database, infer legacy price-source ownership exactly once
          // as each new marker is introduced. A positive existing price is treated as manual;
          // the zero counterpart can then be calculated and marked as derived.
          if (table === 'products' && col.name === 'priceBoxIsManual') {
            this.db.exec('UPDATE products SET priceBoxIsManual = CASE WHEN priceBoxSdg > 0 THEN 1 ELSE 0 END');
          } else if (table === 'products' && col.name === 'priceStripIsManual') {
            this.db.exec('UPDATE products SET priceStripIsManual = CASE WHEN priceStripSdg > 0 THEN 1 ELSE 0 END');
          }
        }
      }
    });
    tx();
  }

  private migrateAdminKeys(): void {
    const tx = this.db.transaction(() => {
      const canonical = this.getSettingValue('adminPasswordHash', '');
      if (!canonical) {
        const legacyHash = this.getSettingValue('adminPassHash', '');
        if (legacyHash) {
          this.setSettingValue('adminPasswordSalt', this.getSettingValue('adminPassSalt', ''));
          this.setSettingValue('adminPasswordHash', legacyHash);
        }
      }
      this.db.prepare("DELETE FROM settings WHERE key IN ('adminPassSalt','adminPassHash')").run();
    });
    tx();
  }

  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pharmacists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        roleTitle TEXT NOT NULL DEFAULT 'صيدلاني',
        pinSalt TEXT NOT NULL,
        pinHash TEXT NOT NULL,
        isActive INTEGER NOT NULL DEFAULT 1,
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nameAr TEXT NOT NULL,
        nameNormalized TEXT NOT NULL,
        genericName TEXT NOT NULL,
        genericNormalized TEXT NOT NULL,
        category TEXT NOT NULL,
        barcode TEXT NOT NULL UNIQUE,
        baseUnitNameAr TEXT NOT NULL DEFAULT 'شريط',
        stripsPerBox INTEGER NOT NULL DEFAULT 1,
        allowStripSale INTEGER NOT NULL DEFAULT 1,
        priceBoxSdg INTEGER NOT NULL,
        priceStripSdg INTEGER NOT NULL,
        priceBoxIsManual INTEGER NOT NULL DEFAULT 1,
        priceStripIsManual INTEGER NOT NULL DEFAULT 1,
        reorderLevelBase INTEGER NOT NULL DEFAULT 10,
        maxStockLevelBase INTEGER NOT NULL DEFAULT 1000,
        requestCount INTEGER NOT NULL DEFAULT 0,
        isActive INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS product_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        productId INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        batchNumber TEXT NOT NULL,
        expiryDate TEXT NOT NULL,
        purchasePriceBaseSdg INTEGER NOT NULL,
        quantityBase INTEGER NOT NULL,
        supplierName TEXT NOT NULL DEFAULT 'مورد عام',
        receivedAt TEXT NOT NULL
      );



      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        nameNormalized TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        creditLimitSdg INTEGER NOT NULL DEFAULT 500000,
        balanceSdg INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoiceNumber TEXT NOT NULL UNIQUE,
        idempotencyKey TEXT UNIQUE,
        createdAt TEXT NOT NULL,
        pharmacistId INTEGER NOT NULL,
        cashierName TEXT NOT NULL,
        deviceName TEXT NOT NULL DEFAULT 'الجهاز الرئيسي',
        customerId INTEGER,
        customerName TEXT,
        grossTotalSdg INTEGER NOT NULL,
        discountTotalSdg INTEGER NOT NULL,
        finalTotalSdg INTEGER NOT NULL,
        paidCashSdg INTEGER NOT NULL,
        paidBankakSdg INTEGER NOT NULL,
        extraPaymentSdg INTEGER NOT NULL DEFAULT 0,
        invoiceAdjustmentSdg INTEGER NOT NULL DEFAULT 0,
        creditSdg INTEGER NOT NULL,
        remainingDebtSdg INTEGER NOT NULL DEFAULT 0,
        bankakRef TEXT NOT NULL DEFAULT '',
        totalCostSdg INTEGER NOT NULL,
        expectedProfitSdg INTEGER NOT NULL,
        actualProfitSdg INTEGER NOT NULL,
        originalGrossTotalSdg INTEGER NOT NULL DEFAULT 0,
        originalDiscountTotalSdg INTEGER NOT NULL DEFAULT 0,
        originalFinalTotalSdg INTEGER NOT NULL DEFAULT 0,
        originalTotalCostSdg INTEGER NOT NULL DEFAULT 0,
        originalExpectedProfitSdg INTEGER NOT NULL DEFAULT 0,
        originalActualProfitSdg INTEGER NOT NULL DEFAULT 0,
        originalPaidCashSdg INTEGER NOT NULL DEFAULT 0,
        originalPaidBankakSdg INTEGER NOT NULL DEFAULT 0,
        originalCreditSdg INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        isReturned INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sale_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        saleId INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
        productId INTEGER NOT NULL,
        productNameAr TEXT NOT NULL,
        unitTier TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        quantityBase INTEGER NOT NULL,
        stripsPerBoxAtSale INTEGER NOT NULL DEFAULT 1,
        grossLineSdg INTEGER NOT NULL DEFAULT 0,
        returnedQtyBase INTEGER NOT NULL DEFAULT 0,
        unitPriceSdg INTEGER NOT NULL,
        discountSdg INTEGER NOT NULL,
        invoiceAdjustmentShareSdg INTEGER NOT NULL DEFAULT 0,
        lineTotalSdg INTEGER NOT NULL,
        costTotalSdg INTEGER NOT NULL,
        costKnown INTEGER NOT NULL DEFAULT 1,
        batchAllocationsJson TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sale_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        saleId INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
        method TEXT NOT NULL,
        amountSdg INTEGER NOT NULL,
        bankakRef TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS debt_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receiptNumber TEXT NOT NULL UNIQUE,
        idempotencyKey TEXT UNIQUE,
        customerId INTEGER NOT NULL REFERENCES customers(id),
        customerName TEXT NOT NULL,
        pharmacistId INTEGER NOT NULL,
        cashierName TEXT NOT NULL,
        deviceName TEXT NOT NULL DEFAULT 'الجهاز الرئيسي',
        cashSdg INTEGER NOT NULL,
        bankakSdg INTEGER NOT NULL,
        totalPaidSdg INTEGER NOT NULL,
        bankakRef TEXT NOT NULL DEFAULT '',
        previousBalanceSdg INTEGER NOT NULL,
        newBalanceSdg INTEGER NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS debt_payment_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        debtPaymentId INTEGER NOT NULL REFERENCES debt_payments(id) ON DELETE CASCADE,
        saleId INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
        amountSdg INTEGER NOT NULL,
        cashSdg INTEGER NOT NULL DEFAULT 0,
        bankakSdg INTEGER NOT NULL DEFAULT 0,
        actualProfitSdg INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS held_carts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pharmacistId INTEGER NOT NULL,
        cashierName TEXT NOT NULL,
        customerLabel TEXT NOT NULL,
        cartJson TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS returns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        saleId INTEGER NOT NULL,
        invoiceNumber TEXT NOT NULL,
        productId INTEGER NOT NULL,
        productNameAr TEXT NOT NULL,
        quantityBase INTEGER NOT NULL,
        refundSdg INTEGER NOT NULL,
        condition TEXT NOT NULL,
        reason TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );


      CREATE TABLE IF NOT EXISTS archives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monthKey TEXT NOT NULL UNIQUE,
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

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        details TEXT NOT NULL,
        prevHash TEXT NOT NULL,
        entryHash TEXT NOT NULL
      );
    `);
  }

  
  private hasColumn(table: string, col: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === col);
  }

  private addColumnIfMissing(table: string, col: string, defSql: string): void {
    if (!this.hasColumn(table, col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
    }
  }

  private runNumberedMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        appliedAt TEXT NOT NULL
      );
    `);

    let preMigrationBackupTaken = false;
    // v1.2.1: store invoice-level total adjustment and its proportional item allocations.
    // Legacy extraPaymentSdg is retained for backward compatibility only; new sales never use it.
    this.addColumnIfMissing('sales', 'extraPaymentSdg', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('sales', 'invoiceAdjustmentSdg', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('sale_items', 'invoiceAdjustmentShareSdg', 'INTEGER NOT NULL DEFAULT 0');

    // v1.1.8: take a verified snapshot before the additive hidden-catalog migration.
    if (!this.hasColumn('products', 'isHidden')) {
      const productCount = Number((this.db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c);
      if (productCount > 0) {
        this.takeRawPreMigrationBackup();
        preMigrationBackupTaken = true;
      }
      this.addColumnIfMissing('products', 'isHidden', 'INTEGER NOT NULL DEFAULT 0');
    }

    // The runtime sale model has only BOX and STRIP units.

    this.addColumnIfMissing('sale_items', 'stripsPerBoxAtSale', 'INTEGER NOT NULL DEFAULT 1');
    this.addColumnIfMissing('sale_items', 'grossLineSdg', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('sale_items', 'returnedQtyBase', 'INTEGER NOT NULL DEFAULT 0');
    for (const col of ['originalGrossTotalSdg','originalDiscountTotalSdg','originalFinalTotalSdg','originalTotalCostSdg','originalExpectedProfitSdg','originalActualProfitSdg','originalPaidCashSdg','originalPaidBankakSdg','originalCreditSdg']) this.addColumnIfMissing('sales', col, 'INTEGER NOT NULL DEFAULT 0');
    for (const col of ['grossReturnedSdg','discountReturnedSdg','actualProfitReturnedSdg']) this.addColumnIfMissing('returns', col, 'INTEGER NOT NULL DEFAULT 0');
    for (const col of ['saleItemId','refundMethod','cashRefundSdg','bankakRefundSdg','creditReducedSdg','costReturnedSdg','batchRestoresJson','idempotencyKey','shiftId']) {
      const defs: Record<string, string> = { saleItemId: 'INTEGER', refundMethod: "TEXT NOT NULL DEFAULT 'CASH'", cashRefundSdg: 'INTEGER NOT NULL DEFAULT 0', bankakRefundSdg: 'INTEGER NOT NULL DEFAULT 0', creditReducedSdg: 'INTEGER NOT NULL DEFAULT 0', costReturnedSdg: 'INTEGER NOT NULL DEFAULT 0', batchRestoresJson: "TEXT NOT NULL DEFAULT '[]'", idempotencyKey: 'TEXT', shiftId: 'INTEGER' };
      this.addColumnIfMissing('returns', col, defs[col]);
    }
    this.addColumnIfMissing('debt_payment_allocations', 'actualProfitSdg', 'INTEGER NOT NULL DEFAULT 0');
    // v1.3.1 adds sale-cost provenance and manual/derived price provenance.
    const hadCostKnown = this.hasColumn('sale_items', 'costKnown');
    const hadBoxPriceSource = this.hasColumn('products', 'priceBoxIsManual');
    const hadStripPriceSource = this.hasColumn('products', 'priceStripIsManual');
    if ((!hadCostKnown || !hadBoxPriceSource || !hadStripPriceSource) && !preMigrationBackupTaken) {
      const existingData = Number((this.db.prepare(`SELECT
        (SELECT COUNT(*) FROM products) + (SELECT COUNT(*) FROM product_batches) +
        (SELECT COUNT(*) FROM sales) + (SELECT COUNT(*) FROM sale_items) AS c`).get() as { c: number }).c);
      if (existingData > 0) this.takeRawPreMigrationBackup();
    }
    this.addColumnIfMissing('sale_items', 'costKnown', 'INTEGER NOT NULL DEFAULT 1');
    // Track the manually entered side so its calculated counterpart stays synchronized.
    this.addColumnIfMissing('products', 'priceBoxIsManual', 'INTEGER NOT NULL DEFAULT 1');
    this.addColumnIfMissing('products', 'priceStripIsManual', 'INTEGER NOT NULL DEFAULT 1');
    if (!hadBoxPriceSource) this.db.exec('UPDATE products SET priceBoxIsManual = CASE WHEN priceBoxSdg > 0 THEN 1 ELSE 0 END');
    if (!hadStripPriceSource) this.db.exec('UPDATE products SET priceStripIsManual = CASE WHEN priceStripSdg > 0 THEN 1 ELSE 0 END');
    // Complete older one-sided records and explicitly mark the calculated side as derived.
    this.db.exec(`
      UPDATE products SET priceStripSdg = MAX(1, CAST(ROUND(priceBoxSdg * 1.0 / MAX(1, stripsPerBox)) AS INTEGER)), priceStripIsManual = 0
      WHERE priceBoxSdg > 0 AND priceStripSdg <= 0 AND priceBoxIsManual = 1;
      UPDATE products SET priceBoxSdg = priceStripSdg * MAX(1, stripsPerBox), priceBoxIsManual = 0
      WHERE priceStripSdg > 0 AND priceBoxSdg <= 0 AND priceStripIsManual = 1;
    `);
    this.db.exec(`UPDATE sales SET
      originalGrossTotalSdg = CASE WHEN originalGrossTotalSdg = 0 THEN grossTotalSdg ELSE originalGrossTotalSdg END,
      originalDiscountTotalSdg = CASE WHEN originalGrossTotalSdg = 0 THEN discountTotalSdg ELSE originalDiscountTotalSdg END,
      originalFinalTotalSdg = CASE WHEN originalGrossTotalSdg = 0 THEN finalTotalSdg ELSE originalFinalTotalSdg END,
      originalTotalCostSdg = CASE WHEN originalGrossTotalSdg = 0 THEN totalCostSdg ELSE originalTotalCostSdg END,
      originalExpectedProfitSdg = CASE WHEN originalGrossTotalSdg = 0 THEN expectedProfitSdg ELSE originalExpectedProfitSdg END,
      originalActualProfitSdg = CASE WHEN originalGrossTotalSdg = 0 THEN actualProfitSdg ELSE originalActualProfitSdg END,
      originalPaidCashSdg = CASE WHEN originalGrossTotalSdg = 0 THEN paidCashSdg ELSE originalPaidCashSdg END,
      originalPaidBankakSdg = CASE WHEN originalGrossTotalSdg = 0 THEN paidBankakSdg ELSE originalPaidBankakSdg END,
      originalCreditSdg = CASE WHEN originalGrossTotalSdg = 0 THEN creditSdg ELSE originalCreditSdg END`);

    const currentVersion = Number(this.db.pragma('user_version', { simple: true }) || 0);
    if (currentVersion >= 2) {
      // v1.1.3 incremental additive column (non-breaking, keeps user_version >= 2 compatible)
      this.addColumnIfMissing('returns', 'shiftId', 'INTEGER');
      return;
    }

    const beforeCounts = {
      products: (this.db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number }).c,
      batches: (this.db.prepare('SELECT COUNT(*) as c FROM product_batches').get() as { c: number }).c,
      sales: (this.db.prepare('SELECT COUNT(*) as c FROM sales').get() as { c: number }).c,
      customers: (this.db.prepare('SELECT COUNT(*) as c FROM customers').get() as { c: number }).c,
      totalStock: Number((this.db.prepare('SELECT COALESCE(SUM(quantityBase), 0) as s FROM product_batches').get() as { s: number }).s),
      totalBalance: Number((this.db.prepare('SELECT COALESCE(SUM(balanceSdg), 0) as s FROM customers').get() as { s: number }).s),
    };

    const tx = this.db.transaction(() => {
      // Sales & Sale Items upgrades
      this.addColumnIfMissing('sales', 'status', "TEXT NOT NULL DEFAULT 'ACTIVE'");
      this.addColumnIfMissing('sales', 'shiftId', 'INTEGER');
      this.addColumnIfMissing('sale_items', 'returnedQtyBase', 'INTEGER NOT NULL DEFAULT 0');

      // Returns upgrades
      this.addColumnIfMissing('returns', 'saleItemId', 'INTEGER');
      this.addColumnIfMissing('returns', 'refundMethod', "TEXT NOT NULL DEFAULT 'CASH'");
      this.addColumnIfMissing('returns', 'cashRefundSdg', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumnIfMissing('returns', 'bankakRefundSdg', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumnIfMissing('returns', 'creditReducedSdg', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumnIfMissing('returns', 'costReturnedSdg', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumnIfMissing('returns', 'batchRestoresJson', "TEXT NOT NULL DEFAULT '[]'");
      this.addColumnIfMissing('returns', 'idempotencyKey', 'TEXT');
      this.addColumnIfMissing('returns', 'shiftId', 'INTEGER');

      // Idempotency keys for all financial operations
      // Retired supplier/purchase modules are not created in new databases.
      // Existing legacy tables are left untouched so historical customer data is never dropped.
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_returns_idemp ON returns(idempotencyKey) WHERE idempotencyKey IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_batches_prod_exp ON product_batches(productId, expiryDate);
        CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(createdAt);
        CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(saleId);
        CREATE INDEX IF NOT EXISTS idx_debt_alloc_sale ON debt_payment_allocations(saleId);
      `);
      if (this.tableExists('suppliers')) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS supplier_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          supplierId INTEGER NOT NULL REFERENCES suppliers(id),
          supplierName TEXT NOT NULL,
          amountSdg INTEGER NOT NULL,
          method TEXT NOT NULL DEFAULT 'CASH',
          bankakRef TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          recordedBy TEXT NOT NULL DEFAULT 'المدير',
          shiftId INTEGER,
          idempotencyKey TEXT UNIQUE,
          createdAt TEXT NOT NULL
        );`);
      }
      if (this.tableExists('purchases')) {
        this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_purchases_idemp ON purchases(idempotencyKey) WHERE idempotencyKey IS NOT NULL');
      }

      // Backfill status & returnedQtyBase for any existing 1.0.0 returned sales
      this.db.exec(`
        UPDATE sales SET status = 'RETURNED' WHERE isReturned = 1 AND status = 'ACTIVE';
      `);

      const nowIso = new Date().toISOString();
      this.db.prepare('INSERT OR REPLACE INTO schema_migrations (version, name, appliedAt) VALUES (?, ?, ?)').run(
        2,
        'v1.0.2_atomic_schema_upgrade',
        nowIso
      );
      this.db.pragma('user_version = 2');

      const afterCounts = {
        products: (this.db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number }).c,
        batches: (this.db.prepare('SELECT COUNT(*) as c FROM product_batches').get() as { c: number }).c,
        sales: (this.db.prepare('SELECT COUNT(*) as c FROM sales').get() as { c: number }).c,
        customers: (this.db.prepare('SELECT COUNT(*) as c FROM customers').get() as { c: number }).c,
        totalStock: Number((this.db.prepare('SELECT COALESCE(SUM(quantityBase), 0) as s FROM product_batches').get() as { s: number }).s),
        totalBalance: Number((this.db.prepare('SELECT COALESCE(SUM(balanceSdg), 0) as s FROM customers').get() as { s: number }).s),
      };

      if (
        beforeCounts.products !== afterCounts.products ||
        beforeCounts.batches !== afterCounts.batches ||
        beforeCounts.sales !== afterCounts.sales ||
        beforeCounts.customers !== afterCounts.customers ||
        beforeCounts.totalStock !== afterCounts.totalStock ||
        beforeCounts.totalBalance !== afterCounts.totalBalance
      ) {
        throw new Error('فشل التحقق من تطابق السجلات والأرصدة أثناء الترحيل؛ تم إلغاء الترحيل تلقائياً لحماية البيانات.');
      }
    });

    tx();
  }

  private ensureDefaultSettingsOnly(): void {
    const defaults: Record<string, string> = {
      pharmacyName: 'صيدلية الكردي',
      address: 'السودان - الخرطوم',
      phone: '0912345678',
      receiptFooter: 'نتمنى لكم دوام الصحة والعافية - صيدلية الكردي',
      maxCashierDiscountPercent: '10',
      nearExpiryDays: '90',
      soundMuted: '0',
      lanMode: 'STANDALONE',
      lanDeviceName: 'الجهاز الرئيسي',
      lanPort: '4545',
      lanServerIp: '192.168.43.1',
      lanPairingKey: generatePairingKey(),
    };
    const stmt = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(defaults)) {
      stmt.run(k, v);
    }
  }

  private getSettingValue(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  private setSettingValue(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  public logAudit(action: string, details: string, actor = 'المدير'): void {
    const last = this.db
      .prepare('SELECT entryHash FROM audit_log ORDER BY id DESC LIMIT 1')
      .get() as { entryHash: string } | undefined;
    const prevHash = last ? last.entryHash : 'GENESIS';
    const timestamp = new Date().toISOString();
    const safeDetails = redactSensitiveDetails(details);
    const entryHash = computeAuditHmac(this.hmacKey, {
      timestamp,
      action,
      actor,
      details: safeDetails,
      prevHash,
    });
    this.db
      .prepare('INSERT INTO audit_log (timestamp, action, actor, details, prevHash, entryHash) VALUES (?, ?, ?, ?, ?, ?)')
      .run(timestamp, action, actor, safeDetails, prevHash, entryHash);
  }

  private resealImportedLegacyAuditChain(): void {
    const rows = this.db.prepare('SELECT id, timestamp, action, actor, details FROM audit_log ORDER BY id ASC').all() as Array<{
      id: number; timestamp: string; action: string; actor: string; details: string;
    }>;
    if (!rows.length) {
      this.auditLegacyImportPending = false;
      return;
    }
    const update = this.db.prepare('UPDATE audit_log SET prevHash = ?, entryHash = ? WHERE id = ?');
    const tx = this.db.transaction(() => {
      let previous = 'GENESIS';
      for (const row of rows) {
        const entryHash = computeAuditHmac(this.hmacKey, {
          prevHash: previous,
          action: row.action,
          actor: row.actor,
          details: row.details,
          timestamp: row.timestamp,
        });
        update.run(previous, entryHash, row.id);
        previous = entryHash;
      }
      // NOTE: no extra audit row is appended here. The imported legacy rows are
      // re-sealed in place so the chain verifies, and the migration keeps the
      // exact imported row count (verified by the v1.2.x migration tests).
    });
    tx();
    this.auditLegacyImportPending = false;
  }

  public verifyAuditChain(): AuditVerificationResult {
    const rows = this.db
      .prepare('SELECT id, timestamp, action, actor, details, prevHash, entryHash FROM audit_log ORDER BY id ASC')
      .all() as AuditEntry[];
    let expectedPrev = 'GENESIS';
    for (const r of rows) {
      if (r.prevHash !== expectedPrev) {
        return {
          valid: false,
          totalChecked: rows.length,
          brokenAtId: r.id,
          messageAr: `تم اكتشاف قطع أو حذف في سلسلة التدقيق عند السجل رقم #${r.id}`,
        };
      }
      const expectedHmac = computeAuditHmac(this.hmacKey, {
        timestamp: r.timestamp,
        action: r.action,
        actor: r.actor,
        details: r.details,
        prevHash: r.prevHash,
      });
      if (r.entryHash !== expectedHmac) {
        return {
          valid: false,
          totalChecked: rows.length,
          brokenAtId: r.id,
          messageAr: `تم اكتشاف تعديل غير مصرح به في سجل التدقيق رقم #${r.id}`,
        };
      }
      expectedPrev = r.entryHash;
    }
    return {
      valid: true,
      totalChecked: rows.length,
      messageAr: `سلسلة التدقيق سليمة وموقعة بمفتاح HMAC (${rows.length} سجل).`,
    };
  }

  public isAdminInitialized(): boolean {
    return Boolean(this.getSettingValue('adminPasswordHash', '')) || Boolean(this.getSettingValue('adminPassHash', ''));
  }

  public setupInitialAdmin(password: string): { recoveryKey: string; sessionToken: string } {
    if (!password || password.trim().length < 6) {
      throw new Error('كلمة مرور المدير يجب ألا تقل عن 6 خانات.');
    }
    if (this.isAdminInitialized()) {
      throw new Error('تم إعداد كلمة مرور المدير مسبقاً.');
    }
    const { salt, hash } = hashSecret(password);
    const recoveryKey = generateRecoveryKey();
    const rec = hashSecret(recoveryKey);
    const tx = this.db.transaction(() => {
      if (this.isAdminInitialized()) {
        throw new Error('تم إعداد كلمة مرور المدير مسبقاً.');
      }
      this.setSettingValue('adminPasswordSalt', salt);
      this.setSettingValue('adminPasswordHash', hash);
      this.setSettingValue('recoveryKeySalt', rec.salt);
      this.setSettingValue('recoveryKeyHash', rec.hash);
      this.db.prepare("DELETE FROM settings WHERE key IN ('adminPassSalt','adminPassHash')").run();
      this.logAudit('ADMIN_INITIALIZED', 'تم تهيئة كلمة مرور المدير ومفتاح الاسترداد الطارئ لأول مرة');
    });
    tx();
    const session = createSession({ id: 0, code: 'ADMIN', name: 'المدير', role: 'MANAGER' });
    return { recoveryKey, sessionToken: session.token };
  }

  public verifyAdminPassword(password: string): boolean {
    checkRateLimit('admin_login');
    let salt = this.getSettingValue('adminPasswordSalt', '');
    let hash = this.getSettingValue('adminPasswordHash', '');
    if (!hash) {
      salt = this.getSettingValue('adminPassSalt', '');
      hash = this.getSettingValue('adminPassHash', '');
    }
    const ok = verifySecret(password, salt, hash);
    recordAuthResult('admin_login', ok);
    return ok;
  }

  public loginAdminSession(password: string): { verified: boolean; sessionToken?: string } {
    const ok = this.verifyAdminPassword(password);
    if (!ok) return { verified: false };
    const session = createSession({ id: 0, code: 'ADMIN', name: 'المدير', role: 'MANAGER' });
    return { verified: true, sessionToken: session.token };
  }

  public resetAdminByRecoveryKey(
    recoveryKeyInput: string,
    newPassword: string
  ): { ok: boolean; newRecoveryKey?: string; sessionToken?: string } {
    checkRateLimit('admin_recovery');
    if (!newPassword || newPassword.trim().length < 6) {
      throw new Error('كلمة المرور الجديدة يجب ألا تقل عن 6 خانات.');
    }
    const recSalt = this.getSettingValue('recoveryKeySalt', '');
    const recHash = this.getSettingValue('recoveryKeyHash', '');
    const valid = verifySecret((recoveryKeyInput || '').trim().toUpperCase(), recSalt, recHash);
    recordAuthResult('admin_recovery', valid);
    if (!valid) throw new Error('مفتاح الاسترداد غير صحيح');

    const nextPass = hashSecret(newPassword);
    const rotatedKey = generateRecoveryKey();
    const nextRec = hashSecret(rotatedKey);
    const tx = this.db.transaction(() => {
      this.setSettingValue('adminPasswordSalt', nextPass.salt);
      this.setSettingValue('adminPasswordHash', nextPass.hash);
      this.setSettingValue('recoveryKeySalt', nextRec.salt);
      this.setSettingValue('recoveryKeyHash', nextRec.hash);
      this.db.prepare("DELETE FROM settings WHERE key IN ('adminPassSalt','adminPassHash')").run();
      this.logAudit('ADMIN_PASSWORD_RECOVERED', 'تم استعادة كلمة مرور المدير وتدوير مفتاح الاسترداد الطارئ');
    });
    tx();
    const session = createSession({ id: 0, code: 'ADMIN', name: 'المدير', role: 'MANAGER' });
    return { ok: true, newRecoveryKey: rotatedKey, sessionToken: session.token };
  }

  public changeAdminPassword(currentPassword: string, newPassword: string): void {
    if (!this.verifyAdminPassword(currentPassword)) {
      throw new Error('كلمة المرور الحالية غير صحيحة');
    }
    if (!newPassword || newPassword.trim().length < 6) {
      throw new Error('كلمة المرور الجديدة يجب ألا تقل عن 6 خانات');
    }
    const passSecured = hashSecret(newPassword.trim());
    const tx = this.db.transaction(() => {
      this.setSettingValue('adminPasswordSalt', passSecured.salt);
      this.setSettingValue('adminPasswordHash', passSecured.hash);
      this.db.prepare("DELETE FROM settings WHERE key IN ('adminPassSalt','adminPassHash')").run();
      this.logAudit('ADMIN_PASSWORD_CHANGED', 'قام المدير بتغيير كلمة المرور');
    });
    tx();
  }

  public getSettings(): PharmacySettings {
    return {
      pharmacyName: this.getSettingValue('pharmacyName', 'صيدلية الكردي'),
      address: this.getSettingValue('address', 'السودان - الخرطوم'),
      phone: this.getSettingValue('phone', '0912345678'),
      receiptFooter: this.getSettingValue('receiptFooter', 'نتمنى لكم دوام الصحة والعافية - صيدلية الكردي'),
      maxCashierDiscountPercent: Number(this.getSettingValue('maxCashierDiscountPercent', '10')),
      nearExpiryDays: Number(this.getSettingValue('nearExpiryDays', '90')),
      soundMuted: this.getSettingValue('soundMuted', '0') === '1',
      lanMode: (this.getSettingValue('lanMode', 'STANDALONE') as any) || 'STANDALONE',
      lanDeviceName: this.getSettingValue('lanDeviceName', 'الجهاز الرئيسي'),
      lanPort: Number(this.getSettingValue('lanPort', '4545')),
      lanServerIp: this.getSettingValue('lanServerIp', '192.168.43.1'),
    };
  }

  public updateSettings(partial: Partial<PharmacySettings>): PharmacySettings {
    const tx = this.db.transaction(() => {
      if (partial.pharmacyName !== undefined) this.setSettingValue('pharmacyName', partial.pharmacyName);
      if (partial.address !== undefined) this.setSettingValue('address', partial.address);
      if (partial.phone !== undefined) this.setSettingValue('phone', partial.phone);
      if (partial.receiptFooter !== undefined) this.setSettingValue('receiptFooter', partial.receiptFooter);
      if (partial.maxCashierDiscountPercent !== undefined)
        this.setSettingValue('maxCashierDiscountPercent', String(partial.maxCashierDiscountPercent));
      if (partial.nearExpiryDays !== undefined)
        this.setSettingValue('nearExpiryDays', String(partial.nearExpiryDays));
      if (partial.soundMuted !== undefined) this.setSettingValue('soundMuted', partial.soundMuted ? '1' : '0');
      if (partial.lanMode !== undefined) this.setSettingValue('lanMode', partial.lanMode);
      if (partial.lanDeviceName !== undefined) this.setSettingValue('lanDeviceName', partial.lanDeviceName);
      if (partial.lanPort !== undefined) this.setSettingValue('lanPort', String(partial.lanPort));
      if (partial.lanServerIp !== undefined) this.setSettingValue('lanServerIp', partial.lanServerIp);
      // P1-03: persist a user-entered pairing key so it survives restarts
      // (never returned by getSettings — the key is not exposed to settings:get).
      if (partial.lanPairingKey !== undefined && String(partial.lanPairingKey || '').trim()) {
        this.setSettingValue('lanPairingKey', String(partial.lanPairingKey).trim());
      }
      this.logAudit('SETTINGS_UPDATED', 'تم تحديث إعدادات الصيدلية');
    });
    tx();
    return this.getSettings();
  }

  public getLanConfig(): LanConfig {
    const s = this.getSettings();
    let pairingKey = this.getSettingValue('lanPairingKey', '');
    if (!pairingKey) {
      pairingKey = generatePairingKey();
      this.setSettingValue('lanPairingKey', pairingKey);
    }
    return {
      mode: s.lanMode,
      deviceName: s.lanDeviceName,
      port: s.lanPort,
      serverIp: s.lanServerIp,
      serverHost: s.lanServerIp,
      pairingKey,
    };
  }

  public listPharmacists(): PharmacistAccount[] {
    const rows = this.db
      .prepare('SELECT id, code, name, roleTitle, isActive, createdAt FROM pharmacists ORDER BY id ASC')
      .all() as any[];
    return rows.map((r) => ({ ...r, isActive: Boolean(r.isActive) }));
  }

  public savePharmacist(input: {
    id?: number;
    code: string;
    name: string;
    roleTitle: string;
    pin?: string;
    isActive?: boolean;
  }): PharmacistAccount[] {
    const code = input.code.trim().toUpperCase();
    const name = input.name.trim();
    const requestedRoleTitle = String(input.roleTitle || 'صيدلاني').trim();
    const roleTitle = ['صيدلاني', 'كاشير', 'مراجع', 'مدير'].includes(requestedRoleTitle) ? requestedRoleTitle : 'صيدلاني';
    if (!code || !name) throw new Error('يرجى إدخال رمز واسم الموظف');
    const duplicateCode = this.db.prepare('SELECT id FROM pharmacists WHERE UPPER(code) = ? AND (? IS NULL OR id <> ?) LIMIT 1')
      .get(code, input.id ?? null, input.id ?? null) as { id: number } | undefined;
    if (duplicateCode) throw new Error(`رمز الموظف (${code}) مستخدم بالفعل، اختر رمزاً مختلفاً.`);

    const tx = this.db.transaction(() => {
      if (input.id) {
        if (input.pin && input.pin.trim()) {
          if (!/^\d{4,8}$/.test(input.pin.trim())) {
            throw new Error('الرمز السري للموظف يجب أن يتكون من 4 إلى 8 أرقام');
          }
          const secured = hashSecret(input.pin.trim());
          this.db
            .prepare(
              'UPDATE pharmacists SET code = ?, name = ?, roleTitle = ?, pinSalt = ?, pinHash = ?, isActive = ? WHERE id = ?'
            )
            .run(code, name, roleTitle, secured.salt, secured.hash, input.isActive === false ? 0 : 1, input.id);
        } else {
          this.db
            .prepare('UPDATE pharmacists SET code = ?, name = ?, roleTitle = ?, isActive = ? WHERE id = ?')
            .run(code, name, roleTitle, input.isActive === false ? 0 : 1, input.id);
        }
        revokeSessionsForUser(Number(input.id));
        this.logAudit('PHARMACIST_UPDATED', `تحديث بيانات الموظف: ${name} (${code})`);
      } else {
        if (!input.pin || !/^\d{4,8}$/.test(input.pin.trim())) {
          throw new Error('الرمز السري للموظف يجب أن يتكون من 4 إلى 8 أرقام');
        }
        const secured = hashSecret(input.pin.trim());
        this.db
          .prepare(
            'INSERT INTO pharmacists (code, name, roleTitle, pinSalt, pinHash, isActive, createdAt) VALUES (?, ?, ?, ?, ?, 1, ?)'
          )
          .run(code, name, roleTitle, secured.salt, secured.hash, new Date().toISOString());
        this.logAudit('PHARMACIST_CREATED', `إضافة موظف جديد: ${name} (رمز الدخول: ${code})`);
      }
    });
    tx();
    return this.listPharmacists();
  }

  public deletePharmacist(id: number): PharmacistAccount[] {
    revokeSessionsForUser(Number(id));
    this.db.prepare('DELETE FROM pharmacists WHERE id = ?').run(id);
    this.logAudit('PHARMACIST_DELETED', `حذف حساب الموظف رقم #${id}`);
    return this.listPharmacists();
  }

  public loginPharmacist(code: string, pin: string): PharmacistAccount {
    const cleanCode = (code || '').trim().toUpperCase();
    checkRateLimit(`pharm_${cleanCode}`);
    const row = this.db
      .prepare('SELECT * FROM pharmacists WHERE UPPER(code) = ? AND isActive = 1')
      .get(cleanCode) as any;
    if (!row) {
      recordAuthResult(`pharm_${cleanCode}`, false);
      throw new Error('رمز الموظف غير موجود أو الحساب موقوف');
    }
    const ok = verifySecret(pin, row.pinSalt, row.pinHash);
    recordAuthResult(`pharm_${cleanCode}`, ok);
    if (!ok) {
      throw new Error('الرقم السري (PIN) غير صحيح');
    }
    const role = mapRoleTitleToRole(row.roleTitle);
    const session = createSession({ id: row.id, code: row.code, name: row.name, role });
    this.logAudit('PHARMACIST_LOGIN', `تسجيل دخول الموظف ${row.name} (${row.code})`, row.name);
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      roleTitle: row.roleTitle,
      role,
      isActive: Boolean(row.isActive),
      createdAt: row.createdAt,
      sessionToken: session.token,
    };
  }

  public listProducts(search = '', includeHidden = false): ProductWithStock[] {
    const todayIso = getLocalDateString();
    const q = normalizeArabic(search);
    const products = this.db
      .prepare(`SELECT * FROM products WHERE isActive = 1 ${includeHidden ? '' : 'AND isHidden = 0'} ORDER BY isHidden ASC, nameAr COLLATE NOCASE ASC, id ASC`)
      .all() as any[];
    const allBatches = this.db
      .prepare("SELECT * FROM product_batches WHERE quantityBase > 0 ORDER BY CASE WHEN expiryDate = '' THEN 1 ELSE 0 END, expiryDate ASC, id ASC")
      .all() as BatchRecord[];

    const latestCostByProduct = new Map<number, number>();
    const latestCostRows = this.db.prepare('SELECT productId, purchasePriceBaseSdg FROM product_batches WHERE purchasePriceBaseSdg > 0 ORDER BY receivedAt DESC, id DESC').all() as Array<{ productId: number; purchasePriceBaseSdg: number }>;
    for (const row of latestCostRows) if (!latestCostByProduct.has(row.productId)) latestCostByProduct.set(row.productId, row.purchasePriceBaseSdg);

    const byProduct = new Map<number, BatchRecord[]>();
    for (const b of allBatches) {
      const list = byProduct.get(b.productId) || [];
      list.push(b);
      byProduct.set(b.productId, list);
    }

    const result: ProductWithStock[] = [];
    for (const p of products) {
      if (
        q &&
        !p.nameNormalized.includes(q) &&
        !p.genericNormalized.includes(q) &&
        !String(p.barcode).toLowerCase().includes(q) &&
        !normalizeArabic(p.category).includes(q)
      ) {
        continue;
      }
      const batches = byProduct.get(p.id) || [];
      let availableBase = 0;
      let expiredBase = 0;
      let nearestExpiry: string | null = null;
      const latestCostBase = latestCostByProduct.get(Number(p.id)) || 0;

      for (const b of batches) {
        if (b.expiryDate && b.expiryDate < todayIso) {
          expiredBase += b.quantityBase;
        } else {
          availableBase += b.quantityBase;
          if (b.expiryDate && (!nearestExpiry || b.expiryDate < nearestExpiry)) nearestExpiry = b.expiryDate;
        }
      }

      result.push({
        id: p.id,
        nameAr: p.nameAr,
        nameNormalized: p.nameNormalized,
        genericName: p.genericName,
        genericNormalized: p.genericNormalized,
        category: p.category,
        barcode: p.barcode,
        baseUnitNameAr: p.baseUnitNameAr,
        stripsPerBox: p.stripsPerBox,
        allowStripSale: Boolean(p.allowStripSale),
        priceBoxSdg: p.priceBoxSdg,
        priceStripSdg: p.priceStripSdg,
        reorderLevelBase: p.reorderLevelBase,
        maxStockLevelBase: p.maxStockLevelBase,
        requestCount: p.requestCount,
        isActive: Boolean(p.isActive),
        isHidden: Boolean(p.isHidden),
        availableBase,
        expiredBase,
        nearestExpiry,
        latestPurchasePriceBaseSdg: latestCostBase,
        batches,
      });
    }
    return result;
  }

  public listHiddenProducts(): ProductWithStock[] {
    const all = this.listProducts('', true);
    return all.filter((product) => product.isHidden);
  }

  public setProductHidden(productId: number, hidden: boolean): ProductWithStock[] {
    const row = this.db.prepare('SELECT id, nameAr FROM products WHERE id = ? AND isActive = 1').get(productId) as
      | { id: number; nameAr: string }
      | undefined;
    if (!row) throw new Error('الصنف غير موجود أو تم حذفه');
    this.db.prepare('UPDATE products SET isHidden = ? WHERE id = ?').run(hidden ? 1 : 0, productId);
    this.logAudit(hidden ? 'PRODUCT_HIDDEN' : 'PRODUCT_UNHIDDEN', `${hidden ? 'إخفاء' : 'إظهار'} الصنف: ${row.nameAr}`);
    return this.listProducts();
  }

  public softDeleteProduct(productId: number): ProductWithStock[] {
    const row = this.db.prepare('SELECT id, nameAr FROM products WHERE id = ? AND isActive = 1').get(productId) as
      | { id: number; nameAr: string }
      | undefined;
    if (!row) throw new Error('الصنف غير موجود أو تم حذفه مسبقاً');
    // Soft delete only: keep product, batches, sales and audit history intact.
    this.db.prepare('UPDATE products SET isActive = 0, isHidden = 0 WHERE id = ?').run(productId);
    this.logAudit('PRODUCT_SOFT_DELETED', `إيقاف الصنف دون حذف بياناته: ${row.nameAr}`);
    return this.listProducts();
  }

  public saveProduct(input: {
    id?: number;
    nameAr: string;
    genericName: string;
    category: string;
    barcode: string;
    baseUnitNameAr: string;
    stripsPerBox: number;
    allowStripSale: boolean;
    priceBoxSdg?: number;
    priceStripSdg?: number;
    reorderLevelBase: number;
    maxStockLevelBase?: number;
    initialBatchNumber?: string;
    initialExpiryDate?: string;
    initialQuantityBase?: number;
    initialPurchasePriceBaseSdg?: number;
  }): ProductWithStock[] {
    const nameAr = String(input.nameAr ?? '').trim();
    const genericName = String(input.genericName ?? '').trim();
    const category = String(input.category ?? '').trim();
    const barcode = (String(input.barcode ?? '').trim() || `AUTO-MANUAL-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    const rawStripsPerBox = Number(input.stripsPerBox ?? 1);
    if (!Number.isSafeInteger(rawStripsPerBox) || rawStripsPerBox < 1) throw new Error('عدد الأشرطة داخل العلبة يجب أن يكون عدداً صحيحاً موجباً.');
    const stripsPerBox = rawStripsPerBox;
    const rawPriceBox = input.priceBoxSdg === undefined || input.priceBoxSdg === null || input.priceBoxSdg === ('' as any) ? 0 : Number(input.priceBoxSdg);
    const rawPriceStrip = input.priceStripSdg === undefined || input.priceStripSdg === null || input.priceStripSdg === ('' as any) ? 0 : Number(input.priceStripSdg);
    if (!Number.isFinite(rawPriceBox) || rawPriceBox < 0 || !Number.isFinite(rawPriceStrip) || rawPriceStrip < 0) throw new Error('أسعار البيع إن وُجدت يجب أن تكون أرقاماً غير سالبة.');
    let priceBoxIsManual = rawPriceBox > 0 ? 1 : 0;
    let priceStripIsManual = rawPriceStrip > 0 ? 1 : 0;
    let resolvedPrices = resolveTrackedUnitPrices(rawPriceBox, rawPriceStrip, stripsPerBox, Boolean(priceBoxIsManual), Boolean(priceStripIsManual));
    const barcodeOwner = this.db.prepare('SELECT id, isActive, stripsPerBox FROM products WHERE barcode = ? LIMIT 1').get(barcode) as { id: number; isActive: number; stripsPerBox: number } | undefined;
    if (barcodeOwner && Number(barcodeOwner.id) !== Number(input.id || 0)) {
      if (!barcodeOwner.isActive) throw new Error('هذا الباركود مرتبط بصنف موقوف ومحجوز له. أعد تفعيل الصنف القديم من سجل الأصناف أو استخدم باركوداً جديداً.');
      throw new Error('هذا الباركود مستخدم بالفعل في صنف آخر.');
    }
    if (input.initialQuantityBase !== undefined && (!Number.isSafeInteger(Number(input.initialQuantityBase)) || Number(input.initialQuantityBase) < 0)) {
      throw new Error('الرصيد الافتتاحي يجب أن يكون عدداً صحيحاً غير سالب بوحدة الشريط.');
    }
    if (input.initialQuantityBase && input.initialQuantityBase > 0) {
      const optionalExpiry = String(input.initialExpiryDate || '').trim();
      if (optionalExpiry && !isValidCalendarDate(optionalExpiry)) throw new Error('تاريخ الصلاحية إن أُدخل يجب أن يكون تاريخاً صحيحاً (YYYY-MM-DD).');
      if (!Number.isFinite(Number(input.initialPurchasePriceBaseSdg ?? 0)) || Number(input.initialPurchasePriceBaseSdg ?? 0) < 0) throw new Error('تكلفة الشراء إن أُدخلت يجب ألا تكون سالبة.');
    }

    const tx = this.db.transaction(() => {
      if (input.id) {
        const existingProduct = this.db.prepare('SELECT stripsPerBox, priceBoxSdg, priceStripSdg, priceBoxIsManual, priceStripIsManual FROM products WHERE id = ?').get(input.id) as
          { stripsPerBox: number; priceBoxSdg: number; priceStripSdg: number; priceBoxIsManual: number; priceStripIsManual: number } | undefined;
        if (!existingProduct) throw new Error('الصنف المراد تعديله غير موجود.');
        const boxChanged = rawPriceBox !== Number(existingProduct.priceBoxSdg || 0);
        const stripChanged = rawPriceStrip !== Number(existingProduct.priceStripSdg || 0);
        priceBoxIsManual = Number(existingProduct.priceBoxIsManual) ? 1 : 0;
        priceStripIsManual = Number(existingProduct.priceStripIsManual) ? 1 : 0;
        if (boxChanged && stripChanged) {
          priceBoxIsManual = rawPriceBox > 0 ? 1 : 0;
          priceStripIsManual = rawPriceStrip > 0 ? 1 : 0;
        } else if (boxChanged) {
          priceBoxIsManual = rawPriceBox > 0 ? 1 : 0;
        } else if (stripChanged) {
          priceStripIsManual = rawPriceStrip > 0 ? 1 : 0;
        }
        resolvedPrices = resolveTrackedUnitPrices(rawPriceBox, rawPriceStrip, stripsPerBox, Boolean(priceBoxIsManual), Boolean(priceStripIsManual));
        if (Number(existingProduct.stripsPerBox) !== stripsPerBox) {
          const stock = this.db.prepare('SELECT COALESCE(SUM(quantityBase), 0) AS total FROM product_batches WHERE productId = ?').get(input.id) as { total: number };
          if (Number(stock.total) > 0) throw new Error('لا يمكن تغيير عدد الشرائط في العلبة مع وجود مخزون. صفّر المخزون أو سوِّ الجرد أولاً حتى لا يتغير تفسير الرصيد.');
        }
        this.db
          .prepare(
            `UPDATE products SET
              nameAr = ?, nameNormalized = ?, genericName = ?, genericNormalized = ?,
              category = ?, barcode = ?, baseUnitNameAr = ?, stripsPerBox = ?,
              allowStripSale = ?, priceBoxSdg = ?, priceStripSdg = ?, priceBoxIsManual = ?, priceStripIsManual = ?,
              reorderLevelBase = ?, maxStockLevelBase = ?
            WHERE id = ?`
          )
          .run(
            nameAr,
            normalizeArabic(nameAr),
            genericName,
            normalizeArabic(genericName),
            category,
            barcode,
            'شريط',
            stripsPerBox,
            input.allowStripSale ? 1 : 0,
            resolvedPrices.priceBoxSdg,
            resolvedPrices.priceStripSdg,
            priceBoxIsManual,
            priceStripIsManual,
            Math.max(1, Math.round(Number(input.reorderLevelBase || 10))),
            Math.max(10, Math.round(Number(input.maxStockLevelBase || 1000))),
            input.id
          );
        this.logAudit('PRODUCT_UPDATED', `تحديث بيانات الصنف: ${nameAr}`);
      } else {
        const info = this.db
          .prepare(
            `INSERT INTO products (
              nameAr, nameNormalized, genericName, genericNormalized, category, barcode,
              baseUnitNameAr, stripsPerBox, allowStripSale,
              priceBoxSdg, priceStripSdg, priceBoxIsManual, priceStripIsManual, reorderLevelBase, maxStockLevelBase
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            nameAr,
            normalizeArabic(nameAr),
            genericName,
            normalizeArabic(genericName),
            category,
            barcode,
            'شريط',
            stripsPerBox,
            input.allowStripSale ? 1 : 0,
            resolvedPrices.priceBoxSdg,
            resolvedPrices.priceStripSdg,
            priceBoxIsManual,
            priceStripIsManual,
            Math.max(1, Math.round(Number(input.reorderLevelBase || 10))),
            Math.max(10, Math.round(Number(input.maxStockLevelBase || 1000)))
          );
        const productId = Number(info.lastInsertRowid);
        if (input.initialQuantityBase && input.initialQuantityBase > 0) {
          this.db
            .prepare(
              `INSERT INTO product_batches (
                productId, batchNumber, expiryDate, purchasePriceBaseSdg, quantityBase, supplierName, receivedAt
              ) VALUES (?, ?, ?, ?, ?, 'رصيد افتتاحي', ?)`
            )
            .run(
              productId,
              String(input.initialBatchNumber || '').trim(),
              String(input.initialExpiryDate || '').trim(),
              Math.max(0, Math.round(Number(input.initialPurchasePriceBaseSdg || 0))),
              Math.round(Number(input.initialQuantityBase)),
              new Date().toISOString()
            );
        }
        this.logAudit('PRODUCT_CREATED', `إضافة صنف جديد: ${nameAr}`);
      }
    });
    tx();
    return this.listProducts();
  }

  public addBatch(input: {
    productId: number;
    batchNumber?: string;
    expiryDate?: string;
    purchasePriceBaseSdg?: number;
    quantityBase: number;
    supplierName?: string;
    actorName?: string;
  }): ProductWithStock[] {
    if (!Number.isSafeInteger(Number(input.quantityBase)) || Number(input.quantityBase) <= 0) {
      throw new Error('كمية التشغيلة يجب أن تكون عدداً صحيحاً موجباً بوحدة الشريط.');
    }
    const activeProduct = this.db.prepare('SELECT id FROM products WHERE id = ? AND isActive = 1').get(input.productId);
    if (!activeProduct) throw new Error('لا يمكن إضافة تشغيلة لصنف غير موجود أو موقوف.');
    if (!Number.isFinite(Number(input.purchasePriceBaseSdg ?? 0)) || Number(input.purchasePriceBaseSdg ?? 0) < 0) {
      throw new Error('تكلفة شراء الشريط إن أُدخلت يجب ألا تكون سالبة.');
    }
    if (input.expiryDate && !isValidCalendarDate(input.expiryDate)) {
      throw new Error('تاريخ الصلاحية إن أُدخل يجب أن يكون صحيحاً تقويمياً (YYYY-MM-DD).');
    }
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO product_batches
           (productId, batchNumber, expiryDate, purchasePriceBaseSdg, quantityBase, supplierName, receivedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.productId,
          String(input.batchNumber || '').trim(),
          String(input.expiryDate || '').trim(),
          Math.max(0, Math.round(Number(input.purchasePriceBaseSdg || 0))),
          Number(input.quantityBase),
          (input.supplierName || 'مورد عام').trim(),
          new Date().toISOString()
        );
      this.logAudit('BATCH_ADDED', `إضافة تشغيلة ${input.batchNumber} للصنف #${input.productId} بكمية ${input.quantityBase} شريط`, input.actorName || 'المدير');
    });
    tx();
    return this.listProducts();
  }

  public commitExcelImport(rows: ExcelImportRow[], actorName = 'المدير'): { imported: number; skippedBatches: number } {
    let imported = 0;
    let skippedBatches = 0;
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        const name = String(r.nameAr ?? '').trim();
        const barcode = String(r.barcode || `AUTO-IMPORT-${Date.now()}-${r.rowNumber}`).trim();
        let existing = this.db.prepare('SELECT id, isActive, stripsPerBox, priceBoxSdg, priceStripSdg, priceBoxIsManual, priceStripIsManual FROM products WHERE barcode = ?').get(barcode) as
          | { id: number; isActive: number; stripsPerBox: number; priceBoxSdg: number; priceStripSdg: number; priceBoxIsManual: number; priceStripIsManual: number } | undefined;
        if (existing && !existing.isActive) throw new Error(`الباركود (${barcode}) مرتبط بصنف موقوف؛ لن نضيف بيانات إليه.`);
        if (existing && r.stripsPerBoxProvided !== false && Number(r.stripsPerBox) !== Number(existing.stripsPerBox)) {
          const stock = Number((this.db.prepare('SELECT COALESCE(SUM(quantityBase), 0) AS total FROM product_batches WHERE productId = ?').get(existing.id) as any).total || 0);
          if (stock > 0) throw new Error(`عدد الشرائط في العلبة تغيّر في صف Excel رقم ${r.rowNumber} للصنف المرتبط بالباركود (${barcode}) وله مخزون قائم. عدّل عدد الشرائط من إدارة الأصناف بعد تسوية المخزون.`);
        }
        const stripsPerBox = r.stripsPerBoxProvided === false && existing
          ? Number(existing.stripsPerBox)
          : Number(r.stripsPerBox || 1);
        if (!Number.isSafeInteger(stripsPerBox) || stripsPerBox < 1) throw new Error(`عدد الأشرطة في العلبة غير صالح في صف Excel رقم ${r.rowNumber}.`);
        if (!Number.isSafeInteger(Number(r.initialQuantityBase)) || Number(r.initialQuantityBase) < 0) throw new Error(`كمية المخزون غير صالحة في صف Excel رقم ${r.rowNumber}.`);
        const hasIncomingBox = r.priceBoxProvided !== false && Number(r.priceBoxSdg || 0) > 0;
        const hasIncomingStrip = r.priceStripProvided !== false && Number(r.priceStripSdg || 0) > 0;
        const rawBox = hasIncomingBox ? Math.max(0, Number(r.priceBoxSdg || 0)) : 0;
        const rawStrip = hasIncomingStrip ? Math.max(0, Number(r.priceStripSdg || 0)) : 0;
        let nextBoxIsManual = hasIncomingBox ? 1 : (existing ? Number(existing.priceBoxIsManual) : 0);
        let nextStripIsManual = hasIncomingStrip ? 1 : (existing ? Number(existing.priceStripIsManual) : 0);
        const existingBox = existing ? Number(existing.priceBoxSdg || 0) : 0;
        const existingStrip = existing ? Number(existing.priceStripSdg || 0) : 0;
        const resolved = resolveTrackedUnitPrices(hasIncomingBox ? rawBox : existingBox, hasIncomingStrip ? rawStrip : existingStrip,
          stripsPerBox, Boolean(nextBoxIsManual), Boolean(nextStripIsManual));
        let productId: number;
        if (existing) {
          productId = existing.id;
          const nextBox = resolved.priceBoxSdg;
          const nextStrip = resolved.priceStripSdg;
          const nextName = name || String((this.db.prepare('SELECT nameAr FROM products WHERE id = ?').get(productId) as any)?.nameAr || '');
          const incomingGeneric = String(r.genericName || '').trim();
          const incomingCategory = String(r.category || '').trim();
          this.db.prepare(`UPDATE products SET nameAr = ?, nameNormalized = ?,
            genericName = CASE WHEN ? <> '' THEN ? ELSE genericName END,
            genericNormalized = CASE WHEN ? <> '' THEN ? ELSE genericNormalized END,
            category = CASE WHEN ? <> '' THEN ? ELSE category END,
            stripsPerBox = ?, priceBoxSdg = ?, priceStripSdg = ?, priceBoxIsManual = ?, priceStripIsManual = ? WHERE id = ?`)
            .run(nextName, normalizeArabic(nextName), incomingGeneric, incomingGeneric, incomingGeneric, normalizeArabic(incomingGeneric),
              incomingCategory, incomingCategory, stripsPerBox, nextBox, nextStrip, nextBoxIsManual, nextStripIsManual, productId);
        } else {
          const info = this.db.prepare(`INSERT INTO products (
            nameAr, nameNormalized, genericName, genericNormalized, category, barcode, baseUnitNameAr, stripsPerBox,
            allowStripSale, priceBoxSdg, priceStripSdg, priceBoxIsManual, priceStripIsManual, reorderLevelBase, maxStockLevelBase
          ) VALUES (?, ?, ?, ?, ?, ?, 'شريط', ?, 1, ?, ?, ?, ?, ?, 2000)`)
            .run(name, normalizeArabic(name), String(r.genericName || ''), normalizeArabic(String(r.genericName || '')),
              String(r.category || ''), barcode, stripsPerBox, resolved.priceBoxSdg, resolved.priceStripSdg, nextBoxIsManual, nextStripIsManual, Math.max(0, Math.round(r.reorderLevelBase || 10)));
          productId = Number(info.lastInsertRowid);
        }
        if (Number(r.initialQuantityBase) > 0) {
          const batchNumber = String(r.batchNumber || '').trim();
          const expiryDate = String(r.expiryDate || '').trim();
          const hasBatchIdentity = Boolean(batchNumber || expiryDate);
          const duplicateBatch = hasBatchIdentity
            ? this.db.prepare(`SELECT id FROM product_batches WHERE productId = ? AND batchNumber = ? AND expiryDate = ? LIMIT 1`)
              .get(productId, batchNumber, expiryDate)
            : undefined;
          if (duplicateBatch) {
            // Re-importing the same workbook must not silently double pharmacy stock.
            // Existing batch identity is product + batch number + expiry.
            skippedBatches++;
          } else {
            this.db.prepare(`INSERT INTO product_batches (productId, batchNumber, expiryDate, purchasePriceBaseSdg, quantityBase, supplierName, receivedAt)
              VALUES (?, ?, ?, ?, ?, 'استيراد إكسيل', ?)`)
              .run(productId, batchNumber, expiryDate, Math.max(0, Math.round(Number(r.initialPurchasePriceBaseSdg || 0))),
                Number(r.initialQuantityBase), new Date().toISOString());
          }
        }
        imported++;
      }
    });
    tx();
    this.logAudit('EXCEL_IMPORTED', `تم استيراد ${imported} صنف من ملف Excel؛ تم تجاوز ${skippedBatches} صفوف مكررة للتشغيلات`, actorName);
    return { imported, skippedBatches };
  }

  public listCustomers(search = ''): CustomerRecord[] {
    const q = normalizeArabic(search);
    const rows = this.db.prepare('SELECT * FROM customers ORDER BY balanceSdg DESC, name ASC').all() as CustomerRecord[];
    if (!q) return rows;
    return rows.filter(
      (c) =>
        c.nameNormalized.includes(q) ||
        c.phone.includes(search.trim()) ||
        c.code.toLowerCase().includes(search.trim().toLowerCase())
    );
  }

  public saveCustomer(input: {
    id?: number;
    name: string;
    phone: string;
    notes?: string;
    creditLimitSdg?: number;
  }): CustomerRecord[] {
    const name = input.name.trim();
    if (!name) throw new Error('يرجى إدخال اسم العميل');
    const phone = (input.phone || '').trim();
    const notes = (input.notes || '').trim();
    const limit = Math.max(0, Math.round(Number(input.creditLimitSdg ?? 500000)));

    const tx = this.db.transaction(() => {
      if (input.id) {
        this.db
          .prepare('UPDATE customers SET name = ?, nameNormalized = ?, phone = ?, notes = ?, creditLimitSdg = ? WHERE id = ?')
          .run(name, normalizeArabic(name), phone, notes, limit, input.id);
      } else {
        const count = (this.db.prepare('SELECT COUNT(*) as c FROM customers').get() as { c: number }).c;
        const code = `CUST-${String(count + 1).padStart(4, '0')}`;
        this.db
          .prepare(
            `INSERT INTO customers (code, name, nameNormalized, phone, notes, creditLimitSdg, balanceSdg, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
          )
          .run(code, name, normalizeArabic(name), phone, notes, limit, new Date().toISOString());
        this.logAudit('CUSTOMER_CREATED', `إضافة عميل جديد: ${name} (${code})`);
      }
    });
    tx();
    return this.listCustomers();
  }

  public getCustomerLedgerDetail(customerId: number): CustomerLedgerDetail {
    const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId) as
      | CustomerRecord
      | undefined;
    if (!customer) throw new Error('العميل غير موجود');
    const unpaidInvoices = this.db
      .prepare('SELECT * FROM sales WHERE customerId = ? AND remainingDebtSdg > 0 ORDER BY id ASC')
      .all(customerId) as SaleRecord[];
    const payments = this.db
      .prepare('SELECT * FROM debt_payments WHERE customerId = ? ORDER BY id DESC')
      .all(customerId) as any[];
    return { customer, unpaidInvoices, payments };
  }

  public checkoutSale(input: CheckoutInput): SaleRecord {
    if (input.idempotencyKey) {
      const existing = this.db
        .prepare('SELECT id FROM sales WHERE idempotencyKey = ?')
        .get(input.idempotencyKey) as { id: number } | undefined;
      if (existing) {
        return this.getSaleById(existing.id);
      }
    }

    if (!input.lines || input.lines.length === 0) {
      throw new Error('لا يمكن إتمام فاتورة فارغة.');
    }

    const settings = this.getSettings();
    const todayIso = getLocalDateString();
    const overridePass = input.adminOverridePassword || input.managerOverridePassword || '';

    const tx = this.db.transaction(() => {
      if (input.idempotencyKey) {
        const committed = this.db.prepare('SELECT id FROM sales WHERE idempotencyKey = ?').get(input.idempotencyKey) as { id: number } | undefined;
        if (committed) return committed.id;
      }
      // 1. Fetch authoritative prices and validate products
      const authLines: Array<{
        product: any;
        unitTier: 'BOX' | 'STRIP';
        quantity: number;
        quantityBase: number;
        unitPriceSdg: number;
        lineGrossSdg: number;
        lineDiscountSdg: number;
      }> = [];

      let grossTotalSdg = 0;
      let lineDiscountsSumSdg = 0;

      for (const l of input.lines) {
        const qty = Math.floor(Number(l.quantity || 0));
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new Error('كمية الصنف في الفاتورة يجب أن تكون أكبر من صفر.');
        }
        const product = this.db
          .prepare('SELECT * FROM products WHERE id = ? AND isActive = 1')
          .get(l.productId) as any;
        if (!product) {
          throw new Error(`الصنف غير موجود أو غير نشط (#${l.productId}).`);
        }
        const unitTier = (l.unitTier || 'BOX') as 'BOX' | 'STRIP';
        if (unitTier !== 'BOX' && unitTier !== 'STRIP') {
          throw new Error('وحدة البيع غير معروفة. الوحدات المتاحة هي العلبة والشريط فقط.');
        }
        if (unitTier === 'STRIP' && !product.allowStripSale) {
          throw new Error(`الصنف (${product.nameAr}) لا يُسمح ببيعه بالشريط.`);
        }

        const authUnitPrice = unitTier === 'BOX'
          ? Number(product.priceBoxSdg)
          : Number(product.priceStripSdg);

        const hasExplicitUnitPrice = l.unitPriceSdg !== null && l.unitPriceSdg !== undefined && String(l.unitPriceSdg) !== '';
        const requestedUnitPrice = hasExplicitUnitPrice ? Number(l.unitPriceSdg) : authUnitPrice;
        const saleUnitPrice = Number.isFinite(requestedUnitPrice) ? roundSdg(requestedUnitPrice) : authUnitPrice;
        if (saleUnitPrice <= 0) throw new Error(`لا يمكن بيع (${product.nameAr}) بهذه الوحدة لأن سعر البيع غير مسجل. أدخل سعراً صالحاً من شاشة الكاشير أو أكمل بيانات الصنف أولاً.`);

        const mult = unitMultiplierBase(unitTier, product.stripsPerBox);
        const quantityBase = qty * mult;
        const editedGrossSdg = roundSdg(qty * saleUnitPrice);
        const catalogGrossSdg = roundSdg(qty * authUnitPrice);
        // The discount cap is measured against catalog value. Editing a line price
        // is allowed, but a reduction cannot bypass the cashier's discount ceiling.
        const lineGrossSdg = Math.max(editedGrossSdg, catalogGrossSdg);
        const explicitDiscountSdg = Math.max(0, roundSdg(Number(l.discountSdg || 0)));
        const lineDiscountSdg = Math.max(0, lineGrossSdg - editedGrossSdg) + explicitDiscountSdg;
        if (lineDiscountSdg > lineGrossSdg) {
          throw new Error(`خصم السطر للصنف (${product.nameAr}) يتجاوز إجمالي السطر.`);
        }

        grossTotalSdg += lineGrossSdg;
        lineDiscountsSumSdg += lineDiscountSdg;
        authLines.push({
          product,
          unitTier,
          quantity: qty,
          quantityBase,
          unitPriceSdg: saleUnitPrice,
          lineGrossSdg,
          lineDiscountSdg,
        });
      }

      const invoiceDiscountSdg = Math.max(0, roundSdg(Number(input.invoiceDiscountSdg || 0)));
      const calculatedFinalTotalSdg = roundSdg(grossTotalSdg - lineDiscountsSumSdg - invoiceDiscountSdg);
      const requestedFinalTotal = input.invoiceFinalOverrideSdg === undefined || input.invoiceFinalOverrideSdg === null
        ? calculatedFinalTotalSdg
        : roundSdg(Number(input.invoiceFinalOverrideSdg));
      if (!Number.isFinite(requestedFinalTotal) || requestedFinalTotal < 0) {
        throw new Error('إجمالي الفاتورة المعدّل يجب أن يكون صفراً أو أكثر.');
      }
      const invoiceAdjustmentSdg = roundSdg(requestedFinalTotal - calculatedFinalTotalSdg);
      const invoiceIncreaseSdg = Math.max(0, invoiceAdjustmentSdg);
      const invoiceExtraDiscountSdg = Math.max(0, -invoiceAdjustmentSdg);
      const baseGrossTotalSdg = grossTotalSdg;
      grossTotalSdg = roundSdg(baseGrossTotalSdg + invoiceIncreaseSdg);
      const discountTotalSdg = roundSdg(lineDiscountsSumSdg + invoiceDiscountSdg + invoiceExtraDiscountSdg);
      if (discountTotalSdg > grossTotalSdg) {
        throw new Error('إجمالي الخصم لا يمكن أن يتجاوز إجمالي الفاتورة.');
      }

      const finalTotalSdg = roundSdg(grossTotalSdg - discountTotalSdg);
      if (finalTotalSdg !== requestedFinalTotal) {
        throw new Error('تعذر مطابقة إجمالي الفاتورة المعدّل مع تفاصيل الأصناف. راجع الأسعار والخصومات.');
      }
      const explicitDiscountForLimitSdg = roundSdg(
        authLines.reduce((sum, line, idx) => sum + Math.max(0, roundSdg(Number(input.lines[idx]?.discountSdg || 0))), 0) +
        invoiceDiscountSdg
      );
      const discountPercent = grossTotalSdg > 0 ? (explicitDiscountForLimitSdg / grossTotalSdg) * 100 : 0;

      let managerAuthorized = false;
      if (discountPercent > settings.maxCashierDiscountPercent) {
        if (!overridePass || !this.verifyAdminPassword(overridePass)) {
          throw new Error(
            `نسبة الخصم (${discountPercent.toFixed(1)}%) تتجاوز الحد المسموح للكاشير (${settings.maxCashierDiscountPercent}%). يتطلب تفويض كلمة مرور المدير.`
          );
        }
        managerAuthorized = true;
      }

      const custId = input.customerId ?? input.payment?.customerId ?? null;
      const splitCheck = validateSplitPayment(
        finalTotalSdg,
        {
          cashSdg: roundSdg(Number(input.payment?.cashSdg || 0)),
          bankakSdg: roundSdg(Number(input.payment?.bankakSdg || 0)),
          creditSdg: roundSdg(Number(input.payment?.creditSdg || 0)),
          bankakRef: input.payment?.bankakRef || '',
          customerId: custId,
        },
        Boolean(custId)
      );
      if (!splitCheck.valid) {
        throw new Error(splitCheck.errorAr || 'مبالغ الدفع لا تطابق صافي الفاتورة.');
      }

      const paidCashSdg = roundSdg(Number(input.payment.cashSdg || 0));
      const paidBankakSdg = roundSdg(Number(input.payment.bankakSdg || 0));
      const creditSdg = roundSdg(Number(input.payment.creditSdg || 0));

      if (paidBankakSdg > 0 && (!input.payment.bankakRef || String(input.payment.bankakRef).trim().length < 2)) {
        throw new Error('يرجى إدخال رقم مرجع إشعار بنكك.');
      }

      let customerName: string | null = null;
      if (custId) {
        const customer = this.db
          .prepare('SELECT * FROM customers WHERE id = ?')
          .get(custId) as CustomerRecord | undefined;
        if (!customer) throw new Error('العميل المحدد غير موجود.');
        if (creditSdg > 0 && customer.balanceSdg + creditSdg > customer.creditLimitSdg) {
          throw new Error(
            `البيع الآجل يتجاوز سقف الائتمان المسموح للعميل (${customer.name}). الرصيد الحالي: ${customer.balanceSdg} ج.س، السقف: ${customer.creditLimitSdg} ج.س`
          );
        }
        customerName = customer.name;
      }

      // Allocate invoice-wide changes across lines internally for exact partial-return accounting.
      // The user still sees one invoice total adjustment, not a surcharge attached to a medicine.
      const netLineAmounts = authLines.map((line) => Math.max(0, line.lineGrossSdg - line.lineDiscountSdg));
      const netWeights = netLineAmounts.some((value) => value > 0)
        ? netLineAmounts
        : authLines.map((line) => Math.max(0, line.lineGrossSdg));
      // Allocate whole SDG values without rounding drift, optionally respecting per-line capacity.
      const allocateProportionally = (amount: number, weights: number[], capacities?: number[]) => {
        const shares = weights.map(() => 0);
        let remaining = Math.max(0, Math.round(amount));
        const active = weights.map((weight, idx) => ({ weight, idx }))
          .filter(({ weight, idx }) => weight > 0 && (capacities ? capacities[idx] > 0 : true));
        const totalWeight = active.reduce((sum, entry) => sum + entry.weight, 0);
        if (remaining <= 0 || totalWeight <= 0 || active.length === 0) return shares;
        for (const entry of active.slice(0, -1)) {
          const capacity = capacities ? Math.max(0, capacities[entry.idx] - shares[entry.idx]) : remaining;
          const share = Math.min(capacity, remaining, Math.floor((amount * entry.weight) / totalWeight));
          shares[entry.idx] = share;
          remaining -= share;
        }
        const last = active[active.length - 1];
        const lastCapacity = capacities ? Math.max(0, capacities[last.idx] - shares[last.idx]) : remaining;
        const lastShare = Math.min(lastCapacity, remaining);
        shares[last.idx] += lastShare;
        remaining -= lastShare;
        if (remaining > 0 && capacities) {
          for (const entry of [...active].reverse()) {
            const room = Math.max(0, capacities[entry.idx] - shares[entry.idx]);
            const add = Math.min(room, remaining);
            shares[entry.idx] += add;
            remaining -= add;
            if (remaining <= 0) break;
          }
        }
        if (remaining > 0) throw new Error('تعذر توزيع تعديل الفاتورة على بنودها بدقة.');
        return shares;
      };
      const invoiceDiscountShares = allocateProportionally(invoiceDiscountSdg, netWeights, netLineAmounts);
      const netAfterInvoiceDiscount = netLineAmounts.map((value, idx) => Math.max(0, value - invoiceDiscountShares[idx]));
      const invoiceExtraDiscountShares = allocateProportionally(invoiceExtraDiscountSdg, netAfterInvoiceDiscount, netAfterInvoiceDiscount);
      const invoiceAdjustmentWeights = netWeights.some((value) => value > 0)
        ? netWeights
        : authLines.map((line) => Math.max(1, line.quantityBase));
      const invoiceIncreaseShares = allocateProportionally(invoiceIncreaseSdg, invoiceAdjustmentWeights);

      const preparedItems: Array<{
        productId: number;
        productNameAr: string;
        unitTier: string;
        quantity: number;
        quantityBase: number;
        stripsPerBoxAtSale: number;
        grossLineSdg: number;
        unitPriceSdg: number;
        discountSdg: number;
        invoiceAdjustmentShareSdg: number;
        lineTotalSdg: number;
        costTotalSdg: number;
        costKnown: boolean;
        batchAllocationsJson: string;
      }> = [];

      let totalCostSdg = 0;

      authLines.forEach((line, idx) => {
        const shareInvDisc = invoiceDiscountShares[idx];
        const shareInvoiceExtraDiscount = invoiceExtraDiscountShares[idx];
        const shareInvoiceIncrease = invoiceIncreaseShares[idx];
        const totalLineDiscountSdg = roundSdg(line.lineDiscountSdg + shareInvDisc);
        const invoiceAdjustmentShareSdg = roundSdg(shareInvoiceIncrease - shareInvoiceExtraDiscount);
        const lineTotalSdg = roundSdg(line.lineGrossSdg - totalLineDiscountSdg + invoiceAdjustmentShareSdg);

        const batches = this.db
          .prepare("SELECT * FROM product_batches WHERE productId = ? AND quantityBase > 0 ORDER BY CASE WHEN expiryDate = '' THEN 1 ELSE 0 END, expiryDate ASC, id ASC")
          .all(line.product.id) as ProductBatch[];

        const allocation = allocateFefoBatches(batches, line.quantityBase, todayIso);

        const manualLinePrice = line.unitPriceSdg !== Number(line.unitTier === 'BOX' ? line.product.priceBoxSdg : line.product.priceStripSdg);
        const manualInvoiceTotal = input.invoiceFinalOverrideSdg !== undefined && input.invoiceFinalOverrideSdg !== null;
        // Pharmacists may negotiate the actual sale price or final invoice total.
        // These changes are recorded only on the invoice; catalog prices remain untouched.
        // The explicit-discount ceiling above still requires manager authorization.
        if (lineTotalSdg < allocation.totalCostSdg && !managerAuthorized && !manualLinePrice && !manualInvoiceTotal) {
          if (!overridePass || !this.verifyAdminPassword(overridePass)) {
            throw new Error(
              `صافي سعر بيع الصنف (${line.product.nameAr}) أقل من تكلفته (${allocation.totalCostSdg} ج.س). يتطلب تفويض كلمة مرور المدير.`
            );
          }
          managerAuthorized = true;
        }

        for (const alloc of allocation.allocations) {
          const upd = this.db
            .prepare('UPDATE product_batches SET quantityBase = quantityBase - ? WHERE id = ? AND quantityBase >= ?')
            .run(alloc.quantityBase, alloc.batchId, alloc.quantityBase);
          if (upd.changes !== 1) {
            throw new Error(`فشل خصم المخزون للتشغيلة ${alloc.batchNumber}.`);
          }
        }

        totalCostSdg += allocation.totalCostSdg;
        preparedItems.push({
          productId: line.product.id,
          productNameAr: line.product.nameAr,
          unitTier: line.unitTier,
          quantity: line.quantity,
          quantityBase: line.quantityBase,
          stripsPerBoxAtSale: Number(line.product.stripsPerBox || 1),
          grossLineSdg: line.lineGrossSdg,
          unitPriceSdg: line.unitPriceSdg,
          discountSdg: totalLineDiscountSdg,
          invoiceAdjustmentShareSdg,
          lineTotalSdg,
          costTotalSdg: allocation.totalCostSdg,
          costKnown: allocation.allocations.every((allocationItem) => Number(allocationItem.unitCostSdg) > 0),
          batchAllocationsJson: JSON.stringify(allocation.allocations),
        });
      });

      // Do not count revenue from any line with an unknown acquisition cost as profit.
      // Known-cost items still contribute their exact net margin.
      const expectedProfitSdg = preparedItems.reduce((sum, item) =>
        sum + (item.costKnown ? item.lineTotalSdg - item.costTotalSdg : 0), 0);
      // Any invoice-wide increase has already been proportionally allocated to the known-cost item lines above.
      const collectedRatio = finalTotalSdg > 0 ? Math.min(1, (paidCashSdg + paidBankakSdg) / finalTotalSdg) : 1;
      const actualProfitSdg = Math.round(expectedProfitSdg * collectedRatio);

      const shiftId: number | null = null; // Shift operations were removed from this release.

      const nowIso = new Date().toISOString();
      const nextInvoiceSeq = Number((this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS seq FROM sales').get() as { seq: number }).seq);
      const invoiceNumber = `INV-${new Date().getFullYear()}-${String(nextInvoiceSeq).padStart(6, '0')}`;

      const saleRes = this.db
        .prepare(
          `INSERT INTO sales (
            invoiceNumber, idempotencyKey, createdAt, pharmacistId, cashierName, deviceName,
            customerId, customerName, grossTotalSdg, discountTotalSdg, finalTotalSdg,
            paidCashSdg, paidBankakSdg, extraPaymentSdg, invoiceAdjustmentSdg, creditSdg, remainingDebtSdg, bankakRef,
            totalCostSdg, expectedProfitSdg, actualProfitSdg, originalGrossTotalSdg, originalDiscountTotalSdg,
            originalFinalTotalSdg, originalTotalCostSdg, originalExpectedProfitSdg, originalActualProfitSdg,
            originalPaidCashSdg, originalPaidBankakSdg, originalCreditSdg, notes, isReturned, status, shiftId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?)`
        )
        .run(
          invoiceNumber,
          input.idempotencyKey || null,
          nowIso,
          input.pharmacistId,
          input.cashierName,
          input.deviceName || settings.lanDeviceName,
          custId,
          customerName,
          grossTotalSdg,
          discountTotalSdg,
          finalTotalSdg,
          paidCashSdg,
          paidBankakSdg,
          invoiceAdjustmentSdg,
          creditSdg,
          creditSdg,
          (input.payment.bankakRef || '').trim(),
          totalCostSdg,
          expectedProfitSdg,
          actualProfitSdg,
          grossTotalSdg,
          discountTotalSdg,
          finalTotalSdg,
          totalCostSdg,
          expectedProfitSdg,
          actualProfitSdg,
          paidCashSdg,
          paidBankakSdg,
          creditSdg,
          (input.notes || '').trim(),
          shiftId
        );

      const saleId = Number(saleRes.lastInsertRowid);

      const insertItemStmt = this.db.prepare(
        `INSERT INTO sale_items (
          saleId, productId, productNameAr, unitTier, quantity, quantityBase,
          stripsPerBoxAtSale, grossLineSdg, unitPriceSdg, discountSdg, invoiceAdjustmentShareSdg,
          lineTotalSdg, costTotalSdg, costKnown, batchAllocationsJson, returnedQtyBase
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      );

      for (const item of preparedItems) {
        insertItemStmt.run(
          saleId,
          item.productId,
          item.productNameAr,
          item.unitTier,
          item.quantity,
          item.quantityBase,
          item.stripsPerBoxAtSale,
          item.grossLineSdg,
          item.unitPriceSdg,
          item.discountSdg,
          item.invoiceAdjustmentShareSdg,
          item.lineTotalSdg,
          item.costTotalSdg,
          item.costKnown ? 1 : 0,
          item.batchAllocationsJson
        );
      }

      const insertPayStmt = this.db.prepare(
        'INSERT INTO sale_payments (saleId, method, amountSdg, bankakRef, createdAt) VALUES (?, ?, ?, ?, ?)'
      );
      if (paidCashSdg > 0) insertPayStmt.run(saleId, 'CASH', paidCashSdg, '', nowIso);
      if (paidBankakSdg > 0) insertPayStmt.run(saleId, 'BANKAK', paidBankakSdg, (input.payment.bankakRef || '').trim(), nowIso);
      if (creditSdg > 0 && custId) {
        insertPayStmt.run(saleId, 'CREDIT', creditSdg, '', nowIso);
        this.db.prepare('UPDATE customers SET balanceSdg = balanceSdg + ? WHERE id = ?').run(creditSdg, custId);
      }

      const adjustedLines = preparedItems.flatMap((item, index) => {
        const source = authLines[index];
        if (!source) return [];
        const catalogPrice = Number(item.unitTier === 'BOX' ? source.product.priceBoxSdg : source.product.priceStripSdg);
        const soldUnitPrice = Number(item.unitPriceSdg);
        if (soldUnitPrice === catalogPrice) return [];
        return [{
          productId: item.productId,
          productNameAr: item.productNameAr,
          unitTier: item.unitTier,
          catalogUnitPriceSdg: catalogPrice,
          invoiceUnitPriceSdg: soldUnitPrice,
          quantity: item.quantity,
        }];
      });
      const hasInvoiceTotalOverride = invoiceAdjustmentSdg !== 0;
      if (adjustedLines.length || hasInvoiceTotalOverride) {
        const priceAudit = {
          invoiceNumber,
          adjustedLines: adjustedLines.slice(0, 50),
          calculatedInvoiceTotalSdg: calculatedFinalTotalSdg,
          finalInvoiceTotalSdg: finalTotalSdg,
          invoiceAdjustmentSdg,
          cashierName: input.cashierName,
        };
        this.logAudit('SALE_PRICE_ADJUSTED', `تعديل سعر بيع/إجمالي الفاتورة: ${JSON.stringify(priceAudit)}`, input.cashierName);
      }
      if (managerAuthorized) {
        this.logAudit('MANAGER_OVERRIDE_SALE', `تفويض مدير على الفاتورة ${invoiceNumber} بخصم ${discountTotalSdg} ج.س`, input.cashierName);
      }
      this.logAudit('SALE_CHECKOUT', `إصدار فاتورة ${invoiceNumber} بمبلغ صافي ${finalTotalSdg} ج.س`, input.cashierName);
      return saleId;
    });

    const newSaleId = tx();
    return this.getSaleById(newSaleId);
  }

  public getSaleById(saleId: number): SaleRecord {
    const sale = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId) as any;
    if (!sale) throw new Error('الفاتورة غير موجودة');
    const items = this.db.prepare('SELECT * FROM sale_items WHERE saleId = ?').all(saleId) as any[];
    return {
      ...sale,
      isReturned: Boolean(sale.isReturned),
      status: sale.status || (sale.isReturned ? 'RETURNED' : 'ACTIVE'),
      items: items.map((it) => ({
        ...it,
        returnedQtyBase: Number(it.returnedQtyBase || 0),
        batchAllocations: JSON.parse(it.batchAllocationsJson || '[]'),
      })),
    };
  }

  public payCustomerDebt(input: DebtPaymentInput): DebtPaymentReceiptData {
    const cashSdg = Math.max(0, Math.round(Number(input.cashSdg || 0)));
    const bankakSdg = Math.max(0, Math.round(Number(input.bankakSdg || 0)));
    const totalPaidSdg = cashSdg + bankakSdg;
    if (totalPaidSdg <= 0) throw new Error('يرجى إدخال مبلغ السداد (كاش أو بنكك)');

    let receiptResult!: DebtPaymentReceiptData;
    const tx = this.db.transaction(() => {
      if (input.idempotencyKey) {
        const prior = this.db.prepare('SELECT * FROM debt_payments WHERE idempotencyKey = ?').get(input.idempotencyKey) as any;
        if (prior) {
          const c = this.db.prepare('SELECT code, phone FROM customers WHERE id = ?').get(prior.customerId) as any;
          receiptResult = { ...prior, customerCode: c?.code || '', customerPhone: c?.phone || '' };
          return;
        }
      }

      const customer = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(input.customerId) as CustomerRecord | undefined;
      if (!customer) throw new Error('العميل غير موجود');
      if (totalPaidSdg > customer.balanceSdg) {
        throw new Error(`مبلغ السداد (${totalPaidSdg}) أكبر من إجمالي مديونية العميل (${customer.balanceSdg})`);
      }

      const salesToPay: Array<{ id: number; remainingDebtSdg: number; finalTotalSdg: number; expectedProfitSdg: number; actualProfitSdg: number; paidCashSdg: number; paidBankakSdg: number }> = [];
      if (input.saleId) {
        const target = this.db.prepare(`SELECT id, remainingDebtSdg, finalTotalSdg, expectedProfitSdg, actualProfitSdg, paidCashSdg, paidBankakSdg
          FROM sales WHERE id = ? AND customerId = ? AND remainingDebtSdg > 0`).get(input.saleId, customer.id) as any;
        if (target) salesToPay.push(target);
      }
      if (!input.saleId || !salesToPay.length) {
        salesToPay.push(...this.db.prepare(`SELECT id, remainingDebtSdg, finalTotalSdg, expectedProfitSdg, actualProfitSdg, paidCashSdg, paidBankakSdg
          FROM sales WHERE customerId = ? AND remainingDebtSdg > 0 ORDER BY id ASC`).all(customer.id) as any[]);
      } else {
        const others = this.db.prepare(`SELECT id, remainingDebtSdg, finalTotalSdg, expectedProfitSdg, actualProfitSdg, paidCashSdg, paidBankakSdg
          FROM sales WHERE customerId = ? AND remainingDebtSdg > 0 AND id <> ? ORDER BY id ASC`).all(customer.id, input.saleId) as any[];
        salesToPay.push(...others);
      }

      const nowIso = new Date().toISOString();
      let remainingToAllocate = totalPaidSdg;
      let cashRemaining = cashSdg;
      let bankakRemaining = bankakSdg;
      const allocations: Array<{ saleId: number; amountSdg: number; cashSdg: number; bankakSdg: number; actualProfitSdg: number }> = [];

      for (const sale of salesToPay) {
        if (remainingToAllocate <= 0) break;
        const deduct = Math.min(remainingToAllocate, Number(sale.remainingDebtSdg || 0));
        if (deduct <= 0) continue;
        const tenderRemaining = cashRemaining + bankakRemaining;
        if (deduct > tenderRemaining) throw new Error('مبالغ السداد الموزعة لا تطابق إجمالي التحصيل.');
        // Preserve the tender mix across invoice allocations, assigning any
        // final rounding remainder to the last allocation without exceeding either tender.
        let finalCashPart = deduct === remainingToAllocate
          ? cashRemaining
          : Math.min(cashRemaining, Math.round(deduct * cashRemaining / Math.max(1, tenderRemaining)));
        let finalBankakPart = deduct - finalCashPart;
        if (finalBankakPart > bankakRemaining) {
          finalBankakPart = bankakRemaining;
          finalCashPart = deduct - finalBankakPart;
        }
        if (finalCashPart > cashRemaining || finalBankakPart > bankakRemaining || finalCashPart < 0 || finalBankakPart < 0) {
          throw new Error('تعذر توزيع مبلغ السداد بين الكاش وبنكك بدقة.');
        }
        cashRemaining -= finalCashPart;
        bankakRemaining -= finalBankakPart;

        const newPaidCash = Number(sale.paidCashSdg || 0) + finalCashPart;
        const newPaidBankak = Number(sale.paidBankakSdg || 0) + finalBankakPart;
        const collectedRatio = Number(sale.finalTotalSdg || 0) > 0
          ? Math.min(1, (newPaidCash + newPaidBankak) / Number(sale.finalTotalSdg))
          : 1;
        const newActualProfit = roundSdg(Number(sale.expectedProfitSdg || 0) * collectedRatio);
        const actualProfitDelta = newActualProfit - Number(sale.actualProfitSdg || 0);

        this.db.prepare(`UPDATE sales SET remainingDebtSdg = MAX(0, remainingDebtSdg - ?),
          paidCashSdg = ?, paidBankakSdg = ?, actualProfitSdg = ? WHERE id = ?`)
          .run(deduct, newPaidCash, newPaidBankak, newActualProfit, sale.id);

        allocations.push({ saleId: Number(sale.id), amountSdg: deduct, cashSdg: finalCashPart, bankakSdg: finalBankakPart, actualProfitSdg: actualProfitDelta });
        remainingToAllocate -= deduct;
      }

      if (remainingToAllocate > 0) throw new Error('رصيد ديون العميل لا يطابق الفواتير المفتوحة؛ أوقفنا السداد لحماية الحسابات.');

      const previousBalanceSdg = Number(customer.balanceSdg);
      const newBalanceSdg = previousBalanceSdg - totalPaidSdg;
      const seq = Number((this.db.prepare('SELECT COUNT(*) AS c FROM debt_payments').get() as { c: number }).c) + 1;
      const receiptNumber = `DEBT-${new Date().getFullYear()}-${String(seq).padStart(5, '0')}`;
      const info = this.db.prepare(`INSERT INTO debt_payments (
        receiptNumber, idempotencyKey, customerId, customerName, pharmacistId, cashierName,
        deviceName, cashSdg, bankakSdg, totalPaidSdg, bankakRef, previousBalanceSdg, newBalanceSdg, notes, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(receiptNumber, input.idempotencyKey || null, customer.id, customer.name, input.pharmacistId,
          input.cashierName, input.deviceName || 'الجهاز الرئيسي', cashSdg, bankakSdg, totalPaidSdg,
          (input.bankakRef || '').trim(), previousBalanceSdg, newBalanceSdg, (input.notes || '').trim(), nowIso);

      const paymentId = Number(info.lastInsertRowid);
      const insertAllocation = this.db.prepare(`INSERT INTO debt_payment_allocations
        (debtPaymentId, saleId, amountSdg, cashSdg, bankakSdg, actualProfitSdg, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const allocation of allocations) {
        insertAllocation.run(paymentId, allocation.saleId, allocation.amountSdg, allocation.cashSdg,
          allocation.bankakSdg, allocation.actualProfitSdg, nowIso);
      }
      this.db.prepare('UPDATE customers SET balanceSdg = ? WHERE id = ?').run(newBalanceSdg, customer.id);

      this.logAudit('DEBT_PAYMENT', `سداد مديونية للعميل ${customer.name} بمبلغ ${totalPaidSdg} ج.س (إيصال ${receiptNumber})`, input.cashierName);
      receiptResult = {
        id: paymentId, receiptNumber, customerId: customer.id, customerName: customer.name,
        customerCode: customer.code, customerPhone: customer.phone, pharmacistId: input.pharmacistId,
        cashierName: input.cashierName, deviceName: input.deviceName || 'الجهاز الرئيسي',
        cashSdg, bankakSdg, totalPaidSdg, bankakRef: (input.bankakRef || '').trim(),
        previousBalanceSdg, newBalanceSdg, notes: (input.notes || '').trim(), createdAt: nowIso,
        allocations: allocations.map((a) => ({ saleId: a.saleId, amountSdg: a.amountSdg })),
      };
    });

    tx();
    return receiptResult;
  }

  public listHeldCarts(pharmacistId?: number): HeldCartRecord[] {
    const rows = pharmacistId
      ? (this.db
          .prepare('SELECT * FROM held_carts WHERE pharmacistId = ? ORDER BY id DESC')
          .all(pharmacistId) as any[])
      : (this.db.prepare('SELECT * FROM held_carts ORDER BY id DESC').all() as any[]);
    return rows.map((r) => {
      const saved = JSON.parse(r.cartJson || '[]');
      const isModernPayload = !Array.isArray(saved) && saved && Array.isArray(saved.lines);
      return {
        id: r.id,
        pharmacistId: r.pharmacistId,
        cashierName: r.cashierName,
        customerLabel: r.customerLabel,
        lines: isModernPayload ? saved.lines : saved,
        invoiceDiscountSdg: isModernPayload ? Number(saved.invoiceDiscountSdg || 0) : 0,
        invoiceFinalOverrideSdg: isModernPayload && saved.invoiceFinalOverrideSdg !== undefined ? saved.invoiceFinalOverrideSdg : null,
        createdAt: r.createdAt,
      };
    });
  }

  public saveHeldCart(input: {
    pharmacistId: number;
    cashierName: string;
    customerLabel: string;
    lines: any[];
    invoiceDiscountSdg?: number;
    invoiceFinalOverrideSdg?: number | null;
  }, ownerPharmacistId?: number): HeldCartRecord[] {
    this.db
      .prepare(
        'INSERT INTO held_carts (pharmacistId, cashierName, customerLabel, cartJson, createdAt) VALUES (?, ?, ?, ?, ?)'
      )
      .run(
        input.pharmacistId,
        input.cashierName,
        input.customerLabel || 'عميل انتظار',
        JSON.stringify({
          lines: input.lines || [],
          invoiceDiscountSdg: Math.max(0, Number(input.invoiceDiscountSdg || 0)),
          invoiceFinalOverrideSdg: input.invoiceFinalOverrideSdg ?? null,
        }),
        new Date().toISOString()
      );
    return this.listHeldCarts(ownerPharmacistId);
  }

  public deleteHeldCart(id: number, ownerPharmacistId?: number): HeldCartRecord[] {
    if (ownerPharmacistId === undefined) {
      this.db.prepare('DELETE FROM held_carts WHERE id = ?').run(id);
    } else {
      this.db.prepare('DELETE FROM held_carts WHERE id = ? AND pharmacistId = ?').run(id, ownerPharmacistId);
    }
    return this.listHeldCarts(ownerPharmacistId);
  }

  public listRecentSales(limit = 100): SaleRecord[] {
    const sales = this.db
      .prepare('SELECT * FROM sales ORDER BY id DESC LIMIT ?')
      .all(limit) as any[];
    const itemStmt = this.db.prepare('SELECT * FROM sale_items WHERE saleId = ?');
    return sales.map((s) => ({
      ...s,
      isReturned: Boolean(s.isReturned),
      status: s.status || (s.isReturned ? 'RETURNED' : 'ACTIVE'),
      items: (itemStmt.all(s.id) as any[]).map((it) => ({
        ...it,
        returnedQtyBase: Number(it.returnedQtyBase || 0),
        batchAllocations: JSON.parse(it.batchAllocationsJson || '[]'),
      })),
    }));
  }

  public listReturns(): ReturnRecord[] {
    return this.db.prepare('SELECT * FROM returns ORDER BY id DESC').all() as ReturnRecord[];
  }

  public processReturn(input: {
    saleId: number;
    saleItemId?: number;
    productId: number;
    quantity?: number;
    unitTier?: 'BOX' | 'STRIP';
    quantityBase?: number;
    refundSdg?: number;
    refundMethod?: 'CASH' | 'BANKAK' | 'AUTO';
    condition: 'RESTOCK' | 'DAMAGED';
    reason: string;
    cashierName?: string;
    idempotencyKey?: string;
  }): ReturnRecord[] {
    if (input.idempotencyKey) {
      const existing = this.db
        .prepare('SELECT id FROM returns WHERE idempotencyKey = ?')
        .get(input.idempotencyKey) as { id: number } | undefined;
      if (existing) return this.listReturns();
    }

    const returnUnitTier = input.unitTier || 'STRIP';
    const returnQuantity = Math.floor(Number(input.quantity ?? input.quantityBase ?? 0));
    if (!Number.isSafeInteger(returnQuantity) || returnQuantity <= 0) throw new Error('كمية المرتجع يجب أن تكون عدداً صحيحاً أكبر من صفر.');
    if (returnUnitTier !== 'BOX' && returnUnitTier !== 'STRIP') throw new Error('وحدة المرتجع يجب أن تكون علبة أو شريطاً.');

    const tx = this.db.transaction(() => {
      if (input.idempotencyKey) {
        const prior = this.db.prepare('SELECT id FROM returns WHERE idempotencyKey = ?').get(input.idempotencyKey);
        if (prior) return;
      }
      const sale = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(input.saleId) as any;
      if (!sale) throw new Error('الفاتورة الأصلية غير موجودة.');

      const saleItems = input.saleItemId
        ? (this.db.prepare('SELECT * FROM sale_items WHERE saleId = ? AND id = ? AND productId = ?').all(input.saleId, input.saleItemId, input.productId) as any[])
        : (this.db.prepare('SELECT * FROM sale_items WHERE saleId = ? AND productId = ? ORDER BY id ASC').all(input.saleId, input.productId) as any[]);

      if (!saleItems.length) {
        throw new Error('هذا الصنف غير موجود ضمن الفاتورة المحددة.');
      }

      const selectedItem = saleItems[0];
      const unitFactor = input.quantity === undefined && input.quantityBase !== undefined
        ? 1
        : returnUnitTier === 'BOX' ? Math.max(1, Number(selectedItem.stripsPerBoxAtSale || 1)) : 1;
      const reqQtyBase = input.quantity === undefined && input.quantityBase !== undefined
        ? Math.floor(Number(input.quantityBase)) : returnQuantity * unitFactor;
      const totalSoldBase = saleItems.reduce((s, it) => s + Number(it.quantityBase || 0), 0);
      const totalAlreadyReturnedBase = saleItems.reduce((s, it) => s + Number(it.returnedQtyBase || 0), 0);
      const remainingReturnableBase = totalSoldBase - totalAlreadyReturnedBase;

      if (reqQtyBase > remainingReturnableBase) {
        throw new Error(
          `الكمية المطلوب إرجاعها (${reqQtyBase}) تتجاوز الكمية المتبقية القابلة للإرجاع في الفاتورة (${remainingReturnableBase}).`
        );
      }

      // Allocate the return across matching sale_items. Calculate cumulative
      // proportional deltas so repeated partial returns add up exactly to the
      // original line values (no rounding drift).
      let qtyLeftToReturn = reqQtyBase;
      let calculatedGrossReturnedSdg = 0;
      let calculatedDiscountReturnedSdg = 0;
      let calculatedNetRefundSdg = 0;
      let calculatedInvoiceAdjustmentReturnedSdg = 0;
      let calculatedCostReturnedSdg = 0;
      const proportionalDelta = (totalAmount: number, alreadyReturned: number, returningNow: number, totalQty: number) => {
        if (totalQty <= 0 || returningNow <= 0) return 0;
        const safeTotal = roundSdg(Number(totalAmount || 0));
        const beforeQty = Math.max(0, Math.min(totalQty, alreadyReturned));
        const afterQty = Math.max(beforeQty, Math.min(totalQty, alreadyReturned + returningNow));
        return roundSdg((safeTotal * afterQty) / totalQty) - roundSdg((safeTotal * beforeQty) / totalQty);
      };
      const batchRestores: Array<{ batchId: number; batchNumber: string; quantityBase: number }> = [];

      for (const item of saleItems) {
        if (qtyLeftToReturn <= 0) break;
        const itemSold = Number(item.quantityBase || 0);
        const itemReturned = Number(item.returnedQtyBase || 0);
        const itemAvail = itemSold - itemReturned;
        if (itemAvail <= 0) continue;

        const takeFromItem = Math.min(qtyLeftToReturn, itemAvail);
        const itemGrossTotalSdg = Number(item.grossLineSdg || (Number(item.unitPriceSdg || 0) * Number(item.quantity || 0))) + Math.max(0, Number(item.invoiceAdjustmentShareSdg || 0));
        const grossReturnedForItem = proportionalDelta(itemGrossTotalSdg, itemReturned, takeFromItem, itemSold);
        const netReturnedForItem = proportionalDelta(Number(item.lineTotalSdg || 0), itemReturned, takeFromItem, itemSold);
        const invoiceAdjustmentReturnedForItem = proportionalDelta(Number(item.invoiceAdjustmentShareSdg || 0), itemReturned, takeFromItem, itemSold);
        const costReturnedForItem = proportionalDelta(Number(item.costTotalSdg || 0), itemReturned, takeFromItem, itemSold);

        calculatedGrossReturnedSdg += grossReturnedForItem;
        calculatedNetRefundSdg += netReturnedForItem;
        calculatedInvoiceAdjustmentReturnedSdg += invoiceAdjustmentReturnedForItem;
        calculatedDiscountReturnedSdg += Math.max(0, grossReturnedForItem - netReturnedForItem);
        calculatedCostReturnedSdg += costReturnedForItem;

        // Restore across exact batches from batchAllocationsJson in reverse FEFO order (skipping already restored quantities)
        const origAllocs: Array<{ batchId: number; batchNumber: string; quantityBase: number; costPerBaseUnitSdg: number }> =
          JSON.parse(item.batchAllocationsJson || '[]');

        let skipAlreadyReturned = itemReturned;
        let needRestoreForItem = takeFromItem;

        // Restore in REVERSE allocation order (LIFO): allocations were consumed
        // FEFO (A then B), so returns give back to B first, then A.
        for (const alloc of [...origAllocs].reverse()) {
          if (needRestoreForItem <= 0) break;
          const allocQty = Number(alloc.quantityBase || 0);
          if (skipAlreadyReturned >= allocQty) {
            skipAlreadyReturned -= allocQty;
            continue;
          }
          const availInAlloc = allocQty - skipAlreadyReturned;
          skipAlreadyReturned = 0;
          const restoreQty = Math.min(needRestoreForItem, availInAlloc);
          if (restoreQty > 0) {
            batchRestores.push({
              batchId: alloc.batchId,
              batchNumber: alloc.batchNumber,
              quantityBase: restoreQty,
            });
            needRestoreForItem -= restoreQty;
          }
        }

        this.db
          .prepare('UPDATE sale_items SET returnedQtyBase = returnedQtyBase + ? WHERE id = ?')
          .run(takeFromItem, item.id);

        qtyLeftToReturn -= takeFromItem;
      }

      const refundSdg =
        input.refundSdg !== undefined && Number(input.refundSdg) > 0
          ? Math.min(Math.round(Number(input.refundSdg)), calculatedNetRefundSdg)
          : calculatedNetRefundSdg;

      // If RESTOCK, restore exact quantities to the original batches they came from
      if (input.condition === 'RESTOCK') {
        for (const br of batchRestores) {
          const batchExists = this.db.prepare('SELECT id FROM product_batches WHERE id = ?').get(br.batchId);
          if (batchExists) {
            this.db
              .prepare('UPDATE product_batches SET quantityBase = quantityBase + ? WHERE id = ?')
              .run(br.quantityBase, br.batchId);
          }
        }
      }

      // Settle customer debt first, then refund remaining via original payment method (Cash / Bankak)
      let remainingRefundToSettle = refundSdg;
      let creditReducedSdg = 0;
      let cashRefundSdg = 0;
      let bankakRefundSdg = 0;

      if (sale.customerId && Number(sale.remainingDebtSdg || 0) > 0) {
        creditReducedSdg = Math.min(remainingRefundToSettle, Number(sale.remainingDebtSdg));
        remainingRefundToSettle -= creditReducedSdg;
        this.db
          .prepare('UPDATE customers SET balanceSdg = MAX(0, balanceSdg - ?) WHERE id = ?')
          .run(creditReducedSdg, sale.customerId);
      }

      if (remainingRefundToSettle > 0) {
        if (input.refundMethod === 'BANKAK') {
          bankakRefundSdg = remainingRefundToSettle;
        } else if (input.refundMethod === 'CASH') {
          cashRefundSdg = remainingRefundToSettle;
        } else {
          // AUTO: match original invoice cash / bankak availability
          const availCashOnSale = Math.max(0, Number(sale.paidCashSdg || 0));
          const availBankakOnSale = Math.max(0, Number(sale.paidBankakSdg || 0));
          if (availCashOnSale >= remainingRefundToSettle) {
            cashRefundSdg = remainingRefundToSettle;
          } else if (availBankakOnSale >= remainingRefundToSettle) {
            bankakRefundSdg = remainingRefundToSettle;
          } else {
            cashRefundSdg = Math.min(availCashOnSale, remainingRefundToSettle);
            bankakRefundSdg = remainingRefundToSettle - cashRefundSdg;
          }
        }
      }

      const refundMethodLabel =
        creditReducedSdg > 0 && cashRefundSdg === 0 && bankakRefundSdg === 0
          ? 'CREDIT'
          : bankakRefundSdg > 0 && cashRefundSdg === 0
          ? 'BANKAK'
          : cashRefundSdg > 0 && bankakRefundSdg === 0
          ? 'CASH'
          : 'SPLIT';

      // Check if all items in the invoice are now returned
      const allSaleItems = this.db
        .prepare('SELECT quantityBase, returnedQtyBase FROM sale_items WHERE saleId = ?')
        .all(input.saleId) as Array<{ quantityBase: number; returnedQtyBase: number }>;
      const fullyReturned = allSaleItems.every((it) => Number(it.returnedQtyBase || 0) >= Number(it.quantityBase || 0));
      const nextStatus = fullyReturned ? 'RETURNED' : 'PARTIAL_RETURN';

      // Rebuild the invoice's remaining financial values after the return.
      // Gross sales and discounts must exclude the returned quantity as well;
      // otherwise the manager dashboard keeps showing the old gross turnover.
      // Damaged goods do not return to stock, so their COGS remains an expense.
      const costRecoverySdg = input.condition === 'RESTOCK' ? calculatedCostReturnedSdg : 0;
      const updatedGrossTotalSdg = Math.max(0, Number(sale.grossTotalSdg || 0) - calculatedGrossReturnedSdg);
      const updatedDiscountTotalSdg = Math.max(0, Number(sale.discountTotalSdg || 0) - calculatedDiscountReturnedSdg);
      const updatedFinalTotalSdg = Math.max(0, Number(sale.finalTotalSdg || 0) - refundSdg);
      const updatedInvoiceAdjustmentSdg = roundSdg(Number(sale.invoiceAdjustmentSdg || 0) - calculatedInvoiceAdjustmentReturnedSdg);
      const updatedTotalCostSdg = Math.max(0, Number(sale.totalCostSdg || 0) - costRecoverySdg);
      const remainingProfitRows = this.db.prepare(`SELECT lineTotalSdg, costTotalSdg, quantityBase, returnedQtyBase, costKnown
        FROM sale_items WHERE saleId = ?`).all(input.saleId) as Array<{ lineTotalSdg: number; costTotalSdg: number; quantityBase: number; returnedQtyBase: number; costKnown: number }> ;
      const updatedExpectedProfitSdg = roundSdg(remainingProfitRows.reduce((sum, row) => {
        if (!row.costKnown || Number(row.quantityBase) <= 0) return sum;
        const remainingRatio = Math.max(0, Number(row.quantityBase) - Number(row.returnedQtyBase || 0)) / Number(row.quantityBase);
        return sum + (Number(row.lineTotalSdg || 0) - Number(row.costTotalSdg || 0)) * remainingRatio;
      }, 0));
      const updatedPaidCashSdg = Math.max(0, Number(sale.paidCashSdg || 0) - cashRefundSdg);
      const updatedPaidBankakSdg = Math.max(0, Number(sale.paidBankakSdg || 0) - bankakRefundSdg);
      const originalCollectedRatio = Number(sale.finalTotalSdg || 0) > 0
        ? Math.max(0, Math.min(1, (Number(sale.paidCashSdg || 0) + Number(sale.paidBankakSdg || 0)) / Number(sale.finalTotalSdg)))
        : 1;
      const updatedCollectedRatio = updatedFinalTotalSdg > 0
        ? Math.max(0, Math.min(1, (updatedPaidCashSdg + updatedPaidBankakSdg) / updatedFinalTotalSdg))
        : originalCollectedRatio;
      // Recalculate instead of subtracting the expected-profit reduction from
      // actual profit: an unpaid/credit invoice starts with actual profit = 0.
      const updatedActualProfitSdg = roundSdg(updatedExpectedProfitSdg * updatedCollectedRatio);
      const actualProfitReturnedSdg = roundSdg(Number(sale.actualProfitSdg || 0) - updatedActualProfitSdg);

      this.db
        .prepare(
          `UPDATE sales
           SET grossTotalSdg = ?,
               discountTotalSdg = ?,
               finalTotalSdg = ?,
               invoiceAdjustmentSdg = ?,
               paidCashSdg = ?,
               paidBankakSdg = ?,
               creditSdg = MAX(0, creditSdg - ?),
               remainingDebtSdg = MAX(0, remainingDebtSdg - ?),
               totalCostSdg = ?,
               expectedProfitSdg = ?,
               actualProfitSdg = ?,
               isReturned = ?,
               status = ?
           WHERE id = ?`
        )
        .run(
          updatedGrossTotalSdg,
          updatedDiscountTotalSdg,
          updatedFinalTotalSdg,
          updatedInvoiceAdjustmentSdg,
          updatedPaidCashSdg,
          updatedPaidBankakSdg,
          creditReducedSdg,
          creditReducedSdg,
          updatedTotalCostSdg,
          updatedExpectedProfitSdg,
          updatedActualProfitSdg,
          fullyReturned ? 1 : 0,
          nextStatus,
          input.saleId
        );

      const nowIso = new Date().toISOString();
      if (cashRefundSdg > 0) {
        this.db
          .prepare('INSERT INTO sale_payments (saleId, method, amountSdg, bankakRef, createdAt) VALUES (?, ?, ?, ?, ?)')
          .run(input.saleId, 'RETURN_CASH', -cashRefundSdg, '', nowIso);
      }
      if (bankakRefundSdg > 0) {
        this.db
          .prepare('INSERT INTO sale_payments (saleId, method, amountSdg, bankakRef, createdAt) VALUES (?, ?, ?, ?, ?)')
          .run(input.saleId, 'RETURN_BANKAK', -bankakRefundSdg, '', nowIso);
      }

      const returnShiftId: number | null = null; // Shift accounting was removed from the application.

      const productNameAr = saleItems[0].productNameAr;
      this.db
        .prepare(
          `INSERT INTO returns (
            saleId, saleItemId, invoiceNumber, productId, productNameAr, quantityBase,
            refundSdg, refundMethod, cashRefundSdg, bankakRefundSdg, creditReducedSdg,
            costReturnedSdg, grossReturnedSdg, discountReturnedSdg, actualProfitReturnedSdg,
            condition, reason, batchRestoresJson, idempotencyKey, shiftId, createdAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.saleId,
          saleItems[0].id,
          sale.invoiceNumber,
          input.productId,
          productNameAr,
          reqQtyBase,
          refundSdg,
          refundMethodLabel,
          cashRefundSdg,
          bankakRefundSdg,
          creditReducedSdg,
          costRecoverySdg,
          calculatedGrossReturnedSdg,
          calculatedDiscountReturnedSdg,
          actualProfitReturnedSdg,
          input.condition,
          (input.reason || 'مرتجع مبيعات').trim(),
          JSON.stringify(batchRestores),
          input.idempotencyKey || null,
          returnShiftId,
          nowIso
        );

      this.logAudit(
        'SALE_RETURN',
        `مرتجع فاتورة ${sale.invoiceNumber} للصنف (${productNameAr}) كمية: ${returnQuantity} ${returnUnitTier === 'BOX' ? 'علبة' : 'شريط'} (إجمالي ${reqQtyBase} شريط) استرداد: ${refundSdg} ج.س حالة: ${input.condition}`,
        input.cashierName || 'المدير'
      );
    });

    tx();
    return this.listReturns();
  }

  public applyStocktake(
    items: Array<{ productId: number; countedBase: number; reason: string; batchNumber?: string; expiryDate?: string; purchasePriceBaseSdg?: number }>,
    actorName = 'المدير'
  ): StocktakeItemResult[] {
    const results: StocktakeItemResult[] = [];
    const tx = this.db.transaction(() => {
      const stockProducts = this.listProducts('', true);
      const productById = new Map(stockProducts.map((product) => [Number(product.id), product]));
      const seenProducts = new Set<number>();
      for (const item of items) {
        const productKey = Number(item.productId);
        if (seenProducts.has(productKey)) throw new Error(`الصنف #${productKey} مكرر في طلب الجرد نفسه.`);
        seenProducts.add(productKey);
        const countedRaw = Number(item.countedBase);
        if (!Number.isSafeInteger(countedRaw) || countedRaw < 0) {
          throw new Error('كمية الجرد يجب أن تكون عدداً صحيحاً غير سالب.');
        }
        const prod = productById.get(Number(item.productId));
        if (!prod) throw new Error(`الصنف المطلوب للجرد غير موجود (#${item.productId}).`);

        // The physical count includes sellable and expired stock; expiry remains tracked by each batch.
        const systemBase = prod.availableBase + prod.expiredBase;
        const countedBase = countedRaw;
        const diffBase = countedBase - systemBase;
        let financialImpactSdg = 0;

        if (diffBase > 0) {
          const batchNumber = String(item.batchNumber || '').trim();
          const expiryDate = String(item.expiryDate || '').trim();
          if (expiryDate && !isValidCalendarDate(expiryDate)) throw new Error(`تاريخ الصلاحية إن أُدخل للصنف (${prod.nameAr}) غير صالح.`);

          const sameNumber = batchNumber
            ? this.db.prepare('SELECT id, batchNumber, expiryDate, purchasePriceBaseSdg FROM product_batches WHERE productId = ? AND batchNumber = ? ORDER BY id DESC LIMIT 1')
                .get(prod.id, batchNumber) as { id: number; batchNumber: string; expiryDate: string; purchasePriceBaseSdg: number } | undefined
            : undefined;
          if (sameNumber && expiryDate && sameNumber.expiryDate && sameNumber.expiryDate !== expiryDate) {
            throw new Error(`رقم التشغيلة (${batchNumber}) مسجل للصنف (${prod.nameAr}) بتاريخ صلاحية مختلف.`);
          }

          const matchingBatch = sameNumber && sameNumber.expiryDate === expiryDate ? sameNumber : undefined;
          const providedUnitCost = Number(item.purchasePriceBaseSdg || 0);
          if (providedUnitCost < 0 || !Number.isFinite(providedUnitCost)) throw new Error('تكلفة الشراء إن أُدخلت يجب أن تكون رقماً غير سالب.');
          const matchingBatchCost = Number(matchingBatch?.purchasePriceBaseSdg || 0);
          const unitCost = Math.max(
            0,
            Math.round(
              matchingBatchCost > 0
                ? matchingBatchCost
                : providedUnitCost > 0
                  ? providedUnitCost
                  : prod.latestPurchasePriceBaseSdg || 0
            )
          );
          // Cost may be unknown. Keep the batch and stock count; report zero only as an
          // unknown-cost sentinel, never as evidence of positive profit.
          financialImpactSdg = unitCost > 0 ? diffBase * unitCost : 0;

          if (matchingBatch) {
            this.db
              .prepare(`UPDATE product_batches
                        SET quantityBase = quantityBase + ?,
                            purchasePriceBaseSdg = CASE WHEN purchasePriceBaseSdg <= 0 THEN ? ELSE purchasePriceBaseSdg END
                        WHERE id = ?`)
              .run(diffBase, unitCost, matchingBatch.id);
          } else {
            this.db
              .prepare(
                `INSERT INTO product_batches
                 (productId, batchNumber, expiryDate, purchasePriceBaseSdg, quantityBase, supplierName, receivedAt)
                 VALUES (?, ?, ?, ?, ?, 'تسوية جرد', ?)`
              )
              .run(prod.id, batchNumber, expiryDate, unitCost, diffBase, new Date().toISOString());
          }
        } else if (diffBase < 0) {
          let toDeduct = Math.abs(diffBase);
          // FEFO across every physical batch (expired lots first by their already-past expiry date).
          const batches = prod.batches
            .filter((b) => b.quantityBase > 0)
            .sort((a, b) => { const au = !a.expiryDate; const bu = !b.expiryDate; return au !== bu ? (au ? 1 : -1) : a.expiryDate.localeCompare(b.expiryDate) || a.id - b.id; });

          for (const batch of batches) {
            if (toDeduct <= 0) break;
            const take = Math.min(toDeduct, batch.quantityBase);
            const upd = this.db
              .prepare('UPDATE product_batches SET quantityBase = quantityBase - ? WHERE id = ? AND quantityBase >= ?')
              .run(take, batch.id, take);
            if (upd.changes !== 1) throw new Error(`تعذر خصم كمية الجرد من التشغيلة ${batch.batchNumber}.`);
            financialImpactSdg -= take * batch.purchasePriceBaseSdg;
            toDeduct -= take;
          }
          if (toDeduct > 0) {
            throw new Error(`تعذر إكمال عجز الجرد للصنف (${prod.nameAr})؛ راجع أرصدة التشغيلات قبل اعتماد التسوية.`);
          }
        }

        results.push({
          productId: prod.id,
          nameAr: prod.nameAr,
          productNameAr: prod.nameAr,
          systemBase,
          countedBase,
          diffBase,
          valueVarianceSdg: financialImpactSdg,
          financialImpactSdg,
          reason: item.reason || 'مطابقة جرد فعلي',
        });
        this.logAudit('STOCKTAKE_LINE', `جرد الصنف (${prod.nameAr})؛ رصيد النظام=${systemBase} شريط؛ الفعلي=${countedBase} شريط؛ الفرق=${diffBase} شريط؛ السبب=${item.reason || 'مطابقة جرد فعلي'}`, actorName);
      }
      this.logAudit('STOCKTAKE_APPLIED', `اعتماد تسوية جرد فعلي لعدد ${results.length} صنف`, actorName);
    });
    tx();
    return results;
  }

  public listArchives(): ArchiveSummary[] {
    return this.db
      .prepare(
        'SELECT id, monthKey, salesCount, grossRevenueSdg, totalDiscountSdg, netRevenueSdg, totalCogsSdg, netProfitSdg, expensesTotalSdg, archivedAt FROM archives ORDER BY monthKey DESC'
      )
      .all() as ArchiveSummary[];
  }

  public archiveMonth(monthKey: string): ArchiveSummary[] {
    const cleanMonth = (monthKey || getLocalMonthString()).trim();
    const existingArchive = this.db.prepare('SELECT id FROM archives WHERE monthKey = ?').get(cleanMonth);
    if (existingArchive) throw new Error(`الشهر ${cleanMonth} مؤرشف بالفعل. لن نستبدل الأرشيف السابق بصمت.`);
    if (!/^\d{4}-\d{2}$/.test(cleanMonth)) throw new Error('صيغة شهر الأرشفة يجب أن تكون YYYY-MM.');
    const [archiveYear, archiveMonthNumber] = cleanMonth.split('-').map(Number);
    if (archiveMonthNumber < 1 || archiveMonthNumber > 12) throw new Error('الشهر في صيغة الأرشفة غير صالح.');
    const monthStart = new Date(archiveYear, archiveMonthNumber - 1, 1).toISOString();
    const nextMonthStart = new Date(archiveYear, archiveMonthNumber, 1).toISOString();
    const sales = this.db.prepare(`SELECT * FROM sales
      WHERE createdAt >= ? AND createdAt < ? AND COALESCE(status, 'ACTIVE') <> 'RETURNED'
      ORDER BY id ASC`).all(monthStart, nextMonthStart) as any[];

    const expenses: Array<{ amountSdg?: number }> = []; // Expense entry was removed; the archive field remains for old schema compatibility.

    let grossRevenueSdg = 0;
    let totalDiscountSdg = 0;
    let netRevenueSdg = 0;
    let totalCogsSdg = 0;
    let netProfitSdg = 0;

    for (const s of sales) {
      grossRevenueSdg += Number(s.grossTotalSdg || 0);
      totalDiscountSdg += Number(s.discountTotalSdg || 0);
      netRevenueSdg += Number(s.finalTotalSdg || 0);
      totalCogsSdg += Number(s.totalCostSdg || 0);
      netProfitSdg += Number(s.actualProfitSdg || 0);
    }

    const expensesTotalSdg = expenses.reduce((sum, e) => sum + Number(e.amountSdg || 0), 0);
    const payloadJson = JSON.stringify({ sales, expenses });
    const nowIso = new Date().toISOString();

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO archives (
            monthKey, salesCount, grossRevenueSdg, totalDiscountSdg, netRevenueSdg,
            totalCogsSdg, netProfitSdg, expensesTotalSdg, archivedAt, payloadJson
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )        .run(
          cleanMonth,
          sales.length,
          grossRevenueSdg,
          totalDiscountSdg,
          netRevenueSdg,
          totalCogsSdg,
          netProfitSdg,
          expensesTotalSdg,
          nowIso,
          payloadJson
        );
      this.logAudit('MONTH_ARCHIVED', `أرشفة تقارير الشهر ${cleanMonth} (${sales.length} فاتورة)`);
    });
    tx();
    return this.listArchives();
  }

  public listAuditLogs(limit = 250): AuditEntry[] {
    return this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit) as AuditEntry[];
  }

  public getAnalytics(filter: AnalyticsFilter): AnalyticsPayload {
    const fromDate = filter.fromDate || filter.dateFrom || '';
    const toDate = filter.toDate || filter.dateTo || '';
    const inRange = (value: string) => {
      const day = getLocalDateString(new Date(value));
      return (!fromDate || day >= fromDate) && (!toDate || day <= toDate);
    };
    const localBoundaryIso = (dateValue: string, nextDay = false) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);
      if (!match) throw new Error('صيغة التاريخ في التقرير يجب أن تكون YYYY-MM-DD.');
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const boundary = new Date(year, month - 1, day);
      if (month < 1 || month > 12 || day < 1 || boundary.getFullYear() !== year || boundary.getMonth() !== month - 1 || boundary.getDate() !== day) {
        throw new Error('تاريخ التقرير غير صالح.');
      }
      if (nextDay) boundary.setDate(boundary.getDate() + 1);
      return boundary.toISOString();
    };
    const eventDateClause = (column: string) => {
      const clauses: string[] = [];
      const params: string[] = [];
      if (fromDate) { clauses.push(`${column} >= ?`); params.push(localBoundaryIso(fromDate)); }
      if (toDate) { clauses.push(`${column} < ?`); params.push(localBoundaryIso(toDate, true)); }
      return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
    };
    // Pre-return snapshot columns are backfilled for legacy rows, but rows that
    // bypass checkoutSale (direct imports or hand-written fixtures) can carry
    // all-zero snapshots. For amount columns a zero snapshot means "missing"
    // and the live column is read instead, so aggregates never silently zero out
    // real sales. expected/actual profit keep strict ?? semantics: an unpaid
    // credit sale legitimately snapshots 0 there, and its realized profit is
    // added later by the debt-payment loop below.
    const snapshotOrCurrent = (snapshotValue: unknown, currentValue: unknown): number => {
      const snapshot = Number(snapshotValue);
      if (Number.isFinite(snapshot) && snapshot !== 0) return snapshot;
      return Number(currentValue || 0);
    };
    const matchesEmployee = (sale: any) =>
      !filter.pharmacistId || Number(sale.pharmacistId) === Number(filter.pharmacistId);
    const matchesDimensions = (sale: any) => {
      if (!matchesEmployee(sale)) return false;
      if (filter.paymentMethod && filter.paymentMethod !== 'ALL') {
        const cash = Number(sale.originalPaidCashSdg ?? sale.paidCashSdg ?? 0);
        const bankak = Number(sale.originalPaidBankakSdg ?? sale.paidBankakSdg ?? 0);
        const credit = Number(sale.originalCreditSdg ?? sale.creditSdg ?? 0);
        if (filter.paymentMethod === 'CASH' && !(cash > 0 && bankak === 0 && credit === 0)) return false;
        if (filter.paymentMethod === 'BANKAK' && !(bankak > 0 && cash === 0 && credit === 0)) return false;
        if (filter.paymentMethod === 'CREDIT' && !(credit > 0 && cash === 0 && bankak === 0)) return false;
        if (filter.paymentMethod === 'SPLIT' && ((cash > 0 ? 1 : 0) + (bankak > 0 ? 1 : 0) + (credit > 0 ? 1 : 0)) < 2) return false;
      }
      return true;
    };
    const matchesDebtPaymentTender = (allocation: any) => {
      if (!filter.paymentMethod || filter.paymentMethod === 'ALL') return true;
      const cash = Number(allocation.cashSdg || 0);
      const bankak = Number(allocation.bankakSdg || 0);
      if (filter.paymentMethod === 'CASH') return cash > 0 && bankak === 0;
      if (filter.paymentMethod === 'BANKAK') return bankak > 0 && cash === 0;
      if (filter.paymentMethod === 'SPLIT') return cash > 0 && bankak > 0;
      // A debt receipt is collected now; it is never a new credit event.
      return false;
    };

    // Restrict the invoice query to the selected local-date window in SQLite.
    // The former implementation loaded every invoice and every item aggregate
    // before applying the date filter, which made old databases increasingly slow.
    const productFilter = Number(filter.productId || 0) || null;
    const invoiceDateRange = eventDateClause('s.createdAt');
    const productPredicate = productFilter
      ? ' AND EXISTS (SELECT 1 FROM sale_items pf WHERE pf.saleId = s.id AND pf.productId = ?)'
      : '';
    const rawSales = this.db.prepare(`SELECT s.* FROM sales s WHERE 1=1${invoiceDateRange.sql}${productPredicate} ORDER BY s.id DESC`)
      .all(...invoiceDateRange.params, ...(productFilter ? [productFilter] : [])) as any[];
    const itemStatsRows = productFilter
      ? this.db.prepare(`SELECT si.saleId, SUM(si.quantityBase) AS itemCountBase,
          SUM(si.grossLineSdg + CASE WHEN si.invoiceAdjustmentShareSdg > 0 THEN si.invoiceAdjustmentShareSdg ELSE 0 END) AS grossSdg,
          SUM(si.discountSdg + CASE WHEN si.invoiceAdjustmentShareSdg < 0 THEN -si.invoiceAdjustmentShareSdg ELSE 0 END) AS discountsSdg,
          SUM(si.lineTotalSdg) AS netSdg, SUM(si.costTotalSdg) AS cogsSdg,
          SUM(CASE WHEN si.costKnown = 1 THEN si.lineTotalSdg ELSE 0 END) AS profitNetSdg,
          SUM(CASE WHEN si.costKnown = 1 THEN si.costTotalSdg ELSE 0 END) AS profitCogsSdg
        FROM sale_items si JOIN sales s ON s.id = si.saleId
        WHERE si.productId = ?${invoiceDateRange.sql} GROUP BY si.saleId`).all(productFilter, ...invoiceDateRange.params) as any[]
      : this.db.prepare(`SELECT si.saleId, SUM(si.quantityBase) AS itemCountBase
        FROM sale_items si JOIN sales s ON s.id = si.saleId WHERE 1=1${invoiceDateRange.sql} GROUP BY si.saleId`)
        .all(...invoiceDateRange.params) as any[];
    const itemStatsBySale = new Map<number, any>(itemStatsRows.map((row) => [Number(row.saleId), row]));
    const matchingSales = rawSales.filter((sale: any) => {
      if (!inRange(sale.createdAt) || !matchesDimensions(sale)) return false;
      return !productFilter || itemStatsBySale.has(Number(sale.id));
    });

    let grossSalesSdg = 0;
    let totalDiscountsSdg = 0;
    let netSalesSdg = 0;
    let totalCogsSdg = 0;
    let expectedProfitSdg = 0;
    let actualCollectedProfitSdg = 0;
    let cashCollectedSdg = 0;
    let bankakCollectedSdg = 0;
    let creditIssuedSdg = 0;

    const empMap = new Map<number, any>();
    const getEmployee = (sale: any) => {
      const id = Number(sale.pharmacistId || 0);
      if (!empMap.has(id)) empMap.set(id, {
        pharmacistId: id,
        cashierName: sale.cashierName || 'المدير',
        invoiceCount: 0,
        totalItemsBase: 0,
        grossSalesSdg: 0,
        discountsGivenSdg: 0,
        netSalesSdg: 0,
        cogsSdg: 0,
        expectedProfitSdg: 0,
        actualProfitSdg: 0,
      });
      return empMap.get(id);
    };

    // Sales are recognized on the invoice date using immutable checkout snapshots.
    for (const sale of matchingSales as any[]) {
      const itemStats = itemStatsBySale.get(Number(sale.id));
      let gross = snapshotOrCurrent(sale.originalGrossTotalSdg, sale.grossTotalSdg);
      let discounts = snapshotOrCurrent(sale.originalDiscountTotalSdg, sale.discountTotalSdg);
      let net = snapshotOrCurrent(sale.originalFinalTotalSdg, sale.finalTotalSdg);
      let cogs = snapshotOrCurrent(sale.originalTotalCostSdg, sale.totalCostSdg);
      let expected = Number(sale.originalExpectedProfitSdg ?? sale.expectedProfitSdg ?? (net - cogs));
      let actual = Number(sale.originalActualProfitSdg ?? sale.actualProfitSdg ?? 0);
      let credit = snapshotOrCurrent(sale.originalCreditSdg, sale.creditSdg);
      let itemCountBase = Number(itemStats?.itemCountBase || 0);

      if (productFilter) {
        if (!itemStats) continue;
        gross = Number(itemStats.grossSdg || 0);
        discounts = Number(itemStats.discountsSdg || 0);
        net = Number(itemStats.netSdg || 0);
        cogs = Number(itemStats.cogsSdg || 0);
        expected = Number(itemStats.profitNetSdg || 0) - Number(itemStats.profitCogsSdg || 0);
        const invoiceNet = snapshotOrCurrent(sale.originalFinalTotalSdg, sale.finalTotalSdg);
        const share = invoiceNet > 0
          ? Math.min(1, Math.max(0, net / invoiceNet))
          : 0;
        const paidCash = snapshotOrCurrent(sale.originalPaidCashSdg, sale.paidCashSdg);
        const paidBankak = snapshotOrCurrent(sale.originalPaidBankakSdg, sale.paidBankakSdg);
        const collectedRatio = invoiceNet > 0
          ? Math.min(1, Math.max(0, (paidCash + paidBankak) / invoiceNet))
          : 1;
        actual = Math.round(expected * collectedRatio);
        credit = Math.round(snapshotOrCurrent(sale.originalCreditSdg, sale.creditSdg) * share);
      }

      grossSalesSdg += gross;
      totalDiscountsSdg += discounts;
      netSalesSdg += net;
      totalCogsSdg += cogs;
      expectedProfitSdg += expected;
      actualCollectedProfitSdg += actual;
      creditIssuedSdg += credit;

      const emp = getEmployee(sale);
      emp.invoiceCount += 1;
      emp.totalItemsBase += itemCountBase;
      emp.grossSalesSdg += gross;
      emp.discountsGivenSdg += discounts;
      emp.netSalesSdg += net;
      emp.cogsSdg += cogs;
      emp.expectedProfitSdg += expected;
      emp.actualProfitSdg += actual;
    }

    // Cash and Bankak collection events are counted on their actual receipt date.
    const initialPaymentRange = eventDateClause('sp.createdAt');
    const initialPayments = this.db.prepare(`SELECT sp.*, s.pharmacistId, s.cashierName,
      s.originalFinalTotalSdg, s.finalTotalSdg, s.originalPaidCashSdg, s.originalPaidBankakSdg, s.originalCreditSdg
      ${productFilter ? ', (SELECT COALESCE(SUM(si.lineTotalSdg),0) FROM sale_items si WHERE si.saleId = s.id AND si.productId = ?) AS selectedNetSdg' : ''}
      FROM sale_payments sp JOIN sales s ON s.id = sp.saleId
      WHERE sp.method IN ('CASH','BANKAK')${initialPaymentRange.sql}`)
      .all(...(productFilter ? [productFilter, ...initialPaymentRange.params] : initialPaymentRange.params)) as any[];
    for (const payment of initialPayments) {
      if (!inRange(payment.createdAt) || !matchesDimensions(payment)) continue;
      let amount = Number(payment.amountSdg || 0);
      if (productFilter) {
        const selectedNet = Number(payment.selectedNetSdg || 0);
        const total = snapshotOrCurrent(payment.originalFinalTotalSdg, payment.finalTotalSdg);
        if (selectedNet <= 0) continue;
        const share = total > 0 ? Math.min(1, Math.max(0, selectedNet / total)) : 0;
        amount = Math.round(amount * share);
      }
      if (payment.method === 'CASH') cashCollectedSdg += amount;
      if (payment.method === 'BANKAK') bankakCollectedSdg += amount;
    }

    // Later customer debt payments are financial events on the date the money was received.
    const debtPaymentRange = eventDateClause('p.createdAt');
    const debtAllocations = this.db.prepare(`SELECT a.*, p.createdAt AS paymentAt, s.pharmacistId, s.cashierName,
      s.originalFinalTotalSdg, s.finalTotalSdg, s.originalPaidCashSdg, s.originalPaidBankakSdg, s.originalCreditSdg
      ${productFilter ? ', (SELECT COALESCE(SUM(si.lineTotalSdg),0) FROM sale_items si WHERE si.saleId = s.id AND si.productId = ?) AS selectedNetSdg' : ''}
      FROM debt_payment_allocations a JOIN debt_payments p ON p.id = a.debtPaymentId
      JOIN sales s ON s.id = a.saleId WHERE 1=1${debtPaymentRange.sql}`)
      .all(...(productFilter ? [productFilter, ...debtPaymentRange.params] : debtPaymentRange.params)) as any[];
    for (const allocation of debtAllocations) {
      if (!inRange(allocation.paymentAt) || !matchesEmployee(allocation) || !matchesDebtPaymentTender(allocation)) continue;
      let share = 1;
      if (productFilter) {
        const selectedNet = Number(allocation.selectedNetSdg || 0);
        const total = snapshotOrCurrent(allocation.originalFinalTotalSdg, allocation.finalTotalSdg);
        if (selectedNet <= 0) continue;
        share = total > 0 ? Math.min(1, Math.max(0, selectedNet / total)) : 0;
      }
      cashCollectedSdg += Math.round(Number(allocation.cashSdg || 0) * share);
      bankakCollectedSdg += Math.round(Number(allocation.bankakSdg || 0) * share);
      const profit = Math.round(Number(allocation.actualProfitSdg || 0) * share);
      actualCollectedProfitSdg += profit;
      getEmployee(allocation).actualProfitSdg += profit;
    }

    // Returns are recorded on the return date, not back-dated to the original sale.
    const returnDateRange = eventDateClause('r.createdAt');
    const returnRows = this.db.prepare(`SELECT r.*, s.pharmacistId, s.cashierName,
      s.originalPaidCashSdg, s.originalPaidBankakSdg, s.originalCreditSdg FROM returns r
      JOIN sales s ON s.id = r.saleId WHERE 1=1${returnDateRange.sql}`).all(...returnDateRange.params) as any[];
    for (const ret of returnRows) {
      if (!inRange(ret.createdAt) || !matchesDimensions(ret)) continue;
      if (productFilter && Number(ret.productId) !== productFilter) continue;
      const grossReturned = Number(ret.grossReturnedSdg || 0);
      const discountReturned = Number(ret.discountReturnedSdg || 0);
      const refund = Number(ret.refundSdg || 0);
      const costReturned = Number(ret.costReturnedSdg || 0);
      const actualProfitReturned = Number(ret.actualProfitReturnedSdg || 0);
      grossSalesSdg -= grossReturned;
      totalDiscountsSdg -= discountReturned;
      netSalesSdg -= refund;
      totalCogsSdg -= costReturned;
      expectedProfitSdg -= (refund - costReturned);
      actualCollectedProfitSdg -= actualProfitReturned;
      cashCollectedSdg -= Number(ret.cashRefundSdg || 0);
      bankakCollectedSdg -= Number(ret.bankakRefundSdg || 0);
      creditIssuedSdg -= Number(ret.creditReducedSdg || 0);

      const emp = getEmployee(ret);
      emp.totalItemsBase -= Number(ret.quantityBase || 0);
      emp.grossSalesSdg -= grossReturned;
      emp.discountsGivenSdg -= discountReturned;
      emp.netSalesSdg -= refund;
      emp.cogsSdg -= costReturned;
      emp.expectedProfitSdg -= (refund - costReturned);
      emp.actualProfitSdg -= actualProfitReturned;
    }

    const expensesSdg = 0; // Expense entry was deliberately removed from this release.
    const totalCustomerDebtSdg = Number((this.db.prepare('SELECT COALESCE(SUM(balanceSdg), 0) AS c FROM customers').get() as { c: number }).c);
    const uncollectedProfitSdg = Math.max(0, expectedProfitSdg - actualCollectedProfitSdg);
    const profitLostToDiscountsSdg = uncollectedProfitSdg; // compatibility alias for older renderer clients

    return {
      grossSalesSdg,
      grossRevenueSdg: grossSalesSdg,
      netRevenueSdg: netSalesSdg,
      actualProfitSdg: actualCollectedProfitSdg,
      profitLostToDiscountsSdg,
      uncollectedProfitSdg,
      totalCustomerDebtSdg,
      totalDiscountsSdg,
      netSalesSdg,
      totalCogsSdg,
      expectedProfitSdg,
      actualCollectedProfitSdg,
      expensesSdg,
      netCashProfitSdg: actualCollectedProfitSdg - expensesSdg,
      cashCollectedSdg,
      bankakCollectedSdg,
      creditIssuedSdg,
      employeePerformance: Array.from(empMap.values()).map((employee: any) => ({
        pharmacistId: employee.pharmacistId || 0,
        cashierName: employee.cashierName || 'المدير',
        pharmacistCode: employee.pharmacistId ? String(employee.pharmacistId) : 'ADMIN',
        salesCount: employee.invoiceCount || 0,
        invoiceCount: employee.invoiceCount || 0,
        totalItemsBase: employee.totalItemsBase || 0,
        grossSalesSdg: employee.grossSalesSdg || 0,
        discountsGivenSdg: employee.discountsGivenSdg || 0,
        discountPercent: employee.grossSalesSdg > 0 ? Math.round((employee.discountsGivenSdg / employee.grossSalesSdg) * 10000) / 100 : 0,
        netSalesSdg: employee.netSalesSdg || 0,
        cogsSdg: Math.max(0, Number(employee.cogsSdg || 0)),
        expectedProfitSdg: employee.expectedProfitSdg || 0,
        actualProfitSdg: employee.actualProfitSdg || 0,
        profitLostToDiscountsSdg: Math.max(0, (employee.expectedProfitSdg || 0) - (employee.actualProfitSdg || 0)),
        uncollectedProfitSdg: Math.max(0, (employee.expectedProfitSdg || 0) - (employee.actualProfitSdg || 0)),
      })).sort((a, b) => b.netSalesSdg - a.netSalesSdg),
      filteredInvoices: matchingSales.slice(0, 2000).map((sale: any) => ({ ...sale, items: undefined })),
    };
  }

}
