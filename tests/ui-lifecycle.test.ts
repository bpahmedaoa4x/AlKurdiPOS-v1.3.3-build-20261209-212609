import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

describe('Long-running UI lifecycle safeguards', () => {
  it('uses a stable manager-exit callback so LAN state updates do not restart the idle timer', () => {
    const app = read('src/renderer/App.tsx');
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(app).toMatch(/const exitManager = useCallback\(async \(\) =>/);
    expect(app).toMatch(/onExit=\{exitManager\}/);
    expect(manager).toMatch(/\['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'\]/);
    expect(manager).toMatch(/addEventListener\('input', reset, true\)/);
  });

  it('polls LAN status sequentially and avoids rendering when the status is unchanged', () => {
    const app = read('src/renderer/App.tsx');
    expect(app).toMatch(/let inFlight = false/);
    expect(app).toMatch(/JSON\.stringify\(previous\) === JSON\.stringify\(next\)/);
    expect(app).toMatch(/setTimeout\(pollLanStatus, 15000\)/);
  });

  it('does not use native confirm dialogs that can steal Windows input focus', () => {
    const source = read('src/renderer/components/ManagerArea.tsx');
    expect(source).not.toMatch(/window\.confirm\s*\(/);
    expect(source).toMatch(/productActionConfirmation/);
    expect(source).toMatch(/role=\"dialog\" aria-modal=\"true\"/);
  });

  it('records renderer responsiveness and restores window focus', () => {
    const main = read('electron/main.ts');
    expect(main).toMatch(/backgroundThrottling: false/);
    expect(main).toMatch(/webContents\.on\('unresponsive'/);
    expect(main).toMatch(/webContents\.on\('responsive'/);
    expect(main).toMatch(/webContents\.on\('render-process-gone'/);
    expect(main).toMatch(/activeWindow\.webContents\.focus\(\)/);
    expect(main).toMatch(/activeWindow\.webContents\.invalidate\(\)/);
  });
});
