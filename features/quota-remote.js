// Per-account live quota via the Antigravity OAuth token in each DPAPI profile.
// 2026-11-24 用户撤销了 "token 不直连 Google" 的红线（参考 AntigravityManager）：
// 本模块仅在用户点击「刷新额度」时，用各账号档案中的 refresh_token 向
// oauth2.googleapis.com 换新 access_token，再调 cloudcode-pa 内部接口读取额度。
// 安全边界不变：token 只在本进程内存中使用，不出后端、不进日志、不进 API 响应。
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const path = require('node:path');
const { readJson, writeJson } = require('../core/storage');

// Antigravity 的公开 OAuth client（与 AG 本体及 AntigravityManager 共用）。
const OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const OAUTH_CLIENT_SECRET = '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';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
// 额度读数必须走 daily → sandbox，与官方推理出站一致：
// Antigravity-Manager 实测 prod (cloudcode-pa.googleapis.com) 对同一账号返回的
// Gemini 额度与 daily 不一致（耗尽账号报 100%），故只作 loadCodeAssist 的兜底。
const LOAD_CODE_ASSIST_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist',
  'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'
];
const QUOTA_SUMMARY_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary'
];
const FETCH_MODELS_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels'
];
// Google 按客户端身份（User-Agent）校验同源签名并下发模型额度组：
// 1. 优先从本机已安装的 Antigravity 桌面版（resources/app.asar + language_server.exe）
//    成对提取同源 (version, cl)，使手动查额度与日常对话出站指纹保持一致；
// 2. 任一字段缺失或遇到 IDE 4.x 版本线时，严禁新旧混拼，整对回退至实机校准基线。
const BASELINE_HUB_VERSION = '2.36.0';
const BASELINE_HUB_CL = '1031268331';
function buildHubUserAgent(version = BASELINE_HUB_VERSION, cl = BASELINE_HUB_CL) {
  return `antigravity/hub/${version} (aidev_client; os_type=windows; arch=amd64; cl=${cl})`;
}
const HUB_USER_AGENT = buildHubUserAgent();
const LS_RELATIVE_PATHS = [
  path.join('resources', 'bin', 'language_server.exe'),
  path.join('resources', 'bin', 'language_server_windows_x64.exe'),
  path.join('resources', 'bin', 'language_server'),
  path.join('bin', 'language_server.exe'),
  path.join('bin', 'language_server')
];

function isValidHubVersion(version) {
  return typeof version === 'string' && /^2\.\d+\.\d+$/.test(version.trim());
}

function parseHubPackageVersion(raw) {
  const pkg = JSON.parse(raw);
  if (!pkg || typeof pkg !== 'object' || /ide/i.test(String(pkg.name || ''))) return null;
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  return isValidHubVersion(version) ? version : null;
}

// 直接从 Electron app.asar 头部索引读取 package.json（<1ms，免拉起外部进程，且拿到精确三段版本号）。
function readLocalHubVersion(appDir) {
  if (!appDir || typeof appDir !== 'string') return null;
  const asarPath = path.join(appDir, 'resources', 'app.asar');
  if (fs.existsSync(asarPath)) {
    let fd = null;
    try {
      const stat = fs.statSync(asarPath);
      fd = fs.openSync(asarPath, 'r');
      const preamble = Buffer.alloc(16);
      if (fs.readSync(fd, preamble, 0, 16, 0) !== 16) return null;
      const headerSize = preamble.readUInt32LE(4);
      const jsonSize = preamble.readUInt32LE(12);
      if (!jsonSize || jsonSize > 16 * 1024 * 1024 || 8 + headerSize > stat.size) return null;
      const tocBuf = Buffer.alloc(jsonSize);
      if (fs.readSync(fd, tocBuf, 0, jsonSize, 16) !== jsonSize) return null;
      const entry = JSON.parse(tocBuf.toString('utf8').replace(/\0+$/, ''))?.files?.['package.json'];
      if (!entry || typeof entry !== 'object') return null;
      if (entry.unpacked) {
        const unpacked = path.join(appDir, 'resources', 'app.asar.unpacked', 'package.json');
        return parseHubPackageVersion(fs.readFileSync(unpacked, 'utf8'));
      }
      const size = Number(entry.size);
      const offset = Number(entry.offset);
      const dataStart = 8 + headerSize + offset;
      if (!Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024) return null;
      if (!Number.isSafeInteger(dataStart) || dataStart < 16 || dataStart + size > stat.size) return null;
      const pkgBuf = Buffer.alloc(size);
      if (fs.readSync(fd, pkgBuf, 0, size, dataStart) !== size) return null;
      return parseHubPackageVersion(pkgBuf.toString('utf8'));
    } catch {
      return null;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    }
  }
  try {
    return parseHubPackageVersion(fs.readFileSync(path.join(appDir, 'resources', 'app', 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function findLanguageServerPath(appDir) {
  if (!appDir || typeof appDir !== 'string') return null;
  for (const rel of LS_RELATIVE_PATHS) {
    const candidate = path.join(appDir, rel);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

// 以 4MB 分块流式扫描 language_server 二进制中的 Blaze/Piper 构建标识 "changelist <CL>"。
function extractClFromBinary(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const OVERLAP_BYTES = 128;
  const needle = Buffer.from('changelist ', 'ascii');
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let position = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      const windowBuf = carry.length ? Buffer.concat([carry, slice]) : slice;
      let searchFrom = 0;
      while (searchFrom <= windowBuf.length - needle.length) {
        const idx = windowBuf.indexOf(needle, searchFrom);
        if (idx === -1) break;
        const digitsStart = idx + needle.length;
        if (digitsStart + 13 > windowBuf.length && bytesRead === CHUNK_BYTES) break;
        let end = digitsStart;
        while (end < windowBuf.length && end - digitsStart < 13) {
          const byte = windowBuf[end];
          if (byte >= 0x30 && byte <= 0x39) end++;
          else break;
        }
        const len = end - digitsStart;
        const nextByte = end < windowBuf.length ? windowBuf[end] : 0x20;
        const nextIsDigit = nextByte >= 0x30 && nextByte <= 0x39;
        if (len >= 8 && len <= 12 && !nextIsDigit) {
          return windowBuf.subarray(digitsStart, end).toString('ascii');
        }
        searchFrom = digitsStart;
      }
      if (bytesRead < CHUNK_BYTES) break;
      carry = Buffer.from(windowBuf.subarray(Math.max(0, windowBuf.length - OVERLAP_BYTES)));
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

function detectLocalHubFingerprint(appDir) {
  const version = readLocalHubVersion(appDir);
  if (!version) return null;
  const lsPath = findLanguageServerPath(appDir);
  if (!lsPath) return null;
  const cl = extractClFromBinary(lsPath);
  if (!cl) return null;
  return { version, cl, userAgent: buildHubUserAgent(version, cl), source: 'local' };
}

function resolveHubFingerprint(appDir) {
  return detectLocalHubFingerprint(appDir) || {
    version: BASELINE_HUB_VERSION,
    cl: BASELINE_HUB_CL,
    userAgent: HUB_USER_AGENT,
    source: 'baseline'
  };
}

function statPart(filePath) {
  if (!filePath) return 'missing';
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function hubFilesSignature(appDir) {
  if (!appDir || typeof appDir !== 'string') return 'none';
  const asar = path.join(appDir, 'resources', 'app.asar');
  const pkg = fs.existsSync(asar) ? asar : path.join(appDir, 'resources', 'app', 'package.json');
  const ls = findLanguageServerPath(appDir);
  return `${appDir}|${statPart(pkg)}|${ls || 'missing'}:${statPart(ls)}`;
}

function resolveRequestUserAgent(opts = {}) {
  const candidate = opts.hubUserAgent || opts.userAgent;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : HUB_USER_AGENT;
}
const REQUEST_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CACHE_VERSION = 1;
const CACHE_FILE = 'quota-cache.json';
// 最小刷新间隔：额度窗口是 5h/每周的粗粒度，频繁重打内部接口只会放大
// 与正常 IDE 形态的行为差异（封号风险），收益为零。
const MIN_REFRESH_INTERVAL_MS = 60 * 1000;

function readStreamBounded(stream, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) { stream.destroy(new Error('响应体积超出上限')); return; }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

// 直连 POST；enableProxy 时改走本地代理 CONNECT 隧道（TLS 端到端，代理看不到内容）。
function postJson(targetUrl, body, { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS, proxyPort = null, userAgent, hubUserAgent } = {}) {
  const parsed = new URL(targetUrl);
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  const requestHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'User-Agent': resolveRequestUserAgent({ userAgent, hubUserAgent }),
    ...headers
  };
  return new Promise((resolve, reject) => {
    const finish = res => {
      readStreamBounded(res).then(buffer => {
        let data = null;
        try { data = JSON.parse(buffer.toString('utf8')); } catch { /* 状态码先行，正文只当提示 */ }
        resolve({ status: res.statusCode, data, text: buffer.toString('utf8').slice(0, 500) });
      }, reject);
    };
    const send = () => https.request({
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: requestHeaders,
      timeout: timeoutMs
    }, finish);
    if (!proxyPort) {
      const req = send();
      req.on('timeout', () => req.destroy(new Error('连接超时')));
      req.on('error', reject);
      req.end(payload);
      return;
    }
    const connectReq = http.request({
      hostname: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${parsed.port || 443}`,
      timeout: timeoutMs
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理隧道握手失败 (${res.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: parsed.hostname });
      const req = https.request({
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: requestHeaders,
        createConnection: () => tlsSocket,
        timeout: timeoutMs
      }, finish);
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      req.end(payload);
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('连接本地代理端口超时')));
    connectReq.on('error', reject);
    connectReq.end();
  });
}

async function refreshAccessToken(refreshToken, opts = {}) {
  const post = opts.post || postJson;
  const params = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });
  // 本地代理偶发握手重置：网络异常时稍候重试一次，HTTP 层错误不重复打。
  let result = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(1500);
    try {
      result = await post(TOKEN_URL, params.toString(), {
        ...opts,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      break;
    } catch (error) {
      if (attempt === 1) throw quotaError(`凭证刷新失败 (${error.message})`, 'REFRESH_FAILED');
    }
  }
  if (result.status === 200 && typeof result.data?.access_token === 'string' && result.data.access_token) {
    return result.data.access_token;
  }
  const code = result.data?.error;
  if (result.status === 400 && (code === 'invalid_grant' || code === 'token_expired')) {
    throw quotaError('登录凭证已失效，请重新登录并保存该账号', 'TOKEN_EXPIRED');
  }
  if (result.status === 401 || code === 'invalid_client') {
    throw quotaError('凭证刷新被拒绝', 'UNAUTHORIZED');
  }
  throw quotaError(`凭证刷新失败 (HTTP ${result.status ?? '网络错误'})`, 'REFRESH_FAILED');
}

function authHeaders(accessToken, opts = {}) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': resolveRequestUserAgent(opts)
  };
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// 依次尝试候选端点：200/401/403 都立即返回（鉴权类错误换端点无意义，
// 403 由调用方决定是否去 project 重试）；其余非 200/网络错误换下一个端点。
// 整表轮完仍失败时停 1.5s 再整体重试一轮——本地代理偶发 CONNECT 被重置
// （2026-11-24 实测三账号批量刷新时两个号 TLS 握手断），单轮易整账号误报。
async function postWithFallback(urls, body, opts = {}, headers = {}) {
  const post = opts.post || postJson;
  let last = { status: undefined, data: null, text: '' };
  for (let round = 0; round < 2; round++) {
    if (round) await delay(1500);
    for (const url of urls) {
      try {
        const result = await post(url, body, { ...opts, headers });
        if ([200, 401, 403].includes(result.status)) return result;
        last = result;
      } catch (error) {
        last = { status: undefined, data: null, text: String(error?.message || error) };
      }
    }
  }
  return last;
}

async function fetchProjectId(accessToken, opts = {}) {
  const result = await postWithFallback(
    LOAD_CODE_ASSIST_URLS,
    { metadata: { ideType: 'ANTIGRAVITY' } },
    opts,
    authHeaders(accessToken, opts)
  );
  if (result.status === 401) throw quotaError('访问令牌被拒绝', 'UNAUTHORIZED');
  if (result.status === 403) throw quotaError('额度接口拒绝访问 (403)', 'FORBIDDEN');
  if (result.status !== 200) throw quotaError(`项目信息获取失败 (HTTP ${result.status ?? '网络错误'})`, 'PROJECT_FAILED');
  const project = result.data?.cloudaicompanionProject;
  return typeof project === 'string' && project.trim() ? project.trim() : null;
}

async function fetchQuotaSummary(accessToken, project, opts = {}) {
  const body = project ? { project } : {};
  const result = await postWithFallback(QUOTA_SUMMARY_URLS, body, opts, authHeaders(accessToken, opts));
  if (result.status === 401) throw quotaError('访问令牌被拒绝', 'UNAUTHORIZED');
  if (result.status === 403) {
    // 个别账号绑定到已被拒的 project consumer：去掉 project 重试一次。
    if (project) return fetchQuotaSummary(accessToken, null, opts);
    throw quotaError('额度接口拒绝访问 (403)', 'FORBIDDEN');
  }
  if (result.status !== 200) throw quotaError(`额度查询失败 (HTTP ${result.status ?? '网络错误'})`, 'QUOTA_FAILED');
  return result.data;
}

function quotaError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ---- 归一化（沿用被移除的 quota-service 的字段约定，UI 兼容） ----

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function finiteFraction(value) {
  const number = finiteNumber(value);
  return number === null ? null : Math.min(1, Math.max(0, number));
}

function timestampIso(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }
  if (typeof value === 'object') {
    const seconds = finiteNumber(value.seconds ?? value.sec);
    if (seconds === null) return null;
    const nanos = finiteNumber(value.nanos ?? 0);
    const ms = seconds * 1000 + (nanos === null ? 0 : Math.floor(nanos / 1e6));
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

// proto3 JSON 省略值为 0 的字段：耗尽的窗口/模型只带 resetTime、不带
// remainingFraction。有 resetTime 而缺 fraction 时按 0 处理（参考
// Antigravity-Manager model_quota_percentage），否则耗尽会显示成"未知"。
function fractionOrExhausted(rawFraction, rawReset) {
  const fraction = finiteFraction(rawFraction);
  if (fraction !== null) return fraction;
  return timestampIso(rawReset) ? 0 : null;
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.bucketId ?? raw.bucket_id, 80);
  const name = text(raw.displayName ?? raw.display_name, 80) || id;
  if (!id && !name) return null;
  return {
    id: id || name,
    name,
    description: text(raw.description, 200),
    window: text(raw.window, 40),
    remainingFraction: fractionOrExhausted(raw.remainingFraction ?? raw.remaining_fraction, raw.resetTime ?? raw.reset_time),
    remainingAmount: finiteNumber(raw.remainingAmount ?? raw.remaining_amount),
    disabled: raw.disabled === true,
    resetAt: timestampIso(raw.resetTime ?? raw.reset_time)
  };
}

function normalizeGroup(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = text(raw.displayName ?? raw.display_name, 80);
  const buckets = Array.isArray(raw.buckets) ? raw.buckets.map(normalizeBucket).filter(Boolean) : [];
  if (!name && !buckets.length) return null;
  return { name, description: text(raw.description, 200), buckets };
}

function responsePayload(value) {
  return value && typeof value === 'object' && value.response && typeof value.response === 'object'
    ? value.response : value;
}

function normalizeQuotaSummary(raw) {
  const payload = responsePayload(raw);
  const groups = Array.isArray(payload?.groups) ? payload.groups.map(normalizeGroup).filter(Boolean) : [];
  return { description: text(payload?.description, 200), groups };
}

// fetchAvailableModels returns per-model quotaInfo (where Gemini quota lives;
// retrieveUserQuotaSummary groups mostly cover Claude/GPT windowed buckets).
async function fetchAvailableModels(accessToken, opts = {}) {
  const result = await postWithFallback(FETCH_MODELS_URLS, {}, opts, authHeaders(accessToken, opts));
  if (result.status === 401) throw quotaError('访问令牌被拒绝', 'UNAUTHORIZED');
  if (result.status !== 200) return null; // 非致命：models 只是额度补充视图
  return result.data;
}

function normalizeModels(raw) {
  const models = raw?.models;
  if (!models || typeof models !== 'object') return [];
  const list = [];
  for (const [key, info] of Object.entries(models)) {
    if (!/^(gemini|claude|gpt|image|imagen)/i.test(key)) continue;
    const fraction = fractionOrExhausted(info?.quotaInfo?.remainingFraction, info?.quotaInfo?.resetTime);
    if (fraction === null) continue;
    list.push({
      name: text(info?.displayName, 80) || text(key, 80),
      remainingFraction: fraction,
      resetAt: timestampIso(info?.quotaInfo?.resetTime)
    });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

// 诊断用：只保留结构与字段名，剥掉描述/显示名等自由文本，不写 token。
function diagShape(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length ? [diagShape(value[0], depth + 1)] : [];
  if (typeof value !== 'object') return typeof value;
  const shape = {};
  for (const [key, item] of Object.entries(value)) {
    shape[key] = ['description', 'displayName', 'display_name'].includes(key) ? '…' : diagShape(item, depth + 1);
  }
  return shape;
}

function diagSummary(raw) {
  const payload = responsePayload(raw);
  return {
    keys: Object.keys(payload || {}).slice(0, 20),
    groups: (payload?.groups || []).slice(0, 10).map(group => ({
      name: text(group?.displayName ?? group?.display_name, 40),
      bucketCount: Array.isArray(group?.buckets) ? group.buckets.length : 0,
      buckets: (group?.buckets || []).slice(0, 6).map(bucket => ({
        keys: Object.keys(bucket || {}),
        window: bucket?.window ?? null,
        fraction: bucket?.remainingFraction ?? bucket?.remaining_fraction ?? null
      }))
    }))
  };
}

function diagModels(raw) {
  const models = raw?.models;
  if (!models || typeof models !== 'object') return { keys: Object.keys(raw || {}).slice(0, 20) };
  return Object.keys(models).slice(0, 30).map(key => ({
    model: key,
    quotaKeys: Object.keys(models[key]?.quotaInfo || {}),
    fraction: models[key]?.quotaInfo?.remainingFraction ?? null
  }));
}

// 面板只关心 2 行：Claude/GPT（两家族共用额度池）、Gemini（2026-11-24 用户确认）。
// 每行含 5 小时与每周两个窗口（取最小剩余 + 最早重置）。
const QUOTA_FAMILIES = [
  { key: 'claude-gpt', label: 'Claude/GPT', pattern: /claude|gpt|oss/i },
  { key: 'gemini', label: 'Gemini', pattern: /gemini|imagen|^image/i }
];

function earliestReset(a, b) {
  if (!b) return a || null;
  if (!a) return b;
  const at = Date.parse(a), bt = Date.parse(b);
  if (!Number.isFinite(bt)) return a;
  return Number.isFinite(at) && at <= bt ? a : b;
}

function mergeFraction(entry, fraction, resetAt) {
  if (fraction === null) return;
  if (entry.remainingFraction === null || fraction < entry.remainingFraction) entry.remainingFraction = fraction;
  entry.resetAt = earliestReset(entry.resetAt, resetAt);
  entry.count++;
}

function buildQuotaView({ groups = [], models = [] } = {}) {
  const rows = new Map();
  const row = familyKey => {
    if (!rows.has(familyKey)) {
      rows.set(familyKey, {
        family: familyKey,
        familyLabel: QUOTA_FAMILIES.find(f => f.key === familyKey).label,
        fiveHour: { remainingFraction: null, resetAt: null, count: 0 },
        weekly: { remainingFraction: null, resetAt: null, count: 0 }
      });
    }
    return rows.get(familyKey);
  };
  const familyOf = value => QUOTA_FAMILIES.find(f => f.pattern.test(value)) || null;
  // 窗口判定先看 bucketId/window 自身（与 Antigravity-Manager 同口径：
  // week|7d → 每周，5h|hour → 5 小时），都没标注时才回退到组合文本猜。
  const isWeekly = (bucket, text) => {
    const hint = `${bucket.id} ${bucket.window}`.toLowerCase();
    if (/week|7d/.test(hint)) return true;
    if (/5h|hour/.test(hint)) return false;
    return bucket.window ? false : /week/i.test(text);
  };
  for (const group of groups) {
    for (const bucket of group.buckets || []) {
      if (bucket.disabled) continue;
      const text = [group.name, group.description, bucket.id, bucket.name, bucket.description, bucket.window].filter(Boolean).join(' ');
      const family = familyOf(text);
      if (!family) continue;
      mergeFraction(isWeekly(bucket, text) ? row(family.key).weekly : row(family.key).fiveHour, bucket.remainingFraction, bucket.resetAt);
    }
  }
  for (const model of models) {
    const family = familyOf(model.name);
    if (!family) continue;
    // 按模型额度没有窗口标注，视作 5 小时滚动窗口（与 Antigravity 实测一致）。
    mergeFraction(row(family.key).fiveHour, model.remainingFraction, model.resetAt);
  }
  return [...rows.values()]
    .sort((a, b) => QUOTA_FAMILIES.findIndex(f => f.key === a.family) - QUOTA_FAMILIES.findIndex(f => f.key === b.family))
    .map(entry => ({
      family: entry.family,
      familyLabel: entry.familyLabel,
      fiveHour: entry.fiveHour.count ? { remainingFraction: entry.fiveHour.remainingFraction, resetAt: entry.fiveHour.resetAt } : null,
      weekly: entry.weekly.count ? { remainingFraction: entry.weekly.remainingFraction, resetAt: entry.weekly.resetAt } : null
    }));
}

class QuotaRemote {
  constructor({ accounts, dataDir, events, now = () => Date.now(), post = postJson, proxyPort = () => null, hubAppDir = () => null, hubUserAgent = null, minIntervalMs = MIN_REFRESH_INTERVAL_MS }) {
    Object.assign(this, { accounts, dataDir, events, now, post, proxyPort, hubAppDir, hubUserAgent, minIntervalMs });
    this.pending = null;
    this.lastRefreshAt = 0;
    this._tokenCache = new Map(); // accountId → { accessToken, expiresAt }
    this._hubFpCache = null;      // { sig, value: { version, cl, userAgent, source } }
  }

  currentHubFingerprint() {
    if (typeof this.hubUserAgent === 'string' && this.hubUserAgent.trim()) {
      return { version: null, cl: null, userAgent: this.hubUserAgent.trim(), source: 'custom' };
    }
    const rawDir = typeof this.hubAppDir === 'function' ? this.hubAppDir() : this.hubAppDir;
    const appDir = typeof rawDir === 'string' && rawDir.trim() ? rawDir.trim() : null;
    const sig = hubFilesSignature(appDir);
    if (this._hubFpCache && this._hubFpCache.sig === sig) return this._hubFpCache.value;
    const value = resolveHubFingerprint(appDir);
    this._hubFpCache = { sig, value };
    return value;
  }

  file() { return path.join(this.dataDir, CACHE_FILE); }

  readCache() {
    const document = readJson(this.file(), { version: CACHE_VERSION, accounts: {} });
    if (!document || typeof document !== 'object' || typeof document.accounts !== 'object' || !document.accounts) {
      return { version: CACHE_VERSION, accounts: {} };
    }
    return { version: CACHE_VERSION, accounts: document.accounts };
  }

  writeCache(document) {
    try { writeJson(this.file(), { version: CACHE_VERSION, accounts: document.accounts }); }
    catch { /* 缓存写失败不影响实时读取 */ }
  }

  cached(email) {
    const key = normalizeEmail(email);
    if (!key) return null;
    const snapshot = this.readCache().accounts[key];
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.sampledAt !== 'string') return null;
    const view = buildQuotaView({
      groups: Array.isArray(snapshot.groups) ? snapshot.groups : [],
      models: Array.isArray(snapshot.models) ? snapshot.models : []
    });
    return {
      sampledAt: snapshot.sampledAt,
      view,
      error: typeof snapshot.error === 'string' ? snapshot.error : null
    };
  }

  decorate(state) {
    const accounts = Array.isArray(state?.accounts)
      ? state.accounts.map(account => ({ ...account, quota: this.cached(account.email) }))
      : [];
    return { ...state, accounts, quotaRetryAfterMs: this.retryAfterMs() };
  }

  forget(email) {
    const key = normalizeEmail(email);
    if (!key) return;
    const document = this.readCache();
    if (!(key in document.accounts)) return;
    delete document.accounts[key];
    this.writeCache(document);
  }

  log(message, tag = 'tag-proxy') { this.events?.log('QUOTA', message, tag); }

  // 距上次刷新起点不足 minIntervalMs 时剩余多少毫秒冷却；进行中视为 0。
  retryAfterMs() {
    if (this.pending || this.minIntervalMs <= 0) return 0;
    return Math.max(0, this.minIntervalMs - (this.now() - this.lastRefreshAt));
  }

  // 手动刷新全部账号：逐个解密档案拿 refresh_token → 换 access_token → 查额度。
  // 结果（含错误）按邮箱写入缓存；任何一步失败只影响该账号。
  // 距上次刷新不足 minIntervalMs 时不打网络，直接报节流（lastResult 供 UI 复读）。
  refresh() {
    if (this.pending) return this.pending;
    const retryAfterMs = this.retryAfterMs();
    if (retryAfterMs > 0) {
      const last = this._lastResult || { results: [], failed: 0, total: 0 };
      return Promise.resolve({ ok: true, throttled: true, retryAfterMs, ...last });
    }
    this.lastRefreshAt = this.now();
    const task = this.collectAll();
    this.pending = task;
    task.then(result => { this._lastResult = result; }, () => {});
    task.finally(() => { if (this.pending === task) this.pending = null; });
    return task;
  }

  async collectAll() {
    const state = await this.accounts.list();
    const results = [];
    const document = this.readCache();
    const { userAgent } = this.currentHubFingerprint();
    for (const account of state.accounts || []) {
      const email = normalizeEmail(account.email);
      if (!email) continue;
      if (results.length) await delay(600); // 账号间节流，缓解代理并发握手重置
      try {
        const snapshot = await this.fetchFor(account.id, email, 0, userAgent);
        snapshot.sampledAt = new Date(this.now()).toISOString();
        delete snapshot.error;
        // 结构诊断（字段名+窗口+fraction，无正文/token），一次性排障用。
        if (snapshot.diag) {
          try {
            writeJson(path.join(this.dataDir, 'quota-diag.json'), {
              ...(readJson(path.join(this.dataDir, 'quota-diag.json')) || {}),
              [email]: { at: snapshot.sampledAt, ...snapshot.diag }
            });
          } catch { /* 诊断写失败无所谓 */ }
          delete snapshot.diag;
        }
        document.accounts[email] = snapshot;
        results.push({ email, state: 'live' });
        this.log(`账号 ${email} 额度已刷新`);
      } catch (error) {
        document.accounts[email] = {
          sampledAt: new Date(this.now()).toISOString(),
          description: '', groups: [],
          error: error.message || '额度获取失败'
        };
        results.push({ email, state: 'error', error: error.message });
        this.log(`账号 ${email} 额度获取失败: ${error.message}`, 'tag-warn');
      }
    }
    this.writeCache(document);
    try { this.events?.publish({ quotaUpdated: true }); } catch { /* UI 可能已关闭 */ }
    const failed = results.filter(r => r.state === 'error').length;
    return { ok: true, results, failed, total: results.length };
  }

  // access_token 有效期 ~1h：同一会话内重复刷新不再重打 oauth token 接口；
  // 401 时清缓存用 refreshToken 换新的并重跑一次（attempt 只许加一次）。
  async _accessToken(accountId, refreshToken, opts, forceRefresh = false) {
    const hit = this._tokenCache.get(accountId);
    if (!forceRefresh && hit && hit.expiresAt > this.now() + 60_000) return hit.accessToken;
    const accessToken = await refreshAccessToken(refreshToken, opts);
    this._tokenCache.set(accountId, { accessToken, expiresAt: this.now() + 50 * 60_000 });
    return accessToken;
  }

  async fetchFor(accountId, email, attempt, resolvedUserAgent) {
    // tokenFor 对当前激活账号优先读内存里的 live 凭证（最新），其余读 DPAPI 档案。
    const { refreshToken } = await this.accounts.tokenFor(accountId);
    if (!refreshToken) throw quotaError('账号档案中无可用登录凭证，请重新保存该账号', 'NO_TOKEN');
    const userAgent = resolvedUserAgent || this.currentHubFingerprint().userAgent;
    const opts = { proxyPort: this.proxyPort() || null, post: this.post, userAgent };
    const accessToken = await this._accessToken(accountId, refreshToken, opts, attempt > 0);
    // models 不依赖 project：与 loadCodeAssist 并行发出，每账号省一跳往返。
    const modelsPromise = fetchAvailableModels(accessToken, opts).catch(error => ({ __error: error }));
    let project = null;
    try { project = await fetchProjectId(accessToken, opts); }
    catch (error) {
      if (error?.code === 'UNAUTHORIZED' && attempt === 0) return this._retryUnauthorized(accountId, email, attempt);
      /* project 拿不到就无参查额度（部分账号可用） */
    }
    // 两个接口互补：summary 出窗口分组（Claude/GPT），models 出按模型额度（Gemini）。
    // 任一成功即算 live；都失败才报错。
    let summary = null, summaryError = null, diag = null;
    try {
      const raw = await fetchQuotaSummary(accessToken, project, opts);
      summary = normalizeQuotaSummary(raw);
      diag = { summary: diagSummary(raw) };
    } catch (error) { summaryError = error; }
    const modelsResult = await modelsPromise;
    if (modelsResult?.__error?.code === 'UNAUTHORIZED' && attempt === 0) {
      return this._retryUnauthorized(accountId, email, attempt);
    }
    const rawModels = modelsResult && !modelsResult.__error ? modelsResult : null;
    const models = normalizeModels(rawModels);
    if (diag) diag.models = diagModels(rawModels);
    if (summaryError?.code === 'UNAUTHORIZED' && !summary && !models.length && attempt === 0) {
      return this._retryUnauthorized(accountId, email, attempt);
    }
    if (!summary && !models.length) throw summaryError || quotaError('额度接口无响应', 'QUOTA_FAILED');
    return { description: summary?.description || '', groups: summary?.groups || [], models, diag };
  }

  _retryUnauthorized(accountId, email, attempt, resolvedUserAgent) {
    this._tokenCache.delete(accountId);
    return this.fetchFor(accountId, email, attempt + 1, resolvedUserAgent);
  }
}

module.exports = {
  QuotaRemote,
  postJson,
  refreshAccessToken,
  fetchProjectId,
  fetchQuotaSummary,
  fetchAvailableModels,
  normalizeModels,
  normalizeQuotaSummary,
  buildQuotaView,
  normalizeBucket,
  normalizeGroup,
  finiteFraction,
  timestampIso,
  buildHubUserAgent,
  detectLocalHubFingerprint,
  resolveHubFingerprint,
  extractClFromBinary,
  HUB_USER_AGENT,
  BASELINE_HUB_VERSION,
  BASELINE_HUB_CL,
  OAUTH_CLIENT_ID
};
