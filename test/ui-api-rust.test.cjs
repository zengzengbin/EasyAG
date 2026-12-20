const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const loadApi = () => import('data:text/javascript;base64,' + fs.readFileSync(path.join(__dirname, '../ui/api.js')).toString('base64'));

test('v5 panel uses Tauri commands with a single args envelope', async () => {
  const calls = [];
  globalThis.__TAURI__ = {
    core: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === 'status') return { ok: true, phase: 'idle', version: '5.0.0' };
        if (command === 'switch_account') return { ok: true, switchedEmail: args.args.id };
        return { ok: true };
      }
    },
    event: { listen: async () => () => {} }
  };
  try {
    const module = await loadApi();
    const status = await module.api.status();
    assert.equal(status.version, '5.0.0');
    await module.api.switchAccount('second');
    assert.deepEqual(calls[0], { command: 'status', args: {} });
    assert.equal(calls[1].command, 'switch_account');
    assert.deepEqual(calls[1].args, { args: { id: 'second' } });
    await module.api.configure({ enableProxy: false, port: 7897 });
    assert.deepEqual(calls[2], { command: 'configure', args: { args: { enableProxy: false, port: 7897 } } });
    await module.api.logs();
    assert.deepEqual(calls[3], { command: 'logs', args: { args: { limit: '200' } } });
  } finally {
    delete globalThis.__TAURI__;
  }
});

test('Tauri command rejections preserve message and code for launch recovery UI', async () => {
  globalThis.__TAURI__ = {
    core: { invoke: async () => { throw { message: '检测到已有 Antigravity 进程', code: 'PROCESS_CONFLICT' }; } },
    event: { listen: async () => () => {} }
  };
  try {
    const module = await loadApi();
    await assert.rejects(module.api.launch(), error => {
      assert.equal(error.message, '检测到已有 Antigravity 进程');
      assert.equal(error.code, 'PROCESS_CONFLICT');
      return true;
    });
  } finally {
    delete globalThis.__TAURI__;
  }
});

test('v5 event subscription maps Tauri payloads to the existing SSE shape', async () => {
  let listener;
  let unlistened = false;
  globalThis.__TAURI__ = {
    core: { invoke: async () => ({ ok: true }) },
    event: {
      listen: async (name, callback) => {
        assert.equal(name, 'backend:event');
        listener = callback;
        return () => { unlistened = true; };
      }
    }
  };
  try {
    const module = await loadApi();
    let received;
    const stream = module.subscribeEvents(event => { received = event; });
    stream.onmessage = event => { received = event; };
    await new Promise(resolve => setImmediate(resolve));
    listener({ payload: { category: 'SYSTEM', message: 'ready' } });
    assert.deepEqual(JSON.parse(received.data), { category: 'SYSTEM', message: 'ready' });
    stream.close();
    assert.equal(unlistened, true);
  } finally {
    delete globalThis.__TAURI__;
  }
});
