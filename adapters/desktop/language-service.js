const fs = require('node:fs/promises');
const http = require('node:http');
const { discoverProcesses, serverFromDiscovery, logPaths } = require('./language-service-discovery');

const METHODS = new Set(['GetUserStatus', 'GetCascadeTrajectory', 'GetCascadeTrajectoryGeneratorMetadata']);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  request(server, method, body, signal) {
    if (!METHODS.has(method)) return Promise.reject(new Error('不支持的统计接口'));
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const request = this.transport({ hostname: '127.0.0.1', port: server.port, method: 'POST',
        path: '/exa.language_server_pb.LanguageServerService/' + method, signal,
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': server.csrf, 'Content-Length': Buffer.byteLength(data) }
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
          if (response.statusCode !== 200) return reject(new Error('当前 AG 统计接口不可用'));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(new Error('AG 统计数据无法解析')); }
        });
      });
      this.requests.add(request);
      request.on('close', () => this.requests.delete(request));
      request.on('error', () => reject(new Error('AG 统计采集暂不可用')));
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

  reset() {
    this.generation++;
    this.server = null;
    this.discovering = null;
    for (const request of this.requests) request.destroy();
    this.requests.clear();
  }
}

module.exports = { LanguageService, GUID, sessionCsrfToken };
