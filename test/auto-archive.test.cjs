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
const { AutoArchive } = require('../features/auto-archive');

const DAY_MS = 24 * 60 * 60 * 1000;

test('LanguageService listConversations and archiveConversation strictly enforce ConversationService contract', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({
      path: req.url,
      headers: req.headers,
      body: body ? JSON.parse(body) : {}
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email: 'user@example.test' } }));
    } else if (req.url.endsWith('/ListConversations')) {
      res.end(JSON.stringify({ conversations: [{ id: '11111111-1111-1111-1111-111111111111' }], nextPageToken: '' }));
    } else if (req.url.endsWith('/UpdateConversation')) {
      res.end(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111', annotations: { archived: true } }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  const ls = new LanguageService({
    profile: 'ignored',
    getCsrf: () => 'csrf_session_token_abcdef123456',
    processes: async () => [{ pid: 100, ports: new Set([port]), command: 'language_server' }],
    readLog: async () => ''
  });

  const listed = await ls.listConversations({ pageSize: 50, pageToken: 'tok-1' });
  assert.equal(listed.conversations.length, 1);

  await ls.archiveConversation('11111111-1111-1111-1111-111111111111');
  await assert.rejects(() => ls.archiveConversation('not-a-guid'), /无效的对话 ID/);
  await assert.rejects(() => ls.conversationCall('DeleteConversation', { conversationId: '11111111-1111-1111-1111-111111111111' }), /不支持的会话接口/);
  await assert.rejects(() => ls.conversationCall('CreateConversation', {}), /不支持的会话接口/);

  const listReq = requests.find(r => r.path === '/product.v1.ConversationService/ListConversations');
  assert.ok(listReq);
  assert.equal(listReq.headers['x-antigravity-csrf-token'], 'csrf_session_token_abcdef123456');
  assert.equal(listReq.headers['x-codeium-csrf-token'], 'csrf_session_token_abcdef123456');
  assert.deepEqual(listReq.body, { pageSize: 50, includeArchived: false, pageToken: 'tok-1' });

  const archiveReq = requests.find(r => r.path === '/product.v1.ConversationService/UpdateConversation');
  assert.ok(archiveReq);
  assert.deepEqual(archiveReq.body, {
    conversationId: '11111111-1111-1111-1111-111111111111',
    annotations: { archived: true }
  });
});

test('CdpHub captures sessionCsrf immediately on inject and collects activeConversationIds across windows', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const openCid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  server.on('connection', socket => {
    socket.on('message', raw => {
      const req = JSON.parse(raw);
      let result = {};
      if (req.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (req.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 's-1' };
      if (req.method === 'Runtime.evaluate' && req.params.expression === 'return-csrf') {
        result = { result: { value: 'early_home_csrf_token_123456' } };
      } else if (req.method === 'Runtime.evaluate' && req.params.expression.includes('cid:')) {
        result = { result: { value: { cid: openCid, csrf: 'refreshed_csrf_token_654321' } } };
      }
      socket.send(JSON.stringify({ id: req.id, result }));
    });
  });
  const target = { type: 'page', url: `http://127.0.0.1:${server.address().port}/`, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  const hub = new CdpHub({
    source: () => 'return-csrf',
    discover: async () => [target]
  });
  t.after(async () => {
    await hub.stop();
    for (const s of server.clients) s.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();
  assert.equal(hub.sessionCsrf, 'early_home_csrf_token_123456', 'CSRF captured right on Home screen attach');

  const ids = await hub.activeConversationIds();
  assert.deepEqual([...ids], [openCid]);
  assert.equal(hub.sessionCsrf, 'refreshed_csrf_token_654321');
});

test('AutoArchive paginates, soft-archives only idle conversations past threshold, and protects pinned/starred/running/open/child items', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-auto-archive-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const settings = createSettings(path.join(tmp, 'settings.json'));
  const fakeNow = Date.parse('2026-11-29T12:00:00Z');
  const isoAgo = days => new Date(fakeNow - days * DAY_MS).toISOString();

  const OLD_ELIGIBLE_1 = '11111111-1111-1111-1111-111111111111';
  const OLD_ELIGIBLE_2 = '22222222-2222-2222-2222-222222222222';
  const RECENT_5D = '33333333-3333-3333-3333-333333333333';
  const OLD_PINNED = '44444444-4444-4444-4444-444444444444';
  const OLD_STARRED = '55555555-5555-5555-5555-555555555555';
  const OLD_RUNNING = '66666666-6666-6666-6666-666666666666';
  const OLD_OPEN_NOW = '77777777-7777-7777-7777-777777777777';
  const OLD_CHILD = '88888888-8888-8888-8888-888888888888';
  const OLD_NO_TIME = '99999999-9999-9999-9999-999999999999';

  const archivedCalls = [];
  const logs = [];
  let running = true;
  const service = new AutoArchive({
    settings,
    now: () => fakeNow,
    isRunning: () => running,
    activeConversationIds: async () => new Set([OLD_OPEN_NOW]),
    events: { log: (cat, msg) => logs.push(`${cat}:${msg}`) },
    languageService: {
      async listConversations({ pageToken }) {
        if (!pageToken) {
          return {
            conversations: [
              { id: OLD_ELIGIBLE_1, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(15) } },
              { id: RECENT_5D, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(5) } },
              { id: OLD_PINNED, annotations: { pinned: true }, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(40) } },
              { id: OLD_STARRED, annotations: { starred: true }, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(40) } },
              { id: OLD_RUNNING, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_RUNNING', updateTime: isoAgo(20) } }
            ],
            nextPageToken: 'page-2'
          };
        }
        return {
          conversations: [
            { id: OLD_OPEN_NOW, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(30) } },
            { id: OLD_CHILD, annotations: {}, metadata: { parentConversationId: OLD_PINNED }, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(30) } },
            { id: OLD_NO_TIME, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_IDLE' } },
            { id: OLD_ELIGIBLE_2, annotations: {}, metadata: {}, state: { runState: 'RUN_STATE_IDLE', updateTime: isoAgo(14.1) } }
          ],
          nextPageToken: 'page-2' // duplicate token stops pagination safely
        };
      },
      async archiveConversation(id) {
        archivedCalls.push(id);
        return { id, annotations: { archived: true } };
      }
    }
  });

  // 1. Default autoArchiveDays = 0: auto pass skips silently, manual pass returns readable error
  const offAuto = await service.run({ manual: false });
  assert.equal(offAuto.skipped, 'disabled');
  const offManual = await service.run({ manual: true });
  assert.equal(offManual.ok, false);
  assert.match(offManual.error, /7 \/ 14 \/ 30/);

  // 2. When AG is not running: manual pass returns clear guidance
  settings.update({ autoArchiveDays: 14 });
  running = false;
  const stoppedManual = await service.run({ manual: true });
  assert.equal(stoppedManual.ok, false);
  assert.match(stoppedManual.error, /启动 Antigravity/);

  // 3. Running with 14-day threshold: archives ONLY the 2 eligible conversations across both pages
  running = true;
  const pass = await service.run({ manual: true });
  assert.equal(pass.ok, true);
  assert.equal(pass.scanned, 9);
  assert.equal(pass.archived, 2);
  assert.equal(pass.protectedCount, 4, 'pinned + starred + running + open counted as protected');
  assert.deepEqual(archivedCalls, [OLD_ELIGIBLE_1, OLD_ELIGIBLE_2]);
  assert.equal(service.status().autoArchiveLastCount, 2);
  assert.ok(logs.some(line => line.includes('已软归档 2 个超过 14 天未活跃的会话')));

  // 4. scheduleAfterConnect runs strictly as a one-shot timer without recurring interval polling
  let listCalls = 0;
  const oneShot = new AutoArchive({
    settings,
    isRunning: () => true,
    languageService: {
      async listConversations() { listCalls++; return { conversations: [], nextPageToken: '' }; },
      async archiveConversation() {}
    }
  });
  oneShot.scheduleAfterConnect(20);
  assert.equal('intervalTimer' in oneShot, false, 'No recurring background interval timer');
  await new Promise(r => setTimeout(r, 90));
  assert.equal(listCalls, 1, 'One-shot connect check fires exactly once');
  oneShot.stop();
});
