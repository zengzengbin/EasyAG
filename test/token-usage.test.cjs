const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TokenUsage, formatModelLabel, parseModelAndEffort, localDateKey } = require('../features/token-usage');

function writeTranscript(brainDir, convId, rows) {
  const dir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const content = rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

test('parseModelAndEffort separates base model families from reasoning effort tiers', () => {
  assert.deepEqual(parseModelAndEffort('gemini-4-carbon-high'), {
    familyKey: 'gemini-4-carbon',
    familyLabel: 'Gemini 4 Carbon',
    effortKey: 'high',
    effortLabel: 'High'
  });
  assert.deepEqual(parseModelAndEffort('gemini-4-hydrogen-tiered-high'), {
    familyKey: 'gemini-4-hydrogen',
    familyLabel: 'Gemini 4 Hydrogen',
    effortKey: 'tiered-high',
    effortLabel: 'Tiered High'
  });
  assert.deepEqual(parseModelAndEffort('claude-opus-5-5-medium'), {
    familyKey: 'claude-opus-5-5',
    familyLabel: 'Claude Opus 5.5',
    effortKey: 'medium',
    effortLabel: 'Medium'
  });
  assert.equal(formatModelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)');
  assert.equal(formatModelLabel(''), '未标注（子代理/早期记录）');
});

test('TokenUsage groups models with effort breakdown and preserves persistent ledger even after brain directory is deleted', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-token-ledger-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });

  const fixedNow = Date.parse('2026-11-29T04:00:00Z');
  assert.equal(localDateKey(Date.parse('2026-11-28T18:30:00Z'), 480), '2026-11-29');

  writeTranscript(brainDir, 'conv-a', [
    { step_index: 0, type: 'USER_INPUT', content: 'SECRET_USER_PROMPT_DO_NOT_CACHE' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-28T18:30:00Z', model: 'gemini-4-carbon-high', input_tokens: 10000, cache_read_tokens: 50000, output_tokens: 2000, thinking: 'SECRET_THINKING_TEXT' },
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-28T19:00:00Z', model: 'gemini-4-carbon-medium', input_tokens: 5000, cache_read_tokens: 12000, output_tokens: 1000 },
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-27T10:00:00Z', model: 'claude-opus-5-5-high', input_tokens: 4000, cache_read_tokens: 15000, output_tokens: 1000 }
  ]);
  writeTranscript(brainDir, 'conv-b', [
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-15T08:00:00Z', input_tokens: 8000, cache_read_tokens: 1000, output_tokens: 1000 }
  ]);

  const service = new TokenUsage({ dataDir, brainDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const first = service.collect();

  assert.equal(first.ledgerPersistent, true);
  assert.equal(first.summary.todayTokens, 80000); // 62k + 18k
  assert.equal(first.summary.totalTokens, 110000); // 80k + 20k + 10k

  // Models are grouped by base family with sorted effort breakdown
  assert.equal(first.models.length, 3);
  const carbon = first.models[0];
  assert.equal(carbon.label, 'Gemini 4 Carbon');
  assert.equal(carbon.totalTokens, 80000);
  assert.equal(carbon.efforts.length, 2);
  assert.equal(carbon.efforts[0].label, 'High');
  assert.equal(carbon.efforts[0].totalTokens, 62000);
  assert.ok(Math.abs(carbon.efforts[0].shareOfModel - (62000 / 80000)) < 1e-6);
  assert.equal(carbon.efforts[1].label, 'Medium');
  assert.equal(carbon.efforts[1].totalTokens, 18000);
  assert.ok(Math.abs(carbon.efforts[1].shareOfModel - (18000 / 80000)) < 1e-6);

  // Ledger file contains zero private conversation text
  const ledgerRaw = fs.readFileSync(path.join(dataDir, 'token-usage-ledger.json'), 'utf8');
  assert.equal(ledgerRaw.includes('SECRET_USER_PROMPT'), false);
  assert.equal(ledgerRaw.includes('SECRET_THINKING_TEXT'), false);

  // Simulate user deleting the entire .gemini/antigravity/brain directory!
  fs.rmSync(brainDir, { recursive: true, force: true });
  const reloadedService = new TokenUsage({ dataDir, brainDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const afterDelete = reloadedService.collect();
  assert.equal(afterDelete.conversationCount, 2);
  assert.equal(afterDelete.summary.totalTokens, 110000, 'Historical ledger must survive full brain/ deletion');
  assert.equal(afterDelete.models[0].totalTokens, 80000);

  // New conversation created after brain/ deletion accumulates onto preserved history
  writeTranscript(brainDir, 'conv-c', [
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-29T03:00:00Z', model: 'gemini-4-carbon-low', input_tokens: 3000, cache_read_tokens: 1000, output_tokens: 1000 }
  ]);
  const afterNew = reloadedService.collect();
  assert.equal(afterNew.conversationCount, 3);
  assert.equal(afterNew.summary.totalTokens, 115000);
  assert.equal(afterNew.models[0].efforts.length, 3);
});

test('TokenUsage daily breakdown caps at the recent 30 days while keeping cumulative total and model history', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-token-daily30-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(dataDir, { recursive: true });

  // Local today (UTC+8) = 2026-11-29; recent 30 days = 2026-10-31 .. 2026-11-29 (inclusive)
  const fixedNow = Date.parse('2026-11-29T04:00:00Z');
  const rows = [];
  for (let delta = 0; delta < 35; delta++) {
    const ts = new Date(Date.UTC(2026, 10, 29 - delta, 2, 0, 0)).toISOString();
    rows.push({
      step_index: delta + 1,
      type: 'PLANNER_RESPONSE',
      created_at: ts,
      model: 'gemini-4-carbon-medium',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 0
    });
  }
  writeTranscript(brainDir, 'conv-35days', rows);

  const service = new TokenUsage({ dataDir, brainDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const res = service.collect();

  assert.equal(res.summary.totalTokens, 35000, 'Cumulative total keeps all 35 days');
  assert.equal(res.models[0].totalTokens, 35000, 'Model breakdown keeps all 35 days');
  assert.equal(res.summary.last30dTokens, 30000);
  assert.equal(res.daily.length, 30, 'Daily list only aggregates up to the recent 30 days');
  assert.equal(res.daily[0].date, '2026-11-29');
  assert.equal(res.daily[29].date, '2026-10-31');
  assert.equal(res.daily.some(d => d.date === '2026-10-30'), false);
});
