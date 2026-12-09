const fs = require('node:fs');
const path = require('node:path');

const outputDir = path.join(__dirname, '..', 'dist-electron', 'electron');
const requiredFiles = ['main.js', 'ipc.js', 'preload.js', 'channels.js'];
for (const file of requiredFiles) {
  const target = path.join(outputDir, file);
  if (!fs.existsSync(target)) {
    throw new Error(`Missing compiled Electron runtime file: ${target}`);
  }
}

const ipc = fs.readFileSync(path.join(outputDir, 'ipc.js'), 'utf8');
const preload = fs.readFileSync(path.join(outputDir, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(outputDir, 'main.js'), 'utf8');

if (/require\(["']\.\/preload["']\)/.test(ipc)) {
  throw new Error('Compiled main-process IPC still imports preload.js.');
}
if (!/require\(["']\.\/channels["']\)/.test(ipc)) {
  throw new Error('Compiled IPC module does not import the shared channels module.');
}
if (!/contextBridge\.exposeInMainWorld/.test(preload)) {
  throw new Error('Compiled preload does not expose the expected isolated bridge.');
}
const preloadRequires = [...preload.matchAll(/require\(\s*[\"']([^\"']+)[\"']\s*\)/g)].map((match) => match[1]);
const unsupportedPreloadRequires = preloadRequires.filter((specifier) => specifier !== 'electron');
if (unsupportedPreloadRequires.length) {
  throw new Error(`Sandboxed preload contains non-Electron imports: ${unsupportedPreloadRequires.join(', ')}`);
}
if (!/ALLOWED_CHANNELS/.test(preload)) {
  throw new Error('Bundled preload is missing its shared IPC allow-list.');
}
if (!/require\(["']\.\/ipc["']\)/.test(main)) {
  throw new Error('Compiled main process is missing the IPC module.');
}
if (!/preloadPath/.test(main) || !/existsSync/.test(main) || !/preload-error/.test(main) || !/diagnostics:preload-ready/.test(main)) {
  throw new Error('Compiled main process is missing preload path validation or preload diagnostics.');
}
if (!/ipcRenderer\.send\(['"]diagnostics:preload-ready['"]\)/.test(preload)) {
  throw new Error('Compiled preload is missing its startup-ready diagnostic signal.');
}
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
if (packageJson.main !== 'dist-electron/electron/main.js') {
  throw new Error(`Unexpected Electron entry point: ${packageJson.main}`);
}
const builderConfig = fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8');
if (!builderConfig.includes('- dist-electron/**/*')) {
  throw new Error('electron-builder is not configured to package the compiled Electron runtime.');
}

console.log('Compiled Electron output OK: main IPC imports shared channels, packaged preload path is checked, failure diagnostics are enabled, and Electron runtime files are included.');
