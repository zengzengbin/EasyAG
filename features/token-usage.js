const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('../core/storage');

const LEDGER_SCHEMA = 2;
const MAX_DAILY_DAYS = 30;
const EFFORT_LABELS = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
  none: 'None'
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

function formatBaseModelName(baseId) {
  let base = String(baseId || '').trim().toLowerCase();
  if (!base || base === 'unknown') return '未标注（子代理/早期记录）';
  base = base.replace(/^(claude-(?:opus|sonnet|haiku))-(\d+)-(\d+)$/, '$1-$2.$3');
  base = base.replace(/^(gemini)-(\d+)-(\d+)(?=-|$)/, '$1-$2.$3');
  base = base.replace(/^(gpt)-(\d+)-(\d+)$/, '$1-$2.$3');
  const words = base.split(/[-_]+/).filter(Boolean).map(token => {
    if (token === 'gpt' || token === 'o1' || token === 'o3' || token === 'o4') return token.toUpperCase();
    if (/^\d/.test(token)) return token;
    return token[0].toUpperCase() + token.slice(1);
  });
  return words.join(' ') || baseId;
}

function parseModelAndEffort(rawModel) {
  const id = normalizeModelId(rawModel);
  if (id === 'unknown') {
    return {
      familyKey: 'unknown',
      familyLabel: '未标注（子代理/早期记录）',
      effortKey: 'unrecorded',
      effortLabel: '未记录强度'
    };
  }
  const tieredMatch = id.match(/^(.*)-tiered-(xhigh|high|medium|low|minimal|none)$/);
  if (tieredMatch && tieredMatch[1]) {
    const level = tieredMatch[2];
    return {
      familyKey: tieredMatch[1],
      familyLabel: formatBaseModelName(tieredMatch[1]),
      effortKey: `tiered-${level}`,
      effortLabel: `Tiered ${EFFORT_LABELS[level]}`
    };
  }
  const effortMatch = id.match(/^(.*)-(xhigh|high|medium|low|minimal|none)$/);
  if (effortMatch && effortMatch[1]) {
    const level = effortMatch[2];
    return {
      familyKey: effortMatch[1],
      familyLabel: formatBaseModelName(effortMatch[1]),
      effortKey: level,
      effortLabel: EFFORT_LABELS[level]
    };
  }
  return {
    familyKey: id,
    familyLabel: formatBaseModelName(id),
    effortKey: 'default',
    effortLabel: '默认挡位'
  };
}

function formatModelLabel(modelId) {
  const parsed = parseModelAndEffort(modelId);
  if (parsed.familyKey === 'unknown' || parsed.effortKey === 'default') return parsed.familyLabel;
  return `${parsed.familyLabel} (${parsed.effortLabel})`;
}

function sumBucketTokens(buckets) {
  let total = 0;
  for (const b of buckets || []) {
    total += safeTokenInt(b.i) + safeTokenInt(b.c) + safeTokenInt(b.o);
  }
  return total;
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
    this.ledgerFile = dataDir ? path.join(dataDir, 'token-usage-ledger.json') : null;
    this.legacyCacheFile = dataDir ? path.join(dataDir, 'token-usage-cache.json') : null;
    this.memLedger = null;
  }

  _loadLedger() {
    if (this.memLedger) return this.memLedger;
    const loaded = this.ledgerFile ? readJson(this.ledgerFile, null) : null;
    if (loaded && loaded.schema === LEDGER_SCHEMA
      && loaded.tzOffsetMinutes === this.tzOffsetMinutes
      && loaded.entries && typeof loaded.entries === 'object') {
      this.memLedger = loaded;
      return this.memLedger;
    }
    // Migrate previous v1 cache if present so already-scanned sessions are kept
    const legacy = this.legacyCacheFile ? readJson(this.legacyCacheFile, null) : null;
    const migratedEntries = (legacy && legacy.tzOffsetMinutes === this.tzOffsetMinutes && legacy.entries && typeof legacy.entries === 'object')
      ? { ...legacy.entries }
      : {};
    this.memLedger = { schema: LEDGER_SCHEMA, tzOffsetMinutes: this.tzOffsetMinutes, entries: migratedEntries };
    if (this.legacyCacheFile && fs.existsSync(this.legacyCacheFile)) {
      if (this.ledgerFile) {
        try { writeJson(this.ledgerFile, this.memLedger); } catch {}
      }
      try { fs.rmSync(this.legacyCacheFile, { force: true }); } catch {}
    }
    return this.memLedger;
  }

  collect({ forceRescan = false } = {}) {
    const ledger = this._loadLedger();
    // Append-only ledger: keep all previously recorded conversations even if brain/ is deleted later.
    const mergedEntries = { ...(ledger.entries || {}) };
    let dirty = false;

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
        const existing = mergedEntries[dirent.name];
        if (!forceRescan && existing && existing.sig === sig && Array.isArray(existing.buckets)) {
          continue;
        }
        let content = '';
        try { content = fs.readFileSync(transcriptPath, 'utf8'); } catch { continue; }
        const freshBuckets = parseTranscriptBuckets(content, stat.mtimeMs, this.tzOffsetMinutes);
        const freshTotal = sumBucketTokens(freshBuckets);
        const prevTotal = existing ? sumBucketTokens(existing.buckets) : 0;
        // Never shrink an already-recorded conversation if a file was truncated/cleared
        if (!existing || freshTotal >= prevTotal) {
          mergedEntries[dirent.name] = { sig, buckets: freshBuckets };
          dirty = true;
        }
      }
    }

    ledger.entries = mergedEntries;
    if (dirty && this.ledgerFile) {
      try { writeJson(this.ledgerFile, ledger); } catch { /* Ledger persistence failure must not block UI. */ }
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
    const familyMap = new Map();
    let conversationCount = 0;

    for (const entry of Object.values(mergedEntries)) {
      const buckets = entry?.buckets || [];
      if (buckets.some(b => (safeTokenInt(b.i) + safeTokenInt(b.c) + safeTokenInt(b.o)) > 0)) {
        conversationCount++;
      }
      for (const b of buckets) {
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
        }

        const parsedModel = parseModelAndEffort(b.m);
        let familyRow = familyMap.get(parsedModel.familyKey);
        if (!familyRow) {
          familyRow = {
            model: parsedModel.familyKey,
            label: parsedModel.familyLabel,
            totalTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            calls: 0,
            share: 0,
            effortMap: new Map()
          };
          familyMap.set(parsedModel.familyKey, familyRow);
        }
        familyRow.totalTokens += total;
        familyRow.inputTokens += input;
        familyRow.cacheReadTokens += cacheRead;
        familyRow.outputTokens += output;
        familyRow.calls += calls;

        let effortRow = familyRow.effortMap.get(parsedModel.effortKey);
        if (!effortRow) {
          effortRow = {
            effort: parsedModel.effortKey,
            label: parsedModel.effortLabel,
            totalTokens: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            calls: 0,
            shareOfModel: 0,
            shareOfTotal: 0
          };
          familyRow.effortMap.set(parsedModel.effortKey, effortRow);
        }
        effortRow.totalTokens += total;
        effortRow.inputTokens += input;
        effortRow.cacheReadTokens += cacheRead;
        effortRow.outputTokens += output;
        effortRow.calls += calls;
      }
    }

    const daily = [...dailyMap.values()]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, MAX_DAILY_DAYS);
    const models = [...familyMap.values()]
      .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.model.localeCompare(b.model))
      .map(family => {
        const efforts = [...family.effortMap.values()]
          .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.calls - a.calls) || a.effort.localeCompare(b.effort))
          .map(ef => ({
            ...ef,
            shareOfModel: family.totalTokens > 0 ? ef.totalTokens / family.totalTokens : 0,
            shareOfTotal: summary.totalTokens > 0 ? ef.totalTokens / summary.totalTokens : 0
          }));
        const { effortMap, ...rest } = family;
        return {
          ...rest,
          share: summary.totalTokens > 0 ? family.totalTokens / summary.totalTokens : 0,
          efforts
        };
      });

    return {
      ok: true,
      scope: 'device_all_accounts',
      ledgerPersistent: true,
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
  parseModelAndEffort,
  localDateKey,
  parseTranscriptBuckets
};
