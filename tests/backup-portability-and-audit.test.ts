import { describe, it, expect, vi } from 'vitest';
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
import { BackupManager } from '../electron/backup';
import { LanManager } from '../electron/lan';
import { executeChannelCommand } from '../electron/ipc';
import { clearRateLimitsForTests } from '../electron/security';

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Portable backup and audit regressions', () => {
  it('1) Portable passphrase-encrypted backup (AKBKP1) restores cleanly on a brand-new machine with different keystore', () => {
    const machineA = makeTmp('alkurdi-113-machA-');
    const machineB = makeTmp('alkurdi-113-machB-');
    const usbFile = path.join(os.tmpdir(), `alkurdi-usb-${Date.now()}.enc`);

    const dbA = new PharmacyDatabase(machineA);
    const backupA = new BackupManager(dbA, machineA);
    dbA.setupInitialAdmin('Sudan#2026');
    dbA.saveProduct({
      nameAr: 'سيفوتاكسيم 1 جرام',
      genericName: 'Cefotaxime',
      category: 'مضادات',
      barcode: '628999113',
      baseUnitNameAr: 'فيال',
      stripsPerBox: 1,
      allowStripSale: false,
      priceBoxSdg: 4500,
      reorderLevelBase: 5,
      initialBatchNumber: 'B-113',
      initialExpiryDate: '2028-01-01',
      initialQuantityBase: 12,
      initialPurchasePriceBaseSdg: 3000,
    });

    const expInfo = backupA.exportBackupToPath(usbFile, true, 'Sudan#2026');
    expect(expInfo.encrypted).toBe(true);
    expect(fs.readFileSync(usbFile).subarray(0, 6).toString('ascii')).toBe('AKBKP1');
    dbA.closeForRestore();

    // Machine B has a completely fresh random .alkurdi-keystore.json
    const dbB = new PharmacyDatabase(machineB);
    const backupB = new BackupManager(dbB, machineB);

    // Wrong passphrase must fail cleanly in Arabic
    expect(() => backupB.restoreFromFile(usbFile, 'WrongPass')).toThrow(/كلمة مرور فك تشفير/);
    // Omitted passphrase must ask for passphrase
    expect(() => backupB.restoreFromFile(usbFile)).toThrow(/مشفرة بكلمة مرور قابلة للنقل/);

    // Correct passphrase restores full DB onto Machine B
    backupB.restoreFromFile(usbFile, 'Sudan#2026');
    const restoredProds = dbB.listProducts('سيفوتاكسيم');
    expect(restoredProds).toHaveLength(1);
    expect(restoredProds[0].availableBase).toBe(12);
    expect(dbB.verifyAdminPassword('Sudan#2026')).toBe(true);

    dbB.closeForRestore();
    fs.rmSync(machineA, { recursive: true, force: true });
    fs.rmSync(machineB, { recursive: true, force: true });
    if (fs.existsSync(usbFile)) fs.unlinkSync(usbFile);
  });

  it('3) LAN bootstrapping works on uninitialized client and requires adminPassword once initialized on home screen', async () => {
    clearRateLimitsForTests();
    const dir = makeTmp('alkurdi-113-lan-');
    const db = new PharmacyDatabase(dir);
    const backup = new BackupManager(db, dir);
    const lan = new LanManager(db.getLanConfig(), async () => null);

    // Before admin setup: fresh cashier machine can switch to STANDALONE/CLIENT without session
    const st1 = await executeChannelCommand(
      db,
      backup,
      lan,
      'lan:apply',
      [{ mode: 'STANDALONE', deviceName: 'Cashier-2', port: 4545, serverIp: '192.168.43.1', pairingKey: 'KEY-113' }],
      undefined
    );
    expect(st1.deviceName).toBe('Cashier-2');

    // Initialize admin, then logout local token
    const init = executeChannelCommand(db, backup, lan, 'auth:setupInitialAdmin', ['Admin#113'], undefined);
    executeChannelCommand(db, backup, lan, 'auth:logout', [], init.sessionToken);

    // Without session or adminPassword -> rejected
    expect(() =>
      executeChannelCommand(
        db,
        backup,
        lan,
        'lan:apply',
        [{ mode: 'STANDALONE', deviceName: 'Cashier-3', port: 4545, serverIp: '192.168.43.1' }],
        undefined
      )
    ).toThrow(/انتهت الجلسة/);

    // With valid inline adminPassword from Home LanModal -> succeeds
    const st2 = await executeChannelCommand(
      db,
      backup,
      lan,
      'lan:apply',
      [
        {
          mode: 'STANDALONE',
          deviceName: 'Cashier-Authorized',
          port: 4545,
          serverIp: '192.168.43.1',
          adminPassword: 'Admin#113',
        },
      ],
      undefined
    );
    expect(st2.deviceName).toBe('Cashier-Authorized');

    // auth:loginAdmin returns verified + sessionToken
    const loginRes = executeChannelCommand(db, backup, lan, 'auth:loginAdmin', ['Admin#113'], undefined);
    expect(loginRes.verified).toBe(true);
    expect(typeof loginRes.sessionToken).toBe('string');
    expect(loginRes.sessionToken.length).toBe(64);

    await lan.stop();
    db.closeForRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });


});
