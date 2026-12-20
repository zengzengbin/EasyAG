const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let count = 0;
function check(file, browser = false) {
  const absolute = path.join(root, file);
  execFileSync(process.execPath, ['--check', ...(browser ? ['--input-type=module'] : [])], {
    input: fs.readFileSync(absolute, 'utf8'), stdio: ['pipe', 'pipe', 'pipe']
  });
  count++;
}
function walk(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(?:js|cjs)$/.test(file)) check(file, directory === 'ui');
  }
}
for (const directory of ['ui', 'features', 'test']) walk(directory);
console.log(`PASS: ${count} WebView/injection/test JavaScript modules checked`);
