const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { browseAccountFile } = require('../desktop/host');

function fakeSpawn(output) {
  const calls = [];
  const spawnProcess = (command, args) => {
    calls.push({ command, script: args[2] });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    process.nextTick(() => {
      child.stdout.end(output);
      child.stdout.on('end', () => child.emit('close', 0));
    });
    return child;
  };
  return { calls, spawnProcess };
}

test('account export picker proposes a safe file name and returns a not-yet-existing path', { skip: process.platform !== 'win32' }, async () => {
  const { calls, spawnProcess } = fakeSpawn('\uFEFFD:\导出\new.json\r\n');
  const selected = await browseAccountFile({ mode: 'save', email: "a'; calc.exe; '../b@x.com", spawnProcess });
  assert.equal(selected, 'D:\导出\new.json');
  assert.match(calls[0].script, /SaveFileDialog/);
  assert.match(calls[0].script, /\$d\.FileName = 'easyag-a___calc\.exe___.._b\.json'/);
});

test('account import picker rejects missing files and treats cancel as null', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(await browseAccountFile({ mode: 'open', spawnProcess: fakeSpawn('D:\missing\none.json\r\n').spawnProcess }), null);
  assert.equal(await browseAccountFile({ mode: 'open', spawnProcess: fakeSpawn('').spawnProcess }), null);
  assert.equal(await browseAccountFile({ mode: 'open', spawnProcess: fakeSpawn(`${__filename}\r\n`).spawnProcess }), __filename);
});
