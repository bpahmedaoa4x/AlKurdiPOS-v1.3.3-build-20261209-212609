import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ensureSystemSecrets } from '../electron/security';

const root = path.resolve(__dirname, '..');
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

describe('Source and security regressions', () => {
  it('imports useRef in the cashier and protects checkout against rapid duplicate submission', () => {
    const sales = read('src/renderer/components/SalesScreen.tsx');
    const db = read('electron/db.ts');
    expect(sales.split('\n', 1)[0]).toMatch(/useRef/);
    expect(sales).toMatch(/checkoutInFlightRef/);
    expect(sales).toMatch(/checkoutKeyRef\.current/);
    expect(db).toMatch(/idempotencyKey TEXT UNIQUE/);
  });

  it('validates payment before taking the checkout lock so an invalid attempt cannot freeze it', () => {
    const sales = read('src/renderer/components/SalesScreen.tsx');
    const handler = sales.slice(sales.indexOf('const handleConfirmCheckout'), sales.indexOf('const handleHoldCart'));
    expect(handler.indexOf('validateSplitPayment')).toBeGreaterThan(-1);
    expect(handler.indexOf('validateSplitPayment')).toBeLessThan(handler.indexOf('checkoutInFlightRef.current = true'));
    expect(handler).toMatch(/finally\s*\{[\s\S]*checkoutInFlightRef\.current = false/);
  });

  it('does not allow LAN peers to inherit an unlocked local manager session', () => {
    const main = read('electron/main.ts');
    expect(main).toMatch(/peerMeta\.sessionToken, false/);
  });

  it('keeps Excel catalog-price commits manager-only while allowing pharmacist invoice overrides', () => {
    const ipc = read('electron/ipc.ts');
    const roleLine = ipc.match(/'excel:commitImport': \[(.*?)\]/)?.[1] || '';
    expect(roleLine).toContain('MANAGER');
    expect(roleLine).not.toContain('PHARMACIST');
    const db = read('electron/db.ts');
    expect(db).toMatch(/manualInvoiceTotal/);
    expect(db).toMatch(/catalog prices remain untouched/);
  });

  it('does not expose removed purchase or expense channels and contains no native modal calls', () => {
    const channels = read('electron/channels.ts');
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(channels).not.toMatch(/suppliers:list|purchases:list|expenses:list|shifts:open/);
    expect(manager).not.toMatch(/window\.(alert|confirm|prompt)\s*\(/);
  });

  it('refuses to silently replace a damaged keystore with new encryption keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-124-keystore-'));
    try {
      const keystore = path.join(dir, '.alkurdi-keystore.json');
      fs.writeFileSync(keystore, '{ damaged json');
      expect(() => ensureSystemSecrets(dir)).toThrow(/ملف مفاتيح الحماية تالف/);
      expect(fs.readFileSync(keystore, 'utf8')).toBe('{ damaged json');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps external backup encryption password-required and protects manual backups from pruning', () => {
    const backup = read('electron/backup.ts');
    expect(backup).toMatch(/if \(!passphrase \|\| String\(passphrase\)\.trim\(\)\.length < 4\)/);
    expect(backup).toMatch(/pruneOldBackups\(maxKeepAuto = 30\)/);
    expect(backup).toMatch(/filter\(\(item\) => \/\^alkurdi-AUTO-\//);
    expect(backup).toMatch(/Never prune manual/);
  });

  it('requires an in-app confirmation before replacing the current database with a backup', () => {
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(manager).toMatch(/pendingRestore/);
    expect(manager).toMatch(/role="dialog" aria-modal="true"/);
    expect(manager).toMatch(/تأكيد استعادة النسخة الاحتياطية/);
  });


  it('uses the current 30-minute Documents backup policy and reports failures', () => {
    const main = read('electron/main.ts');
    const backup = read('electron/backup.ts');
    expect(main).toMatch(/AlKurdi Pharmacy Backups/);
    expect(main).toMatch(/startAutoBackupSchedule\(30\)/);
    expect(backup).toMatch(/backup-errors\.log/);
    expect(backup).toMatch(/فشل النسخ التلقائي الدوري/);
  });

  it('calculates a bounded product share before allocating invoice credit', () => {
    const db = read('electron/db.ts');
    expect(db).toMatch(/const share = invoiceNet > 0[\s\S]*Math\.min\(1, Math\.max\(0, net \/ invoiceNet\)\)/);
    expect(db).not.toMatch(/\* share;\s*\n\s*}/);
  });

  it('passes the authenticated employee name to inventory and return audit operations', () => {
    const ipc = read('electron/ipc.ts');
    expect(ipc).toMatch(/actorName: activeSession\?\.name \|\| 'المدير'/);
    expect(ipc).toMatch(/db\.applyStocktake\(args\[0\], activeSession\?\.name \|\| 'المدير'\)/);
    expect(ipc).toMatch(/if \(activeSession\) payload\.cashierName = activeSession\.name/);
  });

});
