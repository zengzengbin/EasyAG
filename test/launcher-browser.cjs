// Real browser regression for launcher initialization, actions and fallback paths.
// All API responses are synthetic; no installed Antigravity is launched or changed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { CdpConnection } = require('../adapters/desktop/cdp');
const { waitForBrowserPage } = require('./browser-ready.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const executable = process.argv[2];
  assert.ok(executable && fs.existsSync(executable), 'Supply an installed Chromium executable');
  const root = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-launcher-browser-'));
  const calls = [];
  const status = {
    activeTarget: 'hub', phase: 'idle', port: 7890, enableProxy: true,
    enableI18n: true, enableContextMonitor: true, enableLogCleanup: true, autoArchiveDays: 0,
    enablePredictiveInput: true, predictiveBaseUrl: 'https://apihub.agnes-ai.com/v1',
    predictiveModel: 'agnes-3.0-flash', predictiveReasoningEffort: 'low', predictiveKeyConfigured: true, predictiveKeyMasked: 'sk-tes••••1234',
    clientRunning: false,
    targets: {
      hub: { exists: true, appExe: 'C:\\Synthetic\\Antigravity.exe' },
      ide: { exists: false, appExe: '' }
    }
  };
  let failLaunch = false;
  let conflict = false;
  let proxyDown = false;
  let cleanupFails = false;
  let cancelPick = false;
  let needEmail = false;
  // 可变账号状态：switch 路由翻转 active，用于断言切号后 UI 面板确实刷新。
  const sampledAt = new Date(Date.now() - 5 * 60000).toISOString();
  const resetSoon = new Date(Date.now() + 138 * 60000).toISOString();
  const quotaOf = (fiveHour, weekly) => ({ sampledAt, error: null, view: [
    { family: 'claude', familyLabel: 'Claude/GPT', fiveHour: { remainingFraction: fiveHour, resetAt: resetSoon }, weekly: { remainingFraction: weekly, resetAt: resetSoon } },
    { family: 'gemini', familyLabel: 'Gemini', fiveHour: null, weekly: { remainingFraction: 0.9, resetAt: new Date(Date.now() - 60000).toISOString() } }
  ] });
  const accountsState = {
    supported: true,
    current: { email: 'active@gmail.com', authMethod: 'consumer', scope: 'u-1' },
    accounts: [
      { id: 'active', email: 'active@gmail.com', authMethod: 'consumer', alias: null, note: null, capturedAt: 't1', updatedAt: 't2', lastUsedAt: new Date().toISOString(), active: true, quota: quotaOf(0.12, 0.78) },
      { id: 'second', email: 'second@gmail.com', authMethod: 'consumer', alias: '备用号', note: '测试备注', capturedAt: 't1', updatedAt: 't2', lastUsedAt: null, active: false, quota: quotaOf(0.05, 0.6) }
    ],
    errors: []
  };
  const archiveCleanupMock = {
    items: [
      {
        id: '11111111-1111-1111-1111-111111111111',
        title: '归档大对话',
        updatedAt: new Date(Date.now() - 10 * 86400000).toISOString(),
        childCount: 2,
        dbBytes: 20 * 1024 * 1024,
        brainBytes: 20 * 1024 * 1024,
        totalBytes: 40 * 1024 * 1024,
        protected: false,
        protectedReason: ''
      },
      {
        id: '22222222-2222-2222-2222-222222222222',
        title: '置顶保护归档',
        updatedAt: new Date(Date.now() - 20 * 86400000).toISOString(),
        childCount: 0,
        dbBytes: 5 * 1024 * 1024,
        brainBytes: 3 * 1024 * 1024,
        totalBytes: 8 * 1024 * 1024,
        protected: true,
        protectedReason: '已置顶'
      }
    ],
    orphans: [
      {
        id: '99999999-9999-9999-9999-999999999999',
        sizeBytes: 20 * 1024 * 1024,
        updatedAt: new Date(Date.now() - 15 * 86400000).toISOString()
      }
    ]
  };
  const sseClients = new Set();
  let releaseSwitch = null;
  const server = http.createServer(async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    if (!route.startsWith('/api/')) {
      const files = { '/': 'index.html', '/ui/launcher.js': 'ui/launcher.js', '/ui/api.js': 'ui/api.js', '/ui/dialog.js': 'ui/dialog.js', '/ui/icons.js': 'ui/icons.js', '/ui/launcher.css': 'ui/launcher.css' };
      if (!files[route]) { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', route.endsWith('.js') ? 'text/javascript' : route.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8');
      res.end(fs.readFileSync(path.join(root, files[route])));
      return;
    }
    if (route === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = body ? JSON.parse(body) : {};
    calls.push({ route, input });
    let result = { ok: true };
    if (route === '/api/status') result = status;
    if (route === '/api/logs') result = [];
    if (route === '/api/config') {
      if (input.targetApp) status.activeTarget = input.targetApp;
      if (typeof input.enablePredictiveInput === 'boolean') status.enablePredictiveInput = input.enablePredictiveInput;
      if (typeof input.autoArchiveDays === 'number') status.autoArchiveDays = input.autoArchiveDays;
    }
    if (route === '/api/auto-archive/run') {
      status.autoArchiveLastAt = Date.now();
      status.autoArchiveLastCount = 3;
      result = { ok: true, days: input.days || status.autoArchiveDays, scanned: 15, archived: 3, protectedCount: 2, failed: 0 };
    }
    if (route === '/api/archive-cleanup/list') {
      result = {
        ok: true,
        items: archiveCleanupMock.items,
        totalBytes: archiveCleanupMock.items.reduce((s, i) => s + i.totalBytes, 0),
        orphanBrains: archiveCleanupMock.orphans,
        orphanTotalBytes: archiveCleanupMock.orphans.reduce((s, i) => s + i.sizeBytes, 0),
        scannedAt: Date.now()
      };
    }
    if (route === '/api/archive-cleanup/delete') {
      const removedConvs = new Set(input.conversationIds || []);
      const removedOrphans = new Set(input.orphanBrainIds || []);
      let freed = 0;
      let deletedChildren = 0;
      archiveCleanupMock.items = archiveCleanupMock.items.filter(item => {
        if (!removedConvs.has(item.id)) return true;
        freed += item.totalBytes;
        deletedChildren += item.childCount;
        return false;
      });
      archiveCleanupMock.orphans = archiveCleanupMock.orphans.filter(item => {
        if (!removedOrphans.has(item.id)) return true;
        freed += item.sizeBytes;
        return false;
      });
      result = {
        ok: true,
        partial: false,
        deletedConversations: removedConvs.size,
        deletedChildren,
        deletedOrphans: removedOrphans.size,
        freedBytes: freed,
        failed: [],
        warnings: []
      };
    }
    if (route === '/api/predictive/config') {
      if (input.baseUrl) status.predictiveBaseUrl = input.baseUrl;
      if (input.model) status.predictiveModel = input.model;
      if (typeof input.reasoningEffort === 'string') status.predictiveReasoningEffort = input.reasoningEffort;
      if (input.clearKey) { status.predictiveKeyConfigured = false; status.predictiveKeyMasked = ''; }
      else if (input.apiKey) { status.predictiveKeyConfigured = true; status.predictiveKeyMasked = 'sk-new••••9999'; }
      result = { ok: true, status };
    }
    if (route === '/api/predictive/test') {
      result = { ok: true, latencyMs: 320, model: input.model || status.predictiveModel, sample: '运行测试并同步到交付目录' };
    }
    if (route === '/api/set-target-path' || route === '/api/browse-exe') {
      const exe = route === '/api/browse-exe' ? 'D:\\Synthetic\\Browsed.exe' : input.path;
      if (exe === 'invalid.exe') { res.statusCode = 400; result = { ok: false, error: '指定的文件路径不存在' }; }
      else {
        status.targets[input.target] = { exists: Boolean(exe), appExe: exe, isCustom: Boolean(exe) };
        result = { ok: true, path: exe, status };
      }
    }
    if (route === '/api/launch' && failLaunch) { res.statusCode = 409; result = { ok: false, error: 'Synthetic launch failure', code: 'TARGET_NOT_FOUND' }; }
    if (route === '/api/launch' && proxyDown) { res.statusCode = 409; result = { ok: false, code: 'PROXY_UNREACHABLE', error: '本地代理 127.0.0.1:7890 无法连接，已阻止启动。' }; }
    if (route === '/api/launch' && conflict) { res.statusCode = 409; result = { ok: false, code: 'PROCESS_CONFLICT', error: '已有 AG 进程' }; }
    if (route === '/api/clean-and-launch' && cleanupFails) { res.statusCode = 409; result = { ok: false, code: 'CLEANUP_FAILED', error: '进程未退出' }; }
    if (route === '/api/accounts') result = accountsState;
    if (route === '/api/accounts/switch') {
      // Simulate cleanStop emitting phase:'idle' while switchTo is still writing credentials.
      status.switching = true;
      for (const client of sseClients) client.write(`data: ${JSON.stringify({ phase: 'idle', clientRunning: false, switching: true })}\n\n`);
      await new Promise(resolve => { releaseSwitch = resolve; });
      status.switching = false;
      accountsState.accounts[0].active = false;
      accountsState.accounts[1].active = true;
      accountsState.accounts[1].lastUsedAt = new Date().toISOString();
      accountsState.current = { email: 'second@gmail.com', authMethod: 'consumer', scope: 'u-2' };
      result = { ok: true, email: 'second@gmail.com' };
    }
    if (route === '/api/accounts/browse') result = { ok: true, path: input.mode === 'save' ? (cancelPick ? null : 'D:\\Synthetic\\out.json') : 'D:\\Synthetic\\in.json' };
    if (route === '/api/accounts/export') result = { ok: true, email: 'second@gmail.com', path: input.path };
    if (route === '/api/accounts/import') result = { ok: true, created: true, email: 'third@gmail.com' };
    if (route === '/api/accounts/remove') result = { ok: true, email: 'second@gmail.com' };
    if (route === '/api/accounts/capture' && needEmail && !input.email) { res.statusCode = 400; result = { ok: false, code: 'ACCOUNT_EMAIL_REQUIRED', error: '需要邮箱', suggestion: 'hint@gmail.com' }; }
    else if (route === '/api/accounts/capture') result = { ok: true, id: 'second', email: 'second@gmail.com', created: true };
    if (route === '/api/accounts/meta') result = { ok: true, id: input.id, email: 'second@gmail.com', alias: input.alias, note: input.note };
    if (route === '/api/token-usage' || route === '/api/token-usage/refresh') {
      result = {
        ok: true,
        scope: 'device_all_accounts',
        todayDate: '2026-11-29',
        conversationCount: 12,
        summary: {
          todayTokens: 1250000, todayInputTokens: 200000, todayCacheReadTokens: 1000000, todayOutputTokens: 50000, todayCalls: 18,
          last7dTokens: 8400000, last7dCalls: 95, last30dTokens: 10000000, last30dCalls: 120,
          totalTokens: 10000000, inputTokens: 1500000, cacheReadTokens: 8000000, outputTokens: 500000, totalCalls: 120
        },
        daily: [
          { date: '2026-11-29', totalTokens: 1250000, inputTokens: 200000, cacheReadTokens: 1000000, outputTokens: 50000, calls: 18 },
          { date: '2026-11-28', totalTokens: 8750000, inputTokens: 1300000, cacheReadTokens: 7000000, outputTokens: 450000, calls: 102 }
        ],
        models: [
          {
            model: 'gemini-4-carbon',
            label: 'Gemini 4 Carbon',
            totalTokens: 7000000,
            inputTokens: 1000000,
            cacheReadTokens: 5700000,
            outputTokens: 300000,
            calls: 80,
            share: 0.7,
            efforts: [
              { effort: 'high', label: 'High', totalTokens: 5600000, inputTokens: 800000, cacheReadTokens: 4560000, outputTokens: 240000, calls: 60, shareOfModel: 0.8, shareOfTotal: 0.56 },
              { effort: 'medium', label: 'Medium', totalTokens: 1400000, inputTokens: 200000, cacheReadTokens: 1140000, outputTokens: 60000, calls: 20, shareOfModel: 0.2, shareOfTotal: 0.14 }
            ]
          },
          {
            model: 'claude-opus-5-5',
            label: 'Claude Opus 5.5',
            totalTokens: 3000000,
            inputTokens: 500000,
            cacheReadTokens: 2300000,
            outputTokens: 200000,
            calls: 40,
            share: 0.3,
            efforts: [
              { effort: 'high', label: 'High', totalTokens: 3000000, inputTokens: 500000, cacheReadTokens: 2300000, outputTokens: 200000, calls: 40, shareOfModel: 1.0, shareOfTotal: 0.3 }
            ]
          }
        ]
      };
    }
    if (route === '/api/skill-usage' || route === '/api/skill-usage/refresh') {
      const nowIso = new Date(Date.now() - 3600000).toISOString();
      const oldIso = new Date(Date.now() - 12 * 86400000).toISOString();
      result = {
        ok: true,
        scope: 'global_custom_skills',
        ledgerPersistent: true,
        todayDate: '2026-12-20',
        installedCount: 3,
        installedSkills: [
          { name: 'lark-assistant', description: '飞书统一入口' },
          { name: 'ego-browser', description: '浏览器自动化' },
          { name: 'ppt-master', description: 'PPT 生成助手' }
        ],
        windows: {
          '7d': {
            summary: { totalCalls: 3, explicitCalls: 2, implicitCalls: 1, activeSkills: 2, usedSkillsTotal: 2, installedCount: 3, conversationCount: 2, explicitConversationCount: 2, implicitConversationCount: 1, topSkill: { name: 'lark-assistant', totalCalls: 2, explicitCalls: 1, implicitCalls: 1 } },
            skills: [
              { name: 'lark-assistant', totalCalls: 2, explicitCalls: 1, implicitCalls: 1, sessions: 2, explicitSessions: 1, implicitSessions: 1, lastUsedAt: nowIso, installed: true, description: '飞书统一入口', share: 2 / 3 },
              { name: 'ego-browser', totalCalls: 1, explicitCalls: 1, implicitCalls: 0, sessions: 1, explicitSessions: 1, implicitSessions: 0, lastUsedAt: nowIso, installed: true, description: '浏览器自动化', share: 1 / 3 }
            ],
            unused: [{ name: 'ppt-master', description: 'PPT 生成助手', lastUsedAt: null }]
          },
          '30d': {
            summary: { totalCalls: 7, explicitCalls: 3, implicitCalls: 4, activeSkills: 2, usedSkillsTotal: 2, installedCount: 3, conversationCount: 5, explicitConversationCount: 3, implicitConversationCount: 3, topSkill: { name: 'lark-assistant', totalCalls: 5, explicitCalls: 2, implicitCalls: 3 } },
            skills: [
              { name: 'lark-assistant', totalCalls: 5, explicitCalls: 2, implicitCalls: 3, sessions: 4, explicitSessions: 2, implicitSessions: 3, lastUsedAt: nowIso, installed: true, description: '飞书统一入口', share: 5 / 7 },
              { name: 'ego-browser', totalCalls: 2, explicitCalls: 1, implicitCalls: 1, sessions: 2, explicitSessions: 1, implicitSessions: 1, lastUsedAt: oldIso, installed: true, description: '浏览器自动化', share: 2 / 7 }
            ],
            unused: [{ name: 'ppt-master', description: 'PPT 生成助手', lastUsedAt: null }]
          },
          all: {
            summary: { totalCalls: 8, explicitCalls: 3, implicitCalls: 5, activeSkills: 2, usedSkillsTotal: 3, installedCount: 3, conversationCount: 6, explicitConversationCount: 3, implicitConversationCount: 4, topSkill: { name: 'lark-assistant', totalCalls: 5, explicitCalls: 2, implicitCalls: 3 } },
            skills: [
              { name: 'lark-assistant', totalCalls: 5, explicitCalls: 2, implicitCalls: 3, sessions: 4, explicitSessions: 2, implicitSessions: 3, lastUsedAt: nowIso, installed: true, description: '飞书统一入口', share: 5 / 8 },
              { name: 'ego-browser', totalCalls: 2, explicitCalls: 1, implicitCalls: 1, sessions: 2, explicitSessions: 1, implicitSessions: 1, lastUsedAt: oldIso, installed: true, description: '浏览器自动化', share: 2 / 8 },
              { name: 'retired-skill', totalCalls: 1, explicitCalls: 0, implicitCalls: 1, sessions: 1, explicitSessions: 0, implicitSessions: 1, lastUsedAt: oldIso, installed: false, description: '', share: 1 / 8 }
            ],
            unused: [{ name: 'ppt-master', description: 'PPT 生成助手', lastUsedAt: null }]
          }
        }
      };
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = spawn(executable, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0', '--no-first-run', '--disable-extensions', '--no-proxy-server', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let socket;
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]); } catch {}
      if (!port) await sleep(100);
    }
    assert.ok(port, 'Browser starts');
    const page = await waitForBrowserPage(port, browser);
    socket = await new CdpConnection(page.webSocketDebuggerUrl).open();
    const evaluate = async expression => {
      const result = await socket.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }).catch(error => { throw new Error(`Evaluate ${expression}: ${error.message}`); });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async expression => {
      for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await sleep(50); }
      assert.fail(`Timed out: ${expression}`);
    };
    const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    const visible = "document.getElementById('pathModal').style.display === 'flex'";
    await socket.command('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await waitFor("document.body.dataset.uiState === 'idle'");
    assert.equal(await evaluate("document.getElementById('launchBtn').disabled"), false);
    const theme = await evaluate('document.documentElement.dataset.theme');
    await click('themeToggleBtn');
    await waitFor(`document.documentElement.dataset.theme !== ${JSON.stringify(theme)}`);
    await click('targetIdeBtn');
    await waitFor(visible);
    await evaluate(`document.getElementById('customPathInput').value = ${JSON.stringify('D:\\Typing.exe')}`);
    await sleep(3300); // Cross the normal status poll: editing must survive it.
    assert.equal(await evaluate("document.getElementById('customPathInput').value"), 'D:\\Typing.exe');
    await click('modalCancelBtn');
    await waitFor(`!(${visible})`);
    await click('launchBtn'); // Missing target must remain actionable after dismissal.
    await waitFor(visible);
    await evaluate("document.getElementById('customPathInput').value = 'invalid.exe'");
    await click('savePathBtn');
    await waitFor("document.getElementById('pathEditTip').style.display === 'flex'");
    await evaluate(`document.getElementById('customPathInput').value = ${JSON.stringify('D:\\Synthetic\\IDE.exe')}`);
    await click('savePathBtn');
    await waitFor(`!(${visible})`);
    assert.ok(calls.some(call => call.route === '/api/set-target-path' && call.input.target === 'ide' && call.input.path === 'D:\\Synthetic\\IDE.exe'));
    await click('targetHubBtn');
    await click('launchBtn');
    await waitFor("document.body.dataset.uiState === 'running'");
    assert.ok(calls.some(call => call.route === '/api/launch'));
    assert.equal(await evaluate("document.getElementById('targetIdeBtn').disabled"), true);
    await waitFor("document.body.dataset.uiState === 'idle'");
    proxyDown = true;
    await click('launchBtn');
    await waitFor("document.getElementById('proxyModal').style.display === 'flex'");
    assert.ok((await evaluate("document.getElementById('proxyModalDesc').textContent")).includes('无法连接'));
    assert.equal(await evaluate("document.getElementById('processModal').style.display"), 'none');
    await click('proxyCancelBtn');
    await waitFor("document.getElementById('proxyModal').style.display === 'none'");
    proxyDown = false;
    conflict = true;
    await click('launchBtn');
    await waitFor("document.getElementById('processModal').style.display === 'flex'");
    assert.equal(await evaluate("document.getElementById('pathModal').style.display"), 'none');
    await click('processCancelBtn');
    await click('launchBtn');
    await waitFor("document.getElementById('processModal').style.display === 'flex'");
    cleanupFails = true;
    await click('processCleanBtn');
    await waitFor("document.getElementById('processError').textContent.includes('进程未退出')");
    assert.equal(await evaluate("document.getElementById('processCleanBtn').disabled"), false);
    cleanupFails = false;
    await click('processCleanBtn');
    await waitFor("document.body.dataset.uiState === 'running'");
    await click('launchBtn');
    await waitFor("document.getElementById('processModal').style.display === 'flex'");
    await click('processCancelBtn');
    await waitFor("document.body.dataset.uiState === 'idle'");
    conflict = false;
    failLaunch = true;
    await click('launchBtn');
    await waitFor(visible);
    assert.match(await evaluate("document.getElementById('pathTipText').textContent"), /Synthetic launch failure/);
    await click('browseExeBtn');
    await waitFor(`!(${visible})`);
    assert.ok(calls.some(call => call.route === '/api/browse-exe' && call.input.target === 'hub'));
    status.targets.ide.exists = false;
    await click('targetIdeBtn');
    await waitFor(visible);
    await click('resetPathBtn');
    await waitFor("document.getElementById('customPathInput').value === ''");
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await waitFor(`!(${visible})`);
    await click('launchBtn'); await waitFor(visible);
    await click('modalCloseBtn'); await waitFor(`!(${visible})`);
    await click('launchBtn'); await waitFor(visible);
    await click('pathModal'); await waitFor(`!(${visible})`);
    // Account panel: list rendering, active badge, capture and switch flows.
    await waitFor("document.getElementById('accountsCard').style.display === ''");
    assert.equal(await evaluate("document.getElementById('currentAccountEmail').textContent"), 'active@gmail.com');
    assert.equal(await evaluate("document.querySelectorAll('#accountList .account-item').length"), 2);
    assert.equal(await evaluate("document.querySelectorAll('#accountList .account-item.active').length"), 1);
    assert.equal(await evaluate("document.getElementById('quotaCard')"), null);
    assert.equal(await evaluate("document.getElementById('logCleanupToggle').checked"), true);
    assert.match(await evaluate("document.querySelector('#accountList .account-item.active .account-used').textContent"), /最近使用/);
    assert.equal(await evaluate("document.querySelector('#accountList .account-item:not(.active) .account-name').textContent"), '备用号');
    // 当前账号：5 小时与每周都要可见，颜色按各自剩余量，重置点已过要提示刷新。
    assert.equal(await evaluate("document.querySelectorAll('#accountList .account-item.active .quota-row').length"), 4);
    assert.match(await evaluate("document.querySelector('#accountList .account-item.active .quota-row').textContent"), /5 小时12%2 小时 1[78] 分后重置/);
    assert.equal(await evaluate("document.querySelector('#accountList .account-item.active .quota-row').classList.contains('quota-low')"), true);
    assert.equal(await evaluate("document.querySelector('#accountList .account-item.active .quota-fill').style.width"), '12%');
    assert.match(await evaluate("document.querySelectorAll('#accountList .account-item.active .quota-row')[2].textContent"), /—/);
    assert.match(await evaluate("document.querySelectorAll('#accountList .account-item.active .quota-row')[3].textContent"), /90%已重置，待刷新/);
    assert.match(await evaluate("document.querySelector('#accountList .account-item:not(.active) .account-quota').textContent"), /Claude\/GPT5h5%周60%/);
    assert.equal(await evaluate("document.querySelector('#accountList .account-item:not(.active) .account-quota b').className"), 'quota-low');
    assert.equal(await evaluate("[...document.querySelectorAll('#accountList .account-email')].every(item => item.scrollWidth <= item.clientWidth)"), true);
    assert.equal(await evaluate("[...document.querySelectorAll('#accountsBody button')].every(item => item.offsetHeight >= 28 && item.offsetWidth >= 28)"), true);
    assert.equal(await evaluate("document.body.innerHTML.includes('前前')"), false);
    const openRowMenu = async index => {
      await evaluate("document.querySelector('#accountList .account-item:not(.active) .account-more').click()");
      await waitFor("document.querySelectorAll('.row-menu-item').length === 3");
      if (index !== undefined) await evaluate("document.querySelectorAll('.row-menu-item')[" + index + "].click()");
    };
    const formOpen = "document.getElementById('formModal').style.display === 'flex'";
    const setField = (name, value) => evaluate("(() => { const input = document.querySelector('#formModalFields [name=" + name + "]'); input.value = " + JSON.stringify(value) + "; input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    const escape = () => evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    // 更多菜单：Esc 关闭且焦点回到按钮。
    await openRowMenu();
    await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    assert.equal(await evaluate("document.querySelector('.row-menu')"), null);
    assert.equal(await evaluate("document.activeElement.classList.contains('account-more')"), true);
    // 浏览器自带弹窗不得再出现。
    await evaluate("window.prompt = window.confirm = window.alert = () => { throw new Error('native dialog used'); }");
    // 删除：没输对邮箱前半段时不能点，Esc 取消不发请求。
    await openRowMenu(2);
    await waitFor(formOpen);
    assert.equal(await evaluate("document.getElementById('formModalConfirm').disabled"), true);
    await setField('prefix', 'wrong');
    assert.equal(await evaluate("document.getElementById('formModalConfirm').disabled"), true);
    await escape();
    await waitFor("!(" + formOpen + ")");
    assert.ok(!calls.some(call => call.route === '/api/accounts/remove'));
    await openRowMenu(2);
    await setField('prefix', 'Second');
    await click('formModalConfirm');
    await waitFor("document.getElementById('toastStack').textContent.includes('已删除账号档案')");
    assert.ok(calls.some(call => call.route === '/api/accounts/remove' && call.input.id === 'second'));
    // 导出：先警告再选位置；选择窗口里取消时不导出。
    cancelPick = true;
    await openRowMenu(1);
    await click('formModalConfirm');
    await waitFor("!(" + formOpen + ")");
    await sleep(200);
    assert.ok(!calls.some(call => call.route === '/api/accounts/export'));
    cancelPick = false;
    await openRowMenu(1);
    await click('formModalConfirm');
    await waitFor("document.getElementById('toastStack').textContent.includes('已导出')");
    assert.ok(calls.some(call => call.route === '/api/accounts/export' && call.input.path === 'D:\\Synthetic\\out.json'));
    await evaluate("document.querySelector('.account-actions [data-action=import-account]').click()");
    await waitFor("document.getElementById('toastStack').textContent.includes('已导入账号')");
    assert.ok(calls.some(call => call.route === '/api/accounts/import' && call.input.path === 'D:\\Synthetic\\in.json'));
    // 改名与备注同一个表单；跨一次轮询后输入不能丢。
    await openRowMenu(0);
    await waitFor(formOpen);
    assert.equal(await evaluate("document.querySelector('#formModalFields [name=note]').value"), '测试备注');
    await setField('alias', '工作号');
    await setField('note', '新的备注');
    await sleep(3200);
    assert.equal(await evaluate("document.querySelector('#formModalFields [name=alias]').value"), '工作号');
    await click('formModalConfirm');
    await waitFor("document.getElementById('toastStack').textContent.includes('已保存')");
    assert.ok(calls.some(call => call.route === '/api/accounts/meta' && call.input.id === 'second' && call.input.alias === '工作号' && call.input.note === '新的备注'));
    calls.length = 0;
    await evaluate("[...document.querySelectorAll('#accountList .account-item:not(.active) .account-btn')][0].click()");
    await waitFor(formOpen);
    await click('formModalCancel');
    await sleep(150);
    assert.ok(!calls.some(call => call.route === '/api/accounts/switch'), 'Cancel must not switch');
    await evaluate("document.querySelector('#accountList .account-item:not(.active) .account-switch').click()");
    await waitFor(formOpen);
    await click('formModalConfirm');
    for (let i = 0; i < 40 && !releaseSwitch; i++) await sleep(25);
    assert.equal(await evaluate("document.getElementById('launchBtn').disabled"), true, 'Launch button must stay locked during credential write even after cleanStop emits idle');
    assert.match(await evaluate("document.getElementById('launchText').textContent"), /正在切换账号/);
    releaseSwitch();
    releaseSwitch = null;
    await waitFor("[...document.querySelectorAll('#consoleBox .log-line')].some(l => l.textContent.includes('已切换到账号'))");
    assert.ok(calls.some(call => call.route === '/api/accounts/switch' && call.input.id === 'second'));
    // 切号后面板必须刷新：顶栏与“当前”标记要跟着切到新账号（accountsBusy 守卫吞刷新曾致卡死）。
    await waitFor("document.getElementById('currentAccountEmail').textContent === '备用号'");
    assert.equal(await evaluate("document.querySelectorAll('#accountList .account-item.active').length"), 1);
    assert.match(await evaluate("document.querySelector('#accountList .account-item.active .account-name').textContent"), /备用号/);
    calls.length = 0;
    await evaluate("document.querySelector('.account-actions [data-action=capture-account]').click()");
    await waitFor("[...document.querySelectorAll('#consoleBox .log-line')].some(l => l.textContent.includes('已保存账号'))");
    assert.ok(calls.some(call => call.route === '/api/accounts/capture'));
    // 补邮箱弹窗叠在添加引导上时，Esc 只关上层。
    await evaluate("document.querySelector('.account-actions [data-action=add-account]').click()");
    await waitFor("document.getElementById('accountModal').style.display === 'flex'");
    needEmail = true;
    await click('finishAddAccountBtn');
    await waitFor(formOpen);
    assert.equal(await evaluate("document.querySelector('#formModalFields [name=email]').value"), 'hint@gmail.com');
    await escape();
    await waitFor("!(" + formOpen + ")");
    assert.equal(await evaluate("document.getElementById('accountModal').style.display"), 'flex');
    needEmail = false;
    await evaluate("document.querySelector('[data-action=dismiss-account]').click()");
    calls.length = 0;
    await evaluate("document.querySelector('.account-actions [data-action=add-account]').click()");
    await waitFor("document.getElementById('accountModal').style.display === 'flex'");
    await click('finishAddAccountBtn');
    await waitFor("document.getElementById('accountModal').style.display === 'none'");
    assert.ok(calls.some(call => call.route === '/api/accounts/capture'));
    // Default active view is accounts; switch to system settings for predictive & archive flows.
    assert.equal(await evaluate("document.getElementById('viewAccounts').classList.contains('is-active')"), true);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, 'No horizontal overflow on accounts view');
    await click('navSystemBtn');
    assert.equal(await evaluate("document.getElementById('viewSystem').classList.contains('is-active')"), true);
    // Predictive input toggle & settings modal: poll-safe input editing, connection test, and save.
    assert.equal(await evaluate("document.getElementById('predictiveInputToggle').checked"), true);
    assert.match(await evaluate("document.getElementById('predictiveStatusBadge').textContent"), /agnes-3\.0-flash · low · Tab 采纳/);
    await click('predictiveConfigBtn');
    await waitFor("document.getElementById('predictiveModal').style.display === 'flex'");
    assert.equal(await evaluate("document.getElementById('predictiveUrlInput').value"), 'https://apihub.agnes-ai.com/v1');
    assert.equal(await evaluate("document.getElementById('predictiveEffortSelect').value"), 'low');
    await evaluate("document.getElementById('predictiveModelInput').value = 'custom-flash-v2'");
    await evaluate("document.getElementById('predictiveEffortSelect').value = 'minimal'");
    await sleep(3200); // Cross status poll: modal inputs must not be overwritten!
    assert.equal(await evaluate("document.getElementById('predictiveModelInput').value"), 'custom-flash-v2');
    assert.equal(await evaluate("document.getElementById('predictiveEffortSelect').value"), 'minimal');
    await click('testPredictiveBtn');
    await waitFor("document.getElementById('predictiveModalTip').textContent.includes('连接成功')");
    assert.ok(calls.some(call => call.route === '/api/predictive/test' && call.input.reasoningEffort === 'minimal'));
    await click('savePredictiveBtn');
    await waitFor("document.getElementById('predictiveModal').style.display === 'none'");
    assert.ok(calls.some(call => call.route === '/api/predictive/config' && call.input.model === 'custom-flash-v2' && call.input.reasoningEffort === 'minimal'));
    assert.match(await evaluate("document.getElementById('predictiveStatusBadge').textContent"), /custom-flash-v2 · minimal · Tab 采纳/);
    assert.match(await evaluate("document.getElementById('systemSummaryText').textContent"), /代理 :7890 · 汉化 · 圆环 · 预测 · 清日志/);
    assert.equal(await evaluate("document.querySelector('[data-archive-days=\"0\"]').classList.contains('active')"), true);
    assert.equal(await evaluate("document.getElementById('runAutoArchiveBtn').disabled"), true, 'Run button disabled when auto-archive is off');
    await evaluate("document.querySelector('[data-archive-days=\"14\"]').click()");
    await waitFor("document.querySelector('[data-archive-days=\"14\"]').classList.contains('active')");
    assert.match(await evaluate("document.getElementById('systemSummaryText').textContent"), /归档14天/);
    assert.ok(calls.some(call => call.route === '/api/config' && call.input.autoArchiveDays === 14));
    status.clientRunning = true;
    status.phase = 'running';
    await waitFor("document.getElementById('runAutoArchiveBtn').disabled === false");
    await click('runAutoArchiveBtn');
    await waitFor("document.getElementById('autoArchiveStatusBadge').textContent.includes('上次归档 3 个')");
    assert.ok(calls.some(call => call.route === '/api/auto-archive/run' && call.input.days === 14));

    // Archive cleanup modal: list archived items + orphan brain -> select -> confirm -> delete & refresh
    await waitFor("document.getElementById('openArchiveCleanupBtn').disabled === false");
    await click('openArchiveCleanupBtn');
    await waitFor("document.getElementById('archiveCleanupModal').style.display === 'flex'");
    await waitFor("document.querySelectorAll('#archiveCleanupList .archive-cleanup-item').length === 2");
    assert.equal(await evaluate("document.getElementById('archiveCleanupDeleteBtn').disabled"), true, 'Delete button disabled before selection');
    assert.equal(await evaluate("document.querySelectorAll('#archiveCleanupList input[type=\"checkbox\"]:disabled').length"), 1, 'Protected archived conversation stays disabled');
    assert.equal(await evaluate("document.getElementById('archiveCleanupOrphanBox').style.display"), 'grid', 'Orphan brain card visible');
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, 'No horizontal overflow with cleanup modal open');
    await evaluate("document.querySelector('#archiveCleanupList input[type=\"checkbox\"]:not(:disabled)').click()");
    await evaluate("document.getElementById('archiveCleanupOrphanCheck').click()");
    await waitFor("document.getElementById('archiveCleanupDeleteBtn').disabled === false");
    assert.match(await evaluate("document.getElementById('archiveCleanupDeleteBtn').textContent"), /60\.0 MB/);
    await click('archiveCleanupDeleteBtn');
    await waitFor("document.getElementById('formModal').style.display === 'flex'");
    assert.equal(await evaluate("document.activeElement.id"), 'formModalCancel', 'Danger confirmation focuses Cancel by default');
    await click('formModalConfirm');
    await waitFor("document.getElementById('formModal').style.display === 'none'");
    await waitFor("document.querySelectorAll('#archiveCleanupList .archive-cleanup-item').length === 1");
    assert.equal(await evaluate("document.getElementById('archiveCleanupOrphanBox').style.display"), 'none', 'Orphan card hides after cleanup');
    assert.ok(calls.some(call => call.route === '/api/archive-cleanup/delete'
      && call.input.conversationIds?.length === 1
      && call.input.orphanBrainIds?.length === 1));
    await click('archiveCleanupCancelBtn');
    await waitFor("document.getElementById('archiveCleanupModal').style.display === 'none'");

    status.clientRunning = false;
    status.phase = 'idle';

    // Skill usage view: 30d default, source filter (explicit/implicit), range switch (7d/all), unused collapse & refresh
    await click('navSkillsBtn');
    assert.equal(await evaluate("document.getElementById('viewSkills').classList.contains('is-active')"), true);
    await waitFor("document.getElementById('skillKpiTotal').textContent === '7 次'");
    assert.equal(await evaluate("document.getElementById('navSkillsBadge').textContent"), '7');
    assert.equal(await evaluate("document.getElementById('skillKpiTop').textContent"), 'lark-assistant');
    assert.equal(await evaluate("document.querySelectorAll('#skillRankList .skill-rank-row').length"), 2);
    assert.equal(await evaluate("document.getElementById('skillUnusedSection').classList.contains('is-collapsed')"), true);
    await click('skillUnusedCollapseBtn');
    assert.equal(await evaluate("document.getElementById('skillUnusedSection').classList.contains('is-collapsed')"), false);
    assert.equal(await evaluate("document.querySelectorAll('#skillUnusedList .skill-unused-chip').length"), 1);
    assert.match(await evaluate("document.querySelector('#skillUnusedList .skill-unused-chip').textContent"), /ppt-master/);
    await evaluate("document.querySelector('[data-skill-source=\"explicit\"]').click()");
    assert.equal(await evaluate("document.getElementById('skillKpiTotal').textContent"), '3 次');
    await evaluate("document.querySelector('[data-skill-source=\"all\"]').click()");
    await evaluate("document.querySelector('[data-skill-range=\"all\"]').click()");
    assert.equal(await evaluate("document.querySelectorAll('#skillRankList .skill-rank-row').length"), 3);
    assert.match(await evaluate("document.getElementById('skillRankList').textContent"), /retired-skill.*已移除/);
    await click('refreshSkillUsageBtn');
    await waitFor("document.getElementById('toastStack').textContent.includes('Skill 调用统计已刷新')");
    assert.ok(calls.some(call => call.route === '/api/skill-usage/refresh'));

    // Token usage view: models grouped by base family -> expand effort breakdown (default collapsed)
    await click('navTokensBtn');
    assert.equal(await evaluate("document.getElementById('viewTokens').classList.contains('is-active')"), true);
    await waitFor("document.getElementById('tokenUsageHeadline').textContent.includes('今日 1.25M · 累计 10M')");
    assert.equal(await evaluate("document.querySelectorAll('#tokenModelList .token-model-group').length"), 2);
    assert.equal(await evaluate("document.querySelector('#tokenModelList .token-model-group').classList.contains('is-collapsed')"), true);
    assert.match(await evaluate("document.querySelector('#tokenModelList .token-model-group .token-model-trigger').textContent"), /Gemini 4 Carbon.*2 挡.*7M.*70\.0%/);
    await evaluate("document.querySelector('#tokenModelList .token-model-group .token-model-trigger').click()");
    assert.equal(await evaluate("document.querySelector('#tokenModelList .token-model-group').classList.contains('is-collapsed')"), false);
    assert.match(await evaluate("document.querySelector('#tokenModelList .token-model-group .token-effort-count').textContent"), /收起/);
    assert.equal(await evaluate("document.querySelectorAll('#tokenModelList .token-model-group:first-child .token-effort-row').length"), 2);
    assert.match(await evaluate("document.querySelector('#tokenModelList .token-model-group:first-child .token-effort-row').textContent"), /High.*60 次.*5\.6M.*80\.0%/);
    // Clicking the model row again collapses its effort breakdown back
    await evaluate("document.querySelector('#tokenModelList .token-model-group .token-model-trigger').click()");
    assert.equal(await evaluate("document.querySelector('#tokenModelList .token-model-group').classList.contains('is-collapsed')"), true);
    assert.match(await evaluate("document.querySelector('#tokenModelList .token-model-group .token-effort-count').textContent"), /2 挡/);
    await evaluate("document.querySelector('#tokenModelList .token-model-group .token-model-trigger').click()");

    // Sub-sections (按模型区分 / 按天汇总) can each be collapsed & re-expanded independently
    assert.equal(await evaluate("document.getElementById('tokenDailyCountMeta').textContent"), '近 30 天 · 2 天');
    assert.equal(await evaluate("document.querySelectorAll('#tokenDailyList .token-day-row').length"), 2);
    assert.match(await evaluate("document.querySelector('#tokenDailyList .token-day-row').textContent"), /2026-11-29.*今日.*1\.25M/);
    await click('tokenModelsCollapseBtn');
    assert.equal(await evaluate("document.getElementById('tokenModelsSection').classList.contains('is-collapsed')"), true);
    await click('tokenModelsCollapseBtn');
    assert.equal(await evaluate("document.getElementById('tokenModelsSection').classList.contains('is-collapsed')"), false);
    await click('tokenDailyCollapseBtn');
    assert.equal(await evaluate("document.getElementById('tokenDailySection').classList.contains('is-collapsed')"), true);
    await click('tokenDailyCollapseBtn');
    assert.equal(await evaluate("document.getElementById('tokenDailySection').classList.contains('is-collapsed')"), false);

    await click('refreshTokenUsageBtn');
    await waitFor("document.getElementById('viewTokens').classList.contains('is-active') === true");
    assert.equal(await evaluate("document.querySelector('#tokenModelList .token-model-group').classList.contains('is-collapsed')"), false);
    assert.ok(calls.some(call => call.route === '/api/token-usage/refresh'));

    // Logs view
    await click('navLogsBtn');
    assert.equal(await evaluate("document.getElementById('viewLogs').classList.contains('is-active')"), true);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, 'No horizontal overflow on logs view');
    console.log('PASS: Apple HIG sidebar shell, theme, target switching, launch, running lock, failure recovery, modal flows, accounts panel, predictive settings, archive cleanup, Skill usage view, 2-level model/effort token ledger & live logs');
  } finally {
    if (socket) { try { await socket.command('Browser.close'); } catch {} socket.close(); }
    if (browser.exitCode === null) browser.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const tempRoot = path.resolve(os.tmpdir()) + path.sep;
    if (path.resolve(profile).startsWith(tempRoot) && path.basename(profile).startsWith('easyag-launcher-browser-')) {
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chromium may still own its temporary files. */ }
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
