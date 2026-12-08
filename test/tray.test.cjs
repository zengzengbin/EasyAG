const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { trayItems, parseHostLine, noticeText, createTraySync } = require('../desktop/tray');
const { createApplication } = require('../desktop/application');

test('tray items carry only id, readable label and the active flag', () => {
  const items = trayItems({
    supported: true,
    accounts: [
      { id: 'a', email: 'a@x.com', alias: '主力号', active: true, credential: { blobB64: 'secret' }, refreshHash: 'h' },
      { id: 'b', email: 'b@x.com', alias: '  ', active: false }
    ]
  });
  assert.deepEqual(items, [
    { id: 'a', label: '主力号（a@x.com）', active: true },
    { id: 'b', label: 'b@x.com', active: false }
  ]);
  assert.deepEqual(trayItems({ supported: false, accounts: [{ id: 'a' }] }), []);
});

test('host lines: plain quit, switch commands, and everything else ignored', () => {
  assert.deepEqual(parseHostLine('quit'), { cmd: 'quit' });
  assert.deepEqual(parseHostLine(' {"cmd":"switch_account","id":"a@x.com"} '), { cmd: 'switch_account', id: 'a@x.com' });
  for (const line of ['', 'switch a', '{bad json', '{"cmd":"switch_account"}', '{"cmd":"switch_account","id":7}',
    `{"cmd":"switch_account","id":"${'x'.repeat(201)}"}`, '{"cmd":"delete_account","id":"a"}']) {
    assert.equal(parseHostLine(line), null, line);
  }
});

test('notice text keeps short errors and boils credential script failures down to the reason', () => {
  assert.equal(noticeText('账号档案不存在'), '账号档案不存在');
  assert.equal(noticeText(''), '未知错误');
  assert.equal(noticeText('x'.repeat(400)).length, 301);
  const script = `Command failed: powershell.exe -EncodedCommand ${'QQB'.repeat(5000)}: #< CLIXML <S S="Error">Exception calling "Transform": "DPAPI transform failed, error 87"_x000D_</S>`;
  assert.equal(noticeText(script), '读写账号凭据失败（DPAPI transform failed, error 87），档案可能已损坏或不属于当前 Windows 用户。');
  assert.equal(noticeText('Command failed: powershell.exe boom'), '读写账号凭据失败，详情见运行日志。');
});

test('tray sync only sends when the menu would change', async () => {
  const sent = [];
  let state = { supported: true, accounts: [{ id: 'a', email: 'a@x.com', active: true }] };
  const sync = createTraySync({ listAccounts: async () => state, send: items => sent.push(items) });
  assert.equal(await sync.push(), true);
  assert.equal(await sync.push(), false);
  state = { supported: true, accounts: [{ id: 'a', email: 'a@x.com', active: false }] };
  assert.equal(await sync.push(), true);
  assert.equal(sent.length, 2);
  sync.dispose();
});

test('a failed tray switch reports back through a notice and leaves no switch running', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-tray-'));
  const app = createApplication({ rootDir: path.resolve(__dirname, '..'), dataDir, native: true, testMode: true });
  t.after(async () => { await app.close('test'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const notices = [];
  app.host.notice = (title, text) => notices.push({ title, text });
  app.accounts.list = async () => ({ supported: true, current: null, accounts: [{ id: 'a', email: 'a@x.com', active: false }], errors: [] });
  app.accounts.switchTo = async () => { throw new Error('账号档案的加密数据无效'); };
  const failed = await app.traySwitch('a');
  assert.equal(failed.ok, false);
  assert.deepEqual(notices, [{ title: '切换账号失败', text: '账号档案的加密数据无效' }]);
  const missing = await app.traySwitch('nope');
  assert.equal(missing.code, 'NOT_FOUND');
  assert.equal(notices.length, 2);
});

test('only one account switch runs at a time, and manual launch is blocked during credential write', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-tray-'));
  const app = createApplication({ rootDir: path.resolve(__dirname, '..'), dataDir, native: true, testMode: true });
  t.after(async () => { await app.close('test'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  let release;
  app.accounts.list = async () => ({ supported: true, current: null, accounts: [{ id: 'a', email: 'a@x.com', active: false }], errors: [] });
  app.accounts.switchTo = () => new Promise(resolve => { release = () => resolve({ ok: true, email: 'a@x.com' }); });
  app.session.launch = async () => ({ ok: true, target: 'hub' });
  const first = app.switchAccount('a');
  for (let i = 0; i < 50 && !release; i++) await new Promise(resolve => setTimeout(resolve, 10));
  // cleanStop has finished so session.phase is idle, yet switchTo is still writing credentials.
  assert.equal(app.session.phase, 'idle');
  assert.equal(app.status().switching, true);
  const second = await app.switchAccount('a');
  assert.equal(second.code, 'BUSY');
  const prematureLaunch = await app.launch();
  assert.equal(prematureLaunch.code, 'BUSY');
  const prematureCleanLaunch = await app.cleanAndLaunch();
  assert.equal(prematureCleanLaunch.code, 'BUSY');
  release();
  assert.equal((await first).ok, true);
  assert.equal(app.status().switching, false);
});

test('switching account when Antigravity is idle launches it after credentials are written', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-switch-launch-'));
  const app = createApplication({ rootDir: path.resolve(__dirname, '..'), dataDir, native: true, testMode: true });
  t.after(async () => {
    await app.close('test');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const steps = [];
  app.accounts.list = async () => ({ supported: true, current: { email: 'old@x.com' }, accounts: [{ id: 'a', email: 'a@x.com', active: false }], errors: [] });
  app.session.cleanStop = async reason => { steps.push(`cleanStop:${reason}`); app.session.phase = 'idle'; return { ok: true }; };
  app.accounts.switchTo = async id => { steps.push(`switchTo:${id}`); return { ok: true, email: 'a@x.com' }; };
  app.session.launch = async () => { steps.push('launch'); app.session.phase = 'running'; return { ok: true, target: 'hub' }; };

  assert.equal(app.session.phase, 'idle');
  const res = await app.switchAccount('a');
  assert.equal(res.ok, true);
  assert.equal(res.relaunched, true);
  assert.equal(res.switchedEmail, 'a@x.com');
  assert.deepEqual(steps, ['cleanStop:账号切换', 'switchTo:a', 'launch']);
});
