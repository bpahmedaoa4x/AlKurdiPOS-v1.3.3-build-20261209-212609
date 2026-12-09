import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');

describe('Field-test regressions', () => {
  it('uses a relative icon path in both the splash and the main entrance', () => {
    const splash = read('src/renderer/components/SplashScreen.tsx');
    const home = read('src/renderer/components/HourglassHome.tsx');
    const vite = read('vite.config.ts');
    expect(vite).toMatch(/base:\s*['"]\.\/['"]/);
    expect(splash).toMatch(/src=["']\.\/alkurdi-app-icon\.png["']/);
    expect(home).toMatch(/src=["']\.\/alkurdi-app-icon\.png["']/);
    expect(home).not.toMatch(/src=["']\/alkurdi-app-icon\.png["']/);
  });

  it('shows three decorative horizontal dots while keeping only the outer dots as secret five-tap controls', () => {
    const manager = read('src/renderer/components/ManagerArea.tsx');
    const domain = read('src/shared/domain.ts');
    expect(manager).toMatch(/data-secret-point="left"/);
    expect(manager).toMatch(/data-secret-point="right"/);
    expect(manager).toMatch(/background: '#5B1B22'/);
    expect(manager).toMatch(/pointerEvents: 'none'/); // center dot is decorative only
    expect(manager).toMatch(/cursor: 'default'/);
    expect(manager).toMatch(/recordSecretTap\(secretClickRef\.current\[side\], now\)/);
    expect(manager).toMatch(/setShowProductHideTools\(\(visible\) => !visible\)/);
    expect(manager).toMatch(/void openHiddenProducts\(\)/);
    expect(manager).toMatch(/resetSecretSequence/);
    expect(manager).toMatch(/target\.closest\('\[data-secret-point\]'\)/);
    expect(domain).toMatch(/maxGapMs = 750/);
    expect(domain).toMatch(/requiredTaps = 5/);
    expect(manager).not.toMatch(/opacity:\s*0/);
  });

  it('keeps both stocktake entry fields empty instead of pre-filling zeros', () => {
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(manager).toMatch(/stocktakeCountedBoxes, setStocktakeCountedBoxes\] = useState<string>\(''\)/);
    expect(manager).toMatch(/stocktakeCountedStrips, setStocktakeCountedStrips\] = useState<string>\(''\)/);
    expect(manager).toMatch(/stocktakeBoxesHintVisible \? 'العلب التي وجدتها فعلياً' : ''/);
    expect(manager).toMatch(/stocktakeStripsHintVisible \? 'الأشرطة المنفصلة خارج العلب' : ''/);
    expect(manager).toMatch(/boxesText === '' && stripsText === ''/);
  });

  it('separates read-only system quantities from actual inventory entry', () => {
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(manager).toMatch(/الرصيد المسجل في النظام/);
    expect(manager).toMatch(/عدد العلب المسجلة/);
    expect(manager).toMatch(/عدد الأشرطة المسجلة/);
    expect(manager).toMatch(/عدد العلب الفعلية/);
    expect(manager).toMatch(/عدد الأشرطة الفعلية الإضافية/);
    expect(manager).toMatch(/الإجمالي المكافئ/);
    expect(manager).toMatch(/const countedBase = countedBoxes \* p\.stripsPerBox \+ countedStrips/);
  });

  it('hides each hint on focus and restores it immediately when the input is cleared', () => {
    const manager = read('src/renderer/components/ManagerArea.tsx');
    expect(manager).toMatch(/onFocus=\{\(\) => setStocktakeBoxesHintVisible\(false\)\}/);
    expect(manager).toMatch(/setStocktakeBoxesHintVisible\(value === ''\)/);
    expect(manager).toMatch(/onBlur=\{\(e\) => setStocktakeBoxesHintVisible\(e\.currentTarget\.value === ''\)\}/);
    expect(manager).toMatch(/onFocus=\{\(\) => setStocktakeStripsHintVisible\(false\)\}/);
    expect(manager).toMatch(/setStocktakeStripsHintVisible\(value === ''\)/);
  });

  it('keeps the original database stocktake implementation intact', () => {
    const db = read('electron/db.ts');
    expect(db).toMatch(/public applyStocktake/);
    expect(db).toMatch(/const countedBase = countedRaw/);
  });
});
