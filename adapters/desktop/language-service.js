const fs = require('node:fs/promises');
const http = require('node:http');
const { discoverProcesses, serverFromDiscovery, logPaths } = require('./language-service-discovery');

const METHODS = new Set([
  'GetUserStatus',
  'GetCascadeTrajectory',
  'GetCascadeTrajectoryGeneratorMetadata',
  'GetCascadeTrajectorySteps'
]);
const CONVERSATION_METHODS = new Set([
  'ListConversations',
  'UpdateConversation',
  'DeleteConversation'
]);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Diagnostic detail kept off the user-facing message: HTTP status plus the
// Connect error code/message only (never headers or request payload).
function sanitizeDetail(text) {
  return String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160);
}

function connectErrorText(buffer) {
  try {
    const parsed = JSON.parse(buffer.toString('utf8'));
    const text = [parsed?.code, parsed?.message].filter(v => typeof v === 'string' && v).join(': ');
    return text ? ` ${sanitizeDetail(text)}` : '';
  } catch {
    return '';
  }
}

function withDetail(error, detail) {
  const clean = sanitizeDetail(detail);
  if (clean) error.detail = clean;
  return error;
}

// Antigravity 2.34+ stopped passing --csrf_token on the language-server command
// line; the hub page carries the session token instead (bootstrap config /
// localStorage), and the launcher reads it through CDP. Shared shape check so a
// hostile page value can never become a header injection.
function sessionCsrfToken(value) {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  return /^[A-Za-z0-9_.-]{16,200}$/.test(token) ? token : null;
}

// Tail-window constants for incremental sampling. summarizeMetadata only
// consumes the newest context estimate plus the nearest completed-request
// speed, so the last few entries carry everything; in-flight requests never
// stack up eight deep in a real cascade.
const TAIL_WINDOW = 8;
const TAIL_PAGES = 4;
const TAIL_LIMIT = 256;

// A sampling window is usable only with a proven shape: positive total and a
// bounded executionId anchor (with its absolute trajectory position) from a
// previous successful sample.
function isTailWindow(window) {
  if (!window || typeof window !== 'object') return false;
  if (!Number.isSafeInteger(window.total) || window.total <= 0) return false;
  if (!Number.isSafeInteger(window.tailStart) || window.tailStart < 0 || window.tailStart >= window.total) return false;
  return Array.isArray(window.tailIds) && window.tailIds.length > 0 && window.tailIds.length <= TAIL_WINDOW;
}

// The entries covering the cached tail positions must reproduce them exactly;
// otherwise the conversation was reset, rebuilt or shrunk and only a full
// rebuild helps.
function sameTail(entries, window, offset) {
  if (!Array.isArray(entries)) return false;
  for (let index = 0; index < window.tailIds.length; index++) {
    const at = window.tailStart + index - offset;
    if (at < 0 || at >= entries.length) return false;
    if ((entries[at]?.executionId ?? null) !== window.tailIds[index]) return false;
  }
  return true;
}

// window.total tracks the verified end offset: items.length on the full path
// (items always equal the trajectory total there), anchor + items.length on
// the tail path (an empty page proved the end).
function updateWindow(window, items, total) {
  if (!window || typeof window !== 'object' || !Array.isArray(items) || !items.length) return;
  window.total = total;
  window.tailIds = items.slice(-TAIL_WINDOW).map(item => item?.executionId ?? null);
  window.tailStart = Math.max(0, total - window.tailIds.length);
}

const STEP_TAIL_WINDOW = 20;
const STEP_TAIL_ANCHOR = 6;
const STEP_TAIL_PAGES = 6;
const STEP_TAIL_LIMIT = 160;
const PASSIVE_STEP_TYPES = new Set(['CORTEX_STEP_TYPE_GENERIC', 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE']);
const TERMINAL_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_FAILED',
  'CORTEX_STEP_STATUS_INVALID'
]);

function stepIdentity(step) {
  if (!step || typeof step !== 'object') return '';
  return String(
    step.metadata?.executionId
    || step.plannerResponse?.messageId
    || step.userInput?.clientMessageId
    || `${step.type || ''}:${step.metadata?.createdAt || ''}`
  );
}

function isStepWindow(window) {
  if (!window || typeof window !== 'object') return false;
  if (!Number.isSafeInteger(window.total) || window.total <= 0) return false;
  if (!Number.isSafeInteger(window.tailStart) || window.tailStart < 0 || window.tailStart >= window.total) return false;
  return Array.isArray(window.tailIds) && window.tailIds.length > 0 && window.tailIds.length <= STEP_TAIL_ANCHOR;
}

function sameStepAnchor(entries, window, offset) {
  if (!Array.isArray(entries)) return false;
  for (let index = 0; index < window.tailIds.length; index++) {
    const at = window.tailStart + index - offset;
    if (at < 0 || at >= entries.length) return false;
    if (stepIdentity(entries[at]) !== window.tailIds[index]) return false;
  }
  return true;
}

function updateStepWindow(window, steps, stepsStartOffset, total) {
  if (!window || typeof window !== 'object' || !Array.isArray(steps) || !steps.length) return;
  const slice = steps.slice(-STEP_TAIL_ANCHOR);
  const startInSlice = steps.length - slice.length;
  window.total = total;
  window.tailIds = slice.map(stepIdentity);
  window.tailStart = stepsStartOffset + startInSlice;
}

function extractUserStepText(step, maxChars = 450) {
  const ui = step?.userInput;
  if (!ui || typeof ui !== 'object') return '';
  const fromItems = Array.isArray(ui.items)
    ? ui.items.map(item => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean).join('\n')
    : '';
  let raw = (fromItems || (typeof ui.userResponse === 'string' ? ui.userResponse : '')).trim();
  if (!raw) return '';
  raw = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*$/i, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim();
  return raw.length > maxChars ? raw.slice(0, maxChars).trim() + '…' : raw;
}

function extractAssistantStepText(step, maxChars = 950) {
  const raw = (
    (typeof step?.plannerResponse?.response === 'string' && step.plannerResponse.response)
    || (typeof step?.notifyUser?.message === 'string' && step.notifyUser.message)
    || ''
  ).trim();
  if (!raw) return '';
  if (raw.length <= maxChars) return raw;
  const head = Math.floor(maxChars * 0.22);
  const tail = maxChars - head - 5;
  return `${raw.slice(0, head).trim()}\n…\n${raw.slice(-tail).trim()}`;
}

function parseTimestampMs(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof value === 'object') {
    const sec = Number(value.seconds);
    const nanos = Number(value.nanos || 0);
    if (Number.isFinite(sec) && sec > 0 && Number.isFinite(nanos) && nanos >= 0 && nanos < 1e9) {
      return Math.floor(sec * 1000 + nanos / 1e6);
    }
  }
  return null;
}

function extractStepFinishedAtMs(step) {
  const meta = step?.metadata;
  const pr = step?.plannerResponse;
  for (const candidate of [
    meta?.finishedGeneratingAt,
    meta?.finished_generating_at,
    meta?.completedAt,
    meta?.completed_at,
    pr?.finishedGeneratingAt,
    pr?.completedAt,
    meta?.updatedAt,
    meta?.createdAt,
    meta?.created_at
  ]) {
    const ms = parseTimestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}

function summarizeRecentSteps(steps, totalSteps, cascadeIdle = true) {
  const empty = {
    idle: false,
    totalSteps,
    turnKey: null,
    finishedAtMs: null,
    lastUserText: '',
    lastAssistantText: '',
    previousUserText: '',
    previousAssistantText: ''
  };
  if (!cascadeIdle || !Array.isArray(steps) || !steps.length) return empty;
  for (const step of steps) {
    if (step?.status && !TERMINAL_STEP_STATUSES.has(step.status)) return empty;
  }
  let lastAssistantIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || PASSIVE_STEP_TYPES.has(step.type)) continue;
    if ((step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || step.type === 'CORTEX_STEP_TYPE_NOTIFY_USER')
      && step.status !== 'CORTEX_STEP_STATUS_CANCELED'
      && step.status !== 'CORTEX_STEP_STATUS_CANCELLED'
      && !(step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && Array.isArray(step.plannerResponse?.toolCalls) && step.plannerResponse.toolCalls.length > 0)
      && extractAssistantStepText(step, 80)) {
      lastAssistantIdx = i;
    }
    break;
  }
  if (lastAssistantIdx < 0) return empty;
  const lastStep = steps[lastAssistantIdx];
  const lastAssistantText = extractAssistantStepText(lastStep, 950);
  if (!lastAssistantText) return empty;

  let lastUserIdx = -1;
  for (let i = lastAssistantIdx - 1; i >= 0; i--) {
    if (steps[i]?.type === 'CORTEX_STEP_TYPE_USER_INPUT' && extractUserStepText(steps[i], 80)) {
      lastUserIdx = i;
      break;
    }
  }
  const lastUserText = lastUserIdx >= 0 ? extractUserStepText(steps[lastUserIdx], 450) : '';

  let previousAssistantText = '';
  let previousUserText = '';
  if (lastUserIdx > 0) {
    for (let i = lastUserIdx - 1; i >= 0; i--) {
      if (!previousAssistantText && steps[i]?.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
        const txt = extractAssistantStepText(steps[i], 280);
        if (txt) previousAssistantText = txt;
      } else if (previousAssistantText && steps[i]?.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        const txt = extractUserStepText(steps[i], 220);
        if (txt) { previousUserText = txt; break; }
      }
    }
  }

  const marker = lastStep?.plannerResponse?.messageId
    || lastStep?.metadata?.executionId
    || lastStep?.metadata?.finishedGeneratingAt
    || String(totalSteps);
  return {
    idle: true,
    totalSteps,
    turnKey: `${totalSteps}:${marker}`,
    finishedAtMs: extractStepFinishedAtMs(lastStep),
    lastUserText,
    lastAssistantText,
    previousUserText,
    previousAssistantText
  };
}

async function readLogTail(file) {
  const handle = await fs.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

// Only explicitly allowed read RPCs. No raw service data is returned to a renderer.
class LanguageService {
  constructor({ profile, target = 'hub', parentPid, processes = discoverProcesses, readLog = readLogTail, transport = http.request, getCsrf } = {}) {
    Object.assign(this, { profile, target, parentPid, processes, readLog, transport, getCsrf });
    this.requests = new Set();
    this.generation = 0;
  }

  // Session token reported by the AG hub page (AG 2.34+); used only when the
  // language-server command line no longer carries one.
  csrfToken() {
    return sessionCsrfToken(typeof this.getCsrf === 'function' ? this.getCsrf() : null);
  }

  async discover() {
    if (this.server && Date.now() - this.discoveredAt < 15000) return this.server;
    if (this.discovering) return this.discovering;
    const generation = this.generation;
    const task = (async () => {
      const rows = await this.processes({ target: this.target, parentPid: this.parentPid });
      if (generation !== this.generation) throw new Error('采集已取消');
      let server;
      if (this.target === 'ide') {
        if (rows.length !== 1) throw new Error('等待唯一的 IDE 对话后台');
        const row = rows[0];
        const csrf = row.command?.match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1] || this.csrfToken();
        const candidates = [];
        if (csrf) for (const port of [...row.ports].slice(0, 16)) {
          if (generation !== this.generation) throw new Error('采集已取消');
          if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
          const candidate = { pid: row.pid, port, csrf };
          try {
            const result = await this.request(candidate, 'GetUserStatus', {}, AbortSignal.timeout(2500));
            if (typeof result?.userStatus?.email === 'string' && result.userStatus.email.trim()) candidates.push(candidate);
          } catch { /* Only the PID-owned HTTP port speaks the read-only service. */ }
        }
        if (candidates.length === 1) server = candidates[0];
      } else {
        for (const file of logPaths(this.profile)) {
          try { server = serverFromDiscovery(await this.readLog(file, 'utf8'), rows, this.csrfToken()); break; }
          catch { /* Try the next known host log path; do not expose paths or credentials. */ }
        }
        // The startup "listening on random port" line rotates out of the log
        // tail on long sessions (business traffic alone pushes it beyond the
        // read window). Fall back to probing the PID-owned ports directly,
        // the same verified pattern as the IDE branch above.
        if (!server && rows.length === 1) {
          const row = rows[0];
          const csrf = row.command?.match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1] || this.csrfToken();
          if (csrf) {
            let found = 0;
            for (const port of [...row.ports].slice(0, 16)) {
              if (generation !== this.generation) throw new Error('采集已取消');
              if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
              const candidate = { pid: row.pid, port, csrf };
              try {
                const result = await this.request(candidate, 'GetUserStatus', {}, AbortSignal.timeout(2500));
                if (typeof result?.userStatus?.email === 'string' && result.userStatus.email.trim()) { server = candidate; found++; }
              } catch { /* Only the PID-owned HTTP port speaks the read-only service. */ }
            }
            // A hub backend answers on exactly one HTTP port; ambiguity fails closed.
            if (found > 1) server = null;
          }
        }
      }
      if (!server) throw new Error(rows.length > 1 ? '多个 AG 后台，暂不采集' : '等待 AG 本地统计接口');
      if (generation !== this.generation) throw new Error('采集已取消');
      this.server = server;
      this.discoveredAt = Date.now();
      return server;
    })();
    this.discovering = task;
    try { return await task; } finally { if (this.discovering === task) this.discovering = null; }
  }

  async call(method, body = {}, signal) {
    if (!METHODS.has(method)) throw new Error('不支持的统计接口');
    const generation = this.generation;
    const server = await this.discover();
    if (signal?.aborted || generation !== this.generation) throw new Error('采集已取消');
    try {
      return await this.request(server, method, body, signal);
    } catch (error) {
      if (generation === this.generation) this.server = null;
      throw error;
    }
  }

  async conversationCall(method, body = {}, signal) {
    if (!CONVERSATION_METHODS.has(method)) throw new Error('不支持的会话接口');
    const generation = this.generation;
    const server = await this.discover();
    if (signal?.aborted || generation !== this.generation) throw new Error('采集已取消');
    try {
      return await this.request(server, method, body, signal, '/product.v1.ConversationService/', CONVERSATION_METHODS);
    } catch (error) {
      if (generation === this.generation) this.server = null;
      throw error;
    }
  }

  async listConversations({ pageSize = 100, pageToken = '', includeArchived = false, parentConversationId } = {}, signal) {
    const size = Math.max(1, Math.min(100, Number.parseInt(pageSize, 10) || 100));
    const payload = { pageSize: size, includeArchived: Boolean(includeArchived) };
    if (typeof pageToken === 'string' && pageToken.trim()) payload.pageToken = pageToken.trim();
    if (typeof parentConversationId === 'string' && GUID.test(parentConversationId.trim())) {
      payload.parentConversationId = parentConversationId.trim().toLowerCase();
    }
    return this.conversationCall('ListConversations', payload, signal);
  }

  async archiveConversation(id, signal) {
    if (!GUID.test(id)) throw new Error('无效的对话 ID');
    return this.conversationCall('UpdateConversation', {
      conversationId: id.toLowerCase(),
      annotations: { archived: true }
    }, signal);
  }

  async deleteConversation(id, signal) {
    if (!GUID.test(id)) throw new Error('无效的对话 ID');
    return this.conversationCall('DeleteConversation', {
      conversationId: id.toLowerCase()
    }, signal);
  }

  request(server, method, body, signal, servicePath = '/exa.language_server_pb.LanguageServerService/', allowed = METHODS) {
    if (!allowed.has(method)) return Promise.reject(new Error('不支持的统计接口'));
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const request = this.transport({ hostname: '127.0.0.1', port: server.port, method: 'POST',
        path: servicePath + method, signal,
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': server.csrf, 'x-antigravity-csrf-token': server.csrf,
          'Content-Length': Buffer.byteLength(data) }
      }, response => {
        let size = 0;
        const chunks = [];
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) request.destroy(new Error('统计数据过大'));
          else chunks.push(chunk);
        });
        response.on('error', () => reject(new Error('统计连接中断')));
        response.on('aborted', () => reject(new Error('统计连接中断')));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            return reject(withDetail(new Error('当前 AG 统计接口不可用'),
              `HTTP ${response.statusCode}${connectErrorText(Buffer.concat(chunks))}`));
          }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new Error('AG 统计数据无法解析')); }
        });
      });
      this.requests.add(request);
      request.on('close', () => this.requests.delete(request));
      request.on('error', error => reject(withDetail(new Error('AG 统计采集暂不可用'), error?.code || error?.message || '')));
      request.setTimeout(8000, () => request.destroy(new Error('统计连接超时')));
      request.end(data);
    });
  }

  // Incremental sampling: GetCascadeTrajectory ships the whole trajectory
  // (verified ~1MB on a 14-step conversation — steps dwarf the metadata), so
  // steady-state refreshes only page the metadata-only RPC from a cached
  // anchor. Correctness contract: the tail window is trusted only when the
  // cached executionIds match exactly and a following empty page proves the
  // end was reached; any surprise falls back to the full rebuild below.
  async metadata(id, signal, window) {
    if (!GUID.test(id)) throw new Error('无效的对话 ID');
    if (isTailWindow(window)) {
      const tail = await this.tailWindow(id, window, signal);
      if (tail) return tail;
    }
    const items = await this.fullTrajectory(id, signal);
    if (window && typeof window === 'object') updateWindow(window, items, items.length);
    return items;
  }

  async tailWindow(id, window, signal) {
    const anchor = Math.max(0, window.total - TAIL_WINDOW);
    const items = [];
    let offset = anchor;
    let complete = false;
    for (let page = 0; page < TAIL_PAGES && !complete; page++) {
      const response = await this.call('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: id, generatorMetadataOffset: offset }, signal);
      const entries = response.generatorMetadata ?? response.generatorMetadatas;
      // The end-of-trajectory probe comes back as an empty body ({}), not an
      // empty array — both mean the offset is past the last entry. Page 0 has
      // already verified continuity, so this is the trusted end proof.
      if (!Array.isArray(entries) || !entries.length) { complete = true; break; }
      if (page === 0 && !sameTail(entries, window, offset)) return null;
      items.push(...entries);
      offset += entries.length;
      if (items.length > TAIL_LIMIT) return null; // Runaway growth: rebuild.
    }
    if (!complete || !items.length) return null;
    updateWindow(window, items, anchor + items.length);
    return items;
  }

  async fullTrajectory(id, signal) {
    let first = await this.call('GetCascadeTrajectory', { cascadeId: id, trajectoryVerbosity: 2 }, signal);
    if (first.trajectory?.cascadeId?.toLowerCase() !== id.toLowerCase()) throw new Error('对话统计不匹配');
    const items = first.trajectory.generatorMetadata || [];
    const total = Number(first.numTotalGeneratorMetadata ?? items.length);
    first = null;
    if (!Array.isArray(items) || !Number.isSafeInteger(total) || total < items.length || total > 10000) throw new Error('统计样本范围不支持');
    // Discard steps/body immediately. Never persist trajectories or enumerate conversations.
    let pages = 0;
    while (items.length < total) {
      if (++pages > 32) throw new Error('统计分页超过上限');
      const page = await this.call('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: id, generatorMetadataOffset: items.length }, signal);
      const entries = page.generatorMetadata || page.generatorMetadatas;
      if (!Array.isArray(entries) || !entries.length || items.length + entries.length > total) throw new Error('统计分页不完整');
      items.push(...entries);
    }
    return items;
  }

  // Incremental tail-step reader for predictive input. Reads only the trailing
  // conversational steps, extracts bounded plain-text snippets, and immediately
  // discards raw step payloads so full trajectories are never retained.
  async recentTurn(id, signal, stepWindow) {
    if (!GUID.test(id)) throw new Error('无效的对话 ID');
    if (isStepWindow(stepWindow)) {
      const tail = await this.tailSteps(id, stepWindow, signal);
      if (tail) return summarizeRecentSteps(tail.steps, tail.total, true);
    }
    let first = await this.call('GetCascadeTrajectory', { cascadeId: id, trajectoryVerbosity: 2 }, signal);
    if (first.trajectory?.cascadeId?.toLowerCase() !== id.toLowerCase()) throw new Error('对话轨迹不匹配');
    const cascadeIdle = !first.status || first.status === 'CASCADE_RUN_STATUS_IDLE';
    const initialSteps = Array.isArray(first.trajectory?.steps) ? first.trajectory.steps : [];
    const total = Number.isSafeInteger(Number(first.numTotalSteps))
      ? Number(first.numTotalSteps)
      : initialSteps.length;
    first = null;
    if (total < 0 || total > 50000) throw new Error('对话步数超出支持范围');
    if (total === 0) return { idle: cascadeIdle, totalSteps: 0, turnKey: null, finishedAtMs: null, turns: [] };
    let tail = initialSteps;
    let tailOffset = 0;
    if (initialSteps.length < total) {
      tailOffset = Math.max(0, total - STEP_TAIL_WINDOW);
      tail = [];
      let offset = tailOffset;
      let pages = 0;
      while (offset < total && pages++ < STEP_TAIL_PAGES) {
        const page = await this.call('GetCascadeTrajectorySteps', { cascadeId: id, stepOffset: offset }, signal);
        const entries = page.steps;
        if (!Array.isArray(entries) || !entries.length) break;
        tail.push(...entries);
        offset += entries.length;
      }
    } else if (initialSteps.length > STEP_TAIL_WINDOW) {
      tailOffset = initialSteps.length - STEP_TAIL_WINDOW;
      tail = initialSteps.slice(tailOffset);
    }
    const actualTotal = Math.max(total, tailOffset + tail.length);
    if (cascadeIdle && stepWindow && typeof stepWindow === 'object' && tail.length) {
      updateStepWindow(stepWindow, tail, tailOffset, actualTotal);
    } else if (!cascadeIdle && stepWindow && typeof stepWindow === 'object') {
      delete stepWindow.total;
      delete stepWindow.tailIds;
      delete stepWindow.tailStart;
    }
    return summarizeRecentSteps(tail, actualTotal, cascadeIdle);
  }

  async tailSteps(id, stepWindow, signal) {
    const anchor = Math.max(0, stepWindow.total - STEP_TAIL_ANCHOR);
    const steps = [];
    let offset = anchor;
    let complete = false;
    for (let page = 0; page < STEP_TAIL_PAGES && !complete; page++) {
      const response = await this.call('GetCascadeTrajectorySteps', { cascadeId: id, stepOffset: offset }, signal);
      const entries = response.steps;
      if (!Array.isArray(entries) || !entries.length) { complete = true; break; }
      if (page === 0 && !sameStepAnchor(entries, stepWindow, offset)) return null;
      steps.push(...entries);
      offset += entries.length;
      if (steps.length > STEP_TAIL_LIMIT) return null;
    }
    if (!complete || !steps.length) return null;
    const total = anchor + steps.length;
    const sliceOffset = steps.length > STEP_TAIL_WINDOW ? steps.length - STEP_TAIL_WINDOW : 0;
    const kept = sliceOffset ? steps.slice(sliceOffset) : steps;
    updateStepWindow(stepWindow, kept, anchor + sliceOffset, total);
    return { steps: kept, total };
  }

  reset() {
    this.generation++;
    this.server = null;
    this.discovering = null;
    for (const request of this.requests) request.destroy();
    this.requests.clear();
  }
}

module.exports = { LanguageService, GUID, sessionCsrfToken, parseTimestampMs };
