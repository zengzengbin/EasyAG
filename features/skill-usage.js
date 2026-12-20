const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJson } = require('../core/storage');
const { localDateKey } = require('./token-usage');

const LEDGER_SCHEMA = 1;
const FRONTMATTER_READ_BYTES = 4096;

function defaultBrainDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function defaultSkillsDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'skills');
}

function safeCount(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function safeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  return 0;
}

function shiftDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function sanitizeSkillName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/[\x00-\x1f\x7f<>]/g, '')
    .slice(0, 80);
}

function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim().replace(/^["']+|["']+$/g, '');
  if (!cleaned) return '';
  let normalized = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' || /^[a-zA-Z]:\//.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function parseSkillFrontmatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { name: '', description: '' };
  const body = match[1];
  const nameMatch = body.match(/^name:\s*(.+)$/m);
  const descMatch = body.match(/^description:\s*(.+)$/m);
  const name = sanitizeSkillName(nameMatch ? nameMatch[1] : '');
  let description = (descMatch ? descMatch[1] : '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, 140);
  if (description === '|' || description === '>') description = '';
  return { name, description };
}

function scanInstalledSkills(skillsDir) {
  const dirToName = new Map();
  const installedMap = new Map();
  if (!skillsDir || !fs.existsSync(skillsDir)) {
    return { dirToName, installedMap, installedList: [] };
  }
  let entries = [];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const skillMd = path.join(skillsDir, dirent.name, 'SKILL.md');
    let fd;
    let head = '';
    try {
      const stat = fs.statSync(skillMd);
      if (!stat.isFile()) continue;
      fd = fs.openSync(skillMd, 'r');
      const buf = Buffer.alloc(Math.min(stat.size, FRONTMATTER_READ_BYTES));
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.toString('utf8', 0, bytes);
    } catch {
      continue;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    const fm = parseSkillFrontmatter(head);
    const canonicalName = fm.name || sanitizeSkillName(dirent.name);
    if (!canonicalName) continue;
    dirToName.set(dirent.name.toLowerCase(), canonicalName);
    const existing = installedMap.get(canonicalName);
    if (!existing) {
      installedMap.set(canonicalName, {
        name: canonicalName,
        description: fm.description || '',
        dirs: [dirent.name]
      });
    } else {
      existing.dirs.push(dirent.name);
      if (!existing.description && fm.description) existing.description = fm.description;
    }
  }
  const installedList = [...installedMap.values()]
    .map(item => ({ name: item.name, description: item.description }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { dirToName, installedMap, installedList };
}

function resolveGlobalSkillDir(rawPath, skillsDir) {
  const normRoot = normalizePathForCompare(skillsDir);
  const normPath = normalizePathForCompare(rawPath);
  if (!normRoot || !normPath) return null;
  const prefix = `${normRoot}/`;
  if (!normPath.startsWith(prefix)) return null;
  const relative = normPath.slice(prefix.length);
  // Strictly top-level global skills: <skillsDir>/<dirName>/SKILL.md
  const parts = relative.split('/');
  if (parts.length !== 2) return null;
  const [dirName, fileName] = parts;
  if (!dirName || dirName.startsWith('.') || fileName.toLowerCase() !== 'skill.md') return null;
  // Recover original-cased dirName from rawPath for clean fallback when skill was later uninstalled.
  const rawCleaned = String(rawPath || '').trim().replace(/^["']+|["']+$/g, '').replace(/\\/g, '/').replace(/\/+/g, '/');
  const rawParts = rawCleaned.split('/');
  const originalDirName = rawParts.length >= 2 ? rawParts[rawParts.length - 2] : dirName;
  return { dirKey: dirName.toLowerCase(), originalDirName };
}

function extractToolCallPath(tc) {
  if (!tc || typeof tc !== 'object') return '';
  const args = tc.args;
  if (!args || typeof args !== 'object') return '';
  const candidate = args.Path ?? args.path ?? args.AbsolutePath ?? args.absolutePath ?? args.file_path ?? '';
  return typeof candidate === 'string' ? candidate : '';
}

function sumBucketCalls(buckets) {
  let total = 0;
  for (const b of buckets || []) {
    total += safeCount(b.e) + safeCount(b.i);
  }
  return total;
}

function parseTranscriptSkillBuckets(content, { fallbackMs = 0, tzOffsetMinutes = null, skillsDir = defaultSkillsDir(), dirToName = new Map() } = {}) {
  const bucketMap = new Map();
  const lines = String(content || '').split(/\r?\n/);

  let turnExplicit = new Set();
  let turnImplicit = new Set();

  const record = (skillName, kind, tsMs) => {
    const day = localDateKey(tsMs, tzOffsetMinutes);
    const key = `${day}\t${skillName}`;
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = { d: day, s: skillName, e: 0, i: 0, t: 0 };
      bucketMap.set(key, bucket);
    }
    if (kind === 'explicit') bucket.e += 1;
    else bucket.i += 1;
    if (tsMs > bucket.t) bucket.t = tsMs;
  };

  const explicitRegex = /\/[\w-]+\s+is a \[Slash Command\]:\s*<SKILL>[\s\S]*?The user requested you read and use the "([^"]+)" skill\. The path to the skill file is:\s*([^\r\n<]+)/g;

  for (const line of lines) {
    if (!line) continue;
    const maybeUser = line.includes('"USER_INPUT"') || line.includes("'USER_INPUT'");
    const maybeSkillRead = line.includes('SKILL.md') || line.includes('skill.md');
    if (!maybeUser && !maybeSkillRead) continue;

    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;

    const rawTs = row.created_at ?? row.createdAt;
    const parsedMs = typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
    const tsMs = Number.isFinite(parsedMs) && parsedMs > 0 ? Math.floor(parsedMs) : Math.floor(fallbackMs);

    if (row.type === 'USER_INPUT') {
      turnExplicit = new Set();
      turnImplicit = new Set();
      const text = typeof row.content === 'string' ? row.content : '';
      if (!text.includes('<SKILL>')) continue;
      explicitRegex.lastIndex = 0;
      let match;
      while ((match = explicitRegex.exec(text)) !== null) {
        const declaredName = sanitizeSkillName(match[1]);
        const skillPath = (match[2] || '').trim();
        const resolved = resolveGlobalSkillDir(skillPath, skillsDir);
        if (!resolved) continue;
        const canonical = dirToName.get(resolved.dirKey) || declaredName || sanitizeSkillName(resolved.originalDirName);
        if (!canonical || turnExplicit.has(canonical)) continue;
        turnExplicit.add(canonical);
        record(canonical, 'explicit', tsMs);
      }
      continue;
    }

    if (row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls)) {
      for (const tc of row.tool_calls) {
        const rawPath = extractToolCallPath(tc);
        if (!rawPath || !/skill\.md["']?$/i.test(rawPath.trim())) continue;
        const resolved = resolveGlobalSkillDir(rawPath, skillsDir);
        if (!resolved) continue;
        const canonical = dirToName.get(resolved.dirKey) || sanitizeSkillName(resolved.originalDirName);
        if (!canonical) continue;
        // Same-turn deduplication: explicit /skill followed by read_file SKILL.md counts once as explicit;
        // multiple chunked reads of the same SKILL.md in one turn count once as implicit.
        if (turnExplicit.has(canonical) || turnImplicit.has(canonical)) continue;
        turnImplicit.add(canonical);
        record(canonical, 'implicit', tsMs);
      }
    }
  }

  return [...bucketMap.values()];
}

function buildWindowStats(entries, { minDateKey = null, maxDateKey = null, installedMap, installedList, allTimeLastUsed }) {
  const skillMap = new Map();
  const windowConvSet = new Set();
  const explicitConvSet = new Set();
  const implicitConvSet = new Set();
  let totalCalls = 0;
  let explicitCalls = 0;
  let implicitCalls = 0;

  for (const [convId, entry] of Object.entries(entries || {})) {
    const buckets = entry?.buckets || [];
    for (const b of buckets) {
      if (minDateKey && b.d < minDateKey) continue;
      if (maxDateKey && b.d > maxDateKey) continue;
      const e = safeCount(b.e);
      const i = safeCount(b.i);
      const sum = e + i;
      if (sum <= 0 || !b.s) continue;

      const name = String(b.s);
      const ts = safeTimestamp(b.t);
      totalCalls += sum;
      explicitCalls += e;
      implicitCalls += i;
      windowConvSet.add(convId);
      if (e > 0) explicitConvSet.add(convId);
      if (i > 0) implicitConvSet.add(convId);

      let row = skillMap.get(name);
      if (!row) {
        const meta = installedMap.get(name);
        row = {
          name,
          totalCalls: 0,
          explicitCalls: 0,
          implicitCalls: 0,
          lastUsedAt: 0,
          installed: Boolean(meta),
          description: meta?.description || '',
          _sessions: new Set(),
          _explicitSessions: new Set(),
          _implicitSessions: new Set()
        };
        skillMap.set(name, row);
      }
      row.totalCalls += sum;
      row.explicitCalls += e;
      row.implicitCalls += i;
      row._sessions.add(convId);
      if (e > 0) row._explicitSessions.add(convId);
      if (i > 0) row._implicitSessions.add(convId);
      if (ts > row.lastUsedAt) row.lastUsedAt = ts;
    }
  }

  const skills = [...skillMap.values()]
    .map(row => ({
      name: row.name,
      totalCalls: row.totalCalls,
      explicitCalls: row.explicitCalls,
      implicitCalls: row.implicitCalls,
      sessions: row._sessions.size,
      explicitSessions: row._explicitSessions.size,
      implicitSessions: row._implicitSessions.size,
      lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
      installed: row.installed,
      description: row.description,
      share: totalCalls > 0 ? row.totalCalls / totalCalls : 0
    }))
    .sort((a, b) =>
      (b.totalCalls - a.totalCalls)
      || (b.sessions - a.sessions)
      || ((b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''))
      || a.name.localeCompare(b.name)
    );

  const usedInstalledNames = new Set(skills.filter(item => item.installed).map(item => item.name));
  const unused = installedList
    .filter(item => !usedInstalledNames.has(item.name))
    .map(item => ({
      name: item.name,
      description: item.description,
      lastUsedAt: allTimeLastUsed.get(item.name) || null
    }));

  const top = skills[0] || null;

  return {
    summary: {
      totalCalls,
      explicitCalls,
      implicitCalls,
      activeSkills: usedInstalledNames.size,
      usedSkillsTotal: skills.length,
      installedCount: installedList.length,
      conversationCount: windowConvSet.size,
      explicitConversationCount: explicitConvSet.size,
      implicitConversationCount: implicitConvSet.size,
      topSkill: top ? {
        name: top.name,
        totalCalls: top.totalCalls,
        explicitCalls: top.explicitCalls,
        implicitCalls: top.implicitCalls
      } : null
    },
    skills,
    unused
  };
}

class SkillUsage {
  constructor({ dataDir, brainDir = defaultBrainDir(), skillsDir = defaultSkillsDir(), now = () => Date.now(), tzOffsetMinutes = null } = {}) {
    this.dataDir = dataDir;
    this.brainDir = brainDir;
    this.skillsDir = skillsDir;
    this.now = now;
    this.tzOffsetMinutes = tzOffsetMinutes;
    this.ledgerFile = dataDir ? path.join(dataDir, 'skill-usage-ledger.json') : null;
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
    this.memLedger = { schema: LEDGER_SCHEMA, tzOffsetMinutes: this.tzOffsetMinutes, entries: {} };
    return this.memLedger;
  }

  collect({ forceRescan = false } = {}) {
    const ledger = this._loadLedger();
    const { dirToName, installedMap, installedList } = scanInstalledSkills(this.skillsDir);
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
        const freshBuckets = parseTranscriptSkillBuckets(content, {
          fallbackMs: stat.mtimeMs,
          tzOffsetMinutes: this.tzOffsetMinutes,
          skillsDir: this.skillsDir,
          dirToName
        });
        const freshTotal = sumBucketCalls(freshBuckets);
        const prevTotal = existing ? sumBucketCalls(existing.buckets) : 0;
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

    // Precompute all-time lastUsedAt per skill so unused rows in 7d/30d can show historical context
    const allTimeLastUsedMs = new Map();
    for (const entry of Object.values(mergedEntries)) {
      for (const b of entry?.buckets || []) {
        const ts = safeTimestamp(b.t);
        if (b.s && ts > (allTimeLastUsedMs.get(b.s) || 0)) {
          allTimeLastUsedMs.set(b.s, ts);
        }
      }
    }
    const allTimeLastUsed = new Map(
      [...allTimeLastUsedMs.entries()].map(([name, ts]) => [name, new Date(ts).toISOString()])
    );

    const windows = {
      '7d': buildWindowStats(mergedEntries, {
        minDateKey: since7dKey,
        maxDateKey: todayKey,
        installedMap,
        installedList,
        allTimeLastUsed
      }),
      '30d': buildWindowStats(mergedEntries, {
        minDateKey: since30dKey,
        maxDateKey: todayKey,
        installedMap,
        installedList,
        allTimeLastUsed
      }),
      all: buildWindowStats(mergedEntries, {
        minDateKey: null,
        maxDateKey: null,
        installedMap,
        installedList,
        allTimeLastUsed
      })
    };

    return {
      ok: true,
      scope: 'global_custom_skills',
      ledgerPersistent: true,
      updatedAt: new Date(nowMs).toISOString(),
      todayDate: todayKey,
      installedCount: installedList.length,
      installedSkills: installedList,
      windows
    };
  }
}

module.exports = {
  SkillUsage,
  defaultBrainDir,
  defaultSkillsDir,
  scanInstalledSkills,
  parseSkillFrontmatter,
  parseTranscriptSkillBuckets
};
