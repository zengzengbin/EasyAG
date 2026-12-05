// Manual permanent deletion for already-archived Antigravity conversations and
// orphaned brain artifact directories.
// Safety contract:
// - Never runs automatically; only invoked by explicit user confirmation.
// - Never deletes non-archived, pinned, starred, running, or currently open conversations
//   (enforced server-side on both listing and deletion).
// - Syncs the persistent TokenUsage ledger before deleting any brain directory so
//   historical token statistics are never lost.
// - Deletes descendants before parents via official `ConversationService/DeleteConversation`,
//   then removes residual on-disk artifacts (`brain/<uuid>`, `presence/<uuid>.lock`, etc.)
//   only after verifying the primary conversation DB is gone.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { GUID, parseTimestampMs } = require('../adapters/desktop/language-service');

const MAX_LIST_PAGES = 50;
const MAX_CHILD_DEPTH = 6;
const MAX_CHILDREN_PER_ROOT = 100;
// Root trees scanned in parallel; the actual ListConversations load is capped by
// CHILD_QUERY_CONCURRENCY (each call costs ~2s server-side and throughput saturates near 4).
const CHILD_LOOKUP_CONCURRENCY = 8;
const CHILD_QUERY_CONCURRENCY = 4;
const LIST_TIMEOUT_MS = 180 * 1000;
const DELETE_TIMEOUT_MS = 300 * 1000;
// Listing-only cache of archived trees; deletion always re-enumerates live.
const TREE_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

function defaultAntigravityDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function normalizeGuid(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return GUID.test(trimmed) ? trimmed : null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resolveDirectChild(baseDir, entryName) {
  if (!entryName || entryName.includes('/') || entryName.includes('\\') || entryName === '.' || entryName === '..') {
    return null;
  }
  const root = path.resolve(baseDir);
  const full = path.resolve(root, entryName);
  return path.dirname(full) === root ? full : null;
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function safeLstat(targetPath) {
  try {
    return await fsp.lstat(targetPath);
  } catch {
    return null;
  }
}

async function safeDirStats(dirPath, maxDepth = 16) {
  let bytes = 0;
  let newestMs = 0;
  const rootStat = await safeLstat(dirPath);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { exists: false, bytes: 0, newestMs: 0 };
  }
  newestMs = rootStat.mtimeMs || 0;

  async function walk(current, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const stat = await safeLstat(full);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.mtimeMs > newestMs) newestMs = stat.mtimeMs;
      if (stat.isDirectory()) {
        await walk(full, depth + 1);
      } else if (stat.isFile()) {
        bytes += stat.size;
      }
    }
  }

  await walk(dirPath, 0);
  return { exists: true, bytes, newestMs };
}

async function safeRemoveDir(dirPath, { retries = 3, delayMs = 150 } = {}) {
  const stat = await safeLstat(dirPath);
  if (!stat) return { existed: false, removed: true, error: null };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { existed: true, removed: false, error: '路径不是普通目录（已跳过符号链接）' };
  }
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      const after = await safeLstat(dirPath);
      if (!after) return { existed: true, removed: true, error: null };
      lastError = new Error('目录未能完全移除');
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_FS_CODES.has(error?.code)) break;
    }
    if (attempt < retries) await sleep(delayMs);
  }
  return { existed: true, removed: false, error: lastError?.message || '目录删除失败' };
}

async function safeRemoveFile(filePath, { retries = 3, delayMs = 120 } = {}) {
  const stat = await safeLstat(filePath);
  if (!stat) return { existed: false, removed: true, error: null };
  if (stat.isSymbolicLink() || stat.isDirectory()) {
    return { existed: true, removed: false, error: '路径不是普通文件' };
  }
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fsp.unlink(filePath);
      return { existed: true, removed: true, error: null };
    } catch (error) {
      if (error?.code === 'ENOENT') return { existed: true, removed: true, error: null };
      lastError = error;
      if (!RETRYABLE_FS_CODES.has(error?.code)) break;
    }
    if (attempt < retries) await sleep(delayMs);
  }
  return { existed: true, removed: false, error: lastError?.message || '文件删除失败' };
}

async function buildConversationFileIndex(conversationsDir) {
  const byId = new Map();
  let entries;
  try {
    entries = await fsp.readdir(conversationsDir, { withFileTypes: true });
  } catch {
    return byId;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\./i);
    if (!match) continue;
    const id = match[1].toLowerCase();
    const full = resolveDirectChild(conversationsDir, entry.name);
    if (!full) continue;
    const stat = await safeLstat(full);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    let bucket = byId.get(id);
    if (!bucket) {
      bucket = { files: [], bytes: 0 };
      byId.set(id, bucket);
    }
    bucket.files.push({ name: entry.name, fullPath: full, size: stat.size });
    bucket.bytes += stat.size;
  }
  return byId;
}

function conversationTitle(conv, id) {
  const rawTitle = typeof conv?.annotations?.title === 'string' ? conv.annotations.title.trim() : '';
  if (rawTitle) return rawTitle.replace(/\s+/g, ' ').slice(0, 80);
  const summary = typeof conv?.state?.summary === 'string' ? conv.state.summary.trim() : '';
  if (summary) {
    const clean = summary.replace(/\s+/g, ' ');
    return clean.length > 64 ? `${clean.slice(0, 63)}…` : clean;
  }
  return `未命名会话 (${id.slice(0, 8)})`;
}

function protectionReason(conv, id, excludeIds) {
  if (excludeIds.has(id)) return '当前打开中';
  const state = conv?.state || {};
  if (state.runState && state.runState !== 'RUN_STATE_IDLE') return '运行中';
  const ann = conv?.annotations || {};
  if (ann.pinned === true && ann.starred === true) return '已置顶且星标';
  if (ann.pinned === true) return '已置顶';
  if (ann.starred === true) return '已星标';
  return '';
}

// Error raised when a conversation tree cannot be enumerated completely or trustworthily.
// `protectReason` is a short label shown in the list; such trees are never deleted.
function treeError(message, protectReason) {
  const error = new Error(message);
  error.protectReason = protectReason;
  return error;
}

function createLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { task, resolve, reject } = queue.shift();
    Promise.resolve().then(task).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return task => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    next();
  });
}

function isChildConversation(conv, id) {
  const meta = conv?.metadata || {};
  if (meta.parentConversationId) return true;
  if (meta.rootConversationId && String(meta.rootConversationId).toLowerCase() !== id) return true;
  return false;
}

class ArchiveCleanup {
  constructor({
    languageService,
    events = null,
    isRunning = () => false,
    activeConversationIds = async () => new Set(),
    syncTokenUsage = null,
    dataDir = defaultAntigravityDataDir(),
    now = () => Date.now(),
    orphanMinAgeMs = DEFAULT_ORPHAN_MIN_AGE_MS
  }) {
    this.client = languageService;
    this.events = events;
    this.isRunning = isRunning;
    this.activeConversationIds = activeConversationIds;
    this.syncTokenUsage = syncTokenUsage;
    this.dataDir = dataDir;
    this.now = now;
    this.orphanMinAgeMs = orphanMinAgeMs;
    this.pending = null;
    this.limitQuery = createLimiter(CHILD_QUERY_CONCURRENCY);
    this.treeCache = new Map();
  }

  _subDirs() {
    return {
      conversations: path.join(this.dataDir, 'conversations'),
      brain: path.join(this.dataDir, 'brain'),
      annotations: path.join(this.dataDir, 'annotations'),
      presence: path.join(this.dataDir, 'presence')
    };
  }

  async _listAllTopLevel(signal) {
    const all = [];
    const seenIds = new Set();
    const seenTokens = new Set();
    let pageToken = '';
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this.client.listConversations(
        { pageSize: 100, pageToken, includeArchived: true },
        signal
      );
      const items = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const conv of items) {
        const id = normalizeGuid(conv?.id);
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        all.push({ id, conv });
      }
      const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
      if (!nextToken || !items.length || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    return all;
  }

  // Every returned item must declare `metadata.parentConversationId === parentId`.
  // If the server ignores the filter (and returns unrelated conversations) the whole
  // tree is treated as untrusted instead of silently deleting them as "children".
  async _listDirectChildren(parentId, signal) {
    const children = [];
    const seenIds = new Set();
    const seenTokens = new Set();
    let pageToken = '';
    let complete = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this.limitQuery(() => this.client.listConversations(
        { pageSize: 100, pageToken, includeArchived: true, parentConversationId: parentId },
        signal
      ));
      const items = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const conv of items) {
        const id = normalizeGuid(conv?.id);
        if (!id || id === parentId || seenIds.has(id)) continue;
        if (normalizeGuid(conv?.metadata?.parentConversationId) !== parentId) {
          throw treeError('子会话查询结果与父会话不符，已停止处理该会话树', '子会话校验失败');
        }
        seenIds.add(id);
        children.push({ id, conv });
      }
      const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
      if (!nextToken || !items.length || seenTokens.has(nextToken)) {
        complete = true;
        break;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    if (!complete) throw treeError('子会话分页超过上限，无法完整枚举', '子会话过多');
    return children;
  }

  // BFS traversal returning descendants ordered by depth ascending (so reversing
  // yields leaf/child-first deletion order). Throws instead of truncating, so a
  // parent is never deleted while some of its descendants were not enumerated.
  async _collectDescendants(rootId, signal) {
    const visited = new Set([rootId]);
    const descendants = [];
    let frontier = [rootId];

    for (let depth = 1; frontier.length > 0; depth++) {
      const nextFrontier = [];
      // Query the whole level in parallel (bounded by the shared limiter), then
      // process results in frontier order so ordering and errors stay deterministic.
      const results = await Promise.allSettled(frontier.map(parentId => this._listDirectChildren(parentId, signal)));
      for (let index = 0; index < frontier.length; index++) {
        const parentId = frontier[index];
        const result = results[index];
        let direct;
        if (result.status === 'fulfilled') {
          direct = result.value;
        } else {
          const error = result.reason;
          if (error?.protectReason) throw error;
          const where = parentId === rootId ? '查询本会话的子会话' : `查询第 ${depth - 1} 层子会话 ${parentId.slice(0, 8)} 的下级`;
          const wrapped = treeError(error?.message || '子会话查询失败', '子会话查询失败');
          wrapped.detail = [where, error?.message, error?.detail].filter(Boolean).join('：');
          throw wrapped;
        }
        for (const item of direct) {
          if (visited.has(item.id)) continue;
          if (depth > MAX_CHILD_DEPTH) {
            throw treeError(`子会话层级超过 ${MAX_CHILD_DEPTH} 层，无法完整处理`, '子会话层级过深');
          }
          if (descendants.length >= MAX_CHILDREN_PER_ROOT) {
            throw treeError(`子会话数量超过 ${MAX_CHILDREN_PER_ROOT} 个，无法完整处理`, '子会话过多');
          }
          visited.add(item.id);
          descendants.push({ id: item.id, conv: item.conv, depth });
          nextFrontier.push(item.id);
        }
      }
      frontier = nextFrontier;
    }
    return descendants;
  }

  async _singleConversationBytes(id, convIndex, dirs) {
    let dbBytes = 0;
    if (convIndex) {
      dbBytes = convIndex.get(id)?.bytes || 0;
    } else {
      for (const suffix of ['.db', '.db-wal', '.db-shm', '.pb']) {
        const fpath = resolveDirectChild(dirs.conversations, `${id}${suffix}`);
        const st = fpath ? await safeLstat(fpath) : null;
        if (st && !st.isSymbolicLink() && st.isFile()) dbBytes += st.size;
      }
    }
    const brainPath = resolveDirectChild(dirs.brain, id);
    const brainStats = brainPath ? await safeDirStats(brainPath) : { exists: false, bytes: 0, newestMs: 0 };
    const annotPath = resolveDirectChild(dirs.annotations, `${id}.pbtxt`);
    const annotStat = annotPath ? await safeLstat(annotPath) : null;
    const presPath = resolveDirectChild(dirs.presence, `${id}.lock`);
    const presStat = presPath ? await safeLstat(presPath) : null;
    const extraBytes = (annotStat && !annotStat.isSymbolicLink() && annotStat.isFile() ? annotStat.size : 0)
      + (presStat && !presStat.isSymbolicLink() && presStat.isFile() ? presStat.size : 0);
    return {
      dbBytes,
      brainBytes: brainStats.bytes,
      extraBytes,
      totalBytes: dbBytes + brainStats.bytes + extraBytes
    };
  }

  async _scanOrphanBrains(convIndex, knownIds, excludeIds, dirs) {
    const orphans = [];
    let entries;
    try {
      entries = await fsp.readdir(dirs.brain, { withFileTypes: true });
    } catch {
      return orphans;
    }
    const cutoff = this.now() - Math.max(0, Number(this.orphanMinAgeMs) || 0);
    for (const entry of entries) {
      const id = normalizeGuid(entry.name);
      if (!id) continue;
      if (convIndex.has(id) || knownIds.has(id) || excludeIds.has(id)) continue;
      const full = resolveDirectChild(dirs.brain, entry.name);
      if (!full) continue;
      const stats = await safeDirStats(full);
      if (!stats.exists) continue;
      if (stats.newestMs > cutoff) continue;
      orphans.push({
        id,
        dirName: entry.name,
        sizeBytes: stats.bytes,
        updatedMs: Math.floor(stats.newestMs),
        updatedAt: stats.newestMs > 0 ? new Date(stats.newestMs).toISOString() : null
      });
    }
    orphans.sort((a, b) => (b.sizeBytes - a.sizeBytes) || ((a.updatedMs || 0) - (b.updatedMs || 0)));
    return orphans;
  }

  async listArchived() {
    if (!this.isRunning()) {
      return { ok: false, error: '请先启动 Antigravity 并等待连接就绪后再查看已归档会话' };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
    try {
      const dirs = this._subDirs();
      const [rawExclude, topLevel, convIndex] = await Promise.all([
        this.activeConversationIds().catch(() => new Set()),
        this._listAllTopLevel(controller.signal),
        buildConversationFileIndex(dirs.conversations)
      ]);
      const excludeIds = new Set([...(rawExclude || [])].map(v => String(v).toLowerCase()));
      const knownIds = new Set(topLevel.map(entry => entry.id));

      const archivedRoots = topLevel.filter(({ id, conv }) =>
        conv?.annotations?.archived === true && !isChildConversation(conv, id)
      );

      // Lookup descendants for archived roots with bounded concurrency.
      const items = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < archivedRoots.length) {
          const current = archivedRoots[cursor++];
          const { id, conv } = current;
          let descendants = [];
          let treeReason = '';
          let treeDetail = '';
          try {
            descendants = this._cachedDescendants(id, conv);
            if (!descendants) {
              descendants = await this._collectDescendants(id, controller.signal);
              this._storeDescendants(id, conv, descendants);
            }
          } catch (error) {
            descendants = [];
            treeReason = error?.protectReason || '子会话查询失败';
            treeDetail = error?.detail || error?.message || '';
          }
          for (const d of descendants) knownIds.add(d.id);

          let protectedReason = protectionReason(conv, id, excludeIds) || treeReason;
          if (!protectedReason) {
            for (const d of descendants) {
              const childReason = protectionReason(d.conv, d.id, excludeIds);
              if (childReason === '当前打开中' || childReason === '运行中') {
                protectedReason = `子会话${childReason}`;
                break;
              }
            }
          }

          const rootSizes = await this._singleConversationBytes(id, convIndex, dirs);
          let dbBytes = rootSizes.dbBytes;
          let brainBytes = rootSizes.brainBytes;
          let extraBytes = rootSizes.extraBytes;
          for (const d of descendants) {
            const ds = await this._singleConversationBytes(d.id, convIndex, dirs);
            dbBytes += ds.dbBytes;
            brainBytes += ds.brainBytes;
            extraBytes += ds.extraBytes;
          }

          const updatedMs = parseTimestampMs(conv?.state?.updateTime)
            || parseTimestampMs(conv?.metadata?.createTime)
            || 0;
          items.push({
            id,
            title: conversationTitle(conv, id),
            updatedMs,
            updatedAt: updatedMs > 0 ? new Date(updatedMs).toISOString() : null,
            childCount: descendants.length,
            dbBytes,
            brainBytes,
            totalBytes: dbBytes + brainBytes + extraBytes,
            protected: Boolean(protectedReason),
            protectedReason,
            ...(protectedReason && protectedReason === treeReason && treeDetail ? { protectedDetail: treeDetail } : {})
          });
        }
      };

      const workers = Array.from(
        { length: Math.min(CHILD_LOOKUP_CONCURRENCY, Math.max(1, archivedRoots.length)) },
        () => worker()
      );
      await Promise.all(workers);
      const archivedIds = new Set(archivedRoots.map(root => root.id));
      for (const cachedId of this.treeCache.keys()) {
        if (!archivedIds.has(cachedId)) this.treeCache.delete(cachedId);
      }

      items.sort((a, b) => (b.totalBytes - a.totalBytes) || (a.updatedMs - b.updatedMs));
      const totalBytes = items.reduce((sum, item) => sum + item.totalBytes, 0);

      const orphanBrains = await this._scanOrphanBrains(convIndex, knownIds, excludeIds, dirs);
      const orphanTotalBytes = orphanBrains.reduce((sum, item) => sum + item.sizeBytes, 0);

      return {
        ok: true,
        items,
        totalBytes,
        orphanBrains: orphanBrains.map(({ id, sizeBytes, updatedMs, updatedAt }) => ({
          id, sizeBytes, updatedMs, updatedAt
        })),
        orphanTotalBytes,
        scannedAt: this.now()
      };
    } catch (error) {
      return {
        ok: false,
        error: error.message || '无法读取已归档会话列表，请确认 Antigravity 已连接就绪'
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  _treeCacheKey(conv) {
    const updateTime = conv?.state?.updateTime;
    return typeof updateTime === 'string' && updateTime ? updateTime : '';
  }

  _cachedDescendants(id, conv) {
    const entry = this.treeCache.get(id);
    if (!entry) return null;
    const key = this._treeCacheKey(conv);
    if (!key || entry.key !== key || this.now() - entry.at > TREE_CACHE_TTL_MS) {
      this.treeCache.delete(id);
      return null;
    }
    return entry.descendants;
  }

  _storeDescendants(id, conv, descendants) {
    const key = this._treeCacheKey(conv);
    if (key) this.treeCache.set(id, { key, at: this.now(), descendants });
  }

  deleteSelected(options = {}) {
    if (this.pending) {
      return Promise.resolve({ ok: false, error: '正在执行清理，请等待当前任务完成' });
    }
    this.pending = this._deleteSelected(options).finally(() => { this.pending = null; });
    return this.pending;
  }

  async _waitPrimaryDbGone(id, dirs) {
    const primary = resolveDirectChild(dirs.conversations, `${id}.db`);
    if (!primary) return false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const stat = await safeLstat(primary);
      if (!stat) return true;
      await sleep(100);
    }
    return !(await safeLstat(primary));
  }

  async _cleanupResidualFiles(id, dirs) {
    const warnings = [];
    // Remove residual conversation sidecar files (.db-wal, .db-shm, legacy .pb) if present.
    for (const suffix of ['.db-wal', '.db-shm', '.pb']) {
      const fpath = resolveDirectChild(dirs.conversations, `${id}${suffix}`);
      if (!fpath) continue;
      const res = await safeRemoveFile(fpath);
      if (!res.removed) warnings.push(`${id.slice(0, 8)} 残留文件未移除 (${suffix}): ${res.error}`);
    }
    // Remove brain/<uuid>/ directory (the main residual storage hog).
    const brainPath = resolveDirectChild(dirs.brain, id);
    if (brainPath) {
      const res = await safeRemoveDir(brainPath);
      if (!res.removed) warnings.push(`${id.slice(0, 8)} 产物目录仍被占用，未能移除: ${res.error}`);
    }
    // Remove residual annotations/<uuid>.pbtxt and presence/<uuid>.lock.
    for (const [dir, suffix] of [[dirs.annotations, '.pbtxt'], [dirs.presence, '.lock']]) {
      const fpath = resolveDirectChild(dir, `${id}${suffix}`);
      if (!fpath) continue;
      const res = await safeRemoveFile(fpath);
      if (!res.removed) warnings.push(`${id.slice(0, 8)} 辅助文件未移除 (${suffix}): ${res.error}`);
    }
    return warnings;
  }

  async _deleteSelected({ conversationIds = [], orphanBrainIds = [] } = {}) {
    const requestedConvIds = [...new Set(
      (Array.isArray(conversationIds) ? conversationIds : []).map(normalizeGuid).filter(Boolean)
    )];
    const requestedOrphanIds = [...new Set(
      (Array.isArray(orphanBrainIds) ? orphanBrainIds : []).map(normalizeGuid).filter(Boolean)
    )];

    if (!requestedConvIds.length && !requestedOrphanIds.length) {
      return { ok: false, error: '请先勾选要彻底删除的已归档会话或孤儿产物目录' };
    }
    if (!this.isRunning()) {
      return { ok: false, error: '请先启动 Antigravity 并等待连接就绪后再执行删除' };
    }

    // Preserve historical Token statistics in the persistent ledger before deleting any brain dir.
    if (typeof this.syncTokenUsage === 'function') {
      try {
        await Promise.resolve(this.syncTokenUsage());
      } catch (error) {
        this.events?.log?.('SYSTEM', `删除前同步 Token 账本未完成（将继续清理）：${error?.message || error}`, 'tag-warn');
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
    const failed = [];
    const warnings = [];
    let deletedConversations = 0;
    let deletedChildren = 0;
    let deletedOrphans = 0;
    let freedBytes = 0;

    try {
      const dirs = this._subDirs();
      const [rawExclude, topLevel] = await Promise.all([
        this.activeConversationIds().catch(() => new Set()),
        this._listAllTopLevel(controller.signal)
      ]);
      const excludeIds = new Set([...(rawExclude || [])].map(v => String(v).toLowerCase()));
      const topMap = new Map(topLevel.map(entry => [entry.id, entry.conv]));
      const knownIds = new Set(topLevel.map(entry => entry.id));
      for (const rootId of requestedConvIds) this.treeCache.delete(rootId);

      // Enumerate every eligible tree up front in parallel (bounded by the shared
      // query limiter) so large batches are not serialized root by root.
      const trees = new Map();
      for (const rootId of requestedConvIds) {
        const conv = topMap.get(rootId);
        if (!conv || conv?.annotations?.archived !== true || protectionReason(conv, rootId, excludeIds)) continue;
        trees.set(rootId, this._collectDescendants(rootId, controller.signal).then(
          descendants => ({ descendants }),
          error => ({ error })
        ));
      }

      for (const rootId of requestedConvIds) {
        const conv = topMap.get(rootId);
        if (!conv) {
          failed.push({ id: rootId, stage: 'validate', error: '会话不存在或已删除' });
          continue;
        }
        if (conv?.annotations?.archived !== true) {
          failed.push({ id: rootId, stage: 'validate', error: '仅允许删除已归档会话' });
          continue;
        }
        const rootProtect = protectionReason(conv, rootId, excludeIds);
        if (rootProtect) {
          failed.push({ id: rootId, stage: 'validate', error: `会话受保护（${rootProtect}）` });
          continue;
        }

        const tree = await trees.get(rootId);
        if (tree.error) {
          failed.push({ id: rootId, stage: 'children', error: tree.error.message || '无法查询关联子会话' });
          continue;
        }
        const descendants = tree.descendants;
        for (const d of descendants) knownIds.add(d.id);

        const blockedChild = descendants.find(d => {
          const reason = protectionReason(d.conv, d.id, excludeIds);
          return reason === '当前打开中' || reason === '运行中';
        });
        if (blockedChild) {
          failed.push({ id: rootId, stage: 'validate', error: '关联子会话正在运行或打开中，已跳过' });
          continue;
        }

        // Delete deepest descendants first, then the root archived conversation.
        const order = [...descendants].reverse().map(d => ({ id: d.id, isChild: true }));
        order.push({ id: rootId, isChild: false });

        for (const target of order) {
          const before = await this._singleConversationBytes(target.id, null, dirs);
          try {
            await this.client.deleteConversation(target.id, controller.signal);
          } catch (error) {
            failed.push({
              id: target.id,
              stage: 'rpc',
              error: error.message || '官方删除接口调用失败'
            });
            if (target.isChild) {
              // Keep the parent so the remaining child stays reachable and can be retried later.
              failed.push({ id: rootId, stage: 'children', error: '关联子会话删除失败，已保留父会话' });
            }
            break;
          }

          const dbGone = await this._waitPrimaryDbGone(target.id, dirs);
          if (dbGone) {
            const resWarnings = await this._cleanupResidualFiles(target.id, dirs);
            warnings.push(...resWarnings);
          } else {
            warnings.push(`${target.id.slice(0, 8)} 轨迹库仍被占用，暂未清理产物目录`);
          }

          const after = await this._singleConversationBytes(target.id, null, dirs);
          freedBytes += Math.max(0, before.totalBytes - after.totalBytes);
          if (target.isChild) deletedChildren++;
          else deletedConversations++;
        }
      }

      if (requestedOrphanIds.length > 0) {
        const postConvIndex = await buildConversationFileIndex(dirs.conversations);
        const cutoff = this.now() - Math.max(0, Number(this.orphanMinAgeMs) || 0);
        for (const oid of requestedOrphanIds) {
          if (postConvIndex.has(oid) || knownIds.has(oid) || excludeIds.has(oid)) {
            failed.push({ id: oid, stage: 'orphan-validate', error: '该目录仍关联现有会话，已跳过' });
            continue;
          }
          const brainPath = resolveDirectChild(dirs.brain, oid);
          if (!brainPath) {
            failed.push({ id: oid, stage: 'orphan-validate', error: '无效目录路径' });
            continue;
          }
          const before = await safeDirStats(brainPath);
          if (!before.exists) continue;
          if (before.newestMs > cutoff) {
            failed.push({ id: oid, stage: 'orphan-validate', error: '目录近期刚有写入，安全保护已跳过' });
            continue;
          }
          const removed = await safeRemoveDir(brainPath);
          if (!removed.removed) {
            failed.push({ id: oid, stage: 'orphan-remove', error: removed.error || '孤儿目录删除失败' });
            continue;
          }
          const after = await safeDirStats(brainPath);
          freedBytes += Math.max(0, before.bytes - after.bytes);
          deletedOrphans++;
        }
      }

      const anyDeleted = deletedConversations > 0 || deletedChildren > 0 || deletedOrphans > 0;
      if (anyDeleted && this.events?.log) {
        const parts = [];
        if (deletedConversations > 0) {
          parts.push(`${deletedConversations} 个已归档会话${deletedChildren > 0 ? `（含 ${deletedChildren} 个子会话）` : ''}`);
        } else if (deletedChildren > 0) {
          parts.push(`${deletedChildren} 个子会话（父会话已保留）`);
        }
        if (deletedOrphans > 0) {
          parts.push(`${deletedOrphans} 个孤儿产物目录`);
        }
        const warnText = warnings.length ? `，${warnings.length} 项存在文件占用提示` : '';
        this.events.log('SYSTEM', `彻底清理完成：已删除 ${parts.join('、')}，释放 ${formatBytes(freedBytes)}${warnText}`, 'tag-proxy');
      }

      const allFailed = !anyDeleted && failed.length > 0;
      return {
        ok: !allFailed,
        partial: anyDeleted && failed.length > 0,
        error: allFailed ? (failed[0]?.error || '所选项未能删除') : undefined,
        deletedConversations,
        deletedChildren,
        deletedOrphans,
        freedBytes,
        failed,
        warnings
      };
    } catch (error) {
      return {
        ok: false,
        error: error.message || '清理过程中发生异常',
        deletedConversations,
        deletedChildren,
        deletedOrphans,
        freedBytes,
        failed,
        warnings
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = { ArchiveCleanup, formatBytes, normalizeGuid };
