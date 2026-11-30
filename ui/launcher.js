import { api } from './api.js';

const element = id => document.getElementById(id);
const consoleBox = element('consoleBox');
let phase = 'idle';
let settingsQueue = Promise.resolve();
let refreshing = false;
let stream;
let pollTimer;
let launchPending = false;
let cleanupPending = false;
let activeTarget = 'hub';
let activeTargetName = 'Antigravity';
let clientRunningState = false;
let currentTargets = {};
let pathModalDismissed = false;
let predictiveBusy = false;
let autoArchiveDays = 0;
let autoArchiveBusy = false;
let autoArchiveDirtyUntil = 0;
let autoArchiveLastAt = 0;
let autoArchiveLastCount = 0;
const predictiveState = {
  baseUrl: 'https://apihub.agnes-ai.com/v1',
  model: 'agnes-3.0-flash',
  reasoningEffort: 'low',
  keyConfigured: false,
  keyMasked: ''
};
const logKeys = new Set();
const COLLAPSE_PANELS = {
  accounts: { cardId: 'accountsCard', btnId: 'accountsCollapseBtn' },
  system: { cardId: 'systemCard', btnId: 'systemCollapseBtn' },
  tokens: { cardId: 'tokenUsageCard', btnId: 'tokensCollapseBtn' },
  tokenModels: { cardId: 'tokenModelsSection', btnId: 'tokenModelsCollapseBtn' },
  tokenDaily: { cardId: 'tokenDailySection', btnId: 'tokenDailyCollapseBtn' },
  logs: { cardId: 'advancedPanel', btnId: 'logsCollapseBtn' }
};
// 每次打开均回到清爽默认态：仅账号矩阵展开，链路与界面 / Token 统计 / 运行日志默认收起；Token 内部两子栏默认展开并可单独收起。
const collapsedState = { accounts: false, system: true, tokens: true, tokenModels: false, tokenDaily: false, logs: true };
const expandedModelFamilies = new Set();
let tokenUsageBusy = false;
let lastTokenUsageAt = 0;

function syncDashboardGridMode() {
  const dashboard = document.querySelector('.dashboard');
  if (dashboard) {
    dashboard.classList.toggle('dual-open', !collapsedState.accounts && !collapsedState.system);
  }
}

function applyCollapseState(key) {
  const cfg = COLLAPSE_PANELS[key];
  if (!cfg) return;
  const card = element(cfg.cardId);
  const btn = element(cfg.btnId);
  const isCollapsed = Boolean(collapsedState[key]);
  card?.classList.toggle('is-collapsed', isCollapsed);
  if (btn) {
    btn.setAttribute('aria-expanded', String(!isCollapsed));
    const label = btn.querySelector('.collapse-label');
    const chevron = btn.querySelector('.collapse-chevron');
    if (label) label.textContent = isCollapsed ? '展开' : '收起';
    if (chevron) chevron.textContent = isCollapsed ? '▾' : '▴';
  }
  syncDashboardGridMode();
}

function initCollapsedState() {
  try { localStorage.removeItem('easyag-collapsed-panels'); } catch {}
  for (const key of Object.keys(COLLAPSE_PANELS)) applyCollapseState(key);
}

function toggleCollapse(control) {
  const key = control?.dataset?.collapseTarget;
  if (!key || !(key in COLLAPSE_PANELS)) return;
  collapsedState[key] = !collapsedState[key];
  applyCollapseState(key);
  if (key === 'tokens') {
    if (!collapsedState.tokens && Date.now() - lastTokenUsageAt > 15000) {
      void loadTokenUsage();
    } else if (collapsedState.tokens) {
      const card = element('tokenUsageCard');
      if (card && card.getBoundingClientRect().top < 0) {
        card.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  if (key === 'logs' && !collapsedState.logs && consoleBox) {
    consoleBox.scrollTop = consoleBox.scrollHeight;
  }
}

function toggleModelEfforts(control) {
  const modelKey = control?.dataset?.modelKey;
  if (!modelKey) return;
  const group = control.closest('.token-model-group');
  if (!group) return;
  if (expandedModelFamilies.has(modelKey)) expandedModelFamilies.delete(modelKey);
  else expandedModelFamilies.add(modelKey);
  const expanded = expandedModelFamilies.has(modelKey);
  group.classList.toggle('is-collapsed', !expanded);
  control.setAttribute('aria-expanded', String(expanded));
  const chevron = control.querySelector('.token-model-chevron');
  if (chevron) chevron.textContent = expanded ? '▾' : '▸';
  const badge = control.querySelector('.token-effort-count');
  if (badge) {
    const count = badge.dataset.effortCount || '';
    badge.textContent = expanded ? '收起 ▴' : `${count} 挡 ▾`;
  }
}

function updateSystemSummaryUi() {
  const summaryEl = element('systemSummaryText');
  if (!summaryEl) return;
  const proxyOn = element('proxyToggle') ? element('proxyToggle').checked : true;
  const portVal = element('proxyPortInput')?.value || '7890';
  const tags = [proxyOn ? `代理 :${portVal}` : '直连模式'];
  if (element('i18nToggle')?.checked) tags.push('汉化');
  if (element('contextMonitorToggle')?.checked) tags.push('圆环');
  if (element('predictiveInputToggle')?.checked) tags.push('预测');
  if (element('logCleanupToggle')?.checked) tags.push('清日志');
  if (autoArchiveDays > 0) tags.push(`归档${autoArchiveDays}天`);
  summaryEl.textContent = tags.join(' · ');
}

// Suppress the embedded browser's default menu in the launcher.
document.addEventListener('contextmenu', event => event.preventDefault());

function appendLog(category, message, cls = '', at) {
  const key = at && `${at}|${category}|${message}`;
  if (key && logKeys.has(key)) return;
  if (key) {
    logKeys.add(key);
    if (logKeys.size > 500) logKeys.delete(logKeys.values().next().value);
  }
  const line = document.createElement('div');
  line.className = 'log-line';
  if (/^tag-[a-z-]+$/.test(cls)) line.classList.add(cls);
  const time = new Date(at || Date.now()).toLocaleTimeString();
  line.textContent = `[${time}] [${category || 'SYSTEM'}] ${message || ''}`;
  consoleBox.appendChild(line);
  while (consoleBox.children.length > 300) consoleBox.firstElementChild.remove();
  consoleBox.scrollTop = consoleBox.scrollHeight;
  const summaryEl = element('consoleLatestSummary');
  if (summaryEl && message) summaryEl.textContent = `· ${message}`;
}

function report(error) { appendLog('SYSTEM', error.message || String(error), 'tag-alert'); }

function updateProxyUi(enabled) {
  const row = element('proxyPortRow');
  const badge = element('patchStatusBadge');
  const busyOrRunning = ['preparing', 'launching', 'running', 'cleaning'].includes(phase);
  if (row) row.classList.toggle('disabled', !enabled);
  document.querySelectorAll('[data-port]').forEach(control => {
    control.disabled = !enabled || busyOrRunning;
  });
  if (element('proxyPortInput')) {
    element('proxyPortInput').disabled = !enabled || busyOrRunning;
  }
  if (badge) {
    badge.textContent = enabled ? '· 本地代理就绪' : '· 直连模式（不挂代理）';
    badge.style.color = enabled ? 'var(--green)' : 'var(--text-dark)';
  }
  updateSystemSummaryUi();
}

function renderPhase(next, targetName = activeTargetName) {
  phase = next;
  document.body.dataset.uiState = next;
  const busy = ['preparing', 'launching', 'cleaning'].includes(next);
  const locked = busy || next === 'running';
  const button = element('launchBtn');
  button.disabled = busy;
  button.title = next === 'running' ? '点击处理已有进程' : '';
  button.classList.toggle('busy', busy);
  if (element('proxyToggle')) element('proxyToggle').disabled = locked;
  document.querySelectorAll('[data-target]').forEach(control => { control.disabled = locked; });
  // 启动序列期间禁用账号切换，避免与进程清理竞争。
  document.querySelectorAll('.account-item .account-btn').forEach(control => { control.disabled = busy; });
  const proxyEnabled = element('proxyToggle') ? element('proxyToggle').checked : true;
  document.querySelectorAll('[data-port]').forEach(control => { control.disabled = locked || !proxyEnabled; });
  element('proxyPortInput').disabled = locked || !proxyEnabled;

  const currentObj = currentTargets[activeTarget] || {};
  const isMissing = !currentObj.exists && next === 'idle';

  if (isMissing) {
    element('launchIcon').textContent = '⚠️';
    element('launchText').textContent = `请先配置 ${targetName} 路径`;
    button.style.background = 'var(--surface-subtle)';
    button.style.color = 'var(--text-dark)';
    return;
  }

  button.style.color = '';
  element('launchIcon').textContent = busy ? '◌' : next === 'running' ? '●' : next === 'error' ? '↻' : '🚀';
  element('launchText').textContent = {
    preparing: proxyEnabled ? '正在准备代理环境…' : '正在准备启动环境…',
    launching: `正在启动 ${targetName}…`,
    cleaning: '正在清理并重新启动…',
    running: `${targetName} 运行中`,
    error: '启动失败，点击重试'
  }[next] || `启动 ${targetName}`;
  button.style.background = next === 'running' ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)' : '';
}


function showModalError(msg) {
  const tip = element('pathEditTip');
  const txt = element('pathErrorText') || element('pathTipText');
  if (tip) {
    tip.style.display = 'flex';
  }
  if (txt) txt.textContent = msg || '指定的文件路径不存在';
}

function showPathModal(visible, customTitle, customDesc) {
  const modal = element('pathModal');
  if (!modal) return;
  if (visible && modal.style.display === 'flex') return;
  modal.style.display = visible ? 'flex' : 'none';
  if (visible) {
    const titleEl = element('modalTargetTitle');
    const descEl = element('pathTipText');
    const input = element('customPathInput');
    const resetBtn = element('resetPathBtn');
    const errorTip = element('pathEditTip');
    const activeObj = currentTargets[activeTarget] || {};

    if (titleEl) titleEl.textContent = customTitle || `未找到 ${activeTargetName}`;
    if (descEl) descEl.textContent = customDesc || `未在默认路径检测到 ${activeTargetName}。如安装在非 C 盘，请点击“浏览”指定 .exe 文件路径：`;
    if (input) {
      input.value = activeObj.appExe || '';
      input.focus();
    }
    if (resetBtn) resetBtn.style.display = activeObj.isCustom ? 'inline-flex' : 'none';
    if (errorTip) errorTip.style.display = 'none';
  }
}

function renderTargetsUi(targets, currentActive) {
  const hubTarget = targets.hub || {};
  const ideTarget = targets.ide || {};

  element('targetHubBtn')?.classList.toggle('active', currentActive === 'hub');
  element('targetIdeBtn')?.classList.toggle('active', currentActive === 'ide');

  const hubDot = element('hubDot');
  if (hubDot) {
    hubDot.className = 'pill-dot ' + (hubTarget.isCustom ? 'custom' : (hubTarget.exists ? 'ready' : 'missing'));
    hubDot.title = hubTarget.exists ? (hubTarget.isCustom ? '已配置自定义路径' : '已就绪 (默认路径)') : '未在默认路径检测到，点击配置';
  }
  const ideDot = element('ideDot');
  if (ideDot) {
    ideDot.className = 'pill-dot ' + (ideTarget.isCustom ? 'custom' : (ideTarget.exists ? 'ready' : 'missing'));
    ideDot.title = ideTarget.exists ? (ideTarget.isCustom ? '已配置自定义路径' : '已就绪 (默认路径)') : '未在默认路径检测到，点击配置';
  }

  const activeObj = currentActive === 'ide' ? ideTarget : hubTarget;
  if (!activeObj.exists && !pathModalDismissed) {
    showPathModal(true);
  }
}

function renderStatus(status) {
  if (status.activeTarget) {
    activeTarget = status.activeTarget;
    activeTargetName = status.targetName || (status.activeTarget === 'ide' ? 'Antigravity IDE' : 'Antigravity');
  }
  if (status.targets) {
    currentTargets = status.targets;
    renderTargetsUi(currentTargets, activeTarget);
  }
  if (status.enableProxy !== undefined && element('proxyToggle')) {
    element('proxyToggle').checked = status.enableProxy;
    updateProxyUi(status.enableProxy);
  }
  if (status.enablePredictiveInput !== undefined && element('predictiveInputToggle')) {
    element('predictiveInputToggle').checked = Boolean(status.enablePredictiveInput);
  }
  renderPredictiveUi(status);
  renderAutoArchiveUi(status);
  if (status.phase && !(launchPending && status.phase === 'idle')) renderPhase(status.phase, activeTargetName);
  if (status.dictEntries !== undefined) {
    element('dictCountBadge').textContent = `· 已载入 ${status.dictEntries} 词条`;
  }
  if (status.version) {
    const versionNode = element('versionBadge');
    if (versionNode) {
      versionNode.textContent = `v${status.version}`;
    }
  }
  if (status.clientRunning !== undefined) {
    clientRunningState = Boolean(status.clientRunning);
    const badge = element('clientStatusBadge');
    badge.className = status.clientRunning ? 'status-capsule active' : 'status-capsule';
    badge.querySelector('span').textContent = status.clientRunning
      ? status.cdpSockets ? '增强已连接' : '运行中'
      : '未运行';
    badge.title = status.cdpError || (status.clientRunning ? `${activeTargetName} 正在运行` : `${activeTargetName} 未运行`);
    renderPhase(status.phase || phase, activeTargetName);
    renderAutoArchiveUi();
  }
}

function renderAutoArchiveUi(status = null) {
  if (status && typeof status === 'object') {
    if (Date.now() >= autoArchiveDirtyUntil && [0, 7, 14, 30].includes(Number(status.autoArchiveDays))) {
      autoArchiveDays = Number(status.autoArchiveDays);
    }
    if (Number.isFinite(Number(status.autoArchiveLastAt)) && Number(status.autoArchiveLastAt) > 0) {
      autoArchiveLastAt = Number(status.autoArchiveLastAt);
    }
    if (Number.isFinite(Number(status.autoArchiveLastCount)) && Number(status.autoArchiveLastCount) >= 0) {
      autoArchiveLastCount = Number(status.autoArchiveLastCount);
    }
  }
  document.querySelectorAll('[data-archive-days]').forEach(btn => {
    const active = Number(btn.dataset.archiveDays) === autoArchiveDays;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  const note = element('autoArchiveStatusBadge');
  if (note) {
    if (autoArchiveDays <= 0) {
      note.textContent = '默认关闭 · 跳过置顶/星标/运行中';
    } else if (autoArchiveLastAt > 0) {
      note.textContent = `超 ${autoArchiveDays} 天软归档 · 上次归档 ${autoArchiveLastCount} 个`;
    } else {
      note.textContent = `超 ${autoArchiveDays} 天软归档 · 跳过置顶/星标/运行中`;
    }
  }
  const runBtn = element('runAutoArchiveBtn');
  if (runBtn) {
    runBtn.textContent = autoArchiveBusy ? '整理中…' : '立即整理';
    runBtn.disabled = autoArchiveBusy || autoArchiveDays <= 0 || !clientRunningState;
  }
  updateSystemSummaryUi();
}

async function runAutoArchiveNow() {
  if (autoArchiveBusy || autoArchiveDays <= 0) return;
  autoArchiveBusy = true;
  renderAutoArchiveUi();
  try {
    await settingsQueue;
    const res = await api.runAutoArchive(autoArchiveDays);
    autoArchiveLastAt = Date.now();
    autoArchiveLastCount = Number(res?.archived) || 0;
  } catch (error) {
    report(error);
  } finally {
    autoArchiveBusy = false;
    renderAutoArchiveUi();
  }
}

function renderPredictiveUi(status = {}) {
  if (typeof status.predictiveBaseUrl === 'string' && status.predictiveBaseUrl) {
    predictiveState.baseUrl = status.predictiveBaseUrl;
  }
  if (typeof status.predictiveModel === 'string' && status.predictiveModel) {
    predictiveState.model = status.predictiveModel;
  }
  if (typeof status.predictiveReasoningEffort === 'string') {
    predictiveState.reasoningEffort = status.predictiveReasoningEffort;
  }
  if (typeof status.predictiveKeyConfigured === 'boolean') {
    predictiveState.keyConfigured = status.predictiveKeyConfigured;
  }
  if (typeof status.predictiveKeyMasked === 'string') {
    predictiveState.keyMasked = status.predictiveKeyMasked;
  }
  const badge = element('predictiveStatusBadge');
  if (!badge) return;
  const localEndpoint = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(predictiveState.baseUrl || '');
  const effortSuffix = predictiveState.reasoningEffort ? ` · ${predictiveState.reasoningEffort}` : '';
  badge.textContent = (predictiveState.keyConfigured || localEndpoint)
    ? `${predictiveState.model || 'agnes-3.0-flash'}${effortSuffix} · Tab 采纳`
    : '未配置密钥 · 点右侧设置';
}

function loadSettings(status) {
  if (status.activeTarget) {
    activeTarget = status.activeTarget;
    activeTargetName = status.targetName || (status.activeTarget === 'ide' ? 'Antigravity IDE' : 'Antigravity');
  }
  if (status.targets) {
    currentTargets = status.targets;
  }
  element('proxyPortInput').value = status.port;
  if (element('proxyToggle')) element('proxyToggle').checked = status.enableProxy !== false;
  element('i18nToggle').checked = status.enableI18n;
  element('contextMonitorToggle').checked = status.enableContextMonitor;
  if (element('predictiveInputToggle')) element('predictiveInputToggle').checked = Boolean(status.enablePredictiveInput);
  if (element('logCleanupToggle')) element('logCleanupToggle').checked = status.enableLogCleanup !== false;
  if ([0, 7, 14, 30].includes(Number(status.autoArchiveDays))) autoArchiveDays = Number(status.autoArchiveDays);
  updateProxyUi(status.enableProxy !== false);
  renderAutoArchiveUi(status);
  updateSystemSummaryUi();
  renderStatus(status);
}

function persistSettings() {
  updateSystemSummaryUi();
  const payload = {
    port: Number(element('proxyPortInput').value),
    enableProxy: element('proxyToggle') ? element('proxyToggle').checked : true,
    enableI18n: element('i18nToggle').checked,
    enableContextMonitor: element('contextMonitorToggle').checked,
    enablePredictiveInput: element('predictiveInputToggle') ? element('predictiveInputToggle').checked : false,
    enableLogCleanup: element('logCleanupToggle') ? element('logCleanupToggle').checked : true,
    autoArchiveDays,
    targetApp: activeTarget
  };
  settingsQueue = settingsQueue.catch(() => {}).then(() => api.configure(payload));
  return settingsQueue;
}

async function launch() {
  if (phase === 'running') { showProcessModal(); return; }
  if (['preparing', 'launching', 'cleaning'].includes(phase) || cleanupPending) return;
  const currentObj = currentTargets[activeTarget] || {};
  if (!currentObj.exists) {
    pathModalDismissed = false;
    showPathModal(true);
    report(new Error(`未找到 ${activeTargetName}，请先指定 .exe 路径完成配置`));
    return;
  }
  launchPending = true;
  renderPhase('preparing');
  try {
    await persistSettings();
    renderPhase('launching');
    await api.launch();
    renderPhase('running');
  } catch (error) {
    renderPhase('error');
    report(error);
    if (error.code === 'PROCESS_CONFLICT') showProcessModal();
    else if (error.code === 'PROXY_UNREACHABLE') showProxyModal(error.message);
    else if (error.code === 'TARGET_NOT_FOUND') {
      pathModalDismissed = false;
      showPathModal(true, `无法启动 ${activeTargetName}`, error.message);
    }
  }
  finally { launchPending = false; }
}

function showProxyModal(message) {
  element('proxyModalDesc').textContent = message || '';
  element('proxyModal').style.display = 'flex';
  element('proxyRetryBtn').focus();
}
function dismissProxyModal() {
  const modal = element('proxyModal');
  if (modal) modal.style.display = 'none';
}
async function retryProxyLaunch() {
  dismissProxyModal();
  await launch();
}

function showProcessModal() {
  showPathModal(false);
  element('processModalTitle').textContent = `检测到已有 ${activeTargetName} 进程`;
  element('processError').textContent = '';
  element('processModal').style.display = 'flex';
  element('processCancelBtn').focus();
}
function dismissProcessModal() {
  if (!cleanupPending) element('processModal').style.display = 'none';
}
async function cleanProcesses() {
  if (cleanupPending) return;
  cleanupPending = true;
  element('processCleanBtn').disabled = true;
  element('processCancelBtn').disabled = true;
  element('processError').textContent = '正在清理，请稍候…';
  renderPhase('cleaning');
  try {
    await settingsQueue;
    await api.cleanAndLaunch();
    element('processModal').style.display = 'none';
    renderPhase('running');
  } catch (error) {
    report(error);
    element('processError').textContent = error.message;
    renderPhase('error');
  } finally {
    cleanupPending = false;
    element('processCleanBtn').disabled = false;
    element('processCancelBtn').disabled = false;
  }
}

function currentTheme() {
  const root = document.documentElement;
  return root.dataset.theme === 'light' || root.dataset.theme === 'dark'
    ? root.dataset.theme
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
}

function applyTheme(theme, save = false) {
  document.documentElement.dataset.theme = theme;
  if (save) {
    try { localStorage.setItem('easyag-theme', theme); } catch {}
    void api.setTheme(theme).catch(() => {});
  }
  const btn = element('themeToggleBtn');
  const label = element('themeToggleText');
  if (label) label.textContent = theme === 'dark' ? '🌙' : '☀️';
  if (btn) btn.title = theme === 'dark' ? '当前外观: 深色 (点击切换浅色)' : '当前外观: 浅色 (点击切换深色)';
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
}

async function copyLogs() {
  try {
    await navigator.clipboard.writeText(consoleBox.innerText);
    appendLog('SYSTEM', '日志已复制', 'tag-proxy');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(consoleBox);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    appendLog('SYSTEM', '已选中日志，可手动复制', 'tag-warn');
  }
}

// 浏览选择可执行文件
async function browseTargetExe() {
  const btn = element('browseExeBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await api.browseExe(activeTarget);
    if (res?.ok && res.path) {
      appendLog('SYSTEM', `已配置 ${activeTargetName} 路径: ${res.path}`, 'tag-proxy');
      pathModalDismissed = false;
      showPathModal(false);
      if (res.status) renderStatus(res.status);
    }
  } catch (err) {
    report(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 保存手动输入的路径
async function saveCustomPath() {
  const input = element('customPathInput');
  const path = input ? input.value.trim() : '';
  if (!path) {
    showModalError('请输入有效的 .exe 文件路径');
    return;
  }
  try {
    const res = await api.setTargetPath({ target: activeTarget, path });
    if (res?.ok) {
      appendLog('SYSTEM', `已保存 ${activeTargetName} 路径: ${res.path}`, 'tag-proxy');
      pathModalDismissed = false;
      showPathModal(false);
      if (res.status) renderStatus(res.status);
    }
  } catch (err) {
    report(err);
    showModalError(err.message || '指定的文件路径不存在');
  }
}

// 恢复默认扫描路径
async function resetDefaultPath() {
  try {
    const res = await api.setTargetPath({ target: activeTarget, path: '' });
    if (res?.ok) {
      appendLog('SYSTEM', `已恢复 ${activeTargetName} 默认检测路径`, 'tag-proxy');
      pathModalDismissed = false;
      showPathModal(false);
      const input = element('customPathInput');
      if (input) input.value = '';
      if (res.status) renderStatus(res.status);
    }
  } catch (err) {
    report(err);
  }
}

// 账号管理：profile 列表渲染与切换/保存/导入导出操作。
// 列表只在初始化、ACCOUNT 事件和账号操作后刷新，避免高频轮询触发凭据读取。
let accountsBusy = false;

async function loadAccounts() {
  const card = element('accountsCard');
  if (!card || accountsBusy) return;
  try {
    const state = await api.accounts();
    if (!state.supported) {
      card.style.display = 'none';
      return;
    }
    card.style.display = '';
    renderAccounts(state);
  } catch (error) { report(error); }
}

function accountAlias(account) {
  return account && typeof account.alias === 'string' && account.alias.trim() ? account.alias.trim() : null;
}

function accountLabel(account) {
  return accountAlias(account) || account?.email || '未知账号';
}

function ageText(iso) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor(Math.max(0, Date.now() - time) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function renderAccounts(state) {
  const badge = element('accountsStateBadge');
  const emailEl = element('currentAccountEmail');
  const avatar = element('currentAccountAvatar');
  const list = element('accountList');
  if (!list) return;
  const active = state.accounts.find(account => account.active) || null;
  if (state.current) {
    emailEl.textContent = active ? accountLabel(active) : (state.current.email || '未知账号');
    emailEl.title = state.current.email || '';
    avatar.textContent = (accountLabel(active) || state.current.email || '?')[0].toUpperCase();
    badge.textContent = state.accounts.length ? `已登录 · ${state.accounts.length}号` : '已登录';
    badge.style.color = 'var(--green)';
  } else {
    emailEl.textContent = '未检测到登录（请先启动并登录 Antigravity）';
    emailEl.title = '';
    avatar.textContent = '👤';
    badge.textContent = '未登录';
    badge.style.color = 'var(--text-dark)';
  }
  list.replaceChildren();
  for (const account of state.accounts) {
    const row = document.createElement('div');
    row.className = 'account-item' + (account.active ? ' active' : '');
    row.title = `捕获于 ${account.capturedAt || '未知'} · 更新于 ${account.updatedAt || '未知'}${account.lastUsedAt ? ` · 最近使用 ${ageText(account.lastUsedAt)}` : ''}`;

    const mini = document.createElement('span');
    mini.className = 'account-avatar-mini';
    mini.textContent = (accountLabel(account) || '?')[0].toUpperCase();

    const main = document.createElement('div');
    main.className = 'account-main';
    const line = document.createElement('div');
    line.className = 'account-line';
    const name = document.createElement('span');
    name.className = 'account-name';
    name.textContent = accountLabel(account);
    line.appendChild(name);
    if (account.active) {
      const tag = document.createElement('span');
      tag.className = 'account-current-tag';
      tag.textContent = '当前';
      line.appendChild(tag);
    }
    const sub = document.createElement('div');
    sub.className = 'account-sub';
    const parts = [];
    if (accountAlias(account)) {
      const email = document.createElement('span');
      email.className = 'account-email';
      email.textContent = account.email;
      parts.push(email);
    }
    if (account.lastUsedAt) {
      const used = document.createElement('span');
      used.className = 'account-used';
      used.textContent = `最近使用 ${ageText(account.lastUsedAt)}`;
      parts.push(used);
    }
    for (const quotaChip of buildQuotaChips(account)) parts.push(quotaChip);
    if (!parts.length) {
      const saved = document.createElement('span');
      saved.className = 'account-email';
      saved.textContent = '已保存账号';
      parts.push(saved);
    }
    for (const part of parts) {
      if (sub.childElementCount) {
        const sep = document.createElement('span');
        sep.className = 'sub-sep';
        sub.appendChild(sep);
      }
      sub.appendChild(part);
    }
    main.append(line, sub);

    const group = document.createElement('div');
    group.className = 'account-item-actions';
    if (!account.active) {
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'account-btn';
      switchBtn.textContent = '⇄';
      switchBtn.title = `切换到 ${accountLabel(account)}`;
      switchBtn.setAttribute('aria-label', switchBtn.title);
      switchBtn.disabled = ['preparing', 'launching', 'cleaning'].includes(phase);
      switchBtn.addEventListener('click', () => switchAccount(account.id, account.email, accountAlias(account)));
      group.appendChild(switchBtn);
    }
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'account-btn';
    editBtn.textContent = '✎';
    editBtn.title = '编辑别名 / 备注';
    editBtn.setAttribute('aria-label', editBtn.title);
    editBtn.addEventListener('click', () => editAccountMeta(account));
    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'account-btn';
    exportBtn.textContent = '↗';
    exportBtn.title = '导出为明文 JSON（含登录凭证，注意保管）';
    exportBtn.setAttribute('aria-label', '导出账号');
    exportBtn.addEventListener('click', () => exportAccount(account.id, account.email));
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'account-btn danger';
    removeBtn.textContent = '×';
    removeBtn.title = '删除此账号档案（不影响当前登录）';
    removeBtn.setAttribute('aria-label', '删除账号');
    removeBtn.addEventListener('click', () => removeAccount(account.id, account.email));
    group.append(editBtn, exportBtn, removeBtn);

    row.append(mini, main, group);
    list.appendChild(row);
  }
  if (state.errors?.length) {
    for (const item of state.errors) appendLog('SYSTEM', `账号档案 ${item.file} 无法读取: ${item.error}`, 'tag-alert');
  }
  setQuotaButtonCooling(state.quotaRetryAfterMs || 0);
}

// 额度展示：后端把额度压成两行（Claude/GPT 共用池、Gemini），每行 5h+每周两个值。
// 每个家族一个 chip：显示周剩余百分比（无周窗口显示 —），悬停看 5h 与重置时间。
// snapshot: { sampledAt, view: [{family, familyLabel, fiveHour: {remainingFraction, resetAt}|null, weekly: {...}|null}], error }
function quotaWindowText(entry) {
  const parts = [];
  for (const [key, label] of [['fiveHour', '5h'], ['weekly', '每周']]) {
    const win = entry[key];
    if (!win || win.remainingFraction === null || win.remainingFraction === undefined) {
      parts.push(`${label} —`); // 接口未返回该窗口时明示，不静默隐藏
      continue;
    }
    const reset = win.resetAt ? `（${new Date(win.resetAt).toLocaleString()} 重置）` : '';
    parts.push(`${label} ${Math.round(win.remainingFraction * 100)}%${reset}`);
  }
  return parts.join(' · ');
}

function buildQuotaChips(account) {
  const quota = account.quota;
  if (!quota) return [];
  if (quota.error) {
    const chip = document.createElement('span');
    chip.className = 'account-quota quota-error';
    chip.textContent = '额度获取失败';
    chip.title = `${quota.error}（${ageText(quota.sampledAt)}前尝试）`;
    return [chip];
  }
  const chips = [];
  for (const entry of quota.view || []) {
    const chip = document.createElement('span');
    const weekly = entry.weekly;
    const fraction = weekly && weekly.remainingFraction !== null && weekly.remainingFraction !== undefined
      ? weekly.remainingFraction : null;
    chip.textContent = `${entry.familyLabel} 周 ${fraction === null ? '—' : `${Math.round(fraction * 100)}%`}`;
    chip.className = 'account-quota ' + (fraction === null ? 'quota-none' : fraction <= 0.2 ? 'quota-low' : fraction <= 0.5 ? 'quota-mid' : 'quota-ok');
    chip.title = `${entry.familyLabel}: ${quotaWindowText(entry)}\n采样于 ${ageText(quota.sampledAt)}前`;
    chips.push(chip);
  }
  if (!chips.length) {
    const chip = document.createElement('span');
    chip.className = 'account-quota';
    chip.textContent = '额度未知';
    chip.title = `已采样 ${ageText(quota.sampledAt)}前，但接口未返回可用额度`;
    chips.push(chip);
  }
  return chips;
}

// 后端对「刷新额度」有最小间隔（quotaRetryAfterMs 随 /api/accounts 下发）；
// 冷却期间按钮禁用并倒计时，避免连点把内部接口打成异常频率。
let quotaCooldownTimer = null;

function setQuotaButtonCooling(ms) {
  const btn = element('refreshQuotaBtn');
  if (!btn) return;
  if (quotaCooldownTimer) { clearInterval(quotaCooldownTimer); quotaCooldownTimer = null; }
  const remain = Math.ceil((ms || 0) / 1000);
  if (remain <= 0 || accountsBusy) {
    btn.disabled = false;
    btn.textContent = '刷新额度';
    return;
  }
  btn.disabled = true;
  let left = remain;
  btn.textContent = `刷新额度（${left}s）`;
  quotaCooldownTimer = setInterval(() => {
    left -= 1;
    if (left <= 0 || accountsBusy) {
      clearInterval(quotaCooldownTimer);
      quotaCooldownTimer = null;
      if (!accountsBusy) { btn.disabled = false; btn.textContent = '刷新额度'; }
      return;
    }
    btn.textContent = `刷新额度（${left}s）`;
  }, 1000);
}

async function refreshQuota() {
  const btn = element('refreshQuotaBtn');
  if (accountsBusy) return;
  accountsBusy = true;
  if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
  let throttled = null;
  try {
    const result = await api.refreshQuota();
    if (result.throttled) {
      throttled = result;
      appendLog('SYSTEM', `额度刷新太频繁，已跳过（约 ${Math.ceil(result.retryAfterMs / 1000)}s 后可再试）`, 'tag-warn');
    } else {
      appendLog('SYSTEM', `额度刷新完成：${result.total - result.failed}/${result.total} 个账号成功`, 'tag-proxy');
    }
  } catch (error) { report(error); } finally {
    accountsBusy = false;
    if (throttled) setQuotaButtonCooling(throttled.retryAfterMs);
    else if (btn) { btn.disabled = false; btn.textContent = '刷新额度'; }
  }
  // busy 释放后再刷新账号列表（quotaUpdated 事件也会触发，双保险）。
  await loadAccounts();
}

async function editAccountMeta(account) {
  const alias = window.prompt(`给账号 ${account.email} 设置显示名称（留空恢复邮箱）：`, accountAlias(account) || '');
  if (alias === null) return;
  const note = window.prompt('备注（可留空；取消则保留原备注）：', account.note || '');
  const payload = { alias: alias.trim() };
  if (note !== null) payload.note = note.trim();
  try {
    await api.setAccountMeta(account.id, payload);
    await loadAccounts();
  } catch (error) { report(error); }
}

async function switchAccount(id, email, alias) {
  if (accountsBusy) return;
  const label = alias ? `${alias}（${email}）` : email;
  if (!window.confirm(`切换到账号 ${label}？\n\nAntigravity 将被关闭并使用该账号的登录凭证重新启动，对话记录保留。`)) return;
  accountsBusy = true;
  renderPhase('cleaning');
  try {
    const result = await api.switchAccount(id);
    appendLog('SYSTEM', result.already ? `账号 ${label} 已是当前登录` : `已切换到账号 ${label}，正在重新启动`, 'tag-proxy');
  } catch (error) {
    report(error);
    renderPhase('error');
  } finally {
    accountsBusy = false;
  }
  // 必须在 busy 释放后刷新：loadAccounts 的 accountsBusy 守卫会吞掉操作期间的请求，
  // 否则切号后页面一直停留在打开工具时的账号（曾致当前账号指示卡死）。
  await loadAccounts();
}

// Antigravity 2.33+ 不再把邮箱写进凭证，后端识别失败时会要求补邮箱。
async function captureCurrentAccount() {
  try {
    return await api.captureAccount();
  } catch (error) {
    if (error.code !== 'ACCOUNT_EMAIL_REQUIRED') throw error;
    const email = window.prompt(
      '新版 Antigravity 不再在登录凭证中保存邮箱，无法自动识别当前账号。\n请输入当前登录的 Google 账号邮箱：',
      error.suggestion || ''
    );
    if (!email || !email.trim()) throw error;
    return api.captureAccount(email.trim());
  }
}

async function captureAccount() {
  if (accountsBusy) return;
  accountsBusy = true;
  try {
    const result = await captureCurrentAccount();
    appendLog('SYSTEM', result.created ? `已保存账号 ${result.email} 的登录档案` : `账号 ${result.email} 的档案已更新`, 'tag-proxy');
  } catch (error) { report(error); } finally { accountsBusy = false; }
  // 同 switchAccount：busy 释放后再刷新，避免刷新被 loadAccounts 的守卫吞掉。
  await loadAccounts();
}

async function removeAccount(id, email) {
  // 两步确认：防止与"切换"并排时的误点（第二遍要求输入邮箱首段）。
  if (!window.confirm(`删除账号档案 ${email}？\n\n仅删除本地保存的凭证档案，不影响当前登录状态。删除后将无法一键切换到该账号，除非重新登录并保存。`)) return;
  const hand = window.prompt(`确认删除请输入该邮箱 @ 前的部分（如 ${email.split('@')[0]}）：`, '');
  if (hand === null) return;
  if (hand.trim().toLowerCase() !== email.split('@')[0].toLowerCase()) {
    appendLog('SYSTEM', '输入不匹配，已取消删除', 'tag-warn');
    return;
  }
  try {
    await api.removeAccount(id);
    appendLog('SYSTEM', `已删除账号档案 ${email}`, 'tag-proxy');
    await loadAccounts();
  } catch (error) { report(error); }
}

async function exportAccount(id, email) {
  const path = window.prompt(`导出账号 ${email} 为明文 JSON 文件（包含登录凭证，请妥善保管）。\n请输入导出文件完整路径：`, '');
  if (!path) return;
  try {
    const result = await api.exportAccount(id, path.trim());
    appendLog('SYSTEM', `已导出 ${email} 到 ${result.path}`, 'tag-warn');
  } catch (error) { report(error); }
}

async function importAccount() {
  const path = window.prompt('导入账号档案 JSON 文件。\n请输入文件完整路径：', '');
  if (!path) return;
  try {
    const result = await api.importAccount(path.trim());
    appendLog('SYSTEM', result.created ? `已导入账号 ${result.email}` : `已导入并更新账号 ${result.email}`, 'tag-proxy');
    await loadAccounts();
  } catch (error) { report(error); }
}

async function beginAddAccount() {
  const modal = element('accountModal');
  const desc = element('accountModalDesc');
  const errorEl = element('accountModalError');
  try {
    // 先把当前登录账号留存，再引导用户去 AG 登录新账号。
    const result = await captureCurrentAccount();
    desc.textContent = `1. 当前账号 ${result.email} 已保存。请打开 Antigravity，在设置中退出当前账号并登录另一个 Google 账号；登录完成后回到这里点击“完成添加”。`;
  } catch (error) {
    desc.textContent = '1. 请先启动 Antigravity 并完成 Google 账号登录，然后回到这里点击“完成添加”。';
  }
  errorEl.style.display = 'none';
  errorEl.textContent = '';
  modal.style.display = 'flex';
}

async function finishAddAccount() {
  const btn = element('finishAddAccountBtn');
  const errorEl = element('accountModalError');
  btn.disabled = true;
  try {
    const result = await captureCurrentAccount();
    appendLog('SYSTEM', `添加账号成功: ${result.email}`, 'tag-proxy');
    element('accountModal').style.display = 'none';
    await loadAccounts();
  } catch (error) {
    errorEl.style.display = '';
    errorEl.textContent = error.message;
  } finally { btn.disabled = false; }
}

function dismissAccountModal() {
  element('accountModal').style.display = 'none';
}

function setPredictiveTip(text, ok = false) {
  const tip = element('predictiveModalTip');
  if (!tip) return;
  if (!text) {
    tip.style.display = 'none';
    tip.textContent = '';
    tip.className = 'modal-error-tip';
    return;
  }
  tip.className = ok ? 'modal-error-tip ok' : 'modal-error-tip';
  tip.textContent = text;
  tip.style.display = 'flex';
}

function syncPredictiveKeyInputUi() {
  const keyInput = element('predictiveKeyInput');
  const clearBtn = element('clearPredictiveKeyBtn');
  if (keyInput) {
    keyInput.value = '';
    keyInput.placeholder = predictiveState.keyConfigured
      ? `已配置 (${predictiveState.keyMasked || '••••'})，留空保持不变`
      : '输入 sk-... 密钥';
  }
  if (clearBtn) clearBtn.style.display = predictiveState.keyConfigured ? '' : 'none';
}

function openPredictiveModal() {
  const modal = element('predictiveModal');
  if (!modal) return;
  element('predictiveUrlInput').value = predictiveState.baseUrl || 'https://apihub.agnes-ai.com/v1';
  element('predictiveModelInput').value = predictiveState.model || 'agnes-3.0-flash';
  if (element('predictiveEffortSelect')) {
    element('predictiveEffortSelect').value = predictiveState.reasoningEffort ?? 'low';
  }
  syncPredictiveKeyInputUi();
  setPredictiveTip('');
  modal.style.display = 'flex';
  element('predictiveModelInput').focus();
}

function dismissPredictiveModal() {
  if (predictiveBusy) return;
  const modal = element('predictiveModal');
  if (modal) modal.style.display = 'none';
}

async function testPredictiveConnection() {
  if (predictiveBusy) return;
  predictiveBusy = true;
  const testBtn = element('testPredictiveBtn');
  const saveBtn = element('savePredictiveBtn');
  if (testBtn) testBtn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  setPredictiveTip('正在请求模型接口测试…', true);
  try {
    const baseUrl = element('predictiveUrlInput').value.trim();
    const model = element('predictiveModelInput').value.trim();
    const reasoningEffort = element('predictiveEffortSelect') ? element('predictiveEffortSelect').value : predictiveState.reasoningEffort;
    const apiKey = element('predictiveKeyInput').value.trim();
    const res = await api.testPredictive({ baseUrl, model, reasoningEffort, ...(apiKey ? { apiKey } : {}) });
    setPredictiveTip(`✓ 连接成功 (${res.latencyMs}ms) · 预测示例：「${res.sample}」`, true);
  } catch (error) {
    setPredictiveTip(`✗ ${error.message || '连接测试失败'}`, false);
  } finally {
    predictiveBusy = false;
    if (testBtn) testBtn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function savePredictiveConfig() {
  if (predictiveBusy) return;
  predictiveBusy = true;
  const saveBtn = element('savePredictiveBtn');
  if (saveBtn) saveBtn.disabled = true;
  setPredictiveTip('');
  try {
    const baseUrl = element('predictiveUrlInput').value.trim();
    const model = element('predictiveModelInput').value.trim();
    const reasoningEffort = element('predictiveEffortSelect') ? element('predictiveEffortSelect').value : predictiveState.reasoningEffort;
    const apiKey = element('predictiveKeyInput').value.trim();
    const res = await api.configurePredictive({
      baseUrl,
      model,
      reasoningEffort,
      ...(apiKey ? { apiKey } : {})
    });
    if (res?.status) renderStatus(res.status);
    predictiveBusy = false;
    dismissPredictiveModal();
  } catch (error) {
    setPredictiveTip(`✗ ${error.message || '保存失败'}`, false);
  } finally {
    predictiveBusy = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function clearPredictiveKey() {
  if (predictiveBusy) return;
  predictiveBusy = true;
  try {
    const res = await api.configurePredictive({ clearKey: true });
    if (res?.status) renderStatus(res.status);
    syncPredictiveKeyInputUi();
    setPredictiveTip('已清空本机保存的 API Key', true);
  } catch (error) {
    setPredictiveTip(`✗ ${error.message || '清空失败'}`, false);
  } finally {
    predictiveBusy = false;
  }
}

function formatCompactTokens(value) {
  const n = Number(value) || 0;
  if (n <= 0) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.?0+$/, '')}K`;
  return String(Math.round(n));
}

function formatExactTokens(value) {
  return (Number(value) || 0).toLocaleString('en-US');
}

function formatPercent(ratio) {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  return `${(clamped * 100).toFixed(1)}%`;
}

function tokenBreakdownTitle(item) {
  return `总计 ${formatExactTokens(item.totalTokens)} Tokens\n新输入: ${formatExactTokens(item.inputTokens)}\n缓存读取: ${formatExactTokens(item.cacheReadTokens)}\n输出: ${formatExactTokens(item.outputTokens)}\n请求次数: ${item.calls || 0} 次`;
}

function renderTokenUsage(data = {}) {
  const s = data.summary || {};
  const daily = (Array.isArray(data.daily) ? data.daily : []).slice(0, 30);
  const models = Array.isArray(data.models) ? data.models : [];

  const headline = element('tokenUsageHeadline');
  if (headline) {
    headline.textContent = `今日 ${formatCompactTokens(s.todayTokens)} · 累计 ${formatCompactTokens(s.totalTokens)}`;
    headline.title = `本机全账号合计 ${formatExactTokens(s.totalTokens)} Tokens（${data.conversationCount || 0} 个会话，${s.totalCalls || 0} 次请求）`;
  }
  const subBadge = element('tokenUsageSubBadge');
  if (subBadge) {
    subBadge.textContent = s.totalTokens > 0 ? `近7天 ${formatCompactTokens(s.last7dTokens)}` : '暂无记录';
  }

  if (element('tokenKpiToday')) element('tokenKpiToday').textContent = formatCompactTokens(s.todayTokens);
  if (element('tokenKpiTodaySub')) element('tokenKpiTodaySub').textContent = `${s.todayCalls || 0} 次请求 · 出 ${formatCompactTokens(s.todayOutputTokens)}`;
  if (element('tokenKpi7d')) element('tokenKpi7d').textContent = formatCompactTokens(s.last7dTokens);
  if (element('tokenKpi7dSub')) element('tokenKpi7dSub').textContent = `${s.last7dCalls || 0} 次 · 30天 ${formatCompactTokens(s.last30dTokens)}`;
  if (element('tokenKpiTotal')) {
    element('tokenKpiTotal').textContent = formatCompactTokens(s.totalTokens);
    element('tokenKpiTotal').title = `${formatExactTokens(s.totalTokens)} Tokens`;
  }
  if (element('tokenKpiTotalSub')) element('tokenKpiTotalSub').textContent = `${data.conversationCount || 0} 会话 · ${s.totalCalls || 0} 请求`;

  const promptTotal = (Number(s.inputTokens) || 0) + (Number(s.cacheReadTokens) || 0);
  const cacheRate = promptTotal > 0 ? (Number(s.cacheReadTokens) || 0) / promptTotal : 0;
  if (element('tokenKpiCacheRate')) {
    element('tokenKpiCacheRate').textContent = promptTotal > 0 ? formatPercent(cacheRate) : '—';
    element('tokenKpiCacheRate').title = `缓存读取 ${formatExactTokens(s.cacheReadTokens)} / 总输入 ${formatExactTokens(promptTotal)}`;
  }
  if (element('tokenKpiSplitSub')) {
    element('tokenKpiSplitSub').textContent = `入 ${formatCompactTokens(s.inputTokens)} · 出 ${formatCompactTokens(s.outputTokens)}`;
  }

  if (element('tokenModelCountMeta')) {
    element('tokenModelCountMeta').textContent = models.length ? `${models.length} 个模型 · 点行展开强度` : '0 个模型';
  }
  const modelList = element('tokenModelList');
  if (modelList) {
    modelList.replaceChildren();
    if (!models.length) {
      const empty = document.createElement('div');
      empty.className = 'token-empty';
      empty.textContent = '暂无本机模型调用记录';
      modelList.appendChild(empty);
    } else {
      for (const item of models) {
        const modelKey = String(item.model || 'unknown');
        const mLower = modelKey.toLowerCase();
        const barTone = mLower.includes('claude') ? ' bar-claude' : mLower === 'unknown' ? ' bar-muted' : '';
        const efforts = Array.isArray(item.efforts) ? item.efforts : [];
        const isExpanded = expandedModelFamilies.has(modelKey);

        const group = document.createElement('div');
        group.className = 'token-model-group' + (isExpanded ? '' : ' is-collapsed');

        const trigger = document.createElement('div');
        trigger.className = 'token-model-trigger';
        trigger.dataset.action = 'toggle-model-efforts';
        trigger.dataset.modelKey = modelKey;
        trigger.setAttribute('role', 'button');
        trigger.setAttribute('aria-expanded', String(isExpanded));
        trigger.title = `${tokenBreakdownTitle(item)}\n（点击展开或收起各思考强度分布）`;

        const top = document.createElement('div');
        top.className = 'token-row-top';
        const headLeft = document.createElement('span');
        headLeft.className = 'token-model-head-left';
        const chevron = document.createElement('span');
        chevron.className = 'token-model-chevron';
        chevron.textContent = isExpanded ? '▾' : '▸';
        const name = document.createElement('span');
        name.className = 'token-row-name';
        name.textContent = item.label || item.model || '未知模型';
        headLeft.append(chevron, name);
        if (efforts.length > 0) {
          const countBadge = document.createElement('span');
          countBadge.className = 'token-effort-count';
          countBadge.dataset.effortCount = String(efforts.length);
          countBadge.textContent = isExpanded ? '收起 ▴' : `${efforts.length} 挡 ▾`;
          headLeft.appendChild(countBadge);
        }

        const metrics = document.createElement('span');
        metrics.className = 'token-row-metrics';
        const total = document.createElement('span');
        total.className = 'token-row-total';
        total.textContent = formatCompactTokens(item.totalTokens);
        const share = document.createElement('span');
        share.className = 'token-row-share';
        share.textContent = formatPercent(item.share);
        metrics.append(total, share);
        top.append(headLeft, metrics);

        const track = document.createElement('div');
        track.className = 'token-bar-track';
        const fill = document.createElement('div');
        fill.className = 'token-bar-fill' + barTone;
        fill.style.width = `${Math.max(item.totalTokens > 0 ? 1.5 : 0, (Number(item.share) || 0) * 100).toFixed(1)}%`;
        track.appendChild(fill);

        const sub = document.createElement('div');
        sub.className = 'token-row-sub';
        const split = document.createElement('span');
        split.textContent = `入 ${formatCompactTokens(item.inputTokens)} · 缓 ${formatCompactTokens(item.cacheReadTokens)} · 出 ${formatCompactTokens(item.outputTokens)}`;
        const calls = document.createElement('span');
        calls.textContent = `${item.calls || 0} 次`;
        sub.append(split, calls);

        trigger.append(top, track, sub);
        group.appendChild(trigger);

        const effortList = document.createElement('div');
        effortList.className = 'token-effort-list';
        for (const ef of efforts) {
          const efRow = document.createElement('div');
          efRow.className = 'token-effort-row';
          efRow.title = `${item.label || modelKey} · ${ef.label}\n${tokenBreakdownTitle(ef)}\n模型内占比: ${formatPercent(ef.shareOfModel)} · 全局占比: ${formatPercent(ef.shareOfTotal)}`;

          const efTop = document.createElement('div');
          efTop.className = 'token-effort-top';
          const efName = document.createElement('span');
          efName.className = 'token-effort-name';
          efName.textContent = ef.label || ef.effort || '默认挡位';
          const efCalls = document.createElement('span');
          efCalls.className = 'token-effort-calls';
          efCalls.textContent = `${ef.calls || 0} 次`;
          efName.appendChild(efCalls);

          const efMetrics = document.createElement('span');
          efMetrics.className = 'token-effort-metrics';
          const efTotal = document.createElement('span');
          efTotal.className = 'token-effort-total';
          efTotal.textContent = formatCompactTokens(ef.totalTokens);
          const efShare = document.createElement('span');
          efShare.className = 'token-effort-share';
          efShare.textContent = formatPercent(ef.shareOfModel);
          efMetrics.append(efTotal, efShare);
          efTop.append(efName, efMetrics);

          const efTrack = document.createElement('div');
          efTrack.className = 'token-effort-track';
          const efFill = document.createElement('div');
          efFill.className = 'token-bar-fill' + barTone;
          efFill.style.width = `${Math.max(ef.totalTokens > 0 ? 1.5 : 0, (Number(ef.shareOfModel) || 0) * 100).toFixed(1)}%`;
          efTrack.appendChild(efFill);

          efRow.append(efTop, efTrack);
          effortList.appendChild(efRow);
        }
        group.appendChild(effortList);
        modelList.appendChild(group);
      }
    }
  }

  if (element('tokenDailyCountMeta')) element('tokenDailyCountMeta').textContent = `近 30 天 · ${daily.length} 天`;
  const dailyList = element('tokenDailyList');
  if (dailyList) {
    dailyList.replaceChildren();
    if (!daily.length) {
      const empty = document.createElement('div');
      empty.className = 'token-empty';
      empty.textContent = '近 30 天暂无按天统计记录';
      dailyList.appendChild(empty);
    } else {
      const maxDay = Math.max(1, ...daily.map(d => Number(d.totalTokens) || 0));
      for (const item of daily) {
        const row = document.createElement('div');
        row.className = 'token-day-row';
        row.title = `${item.date}\n${tokenBreakdownTitle(item)}`;

        const top = document.createElement('div');
        top.className = 'token-row-top';
        const dateWrap = document.createElement('span');
        dateWrap.className = 'token-day-date';
        dateWrap.textContent = item.date;
        if (data.todayDate && item.date === data.todayDate) {
          const tag = document.createElement('span');
          tag.className = 'token-today-tag';
          tag.textContent = '今日';
          dateWrap.appendChild(tag);
        }
        const metrics = document.createElement('span');
        metrics.className = 'token-row-metrics';
        const total = document.createElement('span');
        total.className = 'token-row-total';
        total.textContent = formatCompactTokens(item.totalTokens);
        metrics.appendChild(total);
        top.append(dateWrap, metrics);

        const track = document.createElement('div');
        track.className = 'token-bar-track';
        const fill = document.createElement('div');
        fill.className = 'token-bar-fill bar-day';
        fill.style.width = `${Math.max(item.totalTokens > 0 ? 1.5 : 0, ((Number(item.totalTokens) || 0) / maxDay) * 100).toFixed(1)}%`;
        track.appendChild(fill);

        const sub = document.createElement('div');
        sub.className = 'token-row-sub';
        const split = document.createElement('span');
        split.textContent = `入 ${formatCompactTokens(item.inputTokens)} · 缓 ${formatCompactTokens(item.cacheReadTokens)} · 出 ${formatCompactTokens(item.outputTokens)}`;
        const calls = document.createElement('span');
        calls.textContent = `${item.calls || 0} 次`;
        sub.append(split, calls);

        row.append(top, track, sub);
        dailyList.appendChild(row);
      }
    }
  }
}

async function loadTokenUsage() {
  if (tokenUsageBusy) return;
  tokenUsageBusy = true;
  try {
    const data = await api.tokenUsage();
    lastTokenUsageAt = Date.now();
    renderTokenUsage(data);
  } catch (error) {
    const subBadge = element('tokenUsageSubBadge');
    if (subBadge) subBadge.textContent = '读取失败';
    report(error);
  } finally {
    tokenUsageBusy = false;
  }
}

async function refreshTokenUsage() {
  if (tokenUsageBusy) return;
  tokenUsageBusy = true;
  const btn = element('refreshTokenUsageBtn');
  if (btn) btn.disabled = true;
  try {
    const data = await api.refreshTokenUsage(false);
    lastTokenUsageAt = Date.now();
    renderTokenUsage(data);
    appendLog('SYSTEM', `本机 Token 统计已刷新（累计 ${formatCompactTokens(data.summary?.totalTokens)}）`, 'tag-proxy');
  } catch (error) {
    report(error);
  } finally {
    tokenUsageBusy = false;
    if (btn) btn.disabled = false;
  }
}

const actions = {
  'dismiss-process': dismissProcessModal,
  'dismiss-proxy': dismissProxyModal,
  'retry-proxy-launch': retryProxyLaunch,
  'clean-process': cleanProcesses,
  launch,
  hide: () => api.hide(),
  'toggle-theme': toggleTheme,
  'toggle-collapse': toggleCollapse,
  'toggle-model-efforts': toggleModelEfforts,
  'copy-logs': copyLogs,
  'clear-logs': () => {
    consoleBox.replaceChildren();
    const summaryEl = element('consoleLatestSummary');
    if (summaryEl) summaryEl.textContent = '';
  },
  'capture-account': captureAccount,
  'add-account': beginAddAccount,
  'finish-add-account': finishAddAccount,
  'dismiss-account': dismissAccountModal,
  'import-account': importAccount,
  'refresh-quota': refreshQuota,
  'refresh-token-usage': refreshTokenUsage,
  'run-auto-archive': runAutoArchiveNow,
  'open-predictive-modal': openPredictiveModal,
  'dismiss-predictive': dismissPredictiveModal,
  'test-predictive': testPredictiveConnection,
  'save-predictive': savePredictiveConfig,
  'clear-predictive-key': clearPredictiveKey
};

document.addEventListener('click', event => {
  const targetBtn = event.target.closest('[data-target]');
  if (targetBtn && !targetBtn.disabled) {
    const nextTarget = targetBtn.dataset.target;
    if (nextTarget && nextTarget !== activeTarget) {
      activeTarget = nextTarget;
      activeTargetName = nextTarget === 'ide' ? 'Antigravity IDE' : 'Antigravity';
      pathModalDismissed = false;
      showPathModal(false);
      element('targetHubBtn')?.classList.toggle('active', activeTarget === 'hub');
      element('targetIdeBtn')?.classList.toggle('active', activeTarget === 'ide');
      renderTargetsUi(currentTargets, activeTarget);
      renderPhase(phase, activeTargetName);
      api.configure({ targetApp: nextTarget }).then(res => {
        if (res?.targetName) activeTargetName = res.targetName;
        renderPhase(phase, activeTargetName);
      }).catch(report);
    }
    return;
  }
  const archiveBtn = event.target.closest('[data-archive-days]');
  if (archiveBtn && !archiveBtn.disabled) {
    const nextDays = Number(archiveBtn.dataset.archiveDays);
    if ([0, 7, 14, 30].includes(nextDays) && nextDays !== autoArchiveDays) {
      autoArchiveDays = nextDays;
      autoArchiveDirtyUntil = Date.now() + 2500;
      renderAutoArchiveUi();
      persistSettings().catch(report);
    }
    return;
  }
  const control = event.target.closest('[data-action],[data-port]');
  if (!control || control.disabled) return;
  const action = control.dataset.port !== undefined ? async () => {
    element('proxyPortInput').value = control.dataset.port;
    await persistSettings();
  } : actions[control.dataset.action];
  if (action) Promise.resolve().then(() => action(control)).catch(report);
});

function dismissPathModal() {
  pathModalDismissed = true;
  showPathModal(false);
}

for (const id of ['modalCloseBtn', 'modalCancelBtn']) {
  element(id)?.addEventListener('click', dismissPathModal);
}
element('processModal')?.addEventListener('click', event => {
  if (event.target === element('processModal')) dismissProcessModal();
});
element('proxyModal')?.addEventListener('click', event => {
  if (event.target === element('proxyModal')) dismissProxyModal();
});
element('pathModal')?.addEventListener('click', event => {
  if (event.target === element('pathModal')) dismissPathModal();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') { dismissPathModal(); dismissProcessModal(); dismissProxyModal(); dismissAccountModal(); dismissPredictiveModal(); }
});
element('accountModal')?.addEventListener('click', event => {
  if (event.target === element('accountModal')) dismissAccountModal();
});
element('predictiveModal')?.addEventListener('click', event => {
  if (event.target === element('predictiveModal')) dismissPredictiveModal();
});

element('browseExeBtn')?.addEventListener('click', browseTargetExe);
element('savePathBtn')?.addEventListener('click', saveCustomPath);
element('resetPathBtn')?.addEventListener('click', resetDefaultPath);
element('customPathInput')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveCustomPath();
  }
});

element('proxyPortInput').addEventListener('input', event => { event.target.value = event.target.value.replace(/\D/g, ''); });
for (const id of ['proxyPortInput', 'proxyToggle', 'i18nToggle', 'contextMonitorToggle', 'predictiveInputToggle', 'logCleanupToggle']) {
  element(id)?.addEventListener('change', () => {
    if (id === 'proxyToggle') updateProxyUi(element('proxyToggle').checked);
    const localEndpoint = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(predictiveState.baseUrl || '');
    if (id === 'predictiveInputToggle' && element('predictiveInputToggle').checked && !predictiveState.keyConfigured && !localEndpoint) {
      openPredictiveModal();
    }
    persistSettings().catch(report);
  });
}

async function init() {
  applyTheme(currentTheme());
  initCollapsedState();
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', e => {
    try {
      if (!localStorage.getItem('easyag-theme')) applyTheme(e.matches ? 'dark' : 'light');
    } catch {}
  });
  loadSettings(await api.status());
  for (const item of await api.logs()) appendLog(item.category, item.message, item.cls, item.at);
  void loadAccounts();
  void loadTokenUsage();
  stream = new EventSource('/api/events');
  stream.onmessage = event => {
    try {
      const message = JSON.parse(event.data);
      renderStatus(message);
      if (message.category) appendLog(message.category, message.message, message.cls, message.at);
      if (message.category === 'ACCOUNT' || message.quotaUpdated) void loadAccounts();
    } catch (error) { report(error); }
  };
  pollTimer = setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try { renderStatus(await api.status()); }
    catch { /* EventSource and the next poll reconnect without ending the backend session. */ }
    finally { refreshing = false; }
  }, 3000);
}

window.addEventListener('pagehide', () => { clearInterval(pollTimer); stream?.close(); });
init().catch(error => { renderPhase('error'); report(error); });
