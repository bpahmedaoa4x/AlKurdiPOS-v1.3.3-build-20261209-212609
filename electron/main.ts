import { app, BrowserWindow, ipcMain, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { PharmacyDatabase } from './db';
import { BackupManager } from './backup';
import { LanManager } from './lan';
import { executeChannelCommand, registerIpcHandlers } from './ipc';

let mainWindow: BrowserWindow | null = null;
let db: PharmacyDatabase | null = null;
let backupManager: BackupManager | null = null;
let lanManager: LanManager | null = null;

const hasSingleInstanceLock = app.requestSingleInstanceLock();

function logRendererHealth(message: string): void {
  try {
    const logPath = path.join(app.getPath('userData'), 'renderer-health.log');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    // Diagnostics must never prevent the pharmacy application from starting.
  }
}

function resolveIndexHtml(): string {
  const candidates = [
    path.join(__dirname, '../dist/index.html'),
    path.join(__dirname, '../../dist/index.html'),
    path.join(app.getAppPath(), 'dist/index.html'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

async function createWindow() {
  const userDataDir = app.getPath('userData');
  db = new PharmacyDatabase(userDataDir);
  backupManager = new BackupManager(db, userDataDir, path.join(app.getPath('documents'), 'AlKurdi Pharmacy Backups'));
  backupManager.startAutoBackupSchedule(30);

  lanManager = new LanManager(db.getLanConfig(), async (method, args, peerMeta) => {
    if (!db || !backupManager || !lanManager) throw new Error('قاعدة البيانات غير جاهزة');
    return executeChannelCommand(db, backupManager, lanManager, method, args, peerMeta.sessionToken, false);
  });

  try {
    await lanManager.applyConfig(db.getLanConfig());
  } catch (error) {
    // LAN is optional: a busy TCP/UDP port must not prevent local pharmacy use.
    logRendererHealth(`LAN startup failed; continuing in local mode: ${error instanceof Error ? error.message : String(error)}`);
  }
  registerIpcHandlers(db, backupManager, lanManager);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          // P2-01: no inline <script>s exist in index.html — drop script
          // 'unsafe-inline'. Allow ws:// for the dev-server HMR channel.
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://localhost:* ws://127.0.0.1:*;",
        ],
      },
    });
  });

  const preloadPath = path.resolve(__dirname, 'preload.js');
  if (!fs.existsSync(preloadPath)) {
    const message = `Electron preload script is missing: ${preloadPath}`;
    logRendererHealth(message);
    throw new Error(message);
  }

  mainWindow = new BrowserWindow({
    width: 1366,
    height: 840,
    minWidth: 1100,
    minHeight: 720,
    title: 'صيدلية الكردي – Al-Kurdi Pharmacy v1.3.3',
    backgroundColor: '#3F1016',
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep Chromium's preload sandbox enabled. The former startup crash was
      // caused by the main process importing preload.ts for its allow-list;
      // channels.ts is now the side-effect-free shared module.
      sandbox: true,
      // Keep the renderer's timers alive when Windows temporarily backgrounds
      // the window (Alt+Tab / native file dialogs).
      backgroundThrottling: false,
    },
  });

  const activeWindow = mainWindow;
  mainWindow.webContents.on('preload-error', (_event, failedPreloadPath, error) => {
    logRendererHealth(`Preload failed: path=${failedPreloadPath}; error=${error instanceof Error ? error.stack || error.message : String(error)}.`);
  });
  ipcMain.on('diagnostics:preload-ready', (event) => {
    if (event.sender === activeWindow.webContents) {
      logRendererHealth(`Preload bridge loaded successfully: ${preloadPath}`);
    }
  });
  mainWindow.on('focus', () => {
    if (!activeWindow.isDestroyed() && !activeWindow.webContents.isDestroyed()) {
      activeWindow.webContents.focus();
      activeWindow.webContents.invalidate();
    }
  });
  mainWindow.on('closed', () => {
    if (mainWindow === activeWindow) mainWindow = null;
  });
  mainWindow.webContents.on('unresponsive', () => {
    logRendererHealth('Renderer became unresponsive; window left open for recovery.');
  });
  mainWindow.webContents.on('responsive', () => {
    logRendererHealth('Renderer became responsive again.');
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logRendererHealth(`Renderer process exited: reason=${details.reason}; exitCode=${details.exitCode}.`);
    if (details.reason === 'crashed' || details.reason === 'oom' || details.reason === 'killed') {
      setTimeout(() => {
        if (!activeWindow.isDestroyed() && !activeWindow.webContents.isDestroyed()) {
          logRendererHealth('Reloading renderer after process exit.');
          activeWindow.webContents.reload();
        }
      }, 900);
    }
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logRendererHealth(`Page load failed: code=${errorCode}; description=${errorDescription}; url=${validatedURL}.`);
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL || '';
    if (!url.startsWith('file://') && (!devUrl || !url.startsWith(devUrl))) {
      event.preventDefault();
    }
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    await mainWindow.loadFile(resolveIndexHtml());
  }
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(createWindow).catch((error) => {
    logRendererHealth(`Application startup failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    app.quit();
  });
}

app.on('window-all-closed', async () => {
  if (backupManager && db) {
    try {
      backupManager.createSnapshot('AUTO');
      db.checkpointWal();
    } catch (error) {
      backupManager.reportFailure(`فشل النسخ الاحتياطي عند إغلاق التطبيق: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    } finally {
      backupManager.stop();
    }
  }
  if (lanManager) {
    await lanManager.stop();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
