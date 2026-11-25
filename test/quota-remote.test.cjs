const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  QuotaRemote,
  refreshAccessToken,
  fetchQuotaSummary,
  normalizeQuotaSummary,
  normalizeModels,
  buildQuotaView,
  finiteFraction,
  timestampIso
} = require('../features/quota-remote');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeAccounts({ tokens = {}, accounts = [] } = {}) {
  return {
    list: async () => ({ supported: true, current: null, accounts }),
    tokenFor: async id => {
      if (!(id in tokens)) throw new Error('未知账号');
      return { refreshToken: tokens[id], source: 'profile' };
    }
  };
}

const MODELS = {
  models: {
    'gemini-3-pro': { displayName: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.64, resetTime: '2026-11-25T00:00:00Z' } },
    'claude-sonnet-4.5': { displayName: 'Claude Sonnet 4.5', quotaInfo: { remainingFraction: 0.05, resetTime: '2026-11-30T00:00:00Z' } },
    'internal-model': { displayName: 'Internal', quotaInfo: { remainingFraction: 0.9 } },
    'gemini-broken': { displayName: 'No quota' }
  }
};

const SUMMARY = {
  groups: [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-5h', window: 'FIVE_HOURS', remainingFraction: 0.72, resetTime: '2026-11-25T00:00:00Z' },
      { bucketId: 'gemini-week', window: 'WEEKLY', remainingFraction: 0.31, resetTime: '2026-11-30T00:00:00Z' }
    ] },
    { displayName: 'Claude', buckets: [
      { bucketId: 'claude-week', window: 'WEEKLY', remainingFraction: 0.05, resetTime: '2026-11-30T00:00:00Z' }
    ] }
  ]
};

function mockPost(routes) {
  const calls = [];
  const post = async (url, body, opts = {}) => {
    calls.push({ url, body, auth: opts.headers?.Authorization });
    const route = Object.keys(routes).find(key => url.endsWith(key));
    if (!route) return { status: 404, data: null, text: '' };
    const value = routes[route];
    return typeof value === 'function' ? value({ url, body, headers: opts.headers }) : value;
  };
  post.calls = calls;
  return post;
}

test('normalization handles camelCase and snake_case, clamps fractions, unwraps response', () => {
  const normalized = normalizeQuotaSummary({ response: { groups: [
    { display_name: 'G', buckets: [{ bucket_id: 'b', remaining_fraction: 1.4, reset_time: '2026-11-30T00:00:00Z' }] },
    { displayName: 'H', buckets: [{ bucketId: 'c', remainingFraction: '0.5' }] }
  ] } });
  assert.equal(normalized.groups.length, 2);
  assert.equal(normalized.groups[0].buckets[0].remainingFraction, 1);
  assert.equal(normalized.groups[0].buckets[0].resetAt, '2026-11-30T00:00:00.000Z');
  assert.equal(normalized.groups[1].buckets[0].remainingFraction, 0.5);
  assert.equal(normalizeQuotaSummary({}).groups.length, 0);
  assert.equal(normalizeQuotaSummary(null).groups.length, 0);
  assert.equal(finiteFraction(-0.2), 0);
  assert.equal(finiteFraction('junk'), null);
  assert.equal(timestampIso({ seconds: 1000, nanos: 500000000 }), new Date(1000500).toISOString());
});

test('normalizeModels keeps tracked models with quota, filters untracked/empty', () => {
  const models = normalizeModels(MODELS);
  assert.equal(models.length, 2);
  assert.equal(models[0].name, 'Claude Sonnet 4.5'); // sorted by name
  assert.equal(models[1].name, 'Gemini 3 Pro');
  assert.equal(models[1].remainingFraction, 0.64);
  assert.equal(normalizeModels({}).length, 0);
  assert.equal(normalizeModels(null).length, 0);
});

test('proto3 zero-omission: quotaInfo with resetTime but no remainingFraction means exhausted', () => {
  const models = normalizeModels({ models: {
    'gemini-dead': { displayName: 'Gemini Dead', quotaInfo: { resetTime: '2026-11-25T00:00:00Z' } },
    'gemini-unknown': { displayName: 'No info', quotaInfo: {} },
    'claude-dead': { displayName: 'Claude Dead', quotaInfo: { resetTime: '2026-11-25T00:00:00Z' } }
  } });
  assert.equal(models.length, 2); // 无 fraction 且无 resetTime 的才是"未知"被过滤
  assert.equal(models.find(m => m.name === 'Gemini Dead').remainingFraction, 0);
  const view = buildQuotaView({ models });
  assert.equal(view.find(e => e.family === 'gemini').fiveHour.remainingFraction, 0);
  assert.equal(view.find(e => e.family === 'claude-gpt').fiveHour.remainingFraction, 0);
});

test('quota requests hit daily-cloudcode endpoints, never prod', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const seen = [];
  const post = async (url, body) => {
    seen.push(url);
    if (url.includes('/token')) return { status: 200, data: { access_token: 'AT' } };
    if (url.includes('loadCodeAssist')) return { status: 200, data: { cloudaicompanionProject: 'p' } };
    if (url.includes('retrieveUserQuotaSummary')) return { status: 200, data: SUMMARY };
    return { status: 200, data: MODELS };
  };
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post });
  await quota.refresh();
  const quotaCalls = seen.filter(u => u.includes('QuotaSummary') || u.includes('AvailableModels'));
  assert.equal(quotaCalls.length, 2);
  assert.ok(quotaCalls.every(u => u.startsWith('https://daily-cloudcode-pa.googleapis.com')));
  // daily 失败时落到 sandbox，仍不碰 prod
  const flaky = [];
  const post2 = async (url) => {
    flaky.push(url);
    if (url.includes('/token')) return { status: 200, data: { access_token: 'AT' } };
    if (url.includes('loadCodeAssist')) return { status: 200, data: {} };
    if (url.includes('daily-cloudcode-pa.googleapis.com')) return { status: 500, data: null };
    return { status: 200, data: SUMMARY };
  };
  const quota2 = new QuotaRemote({ accounts, dataDir, events: null, post: post2 });
  await quota2.refresh();
  const summaryCalls = flaky.filter(u => u.includes('QuotaSummary'));
  assert.deepEqual(summaryCalls.map(u => new URL(u).hostname), [
    'daily-cloudcode-pa.googleapis.com',
    'daily-cloudcode-pa.sandbox.googleapis.com'
  ]);
});

test('buildQuotaView folds groups and models into 2 rows × 5h/weekly', () => {
  const view = buildQuotaView({ groups: normalizeQuotaSummary(SUMMARY).groups, models: normalizeModels(MODELS) });
  assert.equal(view.length, 2);
  const gemini = view.find(e => e.family === 'gemini');
  const shared = view.find(e => e.family === 'claude-gpt');
  assert.equal(gemini.fiveHour.remainingFraction, 0.64); // min(0.72 group, 0.64 model)
  assert.equal(gemini.weekly.remainingFraction, 0.31);
  assert.equal(gemini.weekly.resetAt, '2026-11-30T00:00:00.000Z');
  assert.equal(shared.fiveHour.remainingFraction, 0.05);  // from per-model quota
  assert.equal(shared.weekly.remainingFraction, 0.05);    // Claude/GPT 共用一行
  // 未知家族与空输入被过滤
  assert.equal(buildQuotaView({ groups: [{ name: 'Other', buckets: [{ id: 'x', window: 'WEEKLY', remainingFraction: 0.1 }] }] }).length, 0);
  assert.deepEqual(buildQuotaView({}), []);
});

test('refreshAccessToken posts form body and maps invalid_grant to a readable error', async () => {
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT-1', expires_in: 3600 } }
  });
  const token = await refreshAccessToken('RT-1', { post });
  assert.equal(token, 'AT-1');
  assert.match(post.calls[0].body, /refresh_token=RT-1/);
  assert.match(post.calls[0].body, /grant_type=refresh_token/);
  await assert.rejects(
    refreshAccessToken('RT-DEAD', { post: mockPost({ '/token': { status: 400, data: { error: 'invalid_grant' } } }) }),
    /登录凭证已失效/
  );
  await assert.rejects(
    refreshAccessToken('RT-X', { post: mockPost({ '/token': { status: 500, data: null } }) }),
    /凭证刷新失败/
  );
});

test('fetchQuotaSummary retries without project on 403 and reports auth failures', async () => {
  const post = mockPost({
    ':retrieveUserQuotaSummary': ({ body }) => JSON.stringify(body) === '{}'
      ? { status: 200, data: SUMMARY }
      : { status: 403, data: { error: 'denied' } }
  });
  const data = await fetchQuotaSummary('AT', 'proj-1', { post });
  assert.equal(data.groups.length, 2);
  assert.equal(post.calls.length, 2);
  await assert.rejects(
    fetchQuotaSummary('AT', null, { post: mockPost({ ':retrieveUserQuotaSummary': { status: 401, data: null } }) }),
    /令牌被拒绝/
  );
});

test('collectAll refreshes every account, caches snapshots and isolates failures', async t => {
  const dataDir = tmpDir(t);
  const events = { log: () => {}, publish: () => {} };
  const accounts = fakeAccounts({
    tokens: { 'a@x.com': 'RT-A', 'b@x.com': 'RT-BAD' },
    accounts: [
      { id: 'a@x.com', email: 'a@x.com' },
      { id: 'b@x.com', email: 'b@x.com' }
    ]
  });
  const post = mockPost({
    '/token': ({ body }) => body.includes('RT-BAD')
      ? { status: 400, data: { error: 'invalid_grant' } }
      : { status: 200, data: { access_token: 'AT-A' } },
    ':loadCodeAssist': { status: 200, data: { cloudaicompanionProject: 'proj' } },
    ':retrieveUserQuotaSummary': { status: 200, data: SUMMARY },
    ':fetchAvailableModels': { status: 200, data: MODELS }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events, post, minIntervalMs: 0 });
  const result = await quota.refresh();
  assert.equal(result.total, 2);
  assert.equal(result.failed, 1);
  const live = quota.cached('a@x.com');
  assert.equal(live.view.length, 2);
  assert.equal(live.view.find(e => e.family === 'gemini').fiveHour.remainingFraction, 0.64);
  assert.ok(Date.parse(live.sampledAt));
  const dead = quota.cached('b@x.com');
  assert.match(dead.error, /登录凭证已失效/);
  // 缓存已落盘且 API 输出不含 token
  const raw = fs.readFileSync(path.join(dataDir, 'quota-cache.json'), 'utf8');
  assert.doesNotMatch(raw, /RT-A|AT-A|refresh_token|access_token/);
  // decorate 把快照挂到账号行
  const state = quota.decorate(await accounts.list());
  assert.equal(state.accounts[0].quota.view.length, 2);
  assert.equal(state.accounts[1].quota.error, dead.error);
  // tokenFor 未被要求暴露到 API：只有 id/email 进出
  assert.deepEqual(Object.keys(post.calls[2]), ['url', 'body', 'auth']);
  assert.equal(post.calls.find(c => c.url.includes('retrieveUserQuotaSummary')).auth, 'Bearer AT-A');
  // 并发刷新合并为一个任务
  const second = quota.refresh();
  assert.equal(second, quota.pending ?? second);
  // access_token 内存缓存：同一会话再刷一次，成功的账号不再换 token
  // （失败的 b@x.com 无缓存可复用，仍会再换一次——凭证类错误本就该重试）
  const tokenCallsBefore = post.calls.filter(c => c.url.includes('/token') && c.body.includes('RT-A')).length;
  await quota.refresh();
  assert.equal(post.calls.filter(c => c.url.includes('/token') && c.body.includes('RT-A')).length, tokenCallsBefore);
});

test('refresh is throttled to minIntervalMs and reports the cooldown via decorate', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  let now = 1_000_000;
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT' } },
    ':loadCodeAssist': { status: 200, data: {} },
    ':retrieveUserQuotaSummary': { status: 200, data: SUMMARY }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post, now: () => now });
  const first = await quota.refresh();
  assert.equal(first.total, 1);
  assert.ok(!first.throttled);
  const callsAfterFirst = post.calls.length;
  // 默认 60s 冷却：窗口内再刷不发任何网络请求，返回上一次的结果
  now += 20_000;
  const second = await quota.refresh();
  assert.equal(second.throttled, true);
  assert.equal(second.total, 1);
  assert.ok(second.retryAfterMs > 0 && second.retryAfterMs <= 40_000);
  assert.equal(post.calls.length, callsAfterFirst);
  assert.equal(quota.retryAfterMs(), second.retryAfterMs);
  const state = quota.decorate(await accounts.list());
  assert.equal(state.quotaRetryAfterMs, second.retryAfterMs);
  // 冷却结束后正常放行
  now += 45_000;
  assert.equal(quota.retryAfterMs(), 0);
  const third = await quota.refresh();
  assert.ok(!third.throttled);
  assert.ok(post.calls.length > callsAfterFirst);
});

test('collectAll works when project lookup fails (quota queried without project)', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT' } },
    ':loadCodeAssist': { status: 500, data: null },
    ':retrieveUserQuotaSummary': ({ body }) => {
      assert.deepEqual(body, {});
      return { status: 200, data: SUMMARY };
    },
    ':fetchAvailableModels': { status: 200, data: MODELS }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post });
  const result = await quota.refresh();
  assert.equal(result.failed, 0);
  const snap = quota.cached('a@x.com');
  assert.equal(snap.view.length, 2);
});

test('models endpoint alone keeps the account live when summary fails', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT' } },
    ':loadCodeAssist': { status: 500, data: null },
    ':retrieveUserQuotaSummary': { status: 403, data: { error: 'denied' } },
    ':fetchAvailableModels': { status: 200, data: MODELS }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post });
  const result = await quota.refresh();
  assert.equal(result.failed, 0);
  const snap = quota.cached('a@x.com');
  assert.equal(snap.view.length, 2);
  assert.ok(snap.view.every(e => e.fiveHour && !e.weekly));
});

test('both quota endpoints failing marks the account as error', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT' } },
    ':loadCodeAssist': { status: 500, data: null },
    ':retrieveUserQuotaSummary': { status: 500, data: null },
    ':fetchAvailableModels': { status: 500, data: null }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post });
  const result = await quota.refresh();
  assert.equal(result.failed, 1);
  assert.ok(quota.cached('a@x.com').error);
});

test('forget removes cached quota for a removed account', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const post = mockPost({
    '/token': { status: 200, data: { access_token: 'AT' } },
    ':loadCodeAssist': { status: 200, data: {} },
    ':retrieveUserQuotaSummary': { status: 200, data: SUMMARY }
  });
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post });
  await quota.refresh();
  assert.ok(quota.cached('a@x.com'));
  quota.forget('a@x.com');
  assert.equal(quota.cached('a@x.com'), null);
});

test('proxyPort is forwarded to the transport layer', async t => {
  const dataDir = tmpDir(t);
  const accounts = fakeAccounts({ tokens: { 'a@x.com': 'RT' }, accounts: [{ id: 'a@x.com', email: 'a@x.com' }] });
  const seen = [];
  const post = async (url, body, opts) => {
    seen.push(opts.proxyPort);
    if (url.includes('/token')) return { status: 200, data: { access_token: 'AT' } };
    if (url.includes('loadCodeAssist')) return { status: 200, data: {} };
    return { status: 200, data: SUMMARY };
  };
  const quota = new QuotaRemote({ accounts, dataDir, events: null, post, proxyPort: () => 7899 });
  await quota.refresh();
  assert.deepEqual(seen, [7899, 7899, 7899, 7899]);
});
