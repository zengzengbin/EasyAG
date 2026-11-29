const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TokenUsage, formatModelLabel, localDateKey } = require('../features/token-usage');

function writeTranscript(brainDir, convId, rows) {
  const dir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const content = rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

test('formatModelLabel formats Gemini, Claude, GPT, tiered and unlabeled identifiers cleanly', () => {
  assert.equal(formatModelLabel('gemini-4-carbon-high'), 'Gemini 4 Carbon (High)');
  assert.equal(formatModelLabel('gemini-4-hydrogen-tiered-high'), 'Gemini 4 Hydrogen (Tiered High)');
  assert.equal(formatModelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)');
  assert.equal(formatModelLabel('claude-opus-5-5-medium'), 'Claude Opus 5.5 (Medium)');
  assert.equal(formatModelLabel('gpt-5-2-high'), 'GPT 5.2 (High)');
  assert.equal(formatModelLabel(''), '未标注（子代理/早期记录）');
  assert.equal(formatModelLabel(null), '未标注（子代理/早期记录）');
});

test('TokenUsage aggregates daily and model shares in local timezone, caches incrementally, and never stores private text', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-token-usage-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });

  // Fixed clock: 2026-11-29 12:00:00 UTC+8 (04:00:00Z)
  const fixedNow = Date.parse('2026-11-29T04:00:00Z');
  assert.equal(localDateKey(Date.parse('2026-11-28T18:30:00Z'), 480), '2026-11-29');

  writeTranscript(brainDir, 'conv-a', [
    { step_index: 0, type: 'USER_INPUT', content: 'SECRET_USER_PROMPT_DO_NOT_CACHE' },
    // 2026-11-28 18:30Z -> 2026-11-29 02:30 UTC+8 (Today!)
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-28T18:30:00Z', model: 'gemini-4-carbon-high', input_tokens: 10000, cache_read_tokens: 50000, output_tokens: 2000, thinking: 'SECRET_THINKING_TEXT' },
    // 2026-11-27 10:00Z -> 2026-11-27 18:00 UTC+8
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-27T10:00:00Z', model: 'claude-opus-5-5-high', input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 1000 },
    '{corrupted json line that must be ignored'
  ]);
  writeTranscript(brainDir, 'conv-b', [
    // Older than 7 days, within 30 days: 2026-11-15
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-15T08:00:00Z', input_tokens: 8000, cache_read_tokens: 1000, output_tokens: 1000 }
  ]);

  const service = new TokenUsage({ dataDir, brainDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const first = service.collect();

  assert.equal(first.ok, true);
  assert.equal(first.scope, 'device_all_accounts');
  assert.equal(first.todayDate, '2026-11-29');
  assert.equal(first.conversationCount, 2);
  assert.equal(first.summary.todayTokens, 62000);
  assert.equal(first.summary.todayCalls, 1);
  assert.equal(first.summary.last7dTokens, 83000);
  assert.equal(first.summary.last30dTokens, 93000);
  assert.equal(first.summary.totalTokens, 93000);
  assert.equal(first.summary.inputTokens, 23000);
  assert.equal(first.summary.cacheReadTokens, 66000);
  assert.equal(first.summary.outputTokens, 4000);
  assert.equal(first.summary.totalCalls, 3);

  assert.deepEqual(first.daily.map(d => [d.date, d.totalTokens]), [
    ['2026-11-29', 62000],
    ['2026-11-27', 21000],
    ['2026-11-15', 10000]
  ]);
  assert.equal(first.models.length, 3);
  assert.equal(first.models[0].label, 'Gemini 4 Carbon (High)');
  assert.equal(first.models[0].totalTokens, 62000);
  assert.ok(Math.abs(first.models[0].share - (62000 / 93000)) < 1e-6);
  assert.equal(first.models[1].label, 'Claude Opus 5.5 (High)');
  assert.equal(first.models[2].label, '未标注（子代理/早期记录）');

  // Cache file must exist and contain zero user prompt or thinking strings
  const cacheRaw = fs.readFileSync(path.join(dataDir, 'token-usage-cache.json'), 'utf8');
  assert.equal(cacheRaw.includes('SECRET_USER_PROMPT'), false);
  assert.equal(cacheRaw.includes('SECRET_THINKING_TEXT'), false);

  // Removing a conversation directory immediately drops its tokens on next collect
  fs.rmSync(path.join(brainDir, 'conv-b'), { recursive: true, force: true });
  const second = service.collect();
  assert.equal(second.conversationCount, 1);
  assert.equal(second.summary.totalTokens, 83000);
  assert.equal(second.daily.length, 2);
});
