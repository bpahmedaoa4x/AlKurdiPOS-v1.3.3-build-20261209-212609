const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const allowSource = fs.readFileSync(path.join(root, 'electron/channels.ts'), 'utf8');
const ipcSource = fs.readFileSync(path.join(root, 'electron/ipc.ts'), 'utf8');
const allowedBlock = allowSource.match(/ALLOWED_CHANNELS[^=]*= new Set<string>\(\[([\s\S]*?)\]\)/);
if (!allowedBlock) throw new Error('Could not parse ALLOWED_CHANNELS');
const allowed = new Set([...allowedBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
const roleBlock = ipcSource.match(/CHANNEL_ROLES[^=]*= \{([\s\S]*?)\n\};/);
if (!roleBlock) throw new Error('Could not parse CHANNEL_ROLES');
const roles = new Set([...roleBlock[1].matchAll(/^\s*'([^']+)'\s*:/gm)].map((m) => m[1]));
const missingRoles = [...allowed].filter((channel) => !roles.has(channel));
const unknownRoles = [...roles].filter((channel) => !allowed.has(channel));
const handled = new Set([...ipcSource.matchAll(/case\s+'([^']+)'/g)].map((m) => m[1]));
const missingHandlers = [...allowed].filter((channel) => !handled.has(channel));
const orphanHandlers = [...handled].filter((channel) => !allowed.has(channel));
const rendererFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(ts|tsx)$/.test(entry.name)) rendererFiles.push(full);
  }
}
walk(path.join(root, 'src'));
const invoked = new Set();
for (const file of rendererFiles) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/\.invoke(?:<[^>]*>)?\(\s*'([^']+)'/g)) invoked.add(match[1]);
}
const unknownInvokes = [...invoked].filter((channel) => !allowed.has(channel));
if (missingRoles.length || unknownRoles.length || unknownInvokes.length || missingHandlers.length || orphanHandlers.length) {
  console.error(JSON.stringify({ missingRoles, unknownRoles, missingHandlers, orphanHandlers, unknownInvokes }, null, 2));
  process.exit(1);
}
console.log(`IPC static audit passed: ${allowed.size} allowed channels, ${roles.size} role mappings, ${handled.size} main-process handlers, ${invoked.size} literal renderer invokes.`);
