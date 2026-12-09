import { describe, expect, it, vi } from 'vitest';

// Deliberately omit contextBridge: it is available to a preload, not to the
// Electron main process. Importing the main-process IPC module must still work.
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  BrowserWindow: { getFocusedWindow: vi.fn() },
}));

describe('Electron main/preload isolation', () => {
  it('loads main-process IPC without evaluating the preload bridge', async () => {
    await expect(import('../electron/ipc')).resolves.toMatchObject({
      executeChannelCommand: expect.any(Function),
      registerIpcHandlers: expect.any(Function),
    });
  });

  it('keeps the shared channel allow-list in a side-effect-free module', async () => {
    const { ALLOWED_CHANNELS } = await import('../electron/channels');
    expect(ALLOWED_CHANNELS.has('products:list')).toBe(true);
    expect(ALLOWED_CHANNELS.has('sales:checkout')).toBe(true);
    expect(ALLOWED_CHANNELS.has('not-a-real-channel')).toBe(false);
  });
});
