import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { PharmacyDatabase } from './db';
import type { BackupFileInfo } from '../src/shared/types';
import {
  decryptBufferAesGcm,
  encryptBackupWithPassphrase,
  encryptBufferAesGcm,
  ensureSystemSecrets,
} from './security';

export type BackupTrigger = 'AUTO' | 'MANUAL' | 'PRE_RESTORE' | 'PRE_MIGRATION' | 'PRE_UPGRADE';

export class BackupManager {
  private readonly db: PharmacyDatabase;
  private readonly backupDir: string;
  private readonly backupKey: Buffer;
  private readonly errorLogPath: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(db: PharmacyDatabase, userDataDir: string, preferredBackupDir?: string) {
    this.db = db;
    this.errorLogPath = path.join(userDataDir, 'backup-errors.log');
    const preferred = preferredBackupDir || path.join(userDataDir, 'backups');
    try {
      fs.mkdirSync(preferred, { recursive: true });
      this.backupDir = preferred;
      const legacyBackupDir = path.join(userDataDir, 'backups');
      if (path.resolve(legacyBackupDir) !== path.resolve(preferred) && fs.existsSync(legacyBackupDir)) {
        for (const fileName of fs.readdirSync(legacyBackupDir)) {
          if (!/\.(sqlite|db|enc)$/i.test(fileName)) continue;
          const oldPath = path.join(legacyBackupDir, fileName);
          const newPath = path.join(preferred, fileName);
          try {
            if (!fs.existsSync(newPath) && fs.statSync(oldPath).isFile()) fs.copyFileSync(oldPath, newPath);
          } catch (error) {
            this.reportFailure(`تعذر نقل النسخة القديمة ${fileName} إلى مجلد Documents: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } catch (error) {
      this.backupDir = path.join(userDataDir, 'backups');
      fs.mkdirSync(this.backupDir, { recursive: true });
      this.reportFailure(`تعذر استخدام مجلد النسخ المفضل؛ تم التحويل إلى مجلد بيانات التطبيق: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.backupKey = ensureSystemSecrets(userDataDir).backupKey;
  }

  public reportFailure(message: string): void {
    try {
      fs.appendFileSync(this.errorLogPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
    } catch {
      // Logging must never crash the pharmacy application.
    }
  }

  public startAutoBackupSchedule(intervalMinutes = 30): void {
    this.stop();
    try {
      this.createSnapshot('AUTO');
    } catch (error) {
      this.reportFailure(`فشل النسخ التلقائي عند بدء التشغيل: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    }
    const ms = Math.max(1, intervalMinutes) * 60 * 1000;
    this.timer = setInterval(() => {
      try {
        this.createSnapshot('AUTO');
      } catch (error) {
        this.reportFailure(`فشل النسخ التلقائي الدوري: ${error instanceof Error ? error.stack || error.message : String(error)}`);
      }
    }, ms);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public verifySqliteFile(sqlitePath: string, requireAdmin = false): void {
    if (!fs.existsSync(sqlitePath)) {
      throw new Error('ملف قاعدة البيانات غير موجود.');
    }
    const stat = fs.statSync(sqlitePath);
    if (stat.size < 100) {
      throw new Error('ملف قاعدة البيانات فارغ أو تالف.');
    }
    const checkDb = new Database(sqlitePath, { readonly: true });
    try {
      const integrity = checkDb.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') {
        throw new Error(`فشل فحص سلامة قاعدة البيانات: ${String(integrity)}`);
      }
      const foreignKeyErrors = checkDb.pragma('foreign_key_check') as any[];
      if (foreignKeyErrors.length) {
        throw new Error(`النسخة تحتوي على ${foreignKeyErrors.length} مخالفة في روابط الجداول (Foreign Keys).`);
      }
      const requiredTables = ['settings', 'pharmacists', 'products', 'product_batches', 'sales', 'sale_items', 'customers', 'audit_log'];
      const found = new Set((checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
      const missing = requiredTables.filter((name) => !found.has(name));
      if (missing.length) throw new Error(`الملف ليس قاعدة صيدلية صالحة؛ الجداول الأساسية مفقودة: ${missing.join(', ')}`);
      if (requireAdmin) {
        const hasAdmin = Boolean(checkDb.prepare("SELECT 1 FROM settings WHERE key IN ('adminPasswordHash','adminPassHash') AND value <> '' LIMIT 1").get());
        if (!hasAdmin) throw new Error('النسخة لا تحتوي على إعداد كلمة مرور المدير، ولن نستبدل قاعدة الصيدلية الحالية بها.');
      }
    } finally {
      checkDb.close();
    }
  }

  public createSnapshot(prefix: BackupTrigger = 'MANUAL', encrypt = true): BackupFileInfo {
    this.db.checkpointWal();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `alkurdi-${prefix}-${stamp}.sqlite`;
    const filePath = path.join(this.backupDir, fileName);
    const tempRawPath = path.join(os.tmpdir(), `alkurdi-raw-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);

    try {
      this.db.vacuumInto(tempRawPath);
      this.verifySqliteFile(tempRawPath);
      if (encrypt) {
        const plain = fs.readFileSync(tempRawPath);
        const encrypted = encryptBufferAesGcm(plain, this.backupKey);
        fs.writeFileSync(filePath, encrypted, { mode: 0o600 });
      } else {
        fs.copyFileSync(tempRawPath, filePath);
      }
    } catch (error) {
      this.reportFailure(`فشل إنشاء نسخة ${prefix}: ${error instanceof Error ? error.stack || error.message : String(error)}`);
      throw error;
    } finally {
      try {
        if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);
      } catch {}
    }

    const stat = fs.statSync(filePath);
    this.pruneOldBackups();
    return {
      fileName,
      filePath,
      fullPath: filePath,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
      encrypted: encrypt,
    };
  }

  public exportBackupToPath(targetPath: string, encrypt = true, passphrase?: string): BackupFileInfo {
    if (!passphrase || String(passphrase).trim().length < 4) {
      throw new Error('أدخل كلمة مرور لا تقل عن 4 خانات لتصدير نسخة قابلة للاستعادة على جهاز آخر.');
    }
    if (passphrase && String(passphrase).trim()) {
      this.db.checkpointWal();
      const tempRawPath = path.join(os.tmpdir(), `alkurdi-exp-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
      try {
        this.db.vacuumInto(tempRawPath);
        this.verifySqliteFile(tempRawPath);
        const plain = fs.readFileSync(tempRawPath);
        const encrypted = encryptBackupWithPassphrase(plain, passphrase);
        fs.writeFileSync(targetPath, encrypted, { mode: 0o600 });
      } finally {
        try {
          if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);
        } catch {}
      }
      const stat = fs.statSync(targetPath);
      return {
        fileName: path.basename(targetPath),
        filePath: targetPath,
        fullPath: targetPath,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        encrypted: true,
      };
    }

    throw new Error('تعذر تصدير النسخة الخارجية؛ لم يتم إنشاء نسخة غير قابلة للنقل.');
  }

  private pruneOldBackups(maxKeepAuto = 30): void {
    // Never prune manual, pre-restore, pre-upgrade or pre-migration snapshots.
    const automatic = this.listBackups().filter((item) => /^alkurdi-AUTO-/i.test(item.fileName));
    for (const old of automatic.slice(maxKeepAuto)) {
      try { fs.unlinkSync(old.filePath); } catch {}
    }
  }

  public listBackups(): BackupFileInfo[] {
    if (!fs.existsSync(this.backupDir)) return [];
    return fs
      .readdirSync(this.backupDir)
      .filter((f) => f.endsWith('.sqlite') || f.endsWith('.db') || f.endsWith('.enc'))
      .map((fileName) => {
        const filePath = path.join(this.backupDir, fileName);
        const stat = fs.statSync(filePath);
        let encrypted = false;
        try {
          const fd = fs.openSync(filePath, 'r');
          const hdr = Buffer.alloc(6);
          fs.readSync(fd, hdr, 0, 6, 0);
          fs.closeSync(fd);
          const magic = hdr.toString('utf8');
          encrypted = magic === 'AKBKV1' || magic === 'AKBKP1';
        } catch {}
        return {
          fileName,
          filePath,
          fullPath: filePath,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
          encrypted,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public restoreFromFile(sourceFilePath: string, passphrase?: string): void {
    if (!sourceFilePath || !fs.existsSync(sourceFilePath)) {
      throw new Error('ملف النسخة الاحتياطية المحدد غير موجود.');
    }
    const rawBytes = fs.readFileSync(sourceFilePath);
    const sqliteBytes = decryptBufferAesGcm(rawBytes, this.backupKey, passphrase);
    const tempDecrypted = path.join(os.tmpdir(), `alkurdi-restore-${Date.now()}.sqlite`);

    try {
      fs.writeFileSync(tempDecrypted, sqliteBytes, { mode: 0o600 });
      this.verifySqliteFile(tempDecrypted, this.db.isAdminInitialized());

      const preRestore = this.createSnapshot('PRE_RESTORE', true);
      this.db.closeForRestore();
      const dbPath = this.db.getDbPath();
      try {
        for (const ext of ['', '-wal', '-shm']) {
          if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
        }
        fs.copyFileSync(tempDecrypted, dbPath);
        this.db.reopen();
      } catch (err) {
        // Automatic rollback to preRestore if anything fails during restore
        for (const ext of ['', '-wal', '-shm']) {
          if (fs.existsSync(dbPath + ext)) fs.unlinkSync(dbPath + ext);
        }
        const rollbackBytes = decryptBufferAesGcm(fs.readFileSync(preRestore.filePath), this.backupKey);
        fs.writeFileSync(dbPath, rollbackBytes, { mode: 0o600 });
        this.db.reopen();
        throw err;
      }
      this.db.logAudit('BACKUP_RESTORED', `تم استعادة قاعدة البيانات بنجاح من الملف: ${path.basename(sourceFilePath)}`);
    } finally {
      try {
        if (fs.existsSync(tempDecrypted)) fs.unlinkSync(tempDecrypted);
      } catch {}
    }
  }
}
