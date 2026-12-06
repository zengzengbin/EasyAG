const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const { createSettings } = require('../core/settings');
const { LanguageService } = require('../adapters/desktop/language-service');
const { CdpHub } = require('../adapters/desktop/cdp');
const {
  PredictiveInput,
  maskApiKey,
  normalizeEndpointUrl,
  sanitizeSuggestion,
  postChatCompletion,
  resetRoutePreference
} = require('../features/predictive-input');

const CID = '11111111-1111-1111-1111-111111111111';

test('normalizeEndpointUrl and sanitizeSuggestion clean model outputs and validate endpoints', () => {
  assert.equal(normalizeEndpointUrl('https://apihub.agnes-ai.com/v1'), 'https://apihub.agnes-ai.com/v1/chat/completions');
  assert.equal(normalizeEndpointUrl('https://apihub.agnes-ai.com/v1/'), 'https://apihub.agnes-ai.com/v1/chat/completions');
  assert.equal(normalizeEndpointUrl('http://127.0.0.1:11434/v1/chat/completions'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.throws(() => normalizeEndpointUrl('ftp://invalid.example/v1'));

  assert.equal(sanitizeSuggestion('<think>推理过程</think>\n"运行测试并同步到交付目录"'), '运行测试并同步到交付目录');
  assert.equal(sanitizeSuggestion('用户：「好，按方案 A 继续」\n第二行解释'), '好，按方案 A 继续');
  assert.equal(sanitizeSuggestion('`npm test`'), 'npm test');
  assert.equal(sanitizeSuggestion('**好，先运行测试，通过后再同步交付。**'), '好，先运行测试，通过后再同步交付。');
  assert.equal(sanitizeSuggestion('NONE'), '');
  assert.equal(sanitizeSuggestion('<think>子 Agent 仍在运行，无需用户输入</think>\nNONE'), '');
  assert.equal(sanitizeSuggestion('"[NONE]"'), '');
  assert.equal(sanitizeSuggestion('a'), '');
  assert.equal(maskApiKey('sk-1234567890abcdef'), 'sk-123••••cdef');
});

test('LanguageService.recentTurn incrementally pages trailing steps and rejects mid-turn tool steps', async t => {
  const rpcCalls = [];
  let state = {
    status: 'CASCADE_RUN_STATUS_IDLE',
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { executionId: 'u-1' },
        userInput: { items: [{ text: '<USER_REQUEST>\n帮我写好日志清理\n</USER_REQUEST>\n<ADDITIONAL_METADATA>now</ADDITIONAL_METADATA>' }] }
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { executionId: 'p-1' },
        plannerResponse: { messageId: 'msg-1', response: '日志清理已完成，需要同步到交付目录吗？' }
      }
    ]
  };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    rpcCalls.push({ path: req.url, body });
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email: 'dev@example.test' } }));
    } else if (req.url.endsWith('/GetCascadeTrajectory')) {
      res.end(JSON.stringify({
        status: state.status,
        numTotalSteps: state.steps.length,
        trajectory: { cascadeId: CID, steps: state.steps }
      }));
    } else if (req.url.endsWith('/GetCascadeTrajectorySteps')) {
      const offset = Number(body.stepOffset || 0);
      const slice = state.steps.slice(offset);
      res.end(JSON.stringify(slice.length ? { steps: slice } : {}));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const ls = new LanguageService({ profile: 'unused', processes: async () => [], readLog: async () => '' });
  ls.server = { pid: 9, port: server.address().port, csrf: 'tok-1234567890abcdef' };
  ls.discoveredAt = Date.now();

  const win = {};
  const first = await ls.recentTurn(CID, undefined, win);
  assert.equal(first.idle, true);
  assert.equal(first.turnKey, '2:msg-1');
  assert.equal(first.lastUserText, '帮我写好日志清理');
  assert.equal(first.lastAssistantText, '日志清理已完成，需要同步到交付目录吗？');
  assert.equal(rpcCalls.filter(c => c.path.endsWith('/GetCascadeTrajectory')).length, 1);

  // Mid-turn tool call added: warm incremental tailSteps runs without GetCascadeTrajectory, and reports idle=false.
  state.steps.push(
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: 'u-2' }, userInput: { items: [{ text: '同步吧' }] } },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { executionId: 'p-mid' },
      plannerResponse: { messageId: 'msg-mid', response: '我先运行检查命令确认状态。', toolCalls: [{ id: 'call-1', name: 'run_command' }] }
    }
  );
  const midPlanner = await ls.recentTurn(CID, undefined, win);
  assert.equal(midPlanner.idle, false, 'Mid-turn planner commentary carrying toolCalls must not trigger prediction');

  state.steps.push(
    { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: 'cmd-1' } }
  );
  const mid = await ls.recentTurn(CID, undefined, win);
  assert.equal(mid.idle, false, 'Trailing tool step without final planner response must not trigger prediction');
  assert.equal(rpcCalls.filter(c => c.path.endsWith('/GetCascadeTrajectory')).length, 1, 'Steady-state uses GetCascadeTrajectorySteps');

  // Turn completes with final planner response: idle=true with new turnKey.
  state.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { executionId: 'p-2' },
    plannerResponse: { messageId: 'msg-2', response: '已同步到交付目录并通过全部测试。' }
  });
  const done = await ls.recentTurn(CID, undefined, win);
  assert.equal(done.idle, true);
  assert.equal(done.turnKey, '6:msg-2');
  assert.equal(done.lastUserText, '同步吧');
  assert.equal(done.previousUserText, '帮我写好日志清理');

  // Non-IDLE cascade status must not seed stepWindow into falsely reporting idle=true on the next poll.
  const busyWin = {};
  state.status = 'CASCADE_RUN_STATUS_BUSY';
  const busyFirst = await ls.recentTurn(CID, undefined, busyWin);
  assert.equal(busyFirst.idle, false);
  const busySecond = await ls.recentTurn(CID, undefined, busyWin);
  assert.equal(busySecond.idle, false, 'Repeated poll while BUSY must keep checking status rather than assuming idle');
  state.status = 'CASCADE_RUN_STATUS_IDLE';
  const recovered = await ls.recentTurn(CID, undefined, busyWin);
  assert.equal(recovered.idle, true);
  assert.equal(recovered.turnKey, '6:msg-2');

  // Historical step carrying CORTEX_STEP_STATUS_INVALID (e.g. tool argument validation error)
  // must be treated as terminal rather than poisoning the 20-step tail window.
  state.steps.push(
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: 'u-3' }, userInput: { items: [{ text: '查一下配置' }] } },
    { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_INVALID', metadata: { executionId: 'err-invalid' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: 'p-3' }, plannerResponse: { messageId: 'msg-3', response: '已核实完配置并修复完毕。' } }
  );
  const afterInvalid = await ls.recentTurn(CID, undefined, {});
  assert.equal(afterInvalid.idle, true, 'CORTEX_STEP_STATUS_INVALID does not block idle detection');
  assert.equal(afterInvalid.turnKey, '9:msg-3');
});

test('PredictiveInput stores secret separately, caches per turnKey, and isolates account changes', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-predictive-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  settings.update({
    enablePredictiveInput: true,
    predictiveBaseUrl: 'https://apihub.agnes-ai.com/v1',
    predictiveModel: 'agnes-3.0-flash'
  });

  let currentEmail = 'one@example.test';
  let currentTurn = {
    idle: true,
    totalSteps: 4,
    turnKey: '4:msg-a',
    finishedAtMs: Date.now(),
    lastUserText: '修一下圆环',
    lastAssistantText: '已修复，需要运行浏览器回归测试吗？',
    previousUserText: '',
    previousAssistantText: ''
  };
  const fakeLs = {
    async call(method) {
      assert.equal(method, 'GetUserStatus');
      return { userStatus: { email: currentEmail } };
    },
    async recentTurn() {
      return currentTurn;
    }
  };

  let llmCalls = 0;
  let lastPayload = null;
  const service = new PredictiveInput({
    dataDir: tmp,
    settings,
    languageService: fakeLs,
    events: { log() {}, publish() {} },
    transport: async (endpoint, body, opts) => {
      llmCalls++;
      lastPayload = body;
      assert.equal(endpoint, 'https://apihub.agnes-ai.com/v1/chat/completions');
      assert.equal(body.model, 'agnes-3.0-flash');
      assert.equal(opts.apiKey, 'sk-test-secret-key-9999');
      return {
        status: 200,
        data: { choices: [{ message: { content: '好，运行浏览器回归测试' } }] },
        text: ''
      };
    }
  });

  // Unconfigured before setting key
  assert.equal((await service.suggest(CID)).state, 'unconfigured');
  assert.equal(llmCalls, 0);

  const status = service.setApiKey('sk-test-secret-key-9999');
  assert.equal(status.predictiveKeyConfigured, true);
  assert.equal(status.predictiveKeyMasked, 'sk-tes••••9999');
  assert.equal(JSON.stringify(settings.get()).includes('sk-test-secret-key-9999'), false, 'API key never enters settings.json');

  const first = await service.suggest(CID);
  assert.equal(first.state, 'ready');
  assert.equal(first.suggestion, '好，运行浏览器回归测试');
  assert.equal(llmCalls, 1);
  assert.equal(lastPayload.reasoning_effort, 'low', 'Default preset passes reasoning_effort=low');
  assert.equal(lastPayload.max_tokens, 512);

  // Repeated polls on same turn hit cache with zero extra LLM requests
  const second = await service.suggest(CID, first.turnKey);
  assert.equal(second.state, 'ready');
  assert.equal(second.suggestion, '好，运行浏览器回归测试');
  assert.equal(llmCalls, 1);

  // Account change clears cache
  currentEmail = 'two@example.test';
  await service.suggest(CID);
  assert.equal(llmCalls, 2);

  // Changing reasoningEffort + reset clears cache and omits reasoning_effort when set to empty string
  settings.update({ predictiveReasoningEffort: '' });
  service.reset();
  await service.suggest(CID);
  assert.equal(llmCalls, 3);
  assert.equal('reasoning_effort' in lastPayload, false, 'Empty reasoningEffort omits field');

  const connTest = await service.testConnection({ reasoningEffort: 'none' });
  assert.equal(connTest.ok, true);
  assert.equal(connTest.reasoningEffort, 'none');
  assert.equal(lastPayload.reasoning_effort, 'none');
  assert.equal(lastPayload.max_tokens, 120);
  assert.equal(connTest.sample, '好，运行浏览器回归测试');

  const truncated = new PredictiveInput({
    dataDir: tmp,
    settings,
    languageService: fakeLs,
    events: { log() {}, publish() {} },
    transport: async () => ({
      status: 200,
      data: { choices: [{ finish_reason: 'length', message: { content: '行，第1项顺手做了，抽 key 让' } }] },
      text: ''
    })
  });
  const cut = await truncated.testConnection();
  assert.equal(cut.ok, false, 'Length-truncated half sentence is never shown');
  assert.match(cut.error, /耗尽输出长度/);

  service.clearApiKey();
  assert.equal(service.keyStatus().predictiveKeyConfigured, false);
});

test('PredictiveInput skips historical stale sessions and predicts newly finished or fresh replies', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-predictive-fresh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  settings.update({ enablePredictiveInput: true });

  const OLD_ID = '22222222-2222-2222-2222-222222222222';
  const ACTIVE_ID = '33333333-3333-3333-3333-333333333333';
  const FRESH_ID = '44444444-4444-4444-4444-444444444444';
  const NO_TS_OLD_ID = '55555555-5555-5555-5555-555555555555';
  const fakeNow = 1_800_000_000_000;
  const turns = new Map([
    [OLD_ID, {
      idle: true,
      totalSteps: 10,
      turnKey: '10:old-msg',
      finishedAtMs: fakeNow - 10 * 60 * 1000, // 10 minutes ago
      lastUserText: '上次的问题',
      lastAssistantText: '上次已经解决。'
    }],
    [NO_TS_OLD_ID, {
      idle: true,
      totalSteps: 8,
      turnKey: '8:legacy-msg',
      finishedAtMs: null,
      lastUserText: '历史记录',
      lastAssistantText: '无时间戳的历史回复。'
    }],
    [ACTIVE_ID, {
      idle: false,
      totalSteps: 3,
      turnKey: null,
      finishedAtMs: null,
      lastUserText: '',
      lastAssistantText: ''
    }],
    [FRESH_ID, {
      idle: true,
      totalSteps: 6,
      turnKey: '6:fresh-msg',
      finishedAtMs: fakeNow - 30 * 1000, // 30s ago (within 2min window)
      lastUserText: '改好了吗',
      lastAssistantText: '刚刚改完，要跑测试吗？'
    }]
  ]);

  let llmCalls = 0;
  const service = new PredictiveInput({
    dataDir: tmp,
    settings,
    now: () => fakeNow,
    languageService: {
      async call() { return { userStatus: { email: 'dev@example.test' } }; },
      async recentTurn(id) { return turns.get(id); }
    },
    events: { log() {}, publish() {} },
    transport: async () => {
      llmCalls++;
      return { status: 200, data: { choices: [{ message: { content: '好，跑一下测试' } }] }, text: '' };
    }
  });
  service.setApiKey('sk-test-secret-key-9999');

  // 1. Opening a 10-minute-old conversation does NOT call LLM
  const staleRes = await service.suggest(OLD_ID);
  assert.equal(staleRes.state, 'stale');
  assert.equal(staleRes.turnKey, '10:old-msg');
  assert.equal(staleRes.suggestion, '');
  assert.equal(llmCalls, 0);

  // Repeated polls on old conversation stay stale with 0 LLM calls
  assert.equal((await service.suggest(OLD_ID, staleRes.turnKey)).state, 'stale');
  assert.equal(llmCalls, 0);

  // 2. Historical conversation without timestamp already idle on first sight also stays stale
  assert.equal((await service.suggest(NO_TS_OLD_ID)).state, 'stale');
  assert.equal(llmCalls, 0);

  // 3. Continuing the old conversation produces a new turnKey -> immediately predicts (even without timestamp)
  turns.set(OLD_ID, {
    idle: true,
    totalSteps: 12,
    turnKey: '12:new-msg',
    finishedAtMs: null,
    lastUserText: '继续改',
    lastAssistantText: '已改完，是否提交？'
  });
  const resumed = await service.suggest(OLD_ID, '10:old-msg');
  assert.equal(resumed.state, 'ready');
  assert.equal(resumed.turnKey, '12:new-msg');
  assert.equal(llmCalls, 1);

  // 4. Conversation observed while generating (waiting -> idle) predicts on completion even without timestamp
  assert.equal((await service.suggest(ACTIVE_ID)).state, 'waiting');
  assert.equal(llmCalls, 1);
  turns.set(ACTIVE_ID, {
    idle: true,
    totalSteps: 4,
    turnKey: '4:just-done',
    finishedAtMs: null,
    lastUserText: '执行构建',
    lastAssistantText: '构建通过，需要同步吗？'
  });
  const finished = await service.suggest(ACTIVE_ID);
  assert.equal(finished.state, 'ready');
  assert.equal(llmCalls, 2);

  // 5. Conversation finished 30s ago (within 2-minute fresh window) predicts on first open
  const fresh = await service.suggest(FRESH_ID);
  assert.equal(fresh.state, 'ready');
  assert.equal(llmCalls, 3);
});

test('CdpHub routes predictive-suggest and predictive-insert only for verified main-frame conversations', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const inserted = [];
  const received = [];
  let current;
  const pageUrl = `http://127.0.0.1:${server.address().port}/c/${CID}`;
  server.on('connection', socket => {
    current = socket;
    socket.on('message', raw => {
      const req = JSON.parse(raw);
      let result = {};
      if (req.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (req.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, auxData: { isDefault: true, frameId: 'main' } } } }));
      }
      if (req.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'pred-1' };
      if (req.method === 'Runtime.evaluate' && req.params.expression.startsWith('({ href:')) {
        result = { result: { value: { href: pageUrl, conversationId: CID, csrf: 'csrf_token_valid_123456' } } };
      } else if (req.method === 'Runtime.evaluate' && req.params.expression.includes('__easyagPredictive')) {
        received.push(req.params.expression);
      }
      if (req.method === 'Input.insertText') inserted.push(req.params.text);
      socket.send(JSON.stringify({ id: req.id, result }));
    });
  });
  const target = { type: 'page', url: pageUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  const hub = new CdpHub({
    source: () => 'void 0',
    onPredict: async id => ({ conversationId: id, state: 'ready', turnKey: '2:m1', suggestion: '提交当前修改' }),
    discover: async () => [target]
  });
  t.after(async () => {
    await hub.stop();
    for (const s of server.clients) s.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();

  const emit = (ctx, payload) => current.send(JSON.stringify({
    method: 'Runtime.bindingCalled',
    params: { name: hub.binding, executionContextId: ctx, payload: JSON.stringify(payload) }
  }));

  emit(99, { type: 'predictive-suggest', requestId: '1', conversationId: CID }); // untrusted context ignored
  emit(3, { type: 'predictive-suggest', requestId: '2', conversationId: CID });
  await new Promise(r => setTimeout(r, 30));
  emit(3, { type: 'predictive-suggest', requestId: '3', conversationId: CID }); // within 900ms window -> throttled release
  emit(3, { type: 'predictive-insert', conversationId: CID, text: '提交当前修改' });
  await new Promise(r => setTimeout(r, 50));

  assert.equal(received.length, 2);
  assert.match(received[0], /提交当前修改/);
  assert.match(received[1], /"state":"throttled"/);
  assert.deepEqual(inserted, ['提交当前修改']);
});

test('CdpHub releases predictive pending lock with unavailable when onPredict throws', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const received = [];
  let current;
  const pageUrl = `http://127.0.0.1:${server.address().port}/c/${CID}`;
  server.on('connection', socket => {
    current = socket;
    socket.on('message', raw => {
      const req = JSON.parse(raw);
      let result = {};
      if (req.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (req.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 5, auxData: { isDefault: true, frameId: 'main' } } } }));
      }
      if (req.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'pred-err' };
      if (req.method === 'Runtime.evaluate' && req.params.expression.startsWith('({ href:')) {
        result = { result: { value: { href: pageUrl, conversationId: CID, csrf: 'csrf_token_valid_123456' } } };
      } else if (req.method === 'Runtime.evaluate' && req.params.expression.includes('__easyagPredictive')) {
        received.push(req.params.expression);
      }
      socket.send(JSON.stringify({ id: req.id, result }));
    });
  });
  const target = { type: 'page', url: pageUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  const hub = new CdpHub({
    source: () => 'void 0',
    onPredict: async () => { throw new Error('network boom'); },
    discover: async () => [target]
  });
  t.after(async () => {
    await hub.stop();
    for (const s of server.clients) s.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();

  current.send(JSON.stringify({
    method: 'Runtime.bindingCalled',
    params: { name: hub.binding, executionContextId: 5, payload: JSON.stringify({ type: 'predictive-suggest', requestId: '9', conversationId: CID }) }
  }));
  await new Promise(r => setTimeout(r, 50));

  assert.equal(received.length, 1);
  assert.match(received[0], /"state":"unavailable"/);
});

test('PredictiveInput treats NONE sentinel on mid-workflow subagent handoff as empty and predicts once final turn arrives', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-predictive-none-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  settings.update({
    enablePredictiveInput: true,
    predictiveBaseUrl: 'https://apihub.agnes-ai.com/v1',
    predictiveModel: 'agnes-3.0-flash'
  });
  let currentTurn = {
    idle: true,
    totalSteps: 8,
    turnKey: '8:msg-subagent-wait',
    finishedAtMs: Date.now(),
    lastUserText: '生成成片并做质量审片',
    lastAssistantText: '独立审片子 Agent 已启动，正在审查；收到结论后按需修复并完成最终定稿。',
    previousUserText: '',
    previousAssistantText: ''
  };
  let modelCalls = 0;
  const pi = new PredictiveInput({
    dataDir: tmp,
    settings,
    languageService: {
      async call(method) {
        assert.equal(method, 'GetUserStatus');
        return { userStatus: { email: 'dev@example.test' } };
      },
      async recentTurn() { return currentTurn; }
    },
    events: { log() {}, publish() {} },
    transport: async (_url, body) => {
      modelCalls++;
      const isWaitTurn = body.messages[1].content.includes('独立审片子 Agent 已启动');
      return {
        status: 200,
        data: { choices: [{ message: { content: isWaitTurn ? 'NONE' : '导出最终成片并归档' } }] }
      };
    }
  });
  pi.setApiKey('sk-test-secret-1234567890');

  const midFirst = await pi.suggest(CID);
  assert.equal(midFirst.state, 'empty');
  assert.equal(midFirst.suggestion, '');
  assert.equal(midFirst.turnKey, '8:msg-subagent-wait');
  const midCached = await pi.suggest(CID, '8:msg-subagent-wait');
  assert.equal(midCached.state, 'empty');
  assert.equal(modelCalls, 1, 'Cached empty NONE turn must not re-call LLM');

  currentTurn = {
    ...currentTurn,
    totalSteps: 14,
    turnKey: '14:msg-final',
    finishedAtMs: Date.now(),
    lastAssistantText: '审片问题已全部修复并通过复检，成片已输出到交付目录。'
  };
  const finalRes = await pi.suggest(CID, '8:msg-subagent-wait');
  assert.equal(finalRes.state, 'ready');
  assert.equal(finalRes.suggestion, '导出最终成片并归档');
  assert.equal(modelCalls, 2);
});

test('PredictiveInput markActive preserves background parallel completions beyond 2min and isolates per-conversation cache', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-predictive-parallel-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  settings.update({ enablePredictiveInput: true });

  const BG_NEW = '66666666-6666-6666-6666-666666666666';
  const RESUMED_OLD = '77777777-7777-7777-7777-777777777777';
  let fakeNow = 1_800_000_000_000;
  const turns = new Map([
    [RESUMED_OLD, {
      idle: true,
      totalSteps: 10,
      turnKey: '10:10',
      finishedAtMs: fakeNow - 3 * 24 * 60 * 60 * 1000,
      lastUserText: '三天前的问题',
      lastAssistantText: '三天前的回答'
    }]
  ]);

  let llmCalls = 0;
  const service = new PredictiveInput({
    dataDir: tmp,
    settings,
    now: () => fakeNow,
    languageService: {
      async call() { return { userStatus: { email: 'dev@example.test' } }; },
      async recentTurn(id) { return turns.get(id); }
    },
    events: { log() {}, publish() {} },
    transport: async (_url, body) => {
      llmCalls++;
      const text = body.messages[1].content;
      const reply = text.includes('后台新建任务') ? '验收后台任务产物' : '提交恢复会话改动';
      return { status: 200, data: { choices: [{ message: { content: reply } }] }, text: '' };
    }
  });
  service.setApiKey('sk-test-parallel-9999');

  // 1. User submits in BG_NEW and immediately switches to another conversation;
  // BG_NEW finishes 2min later, and user only switches back 10min later (8min old > 2min window).
  assert.equal(service.markActive(BG_NEW), true);
  turns.set(BG_NEW, {
    idle: true,
    totalSteps: 10,
    turnKey: '10:10', // intentionally same fallback turnKey string as RESUMED_OLD to verify cache scoping
    finishedAtMs: fakeNow + 2 * 60 * 1000,
    lastUserText: '后台新建任务',
    lastAssistantText: '后台任务已完成，需要验收吗？'
  });
  fakeNow += 10 * 60 * 1000;
  const bgRes = await service.suggest(BG_NEW);
  assert.equal(bgRes.state, 'ready');
  assert.equal(bgRes.suggestion, '验收后台任务产物');
  assert.equal(llmCalls, 1);

  // 2. User opens 3-day-old RESUMED_OLD and immediately hits Enter (markActive),
  // an early poll before step 11 starts still sees the 3-day-old reply -> stays stale (0 LLM calls, no cache leak from BG_NEW).
  assert.equal(service.markActive(RESUMED_OLD), true);
  const earlyPoll = await service.suggest(RESUMED_OLD);
  assert.equal(earlyPoll.state, 'stale');
  assert.equal(earlyPoll.suggestion, '');
  assert.equal(llmCalls, 1);

  // Once RESUMED_OLD finishes its new turn 6min later and user switches back 12min later, it predicts normally.
  turns.set(RESUMED_OLD, {
    idle: true,
    totalSteps: 12,
    turnKey: '12:new-reply',
    finishedAtMs: fakeNow + 6 * 60 * 1000,
    lastUserText: '继续改造',
    lastAssistantText: '改造完成，要提交吗？'
  });
  fakeNow += 12 * 60 * 1000;
  const resumedRes = await service.suggest(RESUMED_OLD);
  assert.equal(resumedRes.state, 'ready');
  assert.equal(resumedRes.suggestion, '提交恢复会话改动');
  assert.equal(llmCalls, 2);
});

test('CdpHub isolates predictive busy/throttle per conversationId and forwards predictive-activity', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const CID_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const received = [];
  const activities = [];
  let current;
  let activeCid = CID;
  server.on('connection', socket => {
    current = socket;
    socket.on('message', raw => {
      const req = JSON.parse(raw);
      let result = {};
      if (req.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (req.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: true, frameId: 'main' } } } }));
      }
      if (req.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'pred-par' };
      if (req.method === 'Runtime.evaluate' && req.params.expression.startsWith('({ href:')) {
        const pageUrl = `http://127.0.0.1:${server.address().port}/c/${activeCid}`;
        result = { result: { value: { href: pageUrl, conversationId: activeCid, csrf: 'csrf_token_valid_123456' } } };
      } else if (req.method === 'Runtime.evaluate' && req.params.expression.includes('__easyagPredictive')) {
        received.push(req.params.expression);
      }
      socket.send(JSON.stringify({ id: req.id, result }));
    });
  });
  const target = { type: 'page', url: `http://127.0.0.1:${server.address().port}/c/${CID}`, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  const hub = new CdpHub({
    source: () => 'void 0',
    onPredict: async id => {
      if (id === CID) await new Promise(r => setTimeout(r, 120));
      return { conversationId: id, state: 'ready', turnKey: `2:${id.slice(0, 4)}`, suggestion: id === CID ? '会话A建议' : '会话B建议' };
    },
    onPredictActivity: id => activities.push(id),
    discover: async () => [target]
  });
  t.after(async () => {
    await hub.stop();
    for (const s of server.clients) s.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();

  const emit = payload => current.send(JSON.stringify({
    method: 'Runtime.bindingCalled',
    params: { name: hub.binding, executionContextId: 7, payload: JSON.stringify(payload) }
  }));

  emit({ type: 'predictive-activity', conversationId: CID_B });
  emit({ type: 'predictive-suggest', requestId: '1', conversationId: CID });
  await new Promise(r => setTimeout(r, 25));
  // User immediately switches sidebar to CID_B while CID is still awaiting LLM and within 900ms:
  activeCid = CID_B;
  emit({ type: 'predictive-suggest', requestId: '2', conversationId: CID_B });
  await new Promise(r => setTimeout(r, 160));

  assert.deepEqual(activities, [CID_B]);
  assert.equal(received.some(expr => expr.includes('"2"') && expr.includes('会话B建议')), true, 'Switched conversation is not throttled by previous conversation');
});

test('postChatCompletion prefers direct connection first, caches route affinity, and falls back bidirectionally on timeout/failure', async () => {
  resetRoutePreference();
  const order = [];

  // 1. Domestic/Cloudflare-accessible host (like apihub.agnes-ai.com): uses direct FIRST without touching proxy!
  const res1 = await postChatCompletion('https://apihub.agnes-ai.com/v1/chat/completions', { model: 'agnes-3.0-flash' }, {
    apiKey: 'sk-test',
    proxyPort: 7897,
    directImpl: async () => { order.push('direct-1'); return { status: 200, data: { ok: 1 }, text: '' }; },
    proxyImpl: async () => { order.push('proxy-1'); return { status: 200, data: { ok: 2 }, text: '' }; }
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(order, ['direct-1'], 'Proxy is bypassed when direct connection succeeds');

  // 2. Overseas blocked host: direct fails handshake -> automatically falls back to proxy and remembers proxy!
  order.length = 0;
  const res2 = await postChatCompletion('https://api.blocked-overseas.example/v1/chat/completions', { model: 'gpt-4o-mini' }, {
    apiKey: 'sk-test',
    proxyPort: 7897,
    directImpl: async () => { order.push('direct-fail'); throw new Error('预测直连握手超时'); },
    proxyImpl: async () => { order.push('proxy-ok'); return { status: 200, data: { via: 'proxy' }, text: '' }; }
  });
  assert.equal(res2.data.via, 'proxy');
  assert.deepEqual(order, ['direct-fail', 'proxy-ok']);

  // Next call to that blocked host goes straight to proxy (sticky route affinity):
  order.length = 0;
  await postChatCompletion('https://api.blocked-overseas.example/v1/chat/completions', { model: 'gpt-4o-mini' }, {
    apiKey: 'sk-test',
    proxyPort: 7897,
    directImpl: async () => { order.push('direct-unused'); return { status: 200, data: {}, text: '' }; },
    proxyImpl: async () => { order.push('proxy-cached'); return { status: 200, data: { via: 'proxy' }, text: '' }; }
  });
  assert.deepEqual(order, ['proxy-cached'], 'Subsequent requests reuse verified proxy route without re-probing direct');

  // If proxy later stalls/times out, automatically falls back to direct and flips affinity back to direct:
  order.length = 0;
  const res3 = await postChatCompletion('https://api.blocked-overseas.example/v1/chat/completions', { model: 'gpt-4o-mini' }, {
    apiKey: 'sk-test',
    proxyPort: 7897,
    directImpl: async () => { order.push('direct-rescued'); return { status: 200, data: { via: 'direct' }, text: '' }; },
    proxyImpl: async () => { order.push('proxy-stalled'); throw new Error('预测代理请求超时'); }
  });
  assert.equal(res3.data.via, 'direct');
  assert.deepEqual(order, ['proxy-stalled', 'direct-rescued']);
  resetRoutePreference();
});

test('PredictiveInput bounds stepWindows with LRU eviction', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-predictive-lru-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  settings.update({ enablePredictiveInput: true });

  const makeCid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  const seenWindows = [];
  const service = new PredictiveInput({
    dataDir: tmp,
    settings,
    now: () => 1_800_000_000_000,
    languageService: {
      async call() { return { userStatus: { email: 'dev@example.test' } }; },
      async recentTurn(id, _signal, stepWindow) {
        stepWindow.marker = stepWindow.marker || id;
        seenWindows.push({ id, stepWindow });
        return {
          idle: true,
          totalSteps: 2,
          turnKey: '2:old',
          finishedAtMs: 1_799_000_000_000,
          lastUserText: 'old',
          lastAssistantText: 'old reply'
        };
      }
    },
    events: { log() {}, publish() {} },
    transport: async () => { throw new Error('should not call model for stale turns'); }
  });
  service.setApiKey('sk-test-lru-9999');

  // Fill 64 entries: 1..64
  for (let i = 1; i <= 64; i++) {
    await service.suggest(makeCid(i));
  }
  assert.equal(service.stepWindows.size, 64);
  const win1Before = service.stepWindows.get(makeCid(1));

  // Touch entry 1 so entry 2 becomes the least-recently-used entry
  await service.suggest(makeCid(1));
  assert.equal(service.stepWindows.get(makeCid(1)), win1Before, 'LRU touch preserves the same stepWindow instance');

  // Adding entry 65 evicts entry 2 while keeping entry 1
  await service.suggest(makeCid(65));
  assert.equal(service.stepWindows.size, 64);
  assert.equal(service.stepWindows.has(makeCid(1)), true, 'Recently touched entry is retained');
  assert.equal(service.stepWindows.has(makeCid(2)), false, 'Least-recently-used entry is evicted');
  assert.equal(service.stepWindows.has(makeCid(65)), true, 'Newest entry is stored');
});
