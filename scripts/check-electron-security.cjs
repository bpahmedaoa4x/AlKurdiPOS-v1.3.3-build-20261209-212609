const fs = require('node:fs');
const path = require('node:path');

const electronDir = path.join(__dirname, '..', 'electron');
const mainPath = path.join(electronDir, 'main.ts');
const preloadPath = path.join(electronDir, 'preload.ts');
const ipcPath = path.join(electronDir, 'ipc.ts');
const channelsPath = path.join(electronDir, 'channels.ts');
const main = fs.readFileSync(mainPath, 'utf8');
const preload = fs.readFileSync(preloadPath, 'utf8');
const ipc = fs.readFileSync(ipcPath, 'utf8');
const channels = fs.readFileSync(channelsPath, 'utf8');

const requiredMainSettings = [
  /contextIsolation:\s*true/,
  /nodeIntegration:\s*false/,
  /sandbox:\s*true/,
  /const preloadPath = path\.resolve\(__dirname,\s*['"]preload\.js['"]\)/,
  /fs\.existsSync\(preloadPath\)/,
  /preload:\s*preloadPath/,
];
for (const pattern of requiredMainSettings) {
  if (!pattern.test(main)) {
    throw new Error(`Missing required BrowserWindow security setting: ${pattern}`);
  }
}
if (!/contextBridge\.exposeInMainWorld\('alkurdiApi',\s*unifiedBridge\)/.test(preload)) {
  throw new Error('The allow-listed AlKurdi IPC bridge is not exposed.');
}
if (!/ipcRenderer\.send\('diagnostics:preload-ready'\)/.test(preload) || !/webContents\.on\('preload-error'/.test(main)) {
  throw new Error('Preload startup/failure diagnostics are incomplete.');
}
if (!/ALLOWED_CHANNELS/.test(preload) || !/ipcRenderer\.invoke\('api:invoke'/.test(preload)) {
  throw new Error('The preload IPC allow-list or invoke boundary is missing.');
}
if (!/from ['"]\.\/channels['"]/.test(preload) || !/from ['"]\.\/channels['"]/.test(ipc)) {
  throw new Error('Both main-process IPC and preload must import the shared channels module.');
}
if (/from ['"]\.\/preload['"]/.test(ipc)) {
  throw new Error('Main-process IPC must never import the side-effectful preload module.');
}
if (/contextBridge|ipcRenderer/.test(channels)) {
  throw new Error('The shared channels module must remain free of Electron preload APIs.');
}

function resolveLocalImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts')];
  return candidates.find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  }) || null;
}

function collectMainProcessGraph(entry, visited = new Set()) {
  const fullPath = path.resolve(entry);
  if (visited.has(fullPath)) return visited;
  visited.add(fullPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const specifiers = new Set();
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1]);
  }
  for (const specifier of specifiers) {
    const resolved = resolveLocalImport(fullPath, specifier);
    if (!resolved) continue;
    if (path.resolve(resolved) === path.resolve(preloadPath)) {
      throw new Error(`Main-process import graph reaches preload.ts through ${path.relative(electronDir, fullPath)} -> ${specifier}.`);
    }
    collectMainProcessGraph(resolved, visited);
  }
  return visited;
}

const graph = collectMainProcessGraph(mainPath);
console.log(`Electron security OK: sandboxed isolated renderer, side-effect-free IPC allow-list, and ${graph.size} main-process modules scanned; preload remains isolated.`);
