// Optional soft-archiving of inactive Antigravity conversations via local ConversationService.
// Safety contract:
// - Never deletes conversations or touches SQLite/.pbtxt files on disk; only sets
//   `annotations.archived = true` via official `ConversationService/UpdateConversation`
//   (soft-archive; conversations remain restorable in AG's Archived filter).
// - Always skips pinned, starred, running/cancelling, child/subagent, and currently open conversations,
//   as well as any conversation lacking a valid `state.updateTime`.
const { GUID, parseTimestampMs } = require('../adapters/desktop/language-service');
const { AUTO_ARCHIVE_DAYS } = require('../core/settings');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIST_PAGES = 50;
const MAX_ARCHIVES_PER_PASS = 500;
const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function evaluateArchivable(conv, cutoffMs, excludeIds = new Set()) {
  if (!conv || typeof conv.id !== 'string' || !GUID.test(conv.id)) {
    return { eligible: false, reason: 'invalid' };
  }
  const id = conv.id.toLowerCase();
  if (excludeIds.has(id)) return { eligible: false, reason: 'open' };
  const ann = conv.annotations || {};
  if (ann.archived === true) return { eligible: false, reason: 'archived' };
  if (ann.pinned === true || ann.starred === true) return { eligible: false, reason: 'protected' };
  const meta = conv.metadata || {};
  if (meta.parentConversationId || (meta.rootConversationId && String(meta.rootConversationId).toLowerCase() !== id)) {
    return { eligible: false, reason: 'child' };
  }
  const state = conv.state || {};
  if (state.runState && state.runState !== 'RUN_STATE_IDLE') {
    return { eligible: false, reason: 'running' };
  }
  const updatedMs = parseTimestampMs(state.updateTime);
  if (updatedMs === null) return { eligible: false, reason: 'missing_time' };
  if (updatedMs > cutoffMs) return { eligible: false, reason: 'recent' };
  return { eligible: true, id, updatedMs };
}

class AutoArchive {
  constructor({
    settings,
    languageService,
    events = null,
    isRunning = () => false,
    activeConversationIds = async () => new Set(),
    now = () => Date.now(),
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS
  }) {
    this.settings = settings;
    this.client = languageService;
    this.events = events;
    this.isRunning = isRunning;
    this.activeConversationIds = activeConversationIds;
    this.now = now;
    this.checkIntervalMs = Math.max(60000, Number(checkIntervalMs) || DEFAULT_CHECK_INTERVAL_MS);
    this.pending = null;
    this.delayTimer = null;
    this.intervalTimer = null;
    this.lastRunAt = 0;
    this.lastArchivedCount = 0;
    this.generation = 0;
  }

  status() {
    return {
      autoArchiveLastAt: this.lastRunAt,
      autoArchiveLastCount: this.lastArchivedCount
    };
  }

  scheduleAfterConnect(delayMs = 3500) {
    clearTimeout(this.delayTimer);
    const days = Number(this.settings?.get?.()?.autoArchiveDays || 0);
    if (!AUTO_ARCHIVE_DAYS.includes(days) || days <= 0) {
      this.stopTimers();
      return;
    }
    const gen = this.generation;
    this.delayTimer = setTimeout(() => {
      this.delayTimer = null;
      if (gen !== this.generation) return;
      void this.run({ manual: false });
    }, Math.max(0, Number(delayMs) || 0));
    this.delayTimer.unref?.();
    if (!this.intervalTimer) {
      this.intervalTimer = setInterval(() => {
        void this.run({ manual: false });
      }, this.checkIntervalMs);
      this.intervalTimer.unref?.();
    }
  }

  stopTimers() {
    clearTimeout(this.delayTimer);
    this.delayTimer = null;
    clearInterval(this.intervalTimer);
    this.intervalTimer = null;
  }

  stop() {
    this.generation++;
    this.stopTimers();
  }

  run(options = {}) {
    if (this.pending) return this.pending;
    this.pending = this._run(options).finally(() => { this.pending = null; });
    return this.pending;
  }

  async _run({ days, manual = false } = {}) {
    const targetDays = days !== undefined ? Number(days) : Number(this.settings?.get?.()?.autoArchiveDays || 0);
    if (!AUTO_ARCHIVE_DAYS.includes(targetDays) || targetDays <= 0) {
      return manual
        ? { ok: false, error: '请先选择自动归档周期（7 / 14 / 30 天）' }
        : { ok: true, skipped: 'disabled', days: 0, scanned: 0, archived: 0, protectedCount: 0, failed: 0 };
    }
    if (!this.isRunning()) {
      return manual
        ? { ok: false, error: '请先启动 Antigravity 并等待连接就绪后再执行整理' }
        : { ok: true, skipped: 'not_running', days: targetDays, scanned: 0, archived: 0, protectedCount: 0, failed: 0 };
    }

    const generation = this.generation;
    const cutoffMs = this.now() - targetDays * DAY_MS;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const rawExclude = await this.activeConversationIds().catch(() => new Set());
      const excludeIds = new Set([...(rawExclude || [])].map(v => String(v).toLowerCase()));

      const candidates = [];
      const seenTokens = new Set();
      let pageToken = '';
      let scanned = 0;
      let protectedCount = 0;

      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        if (generation !== this.generation || !this.isRunning()) {
          return { ok: true, skipped: 'cancelled', days: targetDays, scanned, archived: 0, protectedCount, failed: 0 };
        }
        const res = await this.client.listConversations({ pageSize: 100, pageToken }, controller.signal);
        const items = Array.isArray(res?.conversations) ? res.conversations : [];
        for (const conv of items) {
          scanned++;
          const check = evaluateArchivable(conv, cutoffMs, excludeIds);
          if (check.eligible) {
            if (candidates.length < MAX_ARCHIVES_PER_PASS) candidates.push(check.id);
          } else if (check.reason === 'protected' || check.reason === 'running' || check.reason === 'open') {
            protectedCount++;
          }
        }
        const nextToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
        if (!nextToken || !items.length || seenTokens.has(nextToken) || candidates.length >= MAX_ARCHIVES_PER_PASS) {
          break;
        }
        seenTokens.add(nextToken);
        pageToken = nextToken;
      }

      let archived = 0;
      let failed = 0;
      for (const cid of candidates) {
        if (generation !== this.generation || !this.isRunning()) break;
        try {
          await this.client.archiveConversation(cid, controller.signal);
          archived++;
        } catch {
          failed++;
        }
      }

      this.lastRunAt = this.now();
      this.lastArchivedCount = archived;

      if (archived > 0 && this.events?.log) {
        const prefix = manual ? '手动整理完成' : '闲置会话自动归档';
        this.events.log('SYSTEM', `${prefix}：已软归档 ${archived} 个超过 ${targetDays} 天未活跃的会话（可在 AG「已归档」筛选中随时恢复）`, 'tag-proxy');
      } else if (manual && this.events?.log) {
        const skipNote = protectedCount > 0 ? `，豁免置顶/星标/运行中/当前打开 ${protectedCount} 个` : '';
        this.events.log('SYSTEM', `手动整理完成：暂无超过 ${targetDays} 天未活跃的可归档会话（扫描 ${scanned} 个${skipNote}）`, 'tag-proxy');
      }

      return { ok: failed === 0, days: targetDays, scanned, archived, protectedCount, failed };
    } catch (error) {
      if (manual) {
        return { ok: false, error: error.message || '会话归档接口暂不可用，请确认 AG 已由 EasyAG 启动并连接' };
      }
      return { ok: false, skipped: 'unavailable', error: error.message, days: targetDays, scanned: 0, archived: 0, protectedCount: 0, failed: 0 };
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = { AutoArchive, evaluateArchivable };
