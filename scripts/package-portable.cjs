// Build-time portable packager for the Rust-only Windows application.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const target = process.argv[2] || 'x86_64-pc-windows-gnu';
const release = path.join(root, 'src-tauri', 'target', target, 'release');
const name = 'EasyAG-5.0.0-windows-x64';
const stage = path.join(root, 'dist-tauri', name);
const archive = path.join(root, `${name}.zip`);
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(archive, { force: true });
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(path.join(release, 'easyantigravity.exe'), path.join(stage, 'EasyAntigravity.exe'));
for (const entry of fs.readdirSync(release)) {
  if (entry.toLowerCase().endsWith('.dll')) fs.copyFileSync(path.join(release, entry), path.join(stage, entry));
}
for (const file of ['LICENSE', 'README.md', 'RELEASE_NOTES.md', 'THIRD-PARTY-NOTICES.md']) {
  fs.copyFileSync(path.join(root, file), path.join(stage, file));
}
for (const forbidden of ['easyag-node.exe', 'backend', 'node_modules', 'NODE-LICENSE.txt']) {
  assert.ok(!fs.existsSync(path.join(stage, forbidden)), `Unexpected Node runtime resource: ${forbidden}`);
}
execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -LiteralPath '${stage.replace(/'/g, "''")}' -DestinationPath '${archive.replace(/'/g, "''")}' -Force`], { stdio: 'inherit' });
console.log('Packaged Rust-only portable:', archive);
