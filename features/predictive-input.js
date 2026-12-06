// Next-turn predictive input service via user-configured lightweight OpenAI-compatible API.
// Security contract:
// - API key lives exclusively in `<dataDir>/predictive-secret.json` (never in settings.json,
//   never in /api/status responses, never in logs, and never injected into AG's DOM).
// - Reads only bounded trailing user/assistant snippets via LanguageService.recentTurn;
//   caches at most one prediction per completed turnKey so polling never re-bills tokens.
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const path = require('node:path');
const { readJson, writeJson } = require('../core/storage');
const { PREDICTIVE_REASONING_EFFORTS } = require('../core/settings');
const { GUID } = require('../adapters/desktop/language-service');

const SECRET_FILE = 'predictive-secret.json';
const REQUEST_TIMEOUT_MS = 13500;
const CONNECT_TIMEOUT_MS = 3000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_SESSION_ENTRIES = 256;
const MAX_STEP_WINDOW_ENTRIES = 64;
const DEFAULT_RECENT_WINDOW_MS = 2 * 60 * 1000;

const SYSTEM_PROMPT = [
  '你是 AI 编程助手输入框的“下一步预测输入”引擎。请站在开发者（用户）第一视角，根据最近对话末尾内容，预测用户接下来最可能发送的一句简短跟进指令。',
  '规则：',
  '1. 若助手末尾提出了确认问题（如是否同步、运行测试、提交代码、选择方案），直接给出最自然、可直接执行的肯定答复（如“好，运行测试并同步到交付目录”）。',
  '2. 若助手刚完成代码修改、功能交付、排查或方案说明（包括已验证通过、已提交或待重启生效等收尾汇报），预测最合理的下一步验收或推进动作（如“好，我重启验证一下”“运行测试验证一下”或“按这个方案开始实现”）。',
  '3. 仅当助手末尾明确声明“已启动子 Agent / 后台任务 / 定时等待仍在执行中，收到结果后将自动继续”且尚未给出最终结论时，才输出 NONE；普通任务完成或收尾汇报严禁输出 NONE。',
  '4. 语言严格跟随用户最近一条消息的语言（中文对话输出中文，英文对话输出英文）。',
  '5. 必须紧扣【最近用户消息】与【最近助手回复末尾】的最新进展给出全新跟进，严禁针对已翻篇的【更早助手回复摘要】重复作答。',
  '6. 只输出预测的单行纯文本本身（4～26 个字；仅限规则 3 的异步等待中间汇报输出 NONE），严禁换行、引号、书名号、Markdown 标记、前缀（如“用户：”“建议：”）或任何解释。'
].join('\n');

function maskApiKey(key) {
  if (typeof key !== 'string' || !key.trim()) return '';
  const clean = key.trim();
  if (clean.length <= 8) return clean.slice(0, 2) + '••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

function normalizeEndpointUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('未配置预测模型接口地址');
  let parsed;
  try { parsed = new URL(baseUrl.trim()); } catch { throw new Error('预测模型接口地址格式无效'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('预测模型接口地址仅支持 http/https');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = /\/chat\/completions$/i.test(cleanPath)
    ? cleanPath
    : `${cleanPath || ''}/chat/completions`;
  return parsed.toString();
}

function isLoopbackHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(String(hostname || '').toLowerCase());
}

function sanitizeSuggestion(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim();
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  text = firstLine
    .replace(/^(?:用户|建议|预测|下一步|回复|User|Prompt|Suggestion|Next)\s*[:：]\s*/i, '')
    .replace(/\*\*|__/g, '')
    .replace(/^[-*•>\d.)\s]+/, '')
    .replace(/^["'“”‘’「」『』`]+|["'“”‘’「」『』`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(?:none|<none>|\[none\]|null|n\/a)$/i.test(text)) return '';
  if (text.length < 2) return '';
  if (text.length > 72) text = text.slice(0, 72).trim();
  return text;
}

function buildUserPrompt(turn) {
  const parts = [];
  if (turn.previousUserText || turn.previousAssistantText) {
    if (turn.previousUserText) parts.push(`【更早用户消息】\n${turn.previousUserText}`);
    if (turn.previousAssistantText) parts.push(`【更早助手回复摘要】\n${turn.previousAssistantText}`);
  }
  if (turn.lastUserText) parts.push(`【最近用户消息】\n${turn.lastUserText}`);
  if (turn.lastAssistantText) parts.push(`【最近助手回复末尾】\n${turn.lastAssistantText}`);
  return parts.join('\n\n');
}

function readStreamBounded(stream, maxBytes = MAX_RESPONSE_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) { stream.destroy(new Error('预测接口响应过大')); return; }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function directPostJson(parsed, payload, headers, timeoutMs, connectTimeoutMs = CONNECT_TIMEOUT_MS) {
  const mod = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(connectTimer);
      if (err) reject(err);
      else resolve(val);
    };
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers,
      timeout: timeoutMs
    }, res => {
      clearTimeout(connectTimer);
      readStreamBounded(res).then(buf => {
        const text = buf.toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch { /* handled by caller */ }
        finish(null, { status: res.statusCode, data, text: text.slice(0, 300) });
      }, err => finish(err));
    });
    const hardTimer = setTimeout(() => {
      req.destroy(new Error('预测直连请求超时'));
      finish(new Error('预测直连请求超时'));
    }, Math.max(50, timeoutMs));
    const connectTimer = setTimeout(() => {
      req.destroy(new Error('预测直连握手超时'));
      finish(new Error('预测直连握手超时'));
    }, Math.max(40, Math.min(connectTimeoutMs, timeoutMs)));
    req.on('socket', socket => {
      const event = parsed.protocol === 'https:' ? 'secureConnect' : 'connect';
      if (parsed.protocol === 'https:' ? socket.authorized !== undefined && !socket.connecting : !socket.connecting) {
        clearTimeout(connectTimer);
      } else {
        socket.once(event, () => clearTimeout(connectTimer));
      }
    });
    req.on('timeout', () => req.destroy(new Error('预测直连请求超时')));
    req.on('error', err => finish(err));
    req.end(payload);
  });
}

function proxyTunnelPostJson(parsed, payload, headers, timeoutMs, proxyPort, connectTimeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSocket = null;
    let innerReq = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(connectTimer);
      if (err) {
        innerReq?.destroy();
        tlsSocket?.destroy();
        connectReq.destroy();
        reject(err);
      } else {
        resolve(val);
      }
    };
    const connectReq = http.request({
      hostname: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${parsed.port || 443}`,
      timeout: Math.min(connectTimeoutMs, timeoutMs)
    });
    const hardTimer = setTimeout(() => {
      finish(new Error('预测代理请求超时'));
    }, Math.max(50, timeoutMs));
    const connectTimer = setTimeout(() => {
      finish(new Error('预测代理握手超时'));
    }, Math.max(40, Math.min(connectTimeoutMs, timeoutMs)));
    connectReq.on('connect', (res, socket) => {
      if (settled) { socket.destroy(); return; }
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`代理握手失败 (${res.statusCode})`));
        return;
      }
      tlsSocket = tls.connect({ socket, servername: parsed.hostname });
      tlsSocket.once('secureConnect', () => clearTimeout(connectTimer));
      tlsSocket.on('error', err => finish(err));
      innerReq = https.request({
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers,
        createConnection: () => tlsSocket,
        timeout: timeoutMs
      }, response => {
        clearTimeout(connectTimer);
        readStreamBounded(response).then(buf => {
          const text = buf.toString('utf8');
          let data = null;
          try { data = JSON.parse(text); } catch {}
          finish(null, { status: response.statusCode, data, text: text.slice(0, 300) });
        }, err => finish(err));
      });
      innerReq.on('timeout', () => finish(new Error('预测代理请求超时')));
      innerReq.on('error', err => finish(err));
      innerReq.end(payload);
    });
    connectReq.on('timeout', () => finish(new Error('本地代理连接超时')));
    connectReq.on('error', err => finish(err));
    connectReq.end();
  });
}

// Direct-first with sticky route affinity and bidirectional hard-timeout fallback:
// - Domestic/Cloudflare-accessible endpoints (such as default `apihub.agnes-ai.com`) go straight out
//   in ~1.2s without detouring through or stalling on the user's proxy tunnel.
// - Overseas blocked endpoints fail handshake within `connectTimeoutMs` (~3s), automatically fall back
//   to the local proxy tunnel, and remember `'proxy'` for subsequent calls (and vice-versa if proxy stalls).
const routePreference = new Map();

function rememberRoute(hostKey, mode) {
  if (routePreference.has(hostKey)) routePreference.delete(hostKey);
  routePreference.set(hostKey, mode);
  while (routePreference.size > 32) routePreference.delete(routePreference.keys().next().value);
}

function resetRoutePreference() {
  routePreference.clear();
}

async function postChatCompletion(endpointUrl, body, {
  apiKey,
  timeoutMs = REQUEST_TIMEOUT_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  proxyPort = null,
  directImpl = directPostJson,
  proxyImpl = proxyTunnelPostJson
} = {}) {
  const parsed = new URL(endpointUrl);
  const payload = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
  };
  if (parsed.protocol !== 'https:' || !proxyPort || isLoopbackHost(parsed.hostname)) {
    return directImpl(parsed, payload, headers, timeoutMs, connectTimeoutMs);
  }
  const hostKey = `${parsed.hostname.toLowerCase()}:${parsed.port || 443}`;
  const preferred = routePreference.get(hostKey) || 'direct';
  if (preferred === 'proxy') {
    try {
      const res = await proxyImpl(parsed, payload, headers, timeoutMs, proxyPort, connectTimeoutMs);
      rememberRoute(hostKey, 'proxy');
      return res;
    } catch {
      const res = await directImpl(parsed, payload, headers, timeoutMs, connectTimeoutMs);
      rememberRoute(hostKey, 'direct');
      return res;
    }
  }
  try {
    const res = await directImpl(parsed, payload, headers, timeoutMs, connectTimeoutMs);
    rememberRoute(hostKey, 'direct');
    return res;
  } catch {
    const res = await proxyImpl(parsed, payload, headers, timeoutMs, proxyPort, connectTimeoutMs);
    rememberRoute(hostKey, 'proxy');
    return res;
  }
}

function accountScope(status) {
  const user = status?.userStatus || {};
  const id = [user.email, user.username, user.id, user.userId, user.uid].find(v => typeof v === 'string' && v.trim());
  return id ? id.trim().toLowerCase() : null;
}

class PredictiveInput {
  constructor({
    dataDir,
    settings,
    languageService,
    events,
    proxyPort = () => null,
    transport = postChatCompletion,
    recentWindowMs = DEFAULT_RECENT_WINDOW_MS,
    now = () => Date.now()
  }) {
    this.secretFile = path.join(dataDir, SECRET_FILE);
    this.settings = settings;
    this.client = languageService;
    this.events = events;
    this.proxyPort = proxyPort;
    this.transport = transport;
    this.recentWindowMs = recentWindowMs;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
    this.stepWindows = new Map();
    this.sessions = new Map();
    this.account = null;
    this.generation = 0;
  }

  _readApiKey() {
    try {
      const data = readJson(this.secretFile, {});
      return typeof data?.apiKey === 'string' ? data.apiKey.trim() : '';
    } catch {
      return '';
    }
  }

  keyStatus() {
    const key = this._readApiKey();
    return {
      predictiveKeyConfigured: Boolean(key),
      predictiveKeyMasked: key ? maskApiKey(key) : ''
    };
  }

  setApiKey(apiKey) {
    if (typeof apiKey !== 'string') throw new Error('API Key 必须是字符串');
    const clean = apiKey.trim();
    if (clean.length > 512) throw new Error('API Key 长度超出限制');
    writeJson(this.secretFile, { apiKey: clean, updatedAt: new Date().toISOString() });
    this.cache.clear();
    return this.keyStatus();
  }

  clearApiKey() {
    writeJson(this.secretFile, { apiKey: '', updatedAt: new Date().toISOString() });
    this.cache.clear();
    return this.keyStatus();
  }

  reset() {
    this.generation++;
    this.cache.clear();
    this.inflight.clear();
    this.stepWindows.clear();
    this.account = null;
    resetRoutePreference();
  }

  _remember(turnKey, suggestion) {
    if (this.cache.has(turnKey)) this.cache.delete(turnKey);
    this.cache.set(turnKey, suggestion);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
  }

  _setSession(id, entry) {
    if (this.sessions.has(id)) this.sessions.delete(id);
    this.sessions.set(id, entry);
    while (this.sessions.size > MAX_SESSION_ENTRIES) {
      const oldest = this.sessions.keys().next().value;
      this.sessions.delete(oldest);
    }
  }

  _touchStepWindow(id) {
    let stepWindow = this.stepWindows.get(id);
    if (stepWindow) {
      this.stepWindows.delete(id);
      this.stepWindows.set(id, stepWindow);
      return stepWindow;
    }
    stepWindow = {};
    this.stepWindows.set(id, stepWindow);
    while (this.stepWindows.size > MAX_STEP_WINDOW_ENTRIES) {
      const oldest = this.stepWindows.keys().next().value;
      this.stepWindows.delete(oldest);
    }
    return stepWindow;
  }

  _isFreshReply(finishedAtMs) {
    if (typeof finishedAtMs !== 'number' || !Number.isFinite(finishedAtMs)) return false;
    const age = this.now() - finishedAtMs;
    return age >= -10000 && age <= this.recentWindowMs;
  }

  async _callModel({ baseUrl, model, reasoningEffort = '', apiKey, messages, maxTokens }) {
    const endpoint = normalizeEndpointUrl(baseUrl);
    const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';
    const defaultMaxTokens = effort === 'none' ? 120 : effort === 'medium' ? 1024 : effort === 'high' ? 2048 : 512;
    const response = await this.transport(endpoint, {
      model,
      temperature: 0.25,
      max_tokens: maxTokens ?? defaultMaxTokens,
      ...(effort ? { reasoning_effort: effort } : {}),
      messages
    }, {
      apiKey,
      timeoutMs: REQUEST_TIMEOUT_MS,
      proxyPort: this.proxyPort()
    });
    if (response.status !== 200) {
      const detail = response.data?.error?.message || response.text || `HTTP ${response.status}`;
      throw new Error(`预测模型返回错误 (${response.status}): ${String(detail).slice(0, 120)}`);
    }
    const choice = response.data?.choices?.[0];
    const raw = choice?.message?.content;
    if (choice?.finish_reason === 'length') {
      // 思考型模型可能把输出长度耗在推理上，只留半句；半句预测不上屏。
      throw new Error('预测模型思考过程耗尽输出长度，建议调低思考强度');
    }
    if (typeof raw !== 'string') throw new Error('预测模型返回格式不支持');
    return sanitizeSuggestion(raw);
  }

  async testConnection(override = {}) {
    const cfg = this.settings.get();
    const baseUrl = (override.baseUrl !== undefined ? String(override.baseUrl) : cfg.predictiveBaseUrl).trim();
    const model = (override.model !== undefined ? String(override.model) : cfg.predictiveModel).trim();
    const reasoningEffort = (override.reasoningEffort !== undefined
      ? String(override.reasoningEffort)
      : (cfg.predictiveReasoningEffort ?? 'low')).trim().toLowerCase();
    const apiKey = override.apiKey !== undefined && String(override.apiKey).trim()
      ? String(override.apiKey).trim()
      : this._readApiKey();
    if (!baseUrl) return { ok: false, error: '请填写接口地址（Base URL）' };
    if (!model) return { ok: false, error: '请填写模型名称' };
    if (!PREDICTIVE_REASONING_EFFORTS.includes(reasoningEffort)) return { ok: false, error: '预测模型思考强度无效' };
    const started = Date.now();
    try {
      const sample = await this._callModel({
        baseUrl,
        model,
        reasoningEffort,
        apiKey,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: '【最近用户消息】\n帮我把预测输入写好\n\n【最近助手回复末尾】\n已完成预测输入功能实现，需要我现在运行单元测试并同步交付目录吗？' }
        ]
      });
      if (!sample) return { ok: false, error: '接口连通但未返回有效预测文本' };
      return { ok: true, latencyMs: Date.now() - started, model, reasoningEffort, sample };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  markActive(conversationId) {
    if (!GUID.test(conversationId)) return false;
    const id = conversationId.toLowerCase();
    const activeSinceMs = this.now();
    const existing = this.sessions.get(id);
    if (existing) {
      this._setSession(id, { ...existing, activeSinceMs });
    } else {
      this._setSession(id, { seenKey: null, staleKey: null, activeSinceMs });
    }
    return true;
  }

  async suggest(conversationId, knownTurnKey = '') {
    if (!GUID.test(conversationId)) return { conversationId, state: 'unavailable', turnKey: null, suggestion: '' };
    const id = conversationId.toLowerCase();
    const cfg = this.settings.get();
    if (!cfg.enablePredictiveInput) return { conversationId: id, state: 'disabled', turnKey: null, suggestion: '' };
    const apiKey = this._readApiKey();
    const isLocal = (() => { try { return isLoopbackHost(new URL(cfg.predictiveBaseUrl).hostname); } catch { return false; } })();
    if (!apiKey && !isLocal) return { conversationId: id, state: 'unconfigured', turnKey: null, suggestion: '' };

    const generation = this.generation;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const beforeAccount = accountScope(await this.client.call('GetUserStatus', {}, controller.signal));
      if (!beforeAccount) return { conversationId: id, state: 'unavailable', turnKey: null, suggestion: '' };
      if (this.account && this.account !== beforeAccount) {
        this.stepWindows.clear();
        this.cache.clear();
        this.sessions.clear();
      }
      this.account = beforeAccount;

      const stepWindow = this._touchStepWindow(id);
      const turn = await this.client.recentTurn(id, controller.signal, stepWindow);
      if (generation !== this.generation) return { conversationId: id, state: 'unavailable', turnKey: null, suggestion: '' };
      if (!turn.idle || !turn.turnKey || !turn.lastAssistantText) {
        const existing = this.sessions.get(id);
        if (!existing) {
          this._setSession(id, { seenKey: null, staleKey: null, activeSinceMs: this.now() });
        } else if (!existing.activeSinceMs) {
          this._setSession(id, { ...existing, activeSinceMs: this.now() });
        }
        return { conversationId: id, state: 'waiting', turnKey: null, suggestion: '' };
      }

      const cacheKey = `${id}:${turn.turnKey}`;
      if (this.cache.has(cacheKey)) {
        const cached = this.cache.get(cacheKey);
        this._setSession(id, { seenKey: turn.turnKey, staleKey: null });
        return {
          conversationId: id,
          state: cached ? 'ready' : 'empty',
          turnKey: turn.turnKey,
          suggestion: knownTurnKey === turn.turnKey ? cached : cached
        };
      }

      const session = this.sessions.get(id);
      if (!session) {
        if (!this._isFreshReply(turn.finishedAtMs)) {
          this._setSession(id, { seenKey: turn.turnKey, staleKey: turn.turnKey });
          return { conversationId: id, state: 'stale', turnKey: turn.turnKey, suggestion: '' };
        }
        this._setSession(id, { seenKey: turn.turnKey, staleKey: null });
      } else if (session.staleKey === turn.turnKey) {
        return { conversationId: id, state: 'stale', turnKey: turn.turnKey, suggestion: '' };
      } else if (session.seenKey === null) {
        if (typeof turn.finishedAtMs === 'number' && Number.isFinite(turn.finishedAtMs)
          && typeof session.activeSinceMs === 'number'
          && turn.finishedAtMs < session.activeSinceMs - 10000
          && !this._isFreshReply(turn.finishedAtMs)) {
          this._setSession(id, { seenKey: turn.turnKey, staleKey: turn.turnKey, activeSinceMs: session.activeSinceMs });
          return { conversationId: id, state: 'stale', turnKey: turn.turnKey, suggestion: '' };
        }
        this._setSession(id, { seenKey: turn.turnKey, staleKey: null });
      } else if (session.seenKey !== turn.turnKey) {
        this._setSession(id, { seenKey: turn.turnKey, staleKey: null });
      }

      if (this.inflight.has(cacheKey)) {
        const suggestion = await this.inflight.get(cacheKey);
        return { conversationId: id, state: suggestion ? 'ready' : 'empty', turnKey: turn.turnKey, suggestion };
      }

      const task = this._callModel({
        baseUrl: cfg.predictiveBaseUrl,
        model: cfg.predictiveModel,
        reasoningEffort: cfg.predictiveReasoningEffort,
        apiKey,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(turn) }
        ]
      });
      this.inflight.set(cacheKey, task);
      let suggestion = '';
      try {
        suggestion = await task;
      } finally {
        if (this.inflight.get(cacheKey) === task) this.inflight.delete(cacheKey);
      }
      if (generation !== this.generation) return { conversationId: id, state: 'unavailable', turnKey: null, suggestion: '' };
      this._remember(cacheKey, suggestion);
      return { conversationId: id, state: suggestion ? 'ready' : 'empty', turnKey: turn.turnKey, suggestion };
    } catch {
      return { conversationId: id, state: 'unavailable', turnKey: null, suggestion: '' };
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = {
  PredictiveInput,
  maskApiKey,
  normalizeEndpointUrl,
  sanitizeSuggestion,
  buildUserPrompt,
  postChatCompletion,
  resetRoutePreference
};
