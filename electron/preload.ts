import { contextBridge, ipcRenderer } from 'electron';
import { ALLOWED_CHANNELS } from './channels';

let activeSessionToken = '';

const unifiedBridge = {
  invoke: async <T = any>(channel: string, ...args: any[]): Promise<T> => {
    if (!ALLOWED_CHANNELS.has(channel)) {
      throw new Error(`قناة اتصال غير مصرح بها: ${channel}`);
    }
    const res = await ipcRenderer.invoke('api:invoke', channel, activeSessionToken, ...args);
    if (
      (channel === 'auth:loginPharmacist' ||
        channel === 'auth:setupInitialAdmin' ||
        channel === 'auth:loginAdmin' ||
        channel === 'auth:resetByRecovery') &&
      res &&
      typeof res === 'object' &&
      res.sessionToken
    ) {
      activeSessionToken = res.sessionToken;
    }
    if (channel === 'auth:logout') {
      activeSessionToken = '';
    }
    return res as T;
  },
  getSessionToken: () => activeSessionToken,
  setSessionToken: (token: string) => {
    activeSessionToken = String(token || '');
  },
};

contextBridge.exposeInMainWorld('alkurdiApi', unifiedBridge);
contextBridge.exposeInMainWorld('posApi', unifiedBridge);
contextBridge.exposeInMainWorld('alkurdi', unifiedBridge);

// Main-process diagnostics: confirms this preload executed in the active window.
ipcRenderer.send('diagnostics:preload-ready');
