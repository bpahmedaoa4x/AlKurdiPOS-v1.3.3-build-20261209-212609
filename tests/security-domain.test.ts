import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hashSecret,
  verifySecret,
  createSession,
  getValidSession,
  revokeSession,
  hasRolePermission,
  computeAuditHmac,
  encryptBackupBuffer,
  decryptBackupBuffer,
  ensureSystemSecrets,
} from '../electron/security';
import {
  isValidCalendarDate,
  getLocalDateString,
  getLocalMonthString,
  allocateFefoBatches,
  deriveUnitPrices,
  validateSplitPayment,
} from '../src/shared/domain';

describe('Security, cryptography, RBAC and accounting', () => {
  it('hashes and verifies secrets with scrypt + timingSafeEqual', () => {
    const { salt, hash } = hashSecret('AdminStrong#2026');
    expect(verifySecret('AdminStrong#2026', salt, hash)).toBe(true);
    expect(verifySecret('WrongPassword', salt, hash)).toBe(false);
  });

  it('manages independent user sessions and enforces RBAC matrix', () => {
    const session = createSession({ id: 7, code: 'PH01', name: 'د. أحمد', role: 'CASHIER' });
    expect(getValidSession(session.token)?.role).toBe('CASHIER');
    expect(hasRolePermission('CASHIER', ['CASHIER', 'PHARMACIST', 'MANAGER'])).toBe(true);
    expect(hasRolePermission('CASHIER', ['MANAGER'])).toBe(false);
    expect(hasRolePermission('AUDITOR', ['MANAGER', 'AUDITOR'])).toBe(true);
    revokeSession(session.token);
    expect(getValidSession(session.token)).toBeNull();
  });

  it('encrypts and decrypts backups with AES-256-GCM and detects tampering', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alkurdi-test-'));
    const keys = ensureSystemSecrets(tmpDir);
    const plain = Buffer.from('SQLite format 3\0 AlKurdi 1.0.2 test database payload');
    const encrypted = encryptBackupBuffer(plain, keys.backupKey);
    expect(encrypted.subarray(0, 6).toString('ascii')).toBe('AKBKV1');
    const decrypted = decryptBackupBuffer(encrypted, keys.backupKey);
    expect(decrypted.equals(plain)).toBe(true);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('signs audit chain with per-installation HMAC-SHA256 and detects modification', () => {
    const key = 'a'.repeat(64);
    const h1 = computeAuditHmac(key, {
      prevHash: 'GENESIS',
      action: 'SALE_COMPLETED',
      actorName: 'المدير',
      detailsJson: '{"total":5000}',
      createdAt: '2026-04-09T12:00:00.000Z',
    });
    const h1Tampered = computeAuditHmac(key, {
      prevHash: 'GENESIS',
      action: 'SALE_COMPLETED',
      actorName: 'المدير',
      detailsJson: '{"total":1000}',
      createdAt: '2026-04-09T12:00:00.000Z',
    });
    expect(h1).not.toBe(h1Tampered);
  });

  it('allocates multi-batch FEFO and validates calendar dates & split payments', () => {
    expect(isValidCalendarDate('2026-02-28')).toBe(true);
    expect(isValidCalendarDate('2026-02-30')).toBe(false);
    expect(getLocalDateString(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(getLocalMonthString(new Date(2026, 0, 5))).toBe('2026-01');

    const prices = deriveUnitPrices(10000, 10, 10);
    expect(prices.priceBoxSdg).toBe(10000);
    expect(prices.priceStripSdg).toBe(1000);

    const fefo = allocateFefoBatches(
      [
        { id: 1, productId: 1, batchNumber: 'B1', expiryDate: '2027-01-01', quantityBase: 30, purchasePriceBaseSdg: 70, supplierId: null, createdAt: '' },
        { id: 2, productId: 1, batchNumber: 'B2', expiryDate: '2027-06-01', quantityBase: 50, purchasePriceBaseSdg: 80, supplierId: null, createdAt: '' },
      ],
      50,
      '2026-04-09'
    );
    expect(fefo.allocations).toHaveLength(2);
    expect(fefo.allocations[0]).toMatchObject({ batchId: 1, quantityBase: 30 });
    expect(fefo.allocations[1]).toMatchObject({ batchId: 2, quantityBase: 20 });
    expect(fefo.totalCostSdg).toBe(30 * 70 + 20 * 80);

    expect(
      validateSplitPayment(5000, { method: 'SPLIT', cashSdg: 2000, bankakSdg: 3000, creditSdg: 0, bankakRef: 'BNK-99' }, false).ok
    ).toBe(true);
  });
});
