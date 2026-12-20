const assert = require('node:assert/strict');
const { installI18n } = require('../features/i18n');
const fs = require('node:fs');
const path = require('node:path');
const dictionary = Object.assign({},
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../dicts/ui_v2.json'), 'utf8')),
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../dicts/common.json'), 'utf8'))
);
assert.ok(Object.keys(dictionary).length > 3000);

// Exercise the renderer function shipped by CDP, rather than a second implementation.
const callbacks = [];
class Observer {
  constructor(callback) { this.callback = callback; callbacks.push(this); }
  observe() { this.active = true; }
  disconnect() { this.active = false; }
}
class Element {
  constructor(attributes = {}, ignored = false) {
    this.nodeType = 1;
    this.attributes = { ...attributes };
    this.isConnected = true;
    this.ignored = ignored;
  }
  closest() { return this.ignored ? this : null; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = value; }
}
const text = (value, parent) => ({ nodeType: 3, nodeValue: value, parentElement: parent, isConnected: true });
const body = new Element();
const input = new Element({ placeholder: 'Search...' });
const code = new Element({}, true);
const nodes = [text('  About  ', body), text('About', code), text('用户自己的中文', body)];
body.querySelectorAll = () => [input];
const document = {
  body, documentElement: body,
  createTreeWalker() {
    let index = -1;
    return { nextNode() { index++; return index < nodes.length; }, get currentNode() { return nodes[index]; } };
  }
};
const window = { MutationObserver: Observer, NodeFilter: { SHOW_TEXT: 4 } };

for (let index = 0; index < 5; index++) {
  installI18n(window, document, dictionary, true);
  assert.equal(nodes[0].nodeValue, '  关于  ');
  assert.equal(nodes[1].nodeValue, 'About', 'Code and editable content must not be translated');
  assert.equal(input.getAttribute('placeholder'), dictionary['Search...']);
  installI18n(window, document, dictionary, false);
  assert.equal(nodes[0].nodeValue, '  About  ', 'Original whitespace must survive repeated toggles');
  assert.equal(input.getAttribute('placeholder'), 'Search...');
  assert.equal(nodes[2].nodeValue, '用户自己的中文');
  assert.equal(callbacks.filter(observer => observer.active).length, 0);
}

installI18n(window, document, dictionary, true);
nodes[0].nodeValue = 'host changed this text';
input.setAttribute('placeholder', 'host changed this placeholder');
installI18n(window, document, dictionary, false);
assert.equal(nodes[0].nodeValue, 'host changed this text');
assert.equal(input.getAttribute('placeholder'), 'host changed this placeholder');

nodes[0].nodeValue = 'About';
installI18n(window, document, dictionary, true);
nodes[0].nodeValue = 'Search...';
callbacks.at(-1).callback([{ type: 'characterData', target: nodes[0] }]);
assert.equal(nodes[0].nodeValue, dictionary['Search...']);
window.__easyagI18n.dispose();
assert.equal(nodes[0].nodeValue, 'Search...', 'Restore the latest host text after dynamic changes');

const vm = require('node:vm');
const quotaText = 'You have used some of your weekly limit, it will fully refresh in 5 days, 1 hour.';
const dynamicNodes = [text(quotaText, body), text('2 active conversations', body),
  text(quotaText, code), text('You have used some of your weekly limit, it will fully refresh in unknown.', body)];
nodes.push(...dynamicNodes);
installI18n(window, document, dictionary, true);
assert.equal(dynamicNodes[0].nodeValue, '你已使用部分每周额度，将在 5 天、1 小时后完全恢复。');
assert.equal(dynamicNodes[1].nodeValue, '2 个进行中的对话');
assert.equal(dynamicNodes[2].nodeValue, quotaText, 'Code remains untouched even for known UI patterns');
assert.equal(dynamicNodes[3].nodeValue, 'You have used some of your weekly limit, it will fully refresh in unknown.');
dynamicNodes[0].nodeValue = 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 4 minutes.';
callbacks.at(-1).callback([{ type: 'characterData', target: dynamicNodes[0] }]);
assert.equal(dynamicNodes[0].nodeValue, '你已使用部分 5 小时额度，将在 3 小时、4 分钟后完全恢复。');
window.__easyagI18n.dispose();
assert.equal(dynamicNodes[0].nodeValue, 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 4 minutes.');
assert.equal(dynamicNodes[1].nodeValue, '2 active conversations');

// v4.1.0 补充的动态模板：See all (N) / Show N breakdown(s) / Rules & Skills 预算。
const templateNodes = [
  text('See all (7)', body), text('Show 1 breakdown', body), text('Show 10 breakdowns', body),
  text('Rules: 679 tokens', body), text('Skills: 2,049 tokens', body),
  text('See all (seven)', body), text('Show x breakdowns', body),
  text('Show 10 breakdowns', code)
];
nodes.push(...templateNodes);
installI18n(window, document, dictionary, true);
assert.equal(templateNodes[0].nodeValue, '查看全部（7）');
assert.equal(templateNodes[1].nodeValue, '显示 1 项明细');
assert.equal(templateNodes[2].nodeValue, '显示 10 项明细');
assert.equal(templateNodes[3].nodeValue, '规则：679 tokens');
assert.equal(templateNodes[4].nodeValue, '技能：2,049 tokens');
assert.equal(templateNodes[5].nodeValue, 'See all (seven)', '未知结构必须保持原文');
assert.equal(templateNodes[6].nodeValue, 'Show x breakdowns', '未知结构必须保持原文');
assert.equal(templateNodes[7].nodeValue, 'Show 10 breakdowns', '代码区不翻译');
window.__easyagI18n.dispose();

// AG 2.38 运行时拼接文案：变量部分原样保留，已知 UI 值复用词典。
const composedNodes = [
  text('Show 26 More', body),
  text('Your plan: Google AI Pro', body), text('Available AI credits: 0', body), text('Subagents: 62 tokens', body),
  text('Mcp Tools: 1,672 tokens', body), text('Where the agent runs, current: This Computer', body),
  text('Select project, current: my-repo', body), text('Shortcut Ctrl+Shift+P for Open Command Palette', body),
  text('Remove shortcut Ctrl+W for Close Tab', body), text('Add shortcut for Split Terminal', body),
  text('Shortcut Ctrl+K for Unknown Action', body), text('Unknown label, current: x', body), text('Show 26 More', code),
  text('Welcome back, Alex. Where should we pick up?', body)
];
nodes.push(...composedNodes);
installI18n(window, document, dictionary, true);
assert.deepEqual(composedNodes.map(node => node.nodeValue), [
  '再显示 26 项', '你的套餐：Google AI Pro', '可用 AI 点数：0', '子智能体：62 tokens',
  'MCP 工具：1,672 tokens', '智能体运行位置，当前：本机', '选择项目，当前：my-repo', '「打开命令面板」的快捷键 Ctrl+Shift+P',
  '移除「关闭标签页」的快捷键 Ctrl+W', '为「拆分终端」添加快捷键',
  'Shortcut Ctrl+K for Unknown Action', 'Unknown label, current: x', 'Show 26 More',
  'Welcome back, Alex. Where should we pick up?'
]);
window.__easyagI18n.dispose();
assert.equal(composedNodes[0].nodeValue, 'Show 26 More');

// AG 2.42 静态词条与新增动态模板：变量原样保留，未知结构与代码区保持原文。
const ag242Nodes = [
  text('Application Menu', body),
  text('You said', body),
  text('Agent working', body),
  text('Scroll to Top', body),
  text('Replace Skill', body),
  text('Show 5 more', body),
  text('Show all (12)', body),
  text('Show more (4)', body),
  text('Show submitted (2)', body),
  text('Show in Sidebar (3/10)', body),
  text('Showing all 8 instances', body),
  text('Showing 3 of 8 instances', body),
  text('Project: easyantigravity_improve', body),
  text('No more older messages, showing 19 of 19', body),
  text('Searching older messages…, showing 5 of 20', body),
  text('Agent permissions preset: Turbo, Permissions cannot be changed while the agent is running', body),
  text('Agent permissions preset: Turbo, Unknown reason', body),
  text('Worked for 50s', body),
  text('Worked for 2m 15s · 3 updates', body),
  text('Running for 1h 5m', body),
  text('Worked for a while', body),
  text('Worked for 50s', code)
];
nodes.push(...ag242Nodes);
installI18n(window, document, dictionary, true);
assert.deepEqual(ag242Nodes.map(node => node.nodeValue), [
  '应用菜单',
  '您说',
  '智能体正在工作',
  '滚动到顶部',
  '替换技能',
  '再显示 5 项',
  '显示全部（12）',
  '显示更多（4）',
  '显示已提交内容（2）',
  '在边栏中显示（3/10）',
  '已显示全部 8 个实例',
  '已显示 3 个实例，共 8 个',
  '项目：easyantigravity_improve',
  '没有更多较早的消息，已显示 19 条，共 19 条',
  '正在搜索较早的消息…已显示 5 条，共 20 条',
  '智能体权限预设：高速，智能体正在运行时无法更改权限',
  'Agent permissions preset: Turbo, Unknown reason',
  '已工作 50 秒',
  '已工作 2 分 15 秒 · 3 条更新',
  '已运行 1 小时 5 分',
  'Worked for a while',
  'Worked for 50s'
]);
window.__easyagI18n.dispose();
assert.equal(ag242Nodes[17].nodeValue, 'Worked for 50s');

// AG 2.42 全页扫盲补充：相对时间、步骤计划、轮次、更改统计、预算条、插件市场与模型选择器后缀。
const ag242SweepNodes = [
  text('15m ago', body),
  text('2h ago', body),
  text('Updated 12:52', body),
  text('Updated 5m ago', body),
  text('Updated the config file', body),
  text('4/4 steps', body),
  text('4/4 steps. Show plan', body),
  text('4/4 steps. Hide plan', body),
  text('Plan, 2 of 4 steps done', body),
  text('Turn 3 of 9', body),
  text('1 file changed', body),
  text('3 files changed', body),
  text('49 lines added, 0 lines removed', body),
  text('Load older messages, showing 94 of 264', body),
  text('Conversation: 测试对话', body),
  text('See 9 more', body),
  text('4,570 / 20,000 tokens (22.9%)', body),
  text('(2,836 tokens) 14.2%', body),
  text('Select model, current: Gemini Neon High. Applies to /btw and messages sent after this turn', body),
  text('Plugins in Featured', body),
  text('See more in Build with Google', body),
  text('Install Google Sheets', body),
  text('Details for Notion', body),
  text('More actions for Google Drive', body),
  text('Toggle agy-fast', body),
  text('Install Node.js, then run tests.', body),
  text('Configure your interface layout, chat input, application behavior, and workspace defaults.', body),
  text('15m ago', code)
];
nodes.push(...ag242SweepNodes);
installI18n(window, document, dictionary, true);
assert.deepEqual(ag242SweepNodes.map(node => node.nodeValue), [
  '15 分钟前',
  '2 小时前',
  '更新于 12:52',
  '更新于 5 分钟前',
  'Updated the config file',
  '4/4 步',
  '4/4 步。显示计划',
  '4/4 步。隐藏计划',
  '计划，已完成 2/4 步',
  '第 3/9 轮',
  '已更改 1 个文件',
  '已更改 3 个文件',
  '新增 49 行，删除 0 行',
  '加载更早的消息，已显示 94 条，共 264 条',
  '对话：测试对话',
  '查看更多（9）',
  '4,570 / 20,000 tokens（22.9%）',
  '（2,836 tokens）14.2%',
  '选择模型，当前：Gemini Neon High。适用于 /btw 和此轮次之后发送的消息',
  '「精选」中的插件',
  '在「使用 Google 构建」中查看更多',
  '安装 Google Sheets',
  'Notion 详情',
  'Google Drive 的更多操作',
  '切换 agy-fast',
  'Install Node.js, then run tests.',
  '配置界面布局、聊天输入、应用行为和工作区默认设置。',
  '15m ago'
]);
window.__easyagI18n.dispose();
assert.equal(ag242SweepNodes[0].nodeValue, '15m ago');
assert.equal(ag242SweepNodes[18].nodeValue, 'Select model, current: Gemini Neon High. Applies to /btw and messages sent after this turn');

const { rendererSource, disposeSource } = require('./helpers/renderer.cjs');
const mounts = [];
const frameWindow = { MutationObserver: Observer, NodeFilter: { SHOW_TEXT: 4 } };
frameWindow.top = frameWindow;
const frameDocument = { ...document, readyState: 'loading', addEventListener(name, callback) { mounts.push(callback); } };
const context = { window: frameWindow, document: frameDocument, clearTimeout };
nodes[0].nodeValue = 'About';
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: true, riskAdvisor: false }, 'testBinding'), context);
assert.equal(nodes[0].nodeValue, 'About', 'Preloads must wait for the DOM');
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: false, riskAdvisor: false }, 'testBinding'), context);
for (const mount of mounts) mount();
assert.equal(nodes[0].nodeValue, 'About', 'An older delayed mount must not overwrite newer settings');
frameDocument.readyState = 'complete';
vm.runInNewContext(rendererSource({ About: '关于' }, { enableI18n: true, riskAdvisor: false }, 'testBinding'), context);
assert.equal(nodes[0].nodeValue, '关于');
vm.runInNewContext(disposeSource, context);
assert.equal(nodes[0].nodeValue, 'About');
console.log('PASS: actual i18n renderer — toggles, attributes, editable/code exclusion and host changes');
