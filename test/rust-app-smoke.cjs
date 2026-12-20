const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { CdpConnection, getJson } = require('./helpers/cdp.cjs');

const executable = process.argv[2] && path.resolve(process.argv[2]);
assert.ok(executable && fs.existsSync(executable), 'Supply the built EasyAntigravity.exe');
const directory = path.dirname(executable);
assert.ok(!fs.existsSync(path.join(directory, 'easyag-node.exe')), 'Node sidecar must not be shipped');
assert.ok(!fs.existsSync(path.join(directory, 'backend')), 'Legacy backend directory must not be shipped');

async function debugPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function launcherPage(port, child) {
  const deadline = Date.now() + 20000;
  let diagnostic = 'no response';
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Rust app exited before WebView2 was ready');
    const pages = await getJson(`http://127.0.0.1:${port}/json/list`).catch(error => {
      diagnostic = `CDP ${error.code || 'request failed'}`;
      return null;
    });
    if (pages) diagnostic = `CDP responded with ${pages.length} targets`;
    const page = pages?.find(item => item.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(item.url));
    if (page?.webSocketDebuggerUrl) {
      const url = new URL(page.webSocketDebuggerUrl);
      assert.equal(url.protocol, 'ws:');
      assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
      assert.equal(Number(url.port), port);
      return new CdpConnection(url.href).open();
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for the packaged Tauri launcher page (${diagnostic})`);
}

async function evaluate(socket, expression) {
  const response = await socket.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description || response.exceptionDetails?.text);
  return response.result.value;
}

// Executed inside the packaged WebView, including the production API adapter and Rust commands.
async function exerciseSettings() {
  const { api } = await import(new URL('/ui/api.js', location.href).href);
  const result = await api.configure({ port: 7897, enableProxy: false, targetApp: 'ide' });
  let rejection;
  try {
    await api.configure({ port: 65536 });
  } catch (error) {
    rejection = { code: error.code, message: error.message };
  }
  const status = await api.status();
  return {
    ok: result.ok,
    configuredTarget: result.status.activeTarget,
    activeTarget: status.activeTarget,
    targetName: status.targetName,
    port: status.port,
    enableProxy: status.enableProxy,
    rejection
  };
}

(async () => {
  const port = process.env.EASYAG_SMOKE_PORT ? Number(process.env.EASYAG_SMOKE_PORT) : await debugPort();
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid WebView2 smoke port');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-rust-smoke-'));
  let child;
  let socket;
  try {
    child = spawn(executable, [], {
      env: {
        ...process.env,
        EASYAG_TEST_MODE: '1',
        EASYAG_DATA_DIR: dataDir,
        WEBVIEW2_USER_DATA_FOLDER: path.join(dataDir, 'webview'),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
      },
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    await once(child, 'spawn');
    await sleep(6000);
    assert.equal(child.exitCode, null, `Rust app exited during smoke test (${child.exitCode})`);
    socket = await launcherPage(port, child);
    const ready = "!!window.__TAURI__?.core?.invoke && document.body?.dataset.uiState === 'idle'";
    for (let i = 0; i < 100 && !(await evaluate(socket, ready)); i++) await sleep(100);
    assert.equal(await evaluate(socket, ready), true, 'Tauri launcher did not initialize');
    const settings = path.join(dataDir, 'settings.json');
    assert.equal(fs.existsSync(settings), false, 'Smoke mode must not create production settings implicitly');

    const result = await evaluate(socket, `(${exerciseSettings.toString()})()`);
    assert.equal(result.ok, true);
    assert.equal(result.configuredTarget, 'ide');
    assert.equal(result.activeTarget, 'ide');
    assert.equal(result.targetName, 'Antigravity IDE');
    assert.equal(result.port, 7897);
    assert.equal(result.enableProxy, false);
    assert.equal(result.rejection?.code, 'REQUEST_FAILED');
    assert.match(result.rejection.message, /代理端口/);
    const saved = JSON.parse(fs.readFileSync(settings, 'utf8'));
    assert.equal(saved.port, 7897, 'Rejected settings must not overwrite the last valid values');
    assert.equal(saved.targetApp, 'ide');
    assert.equal(saved.enableProxy, false);
    assert.ok(!Object.hasOwn(saved, 'args') && !Object.hasOwn(saved, 'requestMethod'), 'IPC metadata leaked into settings');
  } finally {
    socket?.close();
    try {
      if (child?.pid && child.exitCode === null) {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
    } finally {
      // Let Windows release the process handles and WebView2 profile locks.
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        await Promise.race([once(child, 'exit'), sleep(2500, undefined, { ref: false })]);
      }
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
    }
  }
  console.log('PASS: Rust-only app round-trips settings and errors through WebView2 IPC and removes its isolated profile');
})().catch(error => { console.error(error); process.exitCode = 1; });
