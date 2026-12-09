import { ipcMain, dialog, BrowserWindow } from 'electron';
import type { PharmacyDatabase } from './db';
import type { BackupManager } from './backup';
import type { LanManager } from './lan';
import { parseExcelPreview, exportProductsToExcel } from './excel';
import { ALLOWED_CHANNELS } from './channels';
import { getValidSession, revokeSession, revokeSessionsForRole, type UserRole } from './security';

const FORWARDABLE_METHODS = new Set<string>([
  'auth:isAdminInitialized',
  'auth:loginPharmacist',
  'auth:logout',
  'settings:get',
  'products:list',
  'products:listForSale',
  'customers:list',
  'customers:save',
  'customers:ledger',
  'sales:checkout',
  'sales:recent',
  'debts:pay',
  'held:list',
  'held:save',
  'held:delete',
  'returns:list',
  'returns:process',
]);

function canViewCosts(role?: UserRole): boolean {
  return role === 'MANAGER' || role === 'AUDITOR';
}

function redactProductCosts(products: any[]): any[] {
  return products.map((product) => ({
    ...product,
    latestPurchasePriceBaseSdg: undefined,
    batches: Array.isArray(product.batches) ? product.batches.map((batch: any) => {
      const { purchasePriceBaseSdg, supplierName, ...safeBatch } = batch;
      return safeBatch;
    }) : [],
  }));
}

function redactSaleCosts(sales: any[]): any[] {
  return sales.map((sale) => {
    const { totalCostSdg, expectedProfitSdg, actualProfitSdg, originalTotalCostSdg,
      originalExpectedProfitSdg, originalActualProfitSdg, ...safeSale } = sale;
    if (Array.isArray(sale.items)) {
      safeSale.items = sale.items.map((item: any) => {
        const { costTotalSdg, batchAllocationsJson, batchAllocations, ...safeItem } = item;
        return safeItem;
      });
    }
    return safeSale;
  });
}

// Role-Based Access Control (RBAC) Matrix
export const CHANNEL_ROLES: Record<string, UserRole[] | 'PUBLIC'> = {
  'auth:isAdminInitialized': 'PUBLIC',
  'auth:setupInitialAdmin': 'PUBLIC',
  'auth:verifyAdmin': 'PUBLIC',
  'auth:loginAdmin': 'PUBLIC',
  'auth:resetByRecovery': 'PUBLIC',
  'auth:loginPharmacist': 'PUBLIC',
  'auth:logout': 'PUBLIC',
  'settings:get': 'PUBLIC',
  'lan:status': 'PUBLIC',
  'lan:discover': 'PUBLIC',
  'products:list': 'PUBLIC',
  'products:listForSale': 'PUBLIC',
  'print:currentWindow': 'PUBLIC',

  // Cashier / Pharmacist / Manager operations
  'customers:list': ['MANAGER', 'PHARMACIST', 'CASHIER', 'AUDITOR'],
  'customers:save': ['MANAGER', 'PHARMACIST', 'CASHIER'],
  'customers:ledger': ['MANAGER', 'PHARMACIST', 'CASHIER', 'AUDITOR'],
  'sales:checkout': ['MANAGER', 'PHARMACIST', 'CASHIER'],
  'sales:recent': ['MANAGER', 'PHARMACIST', 'CASHIER', 'AUDITOR'],
  'sales:getById': ['MANAGER', 'AUDITOR'],
  'debts:pay': ['MANAGER', 'PHARMACIST', 'CASHIER'],
  'held:list': ['MANAGER', 'PHARMACIST', 'CASHIER'],
  'held:save': ['MANAGER', 'PHARMACIST', 'CASHIER'],
  'held:delete': ['MANAGER', 'PHARMACIST', 'CASHIER'],

  // Manager & Auditor read channels
  'analytics:get': ['MANAGER', 'AUDITOR'],
  'audit:list': ['MANAGER', 'AUDITOR'],
  'audit:verify': ['MANAGER', 'AUDITOR'],
  'archives:list': ['MANAGER', 'AUDITOR'],

  // Manager / Pharmacist administrative & inventory channels
  'auth:changePassword': ['MANAGER'],
  'pharmacists:list': ['MANAGER', 'AUDITOR'],
  'pharmacists:save': ['MANAGER'],
  'pharmacists:delete': ['MANAGER'],
  'settings:update': ['MANAGER'],
  'lan:apply': ['MANAGER'],
  'products:save': ['MANAGER'],
  'products:listHidden': ['MANAGER'],
  'products:update': ['MANAGER'],
  'products:softDelete': ['MANAGER'],
  'products:setHidden': ['MANAGER'],
  'products:addBatch': ['MANAGER', 'PHARMACIST'],
  'excel:pickAndPreview': ['MANAGER', 'PHARMACIST'],
  'excel:commitImport': ['MANAGER'],
  'excel:exportProducts': ['MANAGER', 'PHARMACIST', 'AUDITOR'],
  'returns:list': ['MANAGER', 'PHARMACIST', 'AUDITOR'],
  'returns:process': ['MANAGER', 'PHARMACIST'],
  'stocktake:apply': ['MANAGER', 'PHARMACIST'],
  'archives:create': ['MANAGER'],
  'backup:list': ['MANAGER', 'AUDITOR'],
  'backup:create': ['MANAGER'],
  'backup:restore': ['MANAGER'],
  'backup:pickAndRestore': ['MANAGER'],
  'backup:exportExternal': ['MANAGER'],
};

let localAdminUnlockedSessionToken: string | null = null;

export function executeChannelCommand(
  db: PharmacyDatabase,
  backup: BackupManager,
  lan: LanManager,
  channel: string,
  args: any[],
  sessionToken?: string,
  allowImplicitLocalSession = true
): Promise<any> | any {
  if (!ALLOWED_CHANNELS.has(channel)) {
    throw new Error(`قناة اتصال غير معروفة أو غير مصرح بها: ${channel}`);
  }

  const allowedRoles = CHANNEL_ROLES[channel] || ['MANAGER'];
  const effectiveToken = sessionToken || (allowImplicitLocalSession ? localAdminUnlockedSessionToken : null);
  const activeSession = getValidSession(effectiveToken);

  if (allowedRoles !== 'PUBLIC') {
    // Allow configuring LAN on a fresh uninitialized cashier client machine,
    // or when adminPassword is supplied directly inside lan:apply payload.
    const lanBootstrappingAllowed =
      channel === 'lan:apply' &&
      (!db.isAdminInitialized() ||
        (args[0] && typeof args[0].adminPassword === 'string' && db.verifyAdminPassword(args[0].adminPassword)));

    if (!lanBootstrappingAllowed) {
      if (!activeSession) {
        throw new Error('انتهت الجلسة أو لم يتم تسجيل الدخول؛ يرجى تسجيل الدخول من جديد.');
      }
      if (!allowedRoles.includes(activeSession.role)) {
        throw new Error(`صلاحيات الحساب (${activeSession.role}) لا تسمح بتنفيذ العملية: ${channel}`);
      }
    }
  }

  switch (channel) {
    case 'auth:isAdminInitialized':
      return db.isAdminInitialized();
    case 'auth:setupInitialAdmin': {
      const res = db.setupInitialAdmin(args[0]);
      localAdminUnlockedSessionToken = res.sessionToken;
      return res;
    }
    case 'auth:verifyAdmin': {
      const res = db.loginAdminSession(args[0]);
      if (res.verified && res.sessionToken) {
        localAdminUnlockedSessionToken = res.sessionToken;
      }
      return res.verified;
    }
    case 'auth:loginAdmin': {
      const res = db.loginAdminSession(args[0]);
      if (res.verified && res.sessionToken) {
        localAdminUnlockedSessionToken = res.sessionToken;
      }
      return res;
    }
    case 'auth:resetByRecovery': {
      const res = db.resetAdminByRecoveryKey(args[0], args[1]);
      if (res.sessionToken) {
        localAdminUnlockedSessionToken = res.sessionToken;
      }
      return res;
    }
    case 'auth:changePassword': {
      db.changeAdminPassword(args[0], args[1]);
      // Keep the manager who changed the password signed in, but revoke every other manager session.
      revokeSessionsForRole('MANAGER', sessionToken);
      return true;
    }
    case 'auth:loginPharmacist':
      return db.loginPharmacist(args[0], args[1]);
    case 'auth:logout':
      revokeSession(sessionToken);
      if (!sessionToken || sessionToken === localAdminUnlockedSessionToken) {
        revokeSession(localAdminUnlockedSessionToken);
        localAdminUnlockedSessionToken = null;
      }
      return true;
    case 'pharmacists:list':
      return db.listPharmacists();
    case 'pharmacists:save':
      return db.savePharmacist(args[0]);
    case 'pharmacists:delete':
      return db.deletePharmacist(args[0]);
    case 'settings:get':
      return db.getSettings();
    case 'settings:update': {
      const updated = db.updateSettings(args[0]);
      return lan.applyConfig(db.getLanConfig()).then(() => updated);
    }
    case 'lan:status': {
      const status = lan.getStatus();
      if (activeSession?.role === 'MANAGER') return status;
      return {
        ...status,
        pairingKey: '',
        config: { ...status.config, pairingKey: '' },
      };
    }
    case 'lan:discover':
      return lan.getStatus().discoveredServers;
    case 'lan:apply': {
      const cfg = args[0];
      const serverIp = cfg.serverIp || cfg.serverHost || '192.168.43.1';
      const pairingKey = String(cfg.pairingKey || '').trim();
      db.updateSettings({
        lanMode: cfg.mode,
        lanDeviceName: cfg.deviceName,
        lanPort: cfg.port,
        lanServerIp: serverIp,
        ...(pairingKey ? { lanPairingKey: pairingKey } : {}),
      });
      // Read back AFTER updateSettings so a persisted custom key wins over any
      // empty cfg.pairingKey (which would otherwise trigger a silent rotation).
      const persisted = db.getLanConfig();
      return lan.applyConfig({
        ...persisted,
        ...cfg,
        serverIp,
        serverHost: serverIp,
        pairingKey: pairingKey || persisted.pairingKey,
      });
    }
    case 'products:list': {
      const products = db.listProducts(args[0] || '');
      return canViewCosts(activeSession?.role) ? products : redactProductCosts(products);
    }
    case 'products:listForSale': {
      const products = db.listProducts(args[0] || '', true);
      return canViewCosts(activeSession?.role) ? products : redactProductCosts(products);
    }
    case 'products:listHidden':
      return db.listHiddenProducts();
    case 'products:save':
      if (args[0]?.id) throw new Error('تعديل الأصناف متاح للمدير فقط');
      return db.saveProduct(args[0]);
    case 'products:update':
      if (!args[0]?.id) throw new Error('معرّف الصنف مطلوب للتعديل');
      return db.saveProduct(args[0]);
    case 'products:softDelete':
      return db.softDeleteProduct(Number(args[0]));
    case 'products:setHidden':
      return db.setProductHidden(Number(args[0]?.id), Boolean(args[0]?.hidden));
    case 'products:addBatch': {
      const payload = { ...(args[0] || {}), actorName: activeSession?.name || 'المدير' };
      const products = db.addBatch(payload);
      return canViewCosts(activeSession?.role) ? products : redactProductCosts(products);
    }
    case 'excel:pickAndPreview':
      return dialog
        .showOpenDialog({
          title: 'اختر ملف إكسيل للأصناف (.xlsx)',
          filters: [{ name: 'Excel', extensions: ['xlsx', 'xls'] }],
          properties: ['openFile'],
        })
        .then((res) => {
          if (res.canceled || !res.filePaths[0]) return null;
          return parseExcelPreview(res.filePaths[0]);
        });
    case 'excel:commitImport':
      return db.commitExcelImport(args[0], activeSession?.name || 'المدير');
    case 'excel:exportProducts':
      return dialog
        .showSaveDialog({
          title: 'تصدير الأصناف والمخزون إلى إكسيل',
          defaultPath: `أصناف-صيدلية-الكردي-${new Date().toISOString().slice(0, 10)}.xlsx`,
          filters: [{ name: 'Excel', extensions: ['xlsx'] }],
        })
        .then((res) => {
          if (res.canceled || !res.filePath) return false;
          const products = db.listProducts();
          exportProductsToExcel(canViewCosts(activeSession?.role) ? products : redactProductCosts(products), res.filePath, canViewCosts(activeSession?.role));
          return true;
        });
    case 'customers:list':
      return db.listCustomers(args[0] || '');
    case 'customers:save':
      return db.saveCustomer(args[0]);
    case 'customers:ledger': {
      const ledger = db.getCustomerLedgerDetail(args[0]);
      return canViewCosts(activeSession?.role) ? ledger : { ...ledger, unpaidInvoices: redactSaleCosts(ledger.unpaidInvoices as any[]) };
    }
    case 'sales:checkout': {
      const payload = { ...(args[0] || {}) };
      if (activeSession && activeSession.role !== 'MANAGER') {
        payload.pharmacistId = activeSession.userId;
        payload.cashierName = activeSession.name;
      }
      const sale = db.checkoutSale(payload);
      return canViewCosts(activeSession?.role) ? sale : redactSaleCosts([sale])[0];
    }
    case 'sales:recent': {
      const sales = db.listRecentSales(args[0] || 100);
      return canViewCosts(activeSession?.role) ? sales : redactSaleCosts(sales as any[]);
    }
    case 'sales:getById':
      return db.getSaleById(Number(args[0]));
    case 'debts:pay': {
      const payload = { ...(args[0] || {}) };
      if (activeSession && activeSession.role !== 'MANAGER') {
        payload.pharmacistId = activeSession.userId;
        payload.cashierName = activeSession.name;
      }
      return db.payCustomerDebt(payload);
    }
    case 'held:list':
      return db.listHeldCarts(activeSession?.role === 'MANAGER' ? undefined : activeSession?.userId);
    case 'held:save': {
      const payload = { ...(args[0] || {}) };
      if (activeSession && activeSession.role !== 'MANAGER') {
        payload.pharmacistId = activeSession.userId;
        payload.cashierName = activeSession.name;
      }
      return db.saveHeldCart(payload, activeSession?.role === 'MANAGER' ? undefined : activeSession?.userId);
    }
    case 'held:delete':
      return db.deleteHeldCart(Number(args[0]), activeSession?.role === 'MANAGER' ? undefined : activeSession?.userId);
    case 'returns:list': {
      const rows = db.listReturns() as any[];
      return canViewCosts(activeSession?.role) ? rows : rows.map((row) => {
        const { costReturnedSdg, actualProfitReturnedSdg, ...safe } = row;
        return safe;
      });
    }
    case 'returns:process': {
      const payload = { ...(args[0] || {}) };
      if (activeSession) payload.cashierName = activeSession.name;
      const rows = db.processReturn(payload) as any[];
      return canViewCosts(activeSession?.role) ? rows : rows.map((row) => {
        const { costReturnedSdg, actualProfitReturnedSdg, ...safe } = row;
        return safe;
      });
    }
    case 'stocktake:apply': {
      const results = db.applyStocktake(args[0], activeSession?.name || 'المدير');
      return canViewCosts(activeSession?.role) ? results : results.map(({ valueVarianceSdg, financialImpactSdg, ...safe }) => safe);
    }
    case 'archives:list':
      return db.listArchives();
    case 'archives:create':
      return db.archiveMonth(args[0]);
    case 'audit:list':
      return db.listAuditLogs(args[0] || 250);
    case 'audit:verify':
      return db.verifyAuditChain();
    case 'analytics:get':
      return db.getAnalytics(args[0]);
    case 'backup:list':
      return backup.listBackups();
    case 'backup:create':
      return backup.createSnapshot('MANUAL');
    case 'backup:restore':
      backup.restoreFromFile(args[0], args[1]);
      return true;
    case 'backup:pickAndRestore': {
      const passphrase = typeof args[0] === 'string' ? args[0] : undefined;
      return dialog
        .showOpenDialog({
          title: 'اختر ملف نسخة احتياطية للاستعادة',
          filters: [{ name: 'SQLite Backup', extensions: ['sqlite', 'db', 'enc'] }],
          properties: ['openFile'],
        })
        .then((res) => {
          if (res.canceled || !res.filePaths[0]) return false;
          backup.restoreFromFile(res.filePaths[0], passphrase);
          return true;
        });
    }
    case 'backup:exportExternal': {
      const passphrase = typeof args[0] === 'string' ? args[0] : undefined;
      return dialog
        .showSaveDialog({
          title: 'تصدير نسخة احتياطية إلى فلاشة USB أو مجلد خارجي',
          defaultPath: `نسخة-احتياطية-صيدلية-الكردي-${new Date().toISOString().slice(0, 10)}.enc`,
          filters: [
            { name: 'Encrypted Backup', extensions: ['enc', 'sqlite'] },
          ],
        })
        .then((res) => {
          if (res.canceled || !res.filePath) return null;
          // P1-04 + v1.1.3 Disaster Recovery: encrypt with portable passphrase when supplied, else installation key.
          return backup.exportBackupToPath(res.filePath, true, passphrase);
        });
    }
    case 'print:currentWindow': {
      const win = BrowserWindow.getFocusedWindow();
      if (win) win.webContents.print({ silent: false, printBackground: true });
      return true;
    }
    default:
      throw new Error(`قناة اتصال غير معروفة: ${channel}`);
  }
}

export function registerIpcHandlers(
  db: PharmacyDatabase,
  backup: BackupManager,
  lan: LanManager
): void {
  ipcMain.handle('api:invoke', async (_event, channel: string, sessionTokenOrFirstArg?: any, ...restArgs: any[]) => {
    let sessionToken = '';
    let args: any[] = [];
    if (typeof sessionTokenOrFirstArg === 'string' && (sessionTokenOrFirstArg.length === 64 || sessionTokenOrFirstArg === '')) {
      sessionToken = sessionTokenOrFirstArg;
      args = restArgs;
    } else if (sessionTokenOrFirstArg !== undefined) {
      args = [sessionTokenOrFirstArg, ...restArgs];
    }

    const cfg = lan.getConfig();
    if (cfg.mode === 'CLIENT' && FORWARDABLE_METHODS.has(channel)) {
      const s = getValidSession(sessionToken);
      return lan.callServerRpc(channel, args, {
        pharmacistName: s?.name,
        pharmacistCode: s?.code,
        sessionToken,
      });
    }
    return executeChannelCommand(db, backup, lan, channel, args, sessionToken);
  });
}
