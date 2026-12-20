const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SkillUsage, scanInstalledSkills, parseSkillFrontmatter } = require('../features/skill-usage');

function writeSkill(skillsDir, dirName, { name, description = '' } = {}) {
  const dir = path.join(skillsDir, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---'];
  if (name) lines.push(`name: ${name}`);
  if (description) lines.push(`description: "${description}"`);
  lines.push('---', '', `# ${name || dirName}`, '');
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

function writeTranscript(brainDir, convId, rows) {
  const dir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const content = rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

test('scanInstalledSkills parses frontmatter name and deduplicates alias directories', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-skill-scan-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  writeSkill(tmp, 'ego-browser', { name: 'ego-browser', description: '浏览器自动化' });
  writeSkill(tmp, 'ego-browser-local', { name: 'ego-browser', description: '本地浏览器自动化' });
  writeSkill(tmp, 'lark-assistant', { name: 'lark-assistant', description: '飞书统一入口' });
  fs.mkdirSync(path.join(tmp, 'empty-folder'), { recursive: true });

  const { dirToName, installedList } = scanInstalledSkills(tmp);
  assert.equal(dirToName.get('ego-browser-local'), 'ego-browser');
  assert.equal(dirToName.get('ego-browser'), 'ego-browser');
  assert.equal(installedList.length, 2);
  assert.deepEqual(installedList.map(item => item.name), ['ego-browser', 'lark-assistant']);
  assert.equal(parseSkillFrontmatter('---\nname: "demo-skill"\ndescription: \'hello\'\n---\n').name, 'demo-skill');
});

test('SkillUsage tracks explicit & implicit global skills, deduplicates per turn, excludes builtin/workspace, and persists after brain deletion', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-skill-ledger-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const brainDir = path.join(tmp, 'brain');
  const skillsDir = path.join(tmp, 'skills');
  fs.mkdirSync(dataDir, { recursive: true });

  const larkMd = writeSkill(skillsDir, 'lark-assistant', { name: 'lark-assistant', description: '飞书统一入口' });
  const egoMd = writeSkill(skillsDir, 'ego-browser-local', { name: 'ego-browser', description: '浏览器自动化' });
  const zkbMd = writeSkill(skillsDir, 'zkb', { name: 'zkb', description: '个人知识库' });
  writeSkill(skillsDir, 'unused-skill', { name: 'unused-skill', description: '从未触发' });

  // Builtin, child-skill, and workspace-skill paths must all be ignored
  const builtinMd = path.join(tmp, 'builtin', 'antigravity_guide', 'SKILL.md');
  const workspaceMd = path.join(tmp, 'workspace', '.agents', 'skills', 'weekly-report', 'SKILL.md');
  const childMd = path.join(tmp, 'agent-resources', 'office-lark', 'children', 'lark-doc', 'SKILL.md');

  const fixedNow = Date.parse('2026-12-20T04:00:00Z'); // 2026-12-20 12:00 UTC+8

  // Conv A: 2 days ago (within 7d & 30d)
  // Turn 1: explicit /ego-browser + follow-up read_file ego-browser-local/SKILL.md -> counts ONCE as explicit!
  //         also reads builtin & workspace SKILL.md -> ignored!
  //         also invokes /grill-me (built-in slash command, no <SKILL> tag) -> ignored!
  // Turn 2: implicit read_file zkb/SKILL.md twice (chunked read) -> counts ONCE as implicit!
  //         also reads child lark-doc/SKILL.md -> ignored!
  writeTranscript(brainDir, 'conv-a', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-18T02:00:00Z',
      content: `<USER_REQUEST>\n/ego-browser /grill-me SECRET_USER_PROMPT\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n/ego-browser is a [Slash Command]:\n<SKILL>The user requested you read and use the "ego-browser" skill. The path to the skill file is:\n${egoMd}</SKILL>\n/grill-me is a [Slash Command]:\n<GRILL_ME>interview</GRILL_ME>\n</ADDITIONAL_METADATA>`
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T02:00:05Z',
      tool_calls: [
        { name: 'read_file', args: { Path: `"${egoMd}"` } },
        { name: 'read_file', args: { Path: `"${builtinMd}"` } },
        { name: 'read_file', args: { Path: `"${workspaceMd}"` } }
      ]
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      created_at: '2026-12-18T03:00:00Z',
      content: '<USER_REQUEST>\n帮我记一下到知识库\n</USER_REQUEST>'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-18T03:00:10Z',
      tool_calls: [
        { name: 'read_file', args: { Path: `"${zkbMd}"`, StartLine: 1, EndLine: 100 } },
        { name: 'read_file', args: { Path: `"${zkbMd}"`, StartLine: 101, EndLine: 200 } },
        { name: 'read_file', args: { Path: `"${childMd}"` } }
      ]
    }
  ]);

  // Conv B: 15 days ago (within 30d, outside 7d)
  // Turn 1: explicit /lark-assistant
  // Turn 2: implicit read_file lark-assistant/SKILL.md in a later turn -> 1 explicit + 1 implicit in same session
  writeTranscript(brainDir, 'conv-b', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-05T02:00:00Z',
      content: `<USER_REQUEST>/lark-assistant 查消息</USER_REQUEST>\n/lark-assistant is a [Slash Command]:\n<SKILL>The user requested you read and use the "lark-assistant" skill. The path to the skill file is:\n${larkMd}</SKILL>`
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-05T02:00:03Z',
      tool_calls: [{ name: 'read_file', args: { Path: larkMd } }]
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      created_at: '2026-12-05T02:10:00Z',
      content: '<USER_REQUEST>再查一下文档</USER_REQUEST>'
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-05T02:10:04Z',
      tool_calls: [{ name: 'read_file', args: { Path: larkMd } }]
    }
  ]);

  // Conv C: 45 days ago (only in 'all'), includes a skill that was later uninstalled
  const removedMd = path.join(skillsDir, 'old-retired', 'SKILL.md');
  writeTranscript(brainDir, 'conv-c', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-11-05T02:00:00Z',
      content: '<USER_REQUEST>run old skill</USER_REQUEST>'
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-05T02:00:05Z',
      tool_calls: [{ name: 'read_file', args: { Path: removedMd } }]
    }
  ]);

  const service = new SkillUsage({ dataDir, brainDir, skillsDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const data = service.collect();

  assert.equal(data.ok, true);
  assert.equal(data.installedCount, 4);

  // 7d window: conv-a only -> ego-browser (1 explicit) + zkb (1 implicit)
  const w7 = data.windows['7d'];
  assert.equal(w7.summary.totalCalls, 2);
  assert.equal(w7.summary.explicitCalls, 1);
  assert.equal(w7.summary.implicitCalls, 1);
  assert.equal(w7.summary.activeSkills, 2);
  assert.deepEqual(w7.unused.map(u => u.name), ['lark-assistant', 'unused-skill']);
  // lark-assistant was used 15 days ago so unused row carries historical lastUsedAt
  assert.ok(w7.unused.find(u => u.name === 'lark-assistant').lastUsedAt);
  assert.equal(w7.unused.find(u => u.name === 'unused-skill').lastUsedAt, null);

  // 30d window: lark-assistant (2 calls, 1 session: 1 explicit + 1 implicit), ego-browser (1), zkb (1)
  const w30 = data.windows['30d'];
  assert.equal(w30.summary.totalCalls, 4);
  assert.equal(w30.summary.explicitCalls, 2);
  assert.equal(w30.summary.implicitCalls, 2);
  assert.equal(w30.skills[0].name, 'lark-assistant');
  assert.equal(w30.skills[0].totalCalls, 2);
  assert.equal(w30.skills[0].explicitCalls, 1);
  assert.equal(w30.skills[0].implicitCalls, 1);
  assert.equal(w30.skills[0].sessions, 1);
  assert.deepEqual(w30.unused.map(u => u.name), ['unused-skill']);

  // all window: includes uninstalled 'old-retired' marked installed: false
  const wAll = data.windows.all;
  assert.equal(wAll.summary.totalCalls, 5);
  const retired = wAll.skills.find(s => s.name === 'old-retired');
  assert.ok(retired);
  assert.equal(retired.installed, false);
  assert.equal(retired.implicitCalls, 1);

  // Ledger file stores no conversation text
  const rawLedger = fs.readFileSync(path.join(dataDir, 'skill-usage-ledger.json'), 'utf8');
  assert.equal(rawLedger.includes('SECRET_USER_PROMPT'), false);

  // Delete brainDir completely -> historical ledger must survive!
  fs.rmSync(brainDir, { recursive: true, force: true });
  const reloaded = new SkillUsage({ dataDir, brainDir, skillsDir, now: () => fixedNow, tzOffsetMinutes: 480 });
  const afterDelete = reloaded.collect();
  assert.equal(afterDelete.windows.all.summary.totalCalls, 5);
  assert.equal(afterDelete.windows['30d'].summary.totalCalls, 4);
});
