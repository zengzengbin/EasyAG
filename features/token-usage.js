const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('../core/storage');

const CACHE_SCHEMA = 1;
const EFFORT_LABELS = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal'
};

function defaultBrainDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function safeTokenInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function localDateKey(ms, tzOffsetMinutes = null) {
  const shifted = typeof tzOffsetMinutes === 'number' && Number.isFinite(tzOffsetMinutes)
    ? new Date(ms + tzOffsetMinutes * 60000)
    : new Date(ms);
  const year = typeof tzOffsetMinutes === 'number' ? shifted.getUTCFullYear() : shifted.getFullYear();
  const month = (typeof tzOffsetMinutes === 'number' ? shifted.getUTCMonth() : shifted.getMonth()) + 1;
  const day = typeof tzOffsetMinutes === 'number' ? shifted.getUTCDate() : shifted.getDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function normalizeModelId(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw.trim().toLowerCase().replace(/[\x00-\x1f\x7f<>]/g, '').slice(0, 100);
  return cleaned || 'unknown';
}

function formatModelLabel(modelId) {
  const id = normalizeModelId(modelId);
  if (id === 'unknown') return '未标注（子代理/早期记录）';
  let base = id;
  let suffix = '';
  const tieredMatch = base.match(/^(.*)-tiered-(xhigh|high|medium|low|minimal)$/);
  if (tieredMatch) {
    base = tieredMatch[1];
    suffix = ` (Tiered ${EFFORT_LABELS[tieredMatch[2]]})`;
  } else {
    const effortMatch = base.match(/^(.*)-(xhigh|high|medium|low|minimal)$/);
    if (effortMatch) {
      base = effortMatch[1];
      suffix = ` (${EFFORT_LABELS[effortMatch[2]]})`;
    }
  }
  base = base.replace(/^(claude-(?:opus|sonnet|haiku))-(\d+)-(\d+)$/, '$1-$2.$3');
  base = base.replace(/^(gpt)-(\d+)-(\d+)$/, '$1-$2.$3');
  const words = base.split(/[-_]+/).filter(Boolean).map(token => {
    if (token === 'gpt' || token === 'o1' || token === 'o3' || token === 'o4') return token.toUpperCase();
    if (/^\d/.test(token)) return token;
    return token[0].toUpperCase() + token.slice(1);
  });
  return (words.join(' ') || id) + suffix;
}

function parseTranscriptBuckets(content, fallbackMs, tzOffsetMinutes = null) {
  const map = new Map();
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line || (!line.includes('tokens') && !line.includes('Tokens'))) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const hasField = 'input_tokens' in row || 'output_tokens' in row || 'cache_read_tokens' in row
      || 'inputTokens' in row || 'outputTokens' in row || 'cacheReadTokens' in row;
    if (!hasField) continue;
    const input = safeTokenInt(row.input_tokens ?? row.inputTokens);
    const cacheRead = safeTokenInt(row.cache_read_tokens ?? row.cacheReadTokens);
    const output = safeTokenInt(row.output_tokens ?? row.outputTokens);
    if (input === 0 && cacheRead === 0 && output === 0) continue;
    const rawTs = row.created_at ?? row.createdAt;
    const parsedMs = typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
    const tsMs = Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : fallbackMs;
    const day = localDateKey(tsMs, tzOffsetMinutes);
    const model = normalizeModelId(row.model);
    const key = `${day}\t${model}`;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { d: day, m: model, n: 0, i: 0, c: 0, o: 0 };
      map.set(key, bucket);
    }
    bucket.n += 1;
    bucket.i += input;
    bucket.c += cacheRead;
    bucket.o += output;
  }
  return [...map.values()];
}

class TokenUsage {
  constructor({ dataDir, brainDir = defaultBrainDir(), now = () => Date.now(), tzOffsetMinutes = null } = {}) {
    this.dataDir = dataDir;
    this.brainDir = brainDir;
    this.now = now;
    this.tzOffsetMinutes = tzOffsetMinutes;
    this.cacheFile = dataDir ? path.join(dataDir, 'token-usage-cache.json') : null;
    this.memCache = null;
  }

  _loadCache() {
    if (this.memCache) return this.memCache;
    const loaded = this.cacheFile ? readJson(this.cacheFile, null) : null;
    if (loaded && loaded.schema === CACHE_SCHEMA && loaded.brainDir === this.brainDir
      && loaded.tzOffsetMinutes === this.tzOffsetMinutes
      && loaded.entries && typeof loaded.entries === 'object') {
      this.memCache = loaded;
    } else {
      this.memCache = { schema: CACHE_SCHEMA, brainDir: this.brainDir, tzOffsetMinutes: this.tzOffsetMinutes, entries: {} };
    }
    return this.memCache;
  }

  collect({ forceRebuild = false } = {}) {
    if (forceRebuild) {
      this.memCache = { schema: CACHE_SCHEMA, brainDir: this.brainDir, tzOffsetMinutes: this.tzOffsetMinutes, entries: {} };
    }
    const cache = this._loadCache();
    const prevEntries = cache.entries || {};
    const nextEntries = {};
    let dirty = Boolean(forceRebuild);
    let conversationCount = 0;

    if (this.brainDir && fs.existsSync(this.brainDir)) {
      let dirEntries = [];
      try { dirEntries = fs.readdirSync(this.brainDir, { withFileTypes: true }); } catch { dirEntries = []; }
      for (const dirent of dirEntries) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
        const transcriptPath = path.join(this.brainDir, dirent.name, '.system_generated', 'logs', 'transcript.jsonl');
        let stat;
        try { stat = fs.statSync(transcriptPath); } catch { continue; }
        if (!stat.isFile()) continue;
        const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
        const cached = prevEntries[dirent.name];
        if (!forceRebuild && cached && cached.sig === sig && Array.isArray(cached.buckets)) {
          nextEntries[dirent.name] = cached;
        } else {
          let content = '';
          try { content = fs.readFileSync(transcriptPath, 'utf8'); } catch { continue; }
          const buckets = parseTranscriptBuckets(content, stat.mtimeMs, this.tzOffsetMinutes);
          nextEntries[dirent.name] = { sig, buckets };
          dirty = true;
        }
        if (nextEntries[dirent.name].buckets.length > 0) conversationCount++;
      }
    }

    if (!dirty && Object.keys(prevEntries).length !== Object.keys(nextEntries).length) {
      dirty = true;
    }
    cache.entries = nextEntries;
    if (dirty && this.cacheFile) {
      try { writeJson(this.cacheFile, cache); } catch { /* Cache persistence is optional. */ }
    }

    const nowMs = this.now();
    const todayKey = localDateKey(nowMs, this.tzOffsetMinutes);
    const since7dKey = shiftDateKey(todayKey, -6);
    const since30dKey = shiftDateKey(todayKey, -29);

    const summary = {
      todayTokens: 0,
      todayInputTokens: 0,
      todayCacheReadTokens: 0,
      todayOutputTokens: 0,
      todayCalls: 0,
      last7dTokens: 0,
      last7dCalls: 0,
      last30dTokens: 0,
      last30dCalls: 0,
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalCalls: 0
    };
    const dailyMap = new Map();
    const modelMap = new Map();

    for (const entry of Object.values(nextEntries)) {
      for (const b of entry.buckets || []) {
        const input = safeTokenInt(b.i);
        const cacheRead = safeTokenInt(b.c);
        const output = safeTokenInt(b.o);
        const calls = safeTokenInt(b.n);
        const total = input + cacheRead + output;
        if (total <= 0) continue;

        summary.totalTokens += total;
        summary.inputTokens += input;
        summary.cacheReadTokens += cacheRead;
        summary.outputTokens += output;
        summary.totalCalls += calls;

        if (b.d === todayKey) {
          summary.todayTokens += total;
          summary.todayInputTokens += input;
          summary.todayCacheReadTokens += cacheRead;
          summary.todayOutputTokens += output;
          summary.todayCalls += calls;
        }
        if (b.d >= since7dKey && b.d <= todayKey) {
          summary.last7dTokens += total;
          summary.last7dCalls += calls;
        }
        if (b.d >= since30dKey && b.d <= todayKey) {
          summary.last30dTokens += total;
          summary.last30dCalls += calls;
        }

        let dayRow = dailyMap.get(b.d);
        if (!dayRow) {
          dayRow = { date: b.d, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, calls: 0 };
          dailyMap.set(b.d, dayRow);
        }
        dayRow.totalTokens += total;
        dayRow.inputTokens += input;
        dayRow.cacheReadTokens += cacheRead;
        dayRow.outputTokens += output;
        dayRow.calls += calls;

        let modelRow = modelMap.get(b.m);
        if (!modelRow) {
          modelRow = {
            model: b.m,
            label: formatModelLabel(b.m),
            totalTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            calls: 0,
            share: 0
          };
          modelMap.set(b.m, modelRow);
        }
        modelRow.totalTokens += total;
        modelRow.inputTokens += input;
        modelRow.cacheReadTokens += cacheRead;
        modelRow.outputTokens += output;
        modelRow.calls += calls;
      }
    }

    const daily = [...dailyMap.values()].sort((a, b) => b.date.localeCompare(a.date));
    const models = [...modelMap.values()]
      .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.model.localeCompare(b.model))
      .map(item => ({
        ...item,
        share: summary.totalTokens > 0 ? item.totalTokens / summary.totalTokens : 0
      }));

    return {
      ok: true,
      scope: 'device_all_accounts',
      updatedAt: new Date(nowMs).toISOString(),
      todayDate: todayKey,
      conversationCount,
      summary,
      daily,
      models
    };
  }
}

module.exports = {
  TokenUsage,
  defaultBrainDir,
  formatModelLabel,
  localDateKey,
  parseTranscriptBuckets
};
