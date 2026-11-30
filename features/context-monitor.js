const { createHash } = require('node:crypto');
const { GUID } = require('../adapters/desktop/language-service');

function tokenCount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function signedInt(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

// Protobuf ChatStartMetadata: checkpoint_index is -1 before any compaction,
// 0 after the first (omitted by proto3 JSON while start_step_index > 0),
// and N - 1 after the Nth compaction.
function resolveCompactionCount(chatStart) {
  if (!chatStart || typeof chatStart !== 'object') return null;
  const rawCheckpoint = chatStart.checkpointIndex ?? chatStart.checkpoint_index;
  const rawStartStep = chatStart.startStepIndex ?? chatStart.start_step_index;
  const hasCheckpoint = rawCheckpoint !== undefined && rawCheckpoint !== null;
  const hasStartStep = rawStartStep !== undefined && rawStartStep !== null;
  if (!hasCheckpoint && !hasStartStep) return null;
  const checkpoint = hasCheckpoint ? signedInt(rawCheckpoint) : null;
  const startStep = hasStartStep ? signedInt(rawStartStep) : null;
  if (hasCheckpoint && (checkpoint === null || checkpoint < -1 || checkpoint > 100000)) return null;
  if (hasStartStep && (startStep === null || startStep < 0)) return null;
  if (checkpoint === -1) return 0;
  if (checkpoint !== null) return checkpoint + 1;
  return startStep > 0 ? 1 : null;
}

// Host usage splits prompt input into non-cached inputTokens + cacheReadTokens
// across both Gemini and Anthropic Vertex; proto3 omits zero fields, so a cold
// request with inputTokens > 0 and no cacheReadTokens is an explicit 0% hit.
function resolveCacheStats(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const rawInput = usage.inputTokens ?? usage.input_tokens;
  const rawCacheRead = usage.cacheReadTokens ?? usage.cache_read_tokens;
  const hasInput = rawInput !== undefined && rawInput !== null;
  const hasCacheRead = rawCacheRead !== undefined && rawCacheRead !== null;
  if (!hasInput && !hasCacheRead) return null;
  const inputTokens = hasInput ? tokenCount(rawInput) : 0;
  const cacheReadTokens = hasCacheRead ? tokenCount(rawCacheRead) : 0;
  if (inputTokens === null || cacheReadTokens === null) return null;
  const totalInputTokens = inputTokens + cacheReadTokens;
  if (!Number.isSafeInteger(totalInputTokens) || totalInputTokens <= 0) return null;
  return {
    hitRate: cacheReadTokens / totalInputTokens,
    cacheReadTokens,
    totalInputTokens
  };
}

function seconds(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?s$/.test(value)) value = Number(value.slice(0, -1));
  if (value && typeof value === 'object') {
    const whole = tokenCount(value.seconds ?? 0), nanos = tokenCount(value.nanos ?? 0);
    value = whole !== null && nanos !== null && nanos < 1e9 && ('seconds' in value || 'nanos' in value) ? whole + nanos / 1e9 : null;
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function resolveModelName(chat, modelMap) {
  if (!chat || typeof chat !== 'object') return null;
  for (const direct of [chat.modelDisplayName, chat.modelName, chat.usage?.modelDisplayName, chat.usage?.modelName, chat.chatStartMetadata?.modelDisplayName]) {
    if (typeof direct === 'string' && direct.trim()) return direct.trim().slice(0, 100);
  }
  for (const raw of [chat.model, chat.usage?.model, chat.chatStartMetadata?.model, chat.modelOrAlias?.model, chat.modelOrAlias?.alias]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = raw.trim();
    if (modelMap instanceof Map && modelMap.has(key)) return modelMap.get(key).slice(0, 100);
    if (!/^MODEL_PLACEHOLDER_/i.test(key)) return key.replace(/^MODEL_/i, '').slice(0, 100);
  }
  return null;
}

// Extract underlying endpoint/response model string (Protobuf GeneratorMetadata field 1.19: response_model).
function resolveEndpointModel(item) {
  const chat = item?.chatModel;
  if (!chat || typeof chat !== 'object') return null;
  const directFields = [
    chat.responseModel,
    chat.response_model,
    chat.usage?.responseModel,
    chat.usage?.response_model,
    chat.chatStartMetadata?.responseModel,
    chat.chatStartMetadata?.response_model,
    chat.servedModel,
    chat.served_model,
    chat.modelEndpoint,
    chat.endpointModel,
    chat.actualModel,
    chat.backendModel,
    chat.modelId,
    item?.responseModel,
    item?.response_model
  ];
  for (const candidate of directFields) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (!value || value.length > 100 || /[\x00-\x1f\x7f<>]/.test(value)) continue;
    if (/^MODEL_PLACEHOLDER_/i.test(value)) continue;
    return value;
  }
  for (const raw of [chat.usage?.model, chat.model, chat.chatStartMetadata?.model, chat.modelOrAlias?.model]) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (!value || value.length > 100 || /^MODEL_/i.test(value)) continue;
    if (/^[a-z0-9][a-z0-9._:/-]{2,99}$/i.test(value) && /[a-z]/i.test(value) && /[-/:]/.test(value)) {
      return value;
    }
  }
  return null;
}

function extractModelMap(status) {
  const map = new Map();
  const configs = status?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (Array.isArray(configs)) {
    for (const item of configs) {
      const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : null;
      if (!label) continue;
      for (const k of [item.modelOrAlias?.model, item.modelOrAlias?.alias, item.model]) {
        if (typeof k === 'string' && k.trim()) map.set(k.trim(), label);
      }
    }
  }
  return map;
}

function summarizeMetadata(generators, modelMap) {
  const latestItem = generators.findLast(item => item?.chatModel);
  const latestChat = latestItem?.chatModel;
  const chatStart = latestChat?.chatStartMetadata;
  const rawContext = chatStart?.contextWindowMetadata;
  const used = tokenCount(rawContext?.estimatedTokensUsed), capacity = tokenCount(rawContext?.maxContextTokens);
  const max = capacity > 0 ? capacity : null;
  const compactionCount = resolveCompactionCount(chatStart);
  const fallbackModel = resolveModelName(latestChat, modelMap)
    || resolveModelName(generators.findLast(item => resolveModelName(item?.chatModel, modelMap))?.chatModel, modelMap);
  const model = fallbackModel;
  const endpointModel = resolveEndpointModel(latestItem);
  const context = used === null ? null : { usedTokens: used, maxTokens: max, usedFraction: max ? used / max : null, compactionCount, model, endpointModel };
  const seen = new Set();
  let speed = null;
  let cache = null;
  for (const [index, item] of generators.entries()) {
    const chat = item?.chatModel, usage = chat?.usage;
    if (!usage) continue;
    const id = usage.messageId || item.executionId || index;
    if (seen.has(id)) continue;
    seen.add(id);
    const nextCache = resolveCacheStats(usage);
    if (nextCache) cache = nextCache;
    const visible = tokenCount(usage.responseOutputTokens), output = tokenCount(usage.outputTokens), thinking = tokenCount(usage.thinkingOutputTokens);
    const tokens = visible ?? (output !== null && thinking !== null ? Math.max(0, output - thinking) : output);
    const duration = seconds(chat.streamingDuration);
    if (tokens === null || !(duration > 0)) continue;
    speed = { tokensPerSecond: tokens / duration, ttftSeconds: seconds(chat.timeToFirstToken),
      basis: visible !== null || (output !== null && thinking !== null) ? 'response' : 'all-output',
      shortSample: duration < 1, model: resolveModelName(chat, modelMap) || fallbackModel,
      endpointModel: resolveEndpointModel(item) };
    if (!Number.isFinite(speed.tokensPerSecond)) speed = null;
  }
  return { context, speed, cache };
}

function accountScope(status) {
  const email = status?.userStatus?.email;
  if (typeof email !== 'string' || !email.trim()) throw new Error('暂无法确认当前账号');
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

class ContextMonitor {
  constructor(client) {
    this.client = client;
    this.generation = 0;
    this.pending = new Map();
    this.windows = new Map();
  }

  sample(id) {
    if (!GUID.test(id)) return Promise.resolve({ conversationId: id, state: 'unavailable' });
    if (this.pending.has(id)) return this.pending.get(id);
    if (this.pending.size >= 4) return Promise.resolve({ conversationId: id, state: 'unavailable' });
    const generation = this.generation;
    const task = this.collect(id, generation);
    this.pending.set(id, task);
    task.finally(() => { if (this.pending.get(id) === task) this.pending.delete(id); });
    return task;
  }

  async collect(id, generation) {
    const signal = AbortSignal.timeout(20000);
    try {
      // Verify the same account and backend both before and after collecting.
      const server = await this.client.discover();
      const firstStatus = await this.client.call('GetUserStatus', {}, signal);
      const identity = accountScope(firstStatus);
      // Per-conversation anchor for incremental metadata sampling. Any scope
      // failure drops it so a stale anchor can never be trusted.
      let window = this.windows.get(id);
      if (!window) {
        if (this.windows.size >= 64) this.windows.clear(); // Long sessions never accumulate anchors.
        window = {};
        this.windows.set(id, window);
      }
      const metadata = await this.client.metadata(id, signal, window);
      const result = summarizeMetadata(metadata, extractModelMap(firstStatus));
      const currentIdentity = accountScope(await this.client.call('GetUserStatus', {}, signal));
      const currentServer = await this.client.discover();
      if (generation !== this.generation || identity !== currentIdentity || server.pid !== currentServer.pid
        || server.csrf !== currentServer.csrf || server.port !== currentServer.port) throw new Error('采集作用域已改变');
      return { conversationId: id, state: 'live', sampledAt: Date.now(), ...result };
    } catch {
      // No raw backend error, command line, credentials or message text crosses the bridge.
      this.windows.delete(id);
      return { conversationId: id, state: 'unavailable', context: null, speed: null, cache: null };
    }
  }

  reset() {
    this.generation++;
    this.pending.clear();
    this.windows.clear();
    this.client.reset();
  }
}

module.exports = { ContextMonitor, summarizeMetadata, resolveEndpointModel, resolveCompactionCount, resolveCacheStats, tokenCount, seconds };
