// Prepare the embedded WebView assets. Node is a build-time tool only; the
// resulting Windows application contains no JavaScript backend or Node runtime.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '..');
const destination = path.join(root, 'src');
assert.equal(path.resolve(destination), path.resolve(root, 'src'));
assert.ok(destination.startsWith(root + path.sep), 'Clean only the generated UI directory');
fs.rmSync(destination, { recursive: true, force: true });
fs.mkdirSync(destination, { recursive: true });
for (const name of ['index.html', 'ui', 'assets']) {
  fs.cpSync(path.join(root, name), path.join(destination, name), { recursive: true });
}
console.log('Prepared Rust/Tauri WebView assets:', destination);
