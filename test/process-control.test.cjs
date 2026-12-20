const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesExecutable, listTargetProcesses, stopTarget } = require('../adapters/desktop/process-control');
const { Session } = require('../core/session');
const { EventEmitter } = require('node:events');

test('cleanup matches installation paths and bundled language_server, not same names or neighbouring bundles', () => {
  const target = { appExe: 'C:\\AG\\Antigravity.exe' };
  assert.equal(matchesExecutable('c:\\ag\\Antigravity.exe', target, 'win32'), true);
  assert.equal(matchesExecutable('C:\\AG\\resources\\bin\\language_server.exe', target, 'win32'), true);
  assert.equal(matchesExecutable('C:\\AG\\resources\\app\\extensions\\ag\\bin\\language_server_windows_x64.exe', target, 'win32'), true);
  assert.equal(matchesExecutable('D:\\AG\\Antigravity.exe', target, 'win32'), false);
  assert.equal(matchesExecutable('D:\\AG\\resources\\bin\\language_server.exe', target, 'win32'), false);
  assert.equal(matchesExecutable('C:\\AG\\resources\\bin\\other_tool.exe', target, 'win32'), false);
  const mac = { appExe: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', appDir: '/Applications/Antigravity.app' };
  assert.equal(matchesExecutable('/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper', mac, 'darwin'), true);
  assert.equal(matchesExecutable('/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity', mac, 'darwin'), false);
});

test('Windows discovery requests owner and creation-time verification and rejects other paths', async () => {
  const target = { appExe: "C:\\User's AG\\Antigravity.exe" };
  const rows = await listTargetProcesses(target, { platform: 'win32', execute: async (file, args) => {
    assert.equal(file, 'powershell.exe');
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /GetOwnerSid/);
    assert.match(script, /User''s AG/);
    return { stdout: JSON.stringify([{ pid: 123, created: 'first', executable: target.appExe }, { pid: 456, executable: 'D:\\AG\\Antigravity.exe' }]) };
  } });
  assert.deepEqual(rows.map(row => row.pid), [123]);
});

test('Windows recovery verifies missing CIM paths and rejects unverified entries', async () => {
  const target = { appExe: 'C:\\AG\\Antigravity.exe' };
  const limited = { pid: 234, created: '134422146273345628', executable: target.appExe, limited: true };
  const rows = await listTargetProcesses(target, { platform: 'win32', execute: async (file, args) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /Get-LimitedImage \$_\.ProcessId/);
    assert.match(script, /QueryFullProcessImageName/);
    assert.match(script, /Test-CurrentOwner \$_/);
    return { stdout: JSON.stringify([limited, { ...limited, pid: 235, created: null },
      { ...limited, pid: 236, executable: '' }, { ...limited, pid: 237, executable: 'D:\\AG\\Antigravity.exe' }]) };
  } });
  assert.deepEqual(rows, [limited]);
});

test('limited-access cleanup requires a fresh identity match and a verified stop', async () => {
  const row = { pid: 234, created: '134422146273345628', executable: 'C:\\AG\\Antigravity.exe', limited: true };
  for (const current of [row, { ...row, created: '134422146273345629' }]) {
    const snapshots = [[row], [current], []];
    const calls = [];
    const result = await stopTarget({ appExe: row.executable }, {
      list: async () => snapshots.shift(), kill: () => assert.fail('unexpected PID-only kill'),
      stopLimited: async verified => calls.push(verified)
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, current === row ? [row] : []);
  }
  await assert.rejects(stopTarget({ appExe: row.executable }, {
    list: async () => [row], stopLimited: async () => { throw new Error('Cannot verify process owner'); }
  }), /Cannot verify process owner/);
});

test('cleanup verifies termination, reports survivors and avoids reused PIDs', async () => {
  const row = { pid: 123, created: 'first' };
  const signals = [];
  const remaining = await stopTarget({}, { list: async () => [row], kill: (pid, signal) => signals.push([pid, signal]), sleep: async () => {}, timeoutMs: 0 });
  assert.equal(remaining.ok, false);
  assert.deepEqual(signals, [[123, 'SIGTERM'], [123, 'SIGKILL']]);
  let reads = 0;
  const reused = await stopTarget({}, { list: async () => ++reads === 1 ? [row] : reads === 2 ? [{ ...row, created: 'second' }] : [], kill: () => assert.fail('Reused PID must not be signalled'), timeoutMs: 0 });
  assert.equal(reused.ok, true);
});

function fixture() {
  const calls = [];
  const target = { id: 'hub', name: 'AG', exists: true, appExe: 'synthetic' };
  const session = new Session({ settings: { get: () => ({ port: 7890 }) }, desktop: {
    resolveTarget: () => target, running: async () => false,
    stop: async () => { calls.push('stop'); return { ok: true }; }
  }, events: { publish() {}, log() {} }, cdp: { port: 9333, stop: async () => calls.push('detach'), start: () => calls.push('attach') }, host: { hide() {} }, probeProxy: async () => true, spawnProcess: () => {
    calls.push('spawn'); const child = new EventEmitter(); child.pid = 123; child.exitCode = null;
    process.nextTick(() => child.emit('spawn')); return child;
  } });
  return { session, calls };
}

test('conflict is typed and cleanup works from error or running without bypassing preflight', async () => {
  const { session, calls } = fixture();
  session.desktop.running = async () => true;
  assert.equal((await session.launch()).code, 'PROCESS_CONFLICT');
  assert.equal((await session.cleanAndLaunch()).ok, false);
  assert.equal(calls.includes('spawn'), false);
  session.desktop.running = async () => false;
  assert.equal((await session.cleanAndLaunch()).ok, true);
  assert.equal((await session.cleanAndLaunch()).ok, true);
  await session.finish('test');
});

test('failed, cancelled and concurrent cleanup cannot start another AG', async () => {
  const { session, calls } = fixture();
  session.desktop.stop = async () => ({ ok: false });
  assert.equal((await session.cleanAndLaunch()).code, 'CLEANUP_FAILED');
  assert.equal(calls.includes('spawn'), false);
  let resolve;
  session.desktop.stop = () => new Promise(done => { resolve = done; });
  const pending = session.cleanAndLaunch();
  await new Promise(done => setImmediate(done));
  assert.equal((await session.cleanAndLaunch()).code, 'BUSY');
  assert.equal((await session.launch()).ok, false);
  await session.close('test'); resolve({ ok: true });
  assert.equal((await pending).ok, false);
  assert.equal(calls.includes('spawn'), false);
});

test('stopTarget short-circuits empty list and immediately signals newly spawned child processes', async () => {
  let emptyReads = 0;
  const emptyRes = await stopTarget({}, { list: async () => { emptyReads++; return []; }, kill: () => assert.fail('No process to kill') });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyReads, 1);

  const mainRow = { pid: 100, created: 't1', executable: 'C:\\AG\\Antigravity.exe' };
  const lateSidecar = { pid: 200, created: 't2', executable: 'C:\\AG\\Antigravity.exe' };
  const alive = new Map([[100, mainRow]]);
  const signals = [];
  let listCount = 0;
  const res = await stopTarget({ appExe: 'C:\\AG\\Antigravity.exe' }, {
    timeoutMs: 2000,
    sleep: async () => { assert.fail('Fresh survivor must be signalled without waiting on sleep'); },
    list: async () => {
      listCount++;
      // Simulate an orphan sidecar appearing right as main process dies
      if (listCount === 3) alive.set(200, lateSidecar);
      return [...alive.values()];
    },
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      alive.delete(pid);
    }
  });
  assert.equal(res.ok, true);
  assert.deepEqual(signals, [[100, 'SIGTERM'], [200, 'SIGTERM']]);
  assert.deepEqual(res.initialPids.sort((a, b) => a - b), [100, 200]);
});

test('closing EasyAG cleans up running AG and orphaned background processes', async () => {
  const runningSession = fixture();
  let stopped = 0;
  runningSession.session.onStop = () => { stopped++; };
  assert.equal((await runningSession.session.launch()).ok, true);
  await runningSession.session.close('原生窗口关闭');
  assert.deepEqual(runningSession.calls, ['spawn', 'attach', 'detach', 'stop']);
  assert.equal(stopped, 0, 'closing EasyAG must not trigger onStop log cleanup');

  // Even if AG main window already exited, residual background process is cleaned on EasyAG exit
  const orphanSession = fixture();
  orphanSession.session.desktop.running = async () => true;
  await orphanSession.session.close('原生窗口关闭');
  assert.deepEqual(orphanSession.calls, ['detach', 'stop']);
});
