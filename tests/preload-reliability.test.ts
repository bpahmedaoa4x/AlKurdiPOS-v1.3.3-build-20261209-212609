import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_UNAVAILABLE_MESSAGE,
  getAlkurdiBridge,
  hasAlkurdiBridge,
  invokeApi,
} from '../src/renderer/utils/bridge';

describe('Renderer and preload bridge reliability', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects an absent preload bridge without throwing a TypeError', () => {
    vi.stubGlobal('window', {});
    expect(hasAlkurdiBridge()).toBe(false);
    expect(() => getAlkurdiBridge()).toThrow(BRIDGE_UNAVAILABLE_MESSAGE);
  });

  it('rejects invoke calls with a useful Arabic error when the bridge is missing', async () => {
    vi.stubGlobal('window', {});
    await expect(invokeApi('auth:setupInitialAdmin', 'test-password'))
      .rejects.toThrow(BRIDGE_UNAVAILABLE_MESSAGE);
  });

  it('forwards channel names and arguments through the installed bridge', async () => {
    const invoke = vi.fn().mockResolvedValue({ recoveryKey: 'TEST-KEY' });
    vi.stubGlobal('window', { alkurdiApi: { invoke } });

    await expect(invokeApi('auth:setupInitialAdmin', 'test-password'))
      .resolves.toEqual({ recoveryKey: 'TEST-KEY' });
    expect(invoke).toHaveBeenCalledWith('auth:setupInitialAdmin', 'test-password');
    expect(hasAlkurdiBridge()).toBe(true);
  });
});
