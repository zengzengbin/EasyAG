const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { LanguageService } = require('../adapters/desktop/language-service');
const { ArchiveCleanup } = require('../features/archive-cleanup');
const { TokenUsage } = require('../features/token-usage');

function writeSizedFile(filePath, bytes, mtimeMs = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 65));
  if (mtimeMs !== null) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
    // 父目录 mtime 也固定，避免真实当前时间晚于用例 fakeNow 后被误判为“新近修改”。
    fs.utimesSync(path.dirname(filePath), dt, dt);
  }
}

test('LanguageService supports DeleteConversation and parent/archived ListConversations while keeping allowlist strict', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: body ? JSON.parse(body) : {} });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/GetUserStatus')) {
      res.end(JSON.stringify({ userStatus: { email: 'user@example.test' } }));
    } else if (req.url.endsWith('/ListConversations')) {
      res.end(JSON.stringify({ conversations: [], nextPageToken: '' }));
    } else if (req.url.endsWith('/DeleteConversation')) {
      res.end(JSON.stringify({}));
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
    processes: async () => [{ pid: 101, ports: new Set([port]), command: 'language_server' }],
    readLog: async () => ''
  });

  const parentId = '11111111-1111-1111-1111-111111111111';
  await ls.listConversations({ pageSize: 50, includeArchived: true, parentConversationId: parentId });
  await ls.deleteConversation(parentId.toUpperCase());
  await assert.rejects(() => ls.deleteConversation('not-a-guid'), /无效的对话 ID/);
  await assert.rejects(() => ls.conversationCall('CreateConversation', {}), /不支持的会话接口/);

  const listReq = requests.find(r => r.path === '/product.v1.ConversationService/ListConversations');
  assert.deepEqual(listReq.body, { pageSize: 50, includeArchived: true, parentConversationId: parentId });

  const delReq = requests.find(r => r.path === '/product.v1.ConversationService/DeleteConversation');
  assert.deepEqual(delReq.body, { conversationId: parentId });
});

test('ArchiveCleanup lists archived conversations with recursive descendant sizes, protections, and orphan brains', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-archive-cleanup-list-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeNow = Date.parse('2026-12-06T00:00:00Z');
  const oldTime = fakeNow - 2 * 60 * 60 * 1000;
  const freshTime = fakeNow - 60 * 1000;

  const ARCH_BIG = '11111111-1111-1111-1111-111111111111';
  const ARCH_CHILD = '11111111-2222-2222-2222-111111111111';
  const ARCH_GRANDCHILD = '11111111-3333-3333-3333-111111111111';
  const ARCH_SMALL = '22222222-2222-2222-2222-222222222222';
  const ARCH_OPEN = '33333333-3333-3333-3333-333333333333';
  const ARCH_PINNED = '44444444-4444-4444-4444-444444444444';
  const ACTIVE_CONV = '55555555-5555-5555-5555-555555555555';
  const ORPHAN_OLD = '66666666-6666-6666-6666-666666666666';
  const ORPHAN_FRESH = '77777777-7777-7777-7777-777777777777';

  // Conversations + brain disk files
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_BIG}.db`), 4000);
  writeSizedFile(path.join(tmp, 'brain', ARCH_BIG, 'scratch', 'a.bin'), 6000);
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_CHILD}.db`), 3000);
  writeSizedFile(path.join(tmp, 'brain', ARCH_CHILD, 'notes.md'), 5000);
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_GRANDCHILD}.db`), 2000);
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_SMALL}.db`), 1500);
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_OPEN}.db`), 9000);
  writeSizedFile(path.join(tmp, 'conversations', `${ARCH_PINNED}.db`), 8000);
  writeSizedFile(path.join(tmp, 'conversations', `${ACTIVE_CONV}.db`), 9999);
  // Orphans + non-GUID system dir
  writeSizedFile(path.join(tmp, 'brain', ORPHAN_OLD, 'scratch', 'old.bin'), 12000, oldTime);
  fs.utimesSync(path.join(tmp, 'brain', ORPHAN_OLD), new Date(oldTime), new Date(oldTime));
  writeSizedFile(path.join(tmp, 'brain', ORPHAN_FRESH, 'scratch', 'fresh.bin'), 8000, freshTime);
  writeSizedFile(path.join(tmp, 'brain', 'tempmediastorage', 'keep.bin'), 4096, oldTime);

  const svc = new ArchiveCleanup({
    dataDir: tmp,
    now: () => fakeNow,
    isRunning: () => true,
    activeConversationIds: async () => new Set([ARCH_OPEN]),
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return {
            conversations: [
              { id: ARCH_BIG, annotations: { title: '大归档会话', archived: true }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-20T00:00:00Z' } },
              { id: ARCH_SMALL, annotations: { archived: true }, state: { summary: '没有标题时回退摘要', runState: 'RUN_STATE_IDLE', updateTime: '2026-11-25T00:00:00Z' } },
              { id: ARCH_OPEN, annotations: { title: '正打开的归档', archived: true }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-21T00:00:00Z' } },
              { id: ARCH_PINNED, annotations: { title: '置顶归档', archived: true, pinned: true }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-11-22T00:00:00Z' } },
              { id: ACTIVE_CONV, annotations: { title: '活跃会话', archived: false }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-05T00:00:00Z' } }
            ],
            nextPageToken: ''
          };
        }
        if (parentConversationId === ARCH_BIG) {
          return {
            conversations: [{ id: ARCH_CHILD, annotations: {}, metadata: { parentConversationId: ARCH_BIG }, state: { runState: 'RUN_STATE_IDLE' } }],
            nextPageToken: ''
          };
        }
        if (parentConversationId === ARCH_CHILD) {
          return {
            conversations: [{ id: ARCH_GRANDCHILD, annotations: {}, metadata: { parentConversationId: ARCH_CHILD }, state: { runState: 'RUN_STATE_IDLE' } }],
            nextPageToken: ''
          };
        }
        return { conversations: [], nextPageToken: '' };
      }
    }
  });

  const res = await svc.listArchived();
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 4, 'excludes non-archived active conversation');
  // Sorted by totalBytes descending
  assert.equal(res.items[0].id, ARCH_BIG);
  assert.equal(res.items[0].childCount, 2, 'includes child and grandchild');
  assert.equal(res.items[0].dbBytes, 4000 + 3000 + 2000);
  assert.equal(res.items[0].brainBytes, 6000 + 5000);
  assert.equal(res.items[0].totalBytes, 20000);
  assert.equal(res.items[0].protected, false);

  const openItem = res.items.find(i => i.id === ARCH_OPEN);
  assert.equal(openItem.protected, true);
  assert.equal(openItem.protectedReason, '当前打开中');

  const pinnedItem = res.items.find(i => i.id === ARCH_PINNED);
  assert.equal(pinnedItem.protected, true);
  assert.equal(pinnedItem.protectedReason, '已置顶');

  const smallItem = res.items.find(i => i.id === ARCH_SMALL);
  assert.equal(smallItem.title, '没有标题时回退摘要');

  // Orphan brains: only ORPHAN_OLD qualifies (excludes ORPHAN_FRESH within 10min and non-GUID tempmediastorage)
  assert.equal(res.orphanBrains.length, 1);
  assert.equal(res.orphanBrains[0].id, ORPHAN_OLD);
  assert.equal(res.orphanBrains[0].sizeBytes, 12000);
  assert.equal(res.orphanTotalBytes, 12000);
});

test('ArchiveCleanup deletes descendants first, removes residual brain/lock files, preserves TokenUsage ledger, and enforces server-side guards', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-archive-cleanup-del-'));
  const ledgerDir = path.join(tmp, 'easyag-data');
  const agData = path.join(tmp, 'ag-data');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeNow = Date.parse('2026-12-06T00:00:00Z');
  const oldTime = fakeNow - 60 * 60 * 1000;

  const ROOT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const CHILD = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const ACTIVE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const LOCKED_DB = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const ORPHAN = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';

  // Seed files including a transcript.jsonl for TokenUsage ledger preservation check
  writeSizedFile(path.join(agData, 'conversations', `${ROOT}.db`), 5000);
  writeSizedFile(path.join(agData, 'conversations', `${ROOT}.db-wal`), 1000);
  writeSizedFile(path.join(agData, 'annotations', `${ROOT}.pbtxt`), 120);
  writeSizedFile(path.join(agData, 'presence', `${ROOT}.lock`), 16);
  const transcriptPath = path.join(agData, 'brain', ROOT, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-01T10:00:00Z',
    model: 'gemini-4-carbon-high',
    input_tokens: 1200,
    cache_read_tokens: 800,
    output_tokens: 400
  }) + '\n', 'utf8');
  writeSizedFile(path.join(agData, 'brain', ROOT, 'scratch', 'blob.bin'), 8000);

  writeSizedFile(path.join(agData, 'conversations', `${CHILD}.db`), 3000);
  writeSizedFile(path.join(agData, 'brain', CHILD, 'scratch', 'child.bin'), 4000);

  writeSizedFile(path.join(agData, 'conversations', `${ACTIVE}.db`), 2000);
  writeSizedFile(path.join(agData, 'brain', ACTIVE, 'keep.bin'), 2000);

  // LOCKED_DB simulates an official RPC returning OK while .db remains locked on disk
  writeSizedFile(path.join(agData, 'conversations', `${LOCKED_DB}.db`), 2500);
  writeSizedFile(path.join(agData, 'brain', LOCKED_DB, 'keep-if-db-remains.bin'), 3500);

  writeSizedFile(path.join(agData, 'brain', ORPHAN, 'scratch', 'junk.bin'), 7000, oldTime);
  fs.utimesSync(path.join(agData, 'brain', ORPHAN), new Date(oldTime), new Date(oldTime));

  const tokenUsage = new TokenUsage({ dataDir: ledgerDir, brainDir: path.join(agData, 'brain') });
  const deleteCalls = [];
  const logs = [];

  const svc = new ArchiveCleanup({
    dataDir: agData,
    now: () => fakeNow,
    isRunning: () => true,
    events: { log: (cat, msg) => logs.push(`${cat}:${msg}`) },
    syncTokenUsage: () => tokenUsage.collect(),
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return {
            conversations: [
              { id: ROOT, annotations: { title: '根会话', archived: true }, state: { runState: 'RUN_STATE_IDLE' } },
              { id: ACTIVE, annotations: { title: '活跃会话', archived: false }, state: { runState: 'RUN_STATE_IDLE' } },
              { id: LOCKED_DB, annotations: { title: '锁住的会话', archived: true }, state: { runState: 'RUN_STATE_IDLE' } }
            ],
            nextPageToken: ''
          };
        }
        if (parentConversationId === ROOT) {
          return {
            conversations: [{ id: CHILD, annotations: {}, metadata: { parentConversationId: ROOT }, state: { runState: 'RUN_STATE_IDLE' } }],
            nextPageToken: ''
          };
        }
        return { conversations: [], nextPageToken: '' };
      },
      async deleteConversation(id) {
        deleteCalls.push(id);
        // Simulate official RPC removing only .db (leaving brain/ and presence/ behind),
        // except LOCKED_DB where .db remains on disk.
        if (id !== LOCKED_DB) {
          fs.rmSync(path.join(agData, 'conversations', `${id}.db`), { force: true });
        }
        return {};
      }
    }
  });

  const res = await svc.deleteSelected({
    conversationIds: [ROOT, ACTIVE, LOCKED_DB, '../evil'],
    orphanBrainIds: [ORPHAN, ACTIVE]
  });

  assert.equal(res.ok, true, 'partial success stays ok=true with failed array');
  assert.equal(res.partial, true);
  assert.deepEqual(deleteCalls, [CHILD, ROOT, LOCKED_DB], 'deletes child before parent and never calls delete on active');
  assert.equal(res.deletedConversations, 2);
  assert.equal(res.deletedChildren, 1);
  assert.equal(res.deletedOrphans, 1);
  assert.ok(res.freedBytes > 25000, `expected >25KB freed, got ${res.freedBytes}`);

  // ROOT & CHILD residual artifacts fully gone
  assert.equal(fs.existsSync(path.join(agData, 'brain', ROOT)), false);
  assert.equal(fs.existsSync(path.join(agData, 'brain', CHILD)), false);
  assert.equal(fs.existsSync(path.join(agData, 'conversations', `${ROOT}.db-wal`)), false);
  assert.equal(fs.existsSync(path.join(agData, 'annotations', `${ROOT}.pbtxt`)), false);
  assert.equal(fs.existsSync(path.join(agData, 'presence', `${ROOT}.lock`)), false);
  assert.equal(fs.existsSync(path.join(agData, 'brain', ORPHAN)), false);

  // ACTIVE untouched and failed with server-side guard
  assert.equal(fs.existsSync(path.join(agData, 'conversations', `${ACTIVE}.db`)), true);
  assert.equal(fs.existsSync(path.join(agData, 'brain', ACTIVE)), true);
  assert.ok(res.failed.some(f => f.id === ACTIVE && /仅允许删除已归档/.test(f.error)));
  assert.ok(res.failed.some(f => f.id === ACTIVE && /仍关联现有会话/.test(f.error)));

  // LOCKED_DB: .db stayed on disk, so brain/ was NOT recklessly deleted and a warning was emitted
  assert.equal(fs.existsSync(path.join(agData, 'brain', LOCKED_DB)), true);
  assert.ok(res.warnings.some(w => w.includes(LOCKED_DB.slice(0, 8))));

  // Persistent TokenUsage ledger kept the ROOT conversation tokens even after brain/ROOT was deleted!
  const usageAfter = tokenUsage.collect();
  assert.equal(usageAfter.summary.totalTokens, 2400);
  assert.ok(logs.some(line => line.includes('彻底清理完成')));
});

function makeTreeFixture(t, prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

test('ArchiveCleanup treats a server that ignores parentConversationId as untrusted and never deletes unrelated conversations', async t => {
  const tmp = makeTreeFixture(t, 'easyag-archive-cleanup-filter-');
  const ROOT = 'aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa';
  const ACTIVE = 'bbbbbbbb-1111-1111-1111-bbbbbbbbbbbb';
  const PINNED = 'cccccccc-1111-1111-1111-cccccccccccc';
  for (const id of [ROOT, ACTIVE, PINNED]) writeSizedFile(path.join(tmp, 'conversations', `${id}.db`), 1000);
  const all = [
    { id: ROOT, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } },
    { id: ACTIVE, annotations: { archived: false }, state: { runState: 'RUN_STATE_IDLE' } },
    { id: PINNED, annotations: { archived: false, pinned: true }, state: { runState: 'RUN_STATE_IDLE' } }
  ];
  const deleteCalls = [];
  const svc = new ArchiveCleanup({
    dataDir: tmp,
    isRunning: () => true,
    languageService: {
      // Simulates a server that silently ignores the parent filter.
      async listConversations() { return { conversations: all, nextPageToken: '' }; },
      async deleteConversation(id) { deleteCalls.push(id); return {}; }
    }
  });

  const list = await svc.listArchived();
  assert.equal(list.ok, true);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].protected, true);
  assert.equal(list.items[0].protectedReason, '子会话校验失败');
  assert.equal(list.items[0].childCount, 0);

  const res = await svc.deleteSelected({ conversationIds: [ROOT] });
  assert.equal(res.ok, false);
  assert.deepEqual(deleteCalls, [], 'no conversation may be deleted when the child listing is untrusted');
  assert.ok(res.failed.some(f => f.id === ROOT && f.stage === 'children'));
});

test('ArchiveCleanup keeps the parent when a child deletion fails', async t => {
  const tmp = makeTreeFixture(t, 'easyag-archive-cleanup-childfail-');
  const ROOT = 'aaaaaaaa-2222-2222-2222-aaaaaaaaaaaa';
  const CHILD_OK = 'bbbbbbbb-2222-2222-2222-bbbbbbbbbbbb';
  const CHILD_BAD = 'cccccccc-2222-2222-2222-cccccccccccc';
  for (const id of [ROOT, CHILD_OK, CHILD_BAD]) writeSizedFile(path.join(tmp, 'conversations', `${id}.db`), 1000);
  const deleteCalls = [];
  const svc = new ArchiveCleanup({
    dataDir: tmp,
    isRunning: () => true,
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return { conversations: [{ id: ROOT, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } }] };
        }
        if (parentConversationId === ROOT) {
          return {
            conversations: [
              { id: CHILD_BAD, metadata: { parentConversationId: ROOT }, state: { runState: 'RUN_STATE_IDLE' } },
              { id: CHILD_OK, metadata: { parentConversationId: ROOT }, state: { runState: 'RUN_STATE_IDLE' } }
            ]
          };
        }
        return { conversations: [] };
      },
      async deleteConversation(id) {
        deleteCalls.push(id);
        if (id === CHILD_BAD) throw new Error('rpc boom');
        fs.rmSync(path.join(tmp, 'conversations', `${id}.db`), { force: true });
        return {};
      }
    }
  });

  const res = await svc.deleteSelected({ conversationIds: [ROOT] });
  assert.deepEqual(deleteCalls, [CHILD_OK, CHILD_BAD], 'stops before deleting the root');
  assert.equal(fs.existsSync(path.join(tmp, 'conversations', `${ROOT}.db`)), true);
  assert.equal(fs.existsSync(path.join(tmp, 'conversations', `${CHILD_BAD}.db`)), true);
  assert.equal(res.deletedConversations, 0);
  assert.equal(res.deletedChildren, 1);
  assert.equal(res.ok, true);
  assert.equal(res.partial, true);
  assert.ok(res.failed.some(f => f.id === CHILD_BAD && f.stage === 'rpc'));
  assert.ok(res.failed.some(f => f.id === ROOT && f.stage === 'children' && /保留父会话/.test(f.error)));
});

test('ArchiveCleanup refuses to delete trees whose descendants exceed the enumeration limits', async t => {
  const tmp = makeTreeFixture(t, 'easyag-archive-cleanup-limit-');
  const WIDE = 'aaaaaaaa-3333-3333-3333-aaaaaaaaaaaa';
  const DEEP = 'bbbbbbbb-3333-3333-3333-bbbbbbbbbbbb';
  writeSizedFile(path.join(tmp, 'conversations', `${WIDE}.db`), 1000);
  writeSizedFile(path.join(tmp, 'conversations', `${DEEP}.db`), 1000);
  const guid = (tag, n) => `${tag}-0000-0000-0000-${String(n).padStart(12, '0')}`;
  const wideChildren = Array.from({ length: 101 }, (_, i) => ({
    id: guid('dddddddd', i), metadata: { parentConversationId: WIDE }, state: { runState: 'RUN_STATE_IDLE' }
  }));
  // DEEP chain: DEEP -> L1 -> ... -> L7 (7 levels below root, limit is 6)
  const chain = [DEEP, ...Array.from({ length: 7 }, (_, i) => guid('eeeeeeee', i + 1))];
  const deleteCalls = [];
  const svc = new ArchiveCleanup({
    dataDir: tmp,
    isRunning: () => true,
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return {
            conversations: [
              { id: WIDE, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } },
              { id: DEEP, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } }
            ]
          };
        }
        if (parentConversationId === WIDE) return { conversations: wideChildren };
        const idx = chain.indexOf(parentConversationId);
        if (idx >= 0 && idx < chain.length - 1) {
          return { conversations: [{ id: chain[idx + 1], metadata: { parentConversationId }, state: { runState: 'RUN_STATE_IDLE' } }] };
        }
        return { conversations: [] };
      },
      async deleteConversation(id) { deleteCalls.push(id); return {}; }
    }
  });

  const list = await svc.listArchived();
  const byId = new Map(list.items.map(i => [i.id, i]));
  assert.equal(byId.get(WIDE).protected, true);
  assert.equal(byId.get(WIDE).protectedReason, '子会话过多');
  assert.equal(byId.get(DEEP).protected, true);
  assert.equal(byId.get(DEEP).protectedReason, '子会话层级过深');

  const res = await svc.deleteSelected({ conversationIds: [WIDE, DEEP] });
  assert.equal(res.ok, false);
  assert.deepEqual(deleteCalls, []);
  assert.equal(res.failed.filter(f => f.stage === 'children').length, 2);
});

test('LanguageService errors carry sanitized HTTP/Connect detail without changing the user-facing message', async t => {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.url.endsWith('/GetUserStatus')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ userStatus: { email: 'user@example.test' } }));
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'internal', message: 'trajectory not found\nfor id' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const ls = new LanguageService({
    profile: 'ignored',
    getCsrf: () => 'csrf_session_token_abcdef123456',
    processes: async () => [{ pid: 101, ports: new Set([port]), command: 'language_server' }],
    readLog: async () => ''
  });
  const error = await ls.listConversations({ includeArchived: true }).then(() => null, e => e);
  assert.ok(error);
  assert.equal(error.message, '当前 AG 统计接口不可用');
  assert.equal(error.detail, 'HTTP 500 internal: trajectory not found for id');
  assert.ok(!error.detail.includes('csrf_session_token'));
});

test('ArchiveCleanup exposes where and why a descendant query failed as protectedDetail', async t => {
  const tmp = makeTreeFixture(t, 'easyag-archive-cleanup-detail-');
  const ROOT = 'aaaaaaaa-4444-4444-4444-aaaaaaaaaaaa';
  const CHILD = 'bbbbbbbb-4444-4444-4444-bbbbbbbbbbbb';
  writeSizedFile(path.join(tmp, 'conversations', `${ROOT}.db`), 1000);
  const svc = new ArchiveCleanup({
    dataDir: tmp,
    isRunning: () => true,
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return { conversations: [{ id: ROOT, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } }] };
        }
        if (parentConversationId === ROOT) {
          return { conversations: [{ id: CHILD, metadata: { parentConversationId: ROOT }, state: { runState: 'RUN_STATE_IDLE' } }] };
        }
        const error = new Error('当前 AG 统计接口不可用');
        error.detail = 'HTTP 500 internal: boom';
        throw error;
      }
    }
  });
  const list = await svc.listArchived();
  const item = list.items[0];
  assert.equal(item.protected, true);
  assert.equal(item.protectedReason, '子会话查询失败');
  assert.equal(item.protectedDetail, '查询第 1 层子会话 bbbbbbbb 的下级：当前 AG 统计接口不可用：HTTP 500 internal: boom');
});

test('ArchiveCleanup caps concurrent child queries, caches archived trees for listing, and always re-enumerates live before deleting', async t => {
  const tmp = makeTreeFixture(t, 'easyag-archive-cleanup-speed-');
  const roots = Array.from({ length: 10 }, (_, i) => `aaaaaaaa-5555-5555-5555-${String(i).padStart(12, '0')}`);
  const CHILD = 'bbbbbbbb-5555-5555-5555-bbbbbbbbbbbb';
  for (const id of roots) writeSizedFile(path.join(tmp, 'conversations', `${id}.db`), 100);
  writeSizedFile(path.join(tmp, 'conversations', `${CHILD}.db`), 100);
  const updateTimes = new Map(roots.map(id => [id, '2026-11-01T00:00:00Z']));
  let active = 0;
  let peak = 0;
  const childQueries = [];
  let nowMs = Date.parse('2026-12-06T00:00:00Z');
  const svc = new ArchiveCleanup({
    dataDir: tmp,
    now: () => nowMs,
    isRunning: () => true,
    languageService: {
      async listConversations({ parentConversationId }) {
        if (!parentConversationId) {
          return {
            conversations: roots.map(id => ({
              id, annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE', updateTime: updateTimes.get(id) }
            }))
          };
        }
        childQueries.push(parentConversationId);
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 15));
        active--;
        if (parentConversationId === roots[0]) {
          return { conversations: [{ id: CHILD, metadata: { parentConversationId: roots[0] }, state: { runState: 'RUN_STATE_IDLE' } }] };
        }
        return { conversations: [] };
      },
      async deleteConversation(id) {
        fs.rmSync(path.join(tmp, 'conversations', `${id}.db`), { force: true });
        return {};
      }
    }
  });

  const first = await svc.listArchived();
  assert.equal(first.ok, true);
  assert.equal(childQueries.length, 11, 'one query per root plus one for the child');
  assert.ok(peak > 1 && peak <= 4, `peak concurrency ${peak} must be within 2..4`);
  assert.equal(first.items.find(i => i.id === roots[0]).childCount, 1);

  childQueries.length = 0;
  const second = await svc.listArchived();
  assert.equal(childQueries.length, 0, 'unchanged archived trees come from cache');
  assert.equal(second.items.find(i => i.id === roots[0]).childCount, 1);

  updateTimes.set(roots[1], '2026-12-01T00:00:00Z');
  childQueries.length = 0;
  await svc.listArchived();
  assert.deepEqual(childQueries, [roots[1]], 'only the root whose updateTime changed is rescanned');

  nowMs += 31 * 60 * 1000;
  childQueries.length = 0;
  await svc.listArchived();
  assert.equal(childQueries.length, 11, 'TTL expiry forces a full rescan');

  childQueries.length = 0;
  const res = await svc.deleteSelected({ conversationIds: [roots[0]] });
  assert.equal(res.deletedConversations, 1);
  assert.equal(res.deletedChildren, 1);
  assert.deepEqual(childQueries.slice(0, 2), [roots[0], CHILD], 'deletion re-enumerates live even though the tree was cached');
});
