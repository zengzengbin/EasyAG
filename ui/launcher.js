import { api } from './api.js';
import { openDialog, confirmDialog, openMenu, closeMenu, toast, setupDialogs } from './dialog.js';
import { icon, setIcon, hydrateIcons } from './icons.js';

const element = id => document.getElementById(id);
const consoleBox = element('consoleBox');
let phase = 'idle';
let settingsQueue = Promise.resolve();
let refreshing = false;
let stream;
let pollTimer = null;
let lastPollPaused = false;
// 原生壳隐藏窗口时页面仍报告“可见”，由外壳另行通知。
let windowHidden = false;
let launchPending = false;
let cleanupPending = false;
let switchingAccount = false;
let serverSwitching = false;
const isSwitching = () => switchingAccount || serverSwitching;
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
const archiveCleanupState = {
  open: false,
  loading: false,
  deleting: false,
  items: [],
  totalBytes: 0,
  orphanBrains: [],
  orphanTotalBytes: 0,
  selectedIds: new Set(),
  includeOrphans: false,
  error: ''
};
const predictiveState = {
  baseUrl: 'https://apihub.agnes-ai.com/v1',
  model: 'agnes-3.0-flash',
  reasoningEffort: 'low',
  keyConfigured: false,
  keyMasked: ''
};
const logKeys = new Set();
const COLLAPSE_PANELS = {
  skillUnused: { cardId: 'skillUnusedSection', btnId: 'skillUnusedCollapseBtn', label: '未调用的已安装 Skill' },
  tokenModels: { cardId: 'tokenModelsSection', btnId: 'tokenModelsCollapseBtn', label: '按模型区分' },
  tokenDaily: { cardId: 'tokenDailySection', btnId: 'tokenDailyCollapseBtn', label: '按天汇总' }
};
const collapsedState = { skillUnused: true, tokenModels: false, tokenDaily: false };
const VIEWS = ['accounts', 'skills', 'tokens', 'system', 'logs'];
let activeView = 'accounts';
const expandedModelFamilies = new Set();
let tokenUsageBusy = false;
let lastTokenUsageAt = 0;
let skillUsageBusy = false;
let lastSkillUsageAt = 0;
let skillUsageData = null;
let skillRange = '30d';
let skillSource = 'all';

function switchView(nextView) {
  if (!VIEWS.includes(nextView)) return;
  activeView = nextView;
  closeMenu();
  document.querySelectorAll('[data-nav]').forEach(btn => {
    const active = btn.dataset.nav === activeView;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-view]').forEach(pane => {
    pane.classList.toggle('is-active', pane.dataset.view === activeView);
  });
  const ws = element('workspaceMain');
  if (ws) ws.scrollTop = 0;
  if (activeView === 'skills' && Date.now() - lastSkillUsageAt > 15000) {
    void loadSkillUsage();
  }
  if (activeView === 'tokens' && Date.now() - lastTokenUsageAt > 15000) {
    void loadTokenUsage();
  }
  if (activeView === 'logs' && consoleBox) {
    consoleBox.scrollTop = consoleBox.scrollHeight;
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
    btn.title = `${isCollapsed ? '展开' : '收起'}${cfg.label}`;
    btn.setAttribute('aria-label', btn.title);
    setIcon(btn.querySelector('.collapse-chevron'), isCollapsed ? 'chevron-down' : 'chevron-up');
  }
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
  setIcon(chevron, expanded ? 'chevron-down' : 'chevron-right');
  const badge = control.querySelector('.token-effort-count');
  if (badge) {
    const count = badge.dataset.effortCount || '';
    badge.textContent = expanded ? '收起' : `${count} 挡`;
  }
}

function updateSystemSummaryUi() {
  const summaryEl = element('systemSummaryText');
  const proxyOn = element('proxyToggle') ? element('proxyToggle').checked : true;
  const portVal = element('proxyPortInput')?.value || '7890';
  const tags = [proxyOn ? `代理 :${portVal}` : '直连模式'];
  if (element('i18nToggle')?.checked) tags.push('汉化');
  if (element('contextMonitorToggle')?.checked) tags.push('圆环');
  if (element('predictiveInputToggle')?.checked) tags.push('预测');
  if (element('logCleanupToggle')?.checked) tags.push('清日志');
  if (autoArchiveDays > 0) tags.push(`归档${autoArchiveDays}天`);
  if (summaryEl) summaryEl.textContent = tags.join(' · ');
  const navBadge = element('navSystemBadge');
  if (navBadge) navBadge.textContent = proxyOn ? `:${portVal}` : '直连';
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

// 已有弹窗说明的错误传 silent，避免弹窗和提示重复。
function report(error, { silent = false } = {}) {
  const message = error.message || String(error);
  appendLog('SYSTEM', message, 'tag-alert');
  if (silent !== true) toast(message, 'error');
}

// 操作结果：写日志，同时给一条会自动消失的提示。
function notify(message, kind = 'ok') {
  appendLog('SYSTEM', message, kind === 'warn' ? 'tag-warn' : 'tag-proxy');
  toast(message, kind);
}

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
  const switchingNow = isSwitching();
  const uiPhase = switchingNow && !['preparing', 'launching', 'cleaning'].includes(next) ? 'cleaning' : next;
  document.body.dataset.uiState = uiPhase;
  const busy = switchingNow || ['preparing', 'launching', 'cleaning'].includes(uiPhase);
  const locked = busy || uiPhase === 'running';
  const button = element('launchBtn');
  button.disabled = busy;
  button.title = !switchingNow && uiPhase === 'running' ? '点击处理已有进程' : '';
  button.classList.toggle('busy', busy);
  button.classList.toggle('running', !switchingNow && uiPhase === 'running');
  button.classList.toggle('error', !switchingNow && uiPhase === 'error');
  if (element('proxyToggle')) element('proxyToggle').disabled = locked;
  document.querySelectorAll('[data-target]').forEach(control => { control.disabled = locked; });
  // 启动或切号序列期间禁用账号切换，避免与进程清理/凭据写入竞争。
  document.querySelectorAll('.account-item .account-btn').forEach(control => { control.disabled = busy; });
  const proxyEnabled = element('proxyToggle') ? element('proxyToggle').checked : true;
  document.querySelectorAll('[data-port]').forEach(control => { control.disabled = locked || !proxyEnabled; });
  element('proxyPortInput').disabled = locked || !proxyEnabled;

  const currentObj = currentTargets[activeTarget] || {};
  const isMissing = !switchingNow && !currentObj.exists && uiPhase === 'idle';

  if (isMissing) {
    setIcon(element('launchIcon'), 'alert');
    element('launchText').textContent = `请先配置 ${targetName} 路径`;
    button.style.background = 'var(--surface-subtle)';
    button.style.color = 'var(--text-dark)';
    return;
  }

  button.style.color = '';
  setIcon(element('launchIcon'), busy ? 'loader' : uiPhase === 'running' ? 'dot' : uiPhase === 'error' ? 'retry' : 'play');
  element('launchText').textContent = switchingNow && uiPhase !== 'launching'
    ? '正在切换账号并启动…'
    : ({
      preparing: proxyEnabled ? '正在准备代理环境…' : '正在准备启动环境…',
      launching: `正在启动 ${targetName}…`,
      cleaning: '正在清理并重新启动…',
      running: `${targetName} 运行中`,
      error: '启动失败，点击重试'
    }[uiPhase] || `启动 ${targetName}`);
  button.style.background = '';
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
  if (status.switching !== undefined) serverSwitching = Boolean(status.switching);
  if (status.phase && !(launchPending && status.phase === 'idle')) renderPhase(status.phase, activeTargetName);
  else if (status.switching !== undefined && status.clientRunning === undefined) renderPhase(phase, activeTargetName);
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
  const cleanupBtn = element('openArchiveCleanupBtn');
  if (cleanupBtn) {
    cleanupBtn.disabled = archiveCleanupState.deleting || !clientRunningState;
  }
  updateSystemSummaryUi();
}

function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function showArchiveCleanupTip(message = '') {
  const tip = element('archiveCleanupTip');
  if (!tip) return;
  if (!message) {
    tip.style.display = 'none';
    tip.textContent = '';
    return;
  }
  tip.style.display = 'flex';
  tip.textContent = message;
}

function archiveCleanupSelectedStats() {
  let convCount = 0;
  let childCount = 0;
  let bytes = 0;
  for (const item of archiveCleanupState.items) {
    if (!item.protected && archiveCleanupState.selectedIds.has(item.id)) {
      convCount++;
      childCount += Number(item.childCount) || 0;
      bytes += Number(item.totalBytes) || 0;
    }
  }
  const orphanCount = archiveCleanupState.includeOrphans ? archiveCleanupState.orphanBrains.length : 0;
  if (orphanCount > 0) bytes += Number(archiveCleanupState.orphanTotalBytes) || 0;
  return { convCount, childCount, orphanCount, bytes };
}

function syncArchiveCleanupControls() {
  const selectable = archiveCleanupState.items.filter(item => !item.protected);
  const selectedSelectable = selectable.filter(item => archiveCleanupState.selectedIds.has(item.id));
  const selectAll = element('archiveCleanupSelectAll');
  if (selectAll) {
    selectAll.disabled = archiveCleanupState.loading || archiveCleanupState.deleting || selectable.length === 0;
    selectAll.checked = selectable.length > 0 && selectedSelectable.length === selectable.length;
    selectAll.indeterminate = selectedSelectable.length > 0 && selectedSelectable.length < selectable.length;
  }
  const refreshBtn = element('archiveCleanupRefreshBtn');
  if (refreshBtn) refreshBtn.disabled = archiveCleanupState.loading || archiveCleanupState.deleting;
  const cancelBtn = element('archiveCleanupCancelBtn');
  if (cancelBtn) cancelBtn.disabled = archiveCleanupState.deleting;

  const summary = element('archiveCleanupSummary');
  if (summary) {
    if (archiveCleanupState.loading) {
      summary.textContent = '扫描中…';
    } else {
      const grandBytes = (Number(archiveCleanupState.totalBytes) || 0) + (Number(archiveCleanupState.orphanTotalBytes) || 0);
      summary.textContent = `${archiveCleanupState.items.length} 个归档 · 共 ${formatByteSize(grandBytes)}`;
    }
  }

  const { convCount, childCount, orphanCount, bytes } = archiveCleanupSelectedStats();
  const meta = element('archiveCleanupSelectedMeta');
  if (meta) {
    if (convCount === 0 && orphanCount === 0) {
      meta.textContent = '未选择任何项';
    } else {
      const parts = [];
      if (convCount > 0) parts.push(`${convCount} 会话${childCount > 0 ? `+${childCount}子` : ''}`);
      if (orphanCount > 0) parts.push(`${orphanCount} 孤儿`);
      meta.textContent = `已选 ${parts.join(' · ')}`;
    }
  }

  const deleteBtn = element('archiveCleanupDeleteBtn');
  if (deleteBtn) {
    const hasSelection = convCount > 0 || orphanCount > 0;
    deleteBtn.disabled = archiveCleanupState.loading || archiveCleanupState.deleting || !hasSelection;
    deleteBtn.textContent = archiveCleanupState.deleting
      ? '彻底清理中…'
      : (hasSelection ? `彻底删除所选（${formatByteSize(bytes)}）` : '彻底删除所选');
  }
}

function renderArchiveCleanupModal() {
  const list = element('archiveCleanupList');
  const orphanBox = element('archiveCleanupOrphanBox');
  if (!list || !orphanBox) return;

  showArchiveCleanupTip(archiveCleanupState.error);
  list.replaceChildren();

  if (archiveCleanupState.loading) {
    list.appendChild(node('div', 'archive-cleanup-empty', '正在扫描已归档会话与本地占用…首次需逐个核对子会话，可能要 1 分钟左右'));
    orphanBox.style.display = 'none';
    orphanBox.replaceChildren();
    syncArchiveCleanupControls();
    return;
  }

  if (!archiveCleanupState.items.length) {
    const emptyText = archiveCleanupState.orphanBrains.length > 0
      ? '当前没有已归档会话（下方检测到可清理的孤儿产物目录）'
      : '当前没有已归档会话，也未发现孤儿产物目录';
    list.appendChild(node('div', 'archive-cleanup-empty', emptyText));
  } else {
    for (const item of archiveCleanupState.items) {
      const checked = !item.protected && archiveCleanupState.selectedIds.has(item.id);
      const row = document.createElement('label');
      row.className = 'archive-cleanup-item'
        + (item.protected ? ' is-protected' : '')
        + (checked ? ' is-selected' : '');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'archive-cleanup-check';
      cb.dataset.cid = item.id;
      cb.checked = checked;
      cb.disabled = Boolean(item.protected || archiveCleanupState.deleting);
      cb.addEventListener('change', () => {
        if (cb.checked) archiveCleanupState.selectedIds.add(item.id);
        else archiveCleanupState.selectedIds.delete(item.id);
        row.classList.toggle('is-selected', cb.checked);
        syncArchiveCleanupControls();
      });

      const main = node('div', 'archive-cleanup-item-main');
      const titleEl = node('span', 'archive-cleanup-item-title', item.title || item.id);
      titleEl.title = item.title || item.id;

      const metaEl = node('div', 'archive-cleanup-item-meta');
      const age = item.updatedAt ? ageText(item.updatedAt) : '';
      if (age) metaEl.appendChild(node('span', '', age));
      if (item.childCount > 0) metaEl.appendChild(node('span', '', `含 ${item.childCount} 个子会话`));
      if (item.protected && item.protectedReason) {
        const tag = node('span', 'archive-cleanup-protect-tag', item.protectedReason);
        if (item.protectedDetail) tag.title = item.protectedDetail;
        metaEl.appendChild(tag);
      }
      main.append(titleEl, metaEl);

      const sizeEl = node('span', 'archive-cleanup-size', formatByteSize(item.totalBytes));
      sizeEl.title = `对话轨迹库 ${formatByteSize(item.dbBytes)} + brain 产物目录 ${formatByteSize(item.brainBytes)}`;

      row.append(cb, main, sizeEl);
      list.appendChild(row);
    }
  }

  orphanBox.replaceChildren();
  if (archiveCleanupState.orphanBrains.length > 0) {
    orphanBox.style.display = 'grid';
    orphanBox.className = 'archive-cleanup-orphan' + (archiveCleanupState.includeOrphans ? ' is-selected' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'archiveCleanupOrphanCheck';
    cb.checked = archiveCleanupState.includeOrphans;
    cb.disabled = archiveCleanupState.deleting;
    cb.addEventListener('change', () => {
      archiveCleanupState.includeOrphans = cb.checked;
      orphanBox.classList.toggle('is-selected', cb.checked);
      syncArchiveCleanupControls();
    });

    const main = node('div', 'archive-cleanup-item-main');
    const titleEl = node('span', 'archive-cleanup-item-title', `同时清理孤儿产物目录（${archiveCleanupState.orphanBrains.length} 个）`);
    const subEl = node('div', 'archive-cleanup-item-meta', '已无对应会话记录的残留 brain 目录，可安全释放');
    main.append(titleEl, subEl);

    const sizeEl = node('span', 'archive-cleanup-size', formatByteSize(archiveCleanupState.orphanTotalBytes));
    const preview = archiveCleanupState.orphanBrains.slice(0, 5)
      .map(o => `${o.id.slice(0, 8)} (${formatByteSize(o.sizeBytes)})`).join('\n');
    orphanBox.title = preview;

    orphanBox.append(cb, main, sizeEl);
  } else {
    orphanBox.style.display = 'none';
  }

  syncArchiveCleanupControls();
}

async function refreshArchiveCleanupList() {
  if (archiveCleanupState.loading || archiveCleanupState.deleting) return;
  archiveCleanupState.loading = true;
  archiveCleanupState.error = '';
  renderArchiveCleanupModal();
  try {
    const res = await api.listArchivedCleanup();
    archiveCleanupState.items = Array.isArray(res?.items) ? res.items : [];
    archiveCleanupState.totalBytes = Number(res?.totalBytes) || 0;
    archiveCleanupState.orphanBrains = Array.isArray(res?.orphanBrains) ? res.orphanBrains : [];
    archiveCleanupState.orphanTotalBytes = Number(res?.orphanTotalBytes) || 0;
    const validIds = new Set(archiveCleanupState.items.filter(i => !i.protected).map(i => i.id));
    for (const id of [...archiveCleanupState.selectedIds]) {
      if (!validIds.has(id)) archiveCleanupState.selectedIds.delete(id);
    }
    if (!archiveCleanupState.orphanBrains.length) archiveCleanupState.includeOrphans = false;
  } catch (error) {
    archiveCleanupState.error = error.message || '扫描已归档会话失败';
  } finally {
    archiveCleanupState.loading = false;
    renderArchiveCleanupModal();
  }
}

function openArchiveCleanupModal() {
  if (!clientRunningState) {
    toast('请先启动 Antigravity 并等待连接就绪', 'error');
    return;
  }
  archiveCleanupState.open = true;
  archiveCleanupState.selectedIds.clear();
  archiveCleanupState.includeOrphans = false;
  archiveCleanupState.error = '';
  const modal = element('archiveCleanupModal');
  if (modal) modal.style.display = 'flex';
  void refreshArchiveCleanupList();
}

function dismissArchiveCleanupModal() {
  if (archiveCleanupState.deleting) return;
  archiveCleanupState.open = false;
  const modal = element('archiveCleanupModal');
  if (modal) modal.style.display = 'none';
}

async function confirmArchiveCleanupDelete() {
  if (archiveCleanupState.loading || archiveCleanupState.deleting) return;
  const { convCount, childCount, orphanCount, bytes } = archiveCleanupSelectedStats();
  if (convCount === 0 && orphanCount === 0) return;

  const parts = [];
  if (convCount > 0) parts.push(`${convCount} 个已归档会话${childCount > 0 ? `（含 ${childCount} 个子会话）` : ''}`);
  if (orphanCount > 0) parts.push(`${orphanCount} 个孤儿产物目录`);
  const confirmed = await confirmDialog({
    title: '确认彻底删除？',
    message: `将永久删除 ${parts.join('和 ')}，预计释放约 ${formatByteSize(bytes)} 本地磁盘空间。删除后无法恢复（历史 Token 统计仍会保留）。`,
    confirmText: '确认彻底删除',
    danger: true
  });
  if (!confirmed) return;

  const conversationIds = archiveCleanupState.items
    .filter(item => !item.protected && archiveCleanupState.selectedIds.has(item.id))
    .map(item => item.id);
  const orphanBrainIds = archiveCleanupState.includeOrphans
    ? archiveCleanupState.orphanBrains.map(item => item.id)
    : [];

  archiveCleanupState.deleting = true;
  archiveCleanupState.error = '';
  renderAutoArchiveUi();
  renderArchiveCleanupModal();
  try {
    const res = await api.deleteArchivedCleanup({ conversationIds, orphanBrainIds });
    archiveCleanupState.selectedIds.clear();
    archiveCleanupState.includeOrphans = false;
    const freedText = formatByteSize(res?.freedBytes || 0);
    const doneParts = [];
    if (res?.deletedConversations > 0) {
      doneParts.push(`${res.deletedConversations} 个会话${res.deletedChildren > 0 ? `（含 ${res.deletedChildren} 个子会话）` : ''}`);
    } else if (res?.deletedChildren > 0) {
      doneParts.push(`${res.deletedChildren} 个子会话（父会话已保留）`);
    }
    if (res?.deletedOrphans > 0) doneParts.push(`${res.deletedOrphans} 个孤儿目录`);
    const summary = `已彻底清理 ${doneParts.join('、') || '所选项'}，释放 ${freedText}`;
    if (res?.partial || (Array.isArray(res?.warnings) && res.warnings.length > 0)) {
      const extra = res?.failed?.length ? `（另有 ${res.failed.length} 项未删除）` : '（部分文件存在占用提示，详见日志）';
      toast(`${summary}${extra}`, 'warn');
    } else {
      toast(summary, 'ok');
    }
    archiveCleanupState.deleting = false;
    renderAutoArchiveUi();
    await refreshArchiveCleanupList();
  } catch (error) {
    archiveCleanupState.error = error.message || '清理失败';
    report(error);
    archiveCleanupState.deleting = false;
    renderAutoArchiveUi();
    renderArchiveCleanupModal();
  }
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
  if (isSwitching()) return;
  if (phase === 'running') { showProcessModal(); return; }
  if (['preparing', 'launching', 'cleaning'].includes(phase) || cleanupPending) return;
  const currentObj = currentTargets[activeTarget] || {};
  if (!currentObj.exists) {
    pathModalDismissed = false;
    showPathModal(true);
    report(new Error(`未找到 ${activeTargetName}，请先指定 .exe 路径完成配置`), { silent: true });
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
    report(error, { silent: ['PROCESS_CONFLICT', 'PROXY_UNREACHABLE', 'TARGET_NOT_FOUND'].includes(error.code) });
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
  if (cleanupPending || isSwitching()) return;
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
  const textLabel = element('themeToggleLabel');
  setIcon(label, theme === 'dark' ? 'moon' : 'sun');
  if (textLabel) textLabel.textContent = theme === 'dark' ? '深色外观' : '浅色外观';
  if (btn) btn.title = theme === 'dark' ? '当前外观: 深色 (点击切换浅色)' : '当前外观: 浅色 (点击切换深色)';
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
}

async function copyLogs() {
  try {
    await navigator.clipboard.writeText(consoleBox.innerText);
    notify('日志已复制');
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
    report(err, { silent: true });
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

// 一律用中文短词写剩余时间，重置点已过说明快照过期，需要手动刷新。
function resetText(resetAt) {
  const time = Date.parse(resetAt);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.ceil((time - Date.now()) / 60000);
  if (minutes <= 0) return '已重置，待刷新';
  if (minutes < 60) return `${minutes} 分钟后重置`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分后重置`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后重置`;
}

function quotaFraction(win) {
  const value = win?.remainingFraction;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
}

function quotaLevel(fraction) {
  if (fraction === null) return 'quota-none';
  return fraction <= 0.2 ? 'quota-low' : fraction <= 0.5 ? 'quota-mid' : 'quota-ok';
}

function quotaPercent(fraction) {
  return fraction === null ? '—' : `${Math.round(fraction * 100)}%`;
}

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

const QUOTA_WINDOWS = [['fiveHour', '5 小时'], ['weekly', '每周']];

function quotaWindowTitle(entry) {
  return QUOTA_WINDOWS.map(([key, label]) => {
    const win = entry[key];
    const reset = win?.resetAt ? `（${new Date(win.resetAt).toLocaleString()} 重置）` : '';
    return `${entry.familyLabel} ${label}剩余 ${quotaPercent(quotaFraction(win))}${reset}`;
  }).join('\n');
}

// 没有可画的额度时给一句话；返回 null 表示有额度数据。
function quotaNotice(quota) {
  if (!quota) return { text: '还没查过额度', title: '点下方“刷新额度”查询' };
  if (quota.error) return { text: '额度获取失败', title: `${quota.error}（${ageText(quota.sampledAt)}尝试）`, error: true };
  if (!quota.view?.length) return { text: '额度未知', title: `${ageText(quota.sampledAt)}查询过，但接口没有返回可用额度` };
  return null;
}

function buildQuotaNotice(notice) {
  const item = node('span', 'account-quota ' + (notice.error ? 'quota-error' : 'quota-none'), notice.text);
  item.title = notice.title;
  return item;
}

// 当前账号：每个模型家族一组，5 小时与每周各一条进度条 + 剩余百分比 + 重置倒计时。
function buildQuotaBars(quota) {
  const box = node('div', 'quota-bars');
  for (const entry of quota.view) {
    const group = node('div', 'quota-group');
    group.title = quotaWindowTitle(entry);
    group.appendChild(node('span', 'quota-family', entry.familyLabel));
    const rows = node('div', 'quota-rows');
    for (const [key, label] of QUOTA_WINDOWS) {
      const fraction = quotaFraction(entry[key]);
      const row = node('div', 'quota-row ' + quotaLevel(fraction));
      const track = node('span', 'quota-track');
      const fill = node('span', 'quota-fill');
      fill.style.width = `${(fraction || 0) * 100}%`;
      track.appendChild(fill);
      track.setAttribute('role', 'meter');
      track.setAttribute('aria-label', `${entry.familyLabel} ${label}剩余额度`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      if (fraction !== null) track.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
      const reset = node('span', 'quota-reset', resetText(entry[key]?.resetAt));
      if (entry[key]?.resetAt) reset.dataset.resetAt = entry[key].resetAt;
      row.append(node('span', 'quota-window', label), track, node('span', 'quota-value', quotaPercent(fraction)), reset);
      rows.appendChild(row);
    }
    group.appendChild(rows);
    box.appendChild(group);
  }
  return box;
}

// 其他账号：一个家族一段文字，5h 与周各自按剩余量着色，不再只露周额度。
function buildQuotaChips(quota) {
  return quota.view.map(entry => {
    const chip = node('span', 'account-quota');
    chip.title = `${quotaWindowTitle(entry)}\n${ageText(quota.sampledAt)}查询`;
    chip.appendChild(node('span', 'chip-family', entry.familyLabel));
    for (const [key, label] of [['fiveHour', '5h'], ['weekly', '周']]) {
      const fraction = quotaFraction(entry[key]);
      const part = node('span', 'chip-part');
      part.append(node('span', 'chip-window', label), node('b', quotaLevel(fraction), quotaPercent(fraction)));
      chip.appendChild(part);
    }
    return chip;
  });
}

// 倒计时与“多久前”随轮询每分钟刷新一次，不为此单开定时器。
let lastTimeTextAt = 0;
function refreshTimeTexts() {
  if (Date.now() - lastTimeTextAt < 60000) return;
  lastTimeTextAt = Date.now();
  for (const item of document.querySelectorAll('[data-reset-at]')) item.textContent = resetText(item.dataset.resetAt);
  for (const item of document.querySelectorAll('[data-ago]')) item.textContent = `${item.dataset.agoPrefix}${ageText(item.dataset.ago)}${item.dataset.agoSuffix}`;
}

function agoNode(className, prefix, iso, suffix = '') {
  const item = node('span', className, `${prefix}${ageText(iso)}${suffix}`);
  item.dataset.ago = iso;
  item.dataset.agoPrefix = prefix;
  item.dataset.agoSuffix = suffix;
  return item;
}

function buildAccountRow(account) {
  const label = accountLabel(account);
  const row = node('div', 'account-item' + (account.active ? ' active' : ''));
  row.title = `捕获于 ${account.capturedAt || '未知'} · 更新于 ${account.updatedAt || '未知'}${account.note ? `\n备注：${account.note}` : ''}`;

  const main = node('div', 'account-main');
  const line = node('div', 'account-line');
  line.appendChild(node('span', 'account-name', label));
  if (account.active) line.appendChild(node('span', 'account-current-tag', '当前'));
  const email = accountAlias(account) ? node('span', 'account-email', account.email) : null;
  if (email) email.title = account.email;
  main.appendChild(line);
  // 当前账号分两行写身份；其他账号邮箱跟在名字后面，放不下才换行。
  if (account.active) {
    const sub = node('div', 'account-sub');
    if (email) sub.appendChild(email);
    if (account.lastUsedAt) sub.appendChild(agoNode('account-used', '最近使用 ', account.lastUsedAt));
    if (sub.childElementCount) main.appendChild(sub);
  } else if (email) line.appendChild(email);

  const group = node('div', 'account-item-actions');
  if (!account.active) {
    const switchBtn = node('button', 'account-btn account-switch', '切换');
    switchBtn.type = 'button';
    switchBtn.title = `切换到 ${label}`;
    switchBtn.setAttribute('aria-label', switchBtn.title);
    switchBtn.disabled = isSwitching() || ['preparing', 'launching', 'cleaning'].includes(phase);
    switchBtn.addEventListener('click', () => switchAccount(account.id, account.email, accountAlias(account)));
    group.appendChild(switchBtn);
  }
  const moreBtn = node('button', 'account-btn account-more');
  moreBtn.appendChild(icon('more'));
  moreBtn.type = 'button';
  moreBtn.title = '更多操作';
  moreBtn.setAttribute('aria-label', `${label} 的更多操作`);
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.addEventListener('click', () => openMenu(moreBtn, [
    { label: '改名称和备注', onSelect: () => editAccountMeta(account) },
    { label: '导出账号…', onSelect: () => exportAccount(account.id, account.email) },
    { label: '删除账号档案…', danger: true, onSelect: () => removeAccount(account.id, account.email) }
  ]));
  group.appendChild(moreBtn);

  row.append(node('span', 'account-avatar-mini', (label || '?')[0].toUpperCase()), main, group);

  const quota = node('div', 'account-quota-area');
  const notice = quotaNotice(account.quota);
  if (notice) quota.appendChild(buildQuotaNotice(notice));
  else if (account.active) quota.append(buildQuotaBars(account.quota), agoNode('quota-sampled', '额度查询于 ', account.quota.sampledAt));
  else quota.append(...buildQuotaChips(account.quota));
  if (!account.active && account.lastUsedAt) quota.appendChild(agoNode('account-used', '', account.lastUsedAt, ' 用过'));
  row.appendChild(quota);
  return row;
}

function renderAccounts(state) {
  const badge = element('accountsStateBadge');
  const emailEl = element('currentAccountEmail');
  const avatar = element('currentAccountAvatar');
  const list = element('accountList');
  if (!list) return;
  closeMenu();
  const active = state.accounts.find(account => account.active) || null;
  // 展开时当前账号卡片已写明名字，标题只在收起或没有对应档案时显示。
  element('accountsCard').classList.toggle('has-active', Boolean(active));
  if (state.current) {
    emailEl.textContent = active ? accountLabel(active) : (state.current.email || '未知账号');
    emailEl.title = state.current.email || '';
    avatar.textContent = (accountLabel(active) || state.current.email || '?')[0].toUpperCase();
    badge.textContent = state.accounts.length ? `已登录 · ${state.accounts.length} 个账号` : '已登录';
    badge.style.color = 'var(--green)';
  } else {
    emailEl.textContent = '未检测到登录（请先启动并登录 Antigravity）';
    emailEl.title = '';
    setIcon(avatar, 'user');
    badge.textContent = '未登录';
    badge.style.color = 'var(--text-dark)';
  }
  const navAccountsBadge = element('navAccountsBadge');
  if (navAccountsBadge) navAccountsBadge.textContent = state.accounts.length ? String(state.accounts.length) : '0';
  // 当前账号始终排在最前，其余保持后端顺序。
  list.replaceChildren(...[...state.accounts].sort((a, b) => Number(b.active) - Number(a.active)).map(buildAccountRow));
  if (state.errors?.length) {
    for (const item of state.errors) appendLog('SYSTEM', `账号档案 ${item.file} 无法读取: ${item.error}`, 'tag-alert');
  }
  setQuotaButtonCooling(state.quotaRetryAfterMs || 0);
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
      notify(`额度刷新太频繁，约 ${Math.ceil(result.retryAfterMs / 1000)} 秒后可再试`, 'warn');
    } else {
      notify(`额度刷新完成：${result.total - result.failed}/${result.total} 个账号成功`, result.failed ? 'warn' : 'ok');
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
  const values = await openDialog({
    title: '改名称和备注',
    message: account.email,
    fields: [
      { name: 'alias', label: '显示名称（留空则显示邮箱）', value: accountAlias(account) || '', maxLength: 32 },
      { name: 'note', label: '备注（可留空）', value: account.note || '', maxLength: 200, multiline: true }
    ],
    confirmText: '保存'
  });
  if (!values) return;
  try {
    await api.setAccountMeta(account.id, { alias: values.alias.trim(), note: values.note.trim() });
    await loadAccounts();
    toast('已保存');
  } catch (error) { report(error); }
}

async function switchAccount(id, email, alias) {
  if (accountsBusy || isSwitching()) return;
  const label = alias ? `${alias}（${email}）` : email;
  const confirmed = await confirmDialog({
    title: '切换账号',
    message: clientRunningState
      ? `切换到 ${label}？${activeTargetName} 会先关闭，再用这个账号重新启动，对话记录会保留。`
      : `切换到 ${label}？将写入该账号凭证并直接启动 ${activeTargetName}，对话记录会保留。`,
    confirmText: '切换'
  });
  // 等待确认期间可能已有别的账号操作或启动流程开始。
  if (!confirmed || accountsBusy || isSwitching() || ['preparing', 'launching', 'cleaning'].includes(phase)) return;
  accountsBusy = true;
  switchingAccount = true;
  renderPhase(phase);
  try {
    const result = await api.switchAccount(id);
    if (result.relaunched) {
      clientRunningState = true;
      phase = 'running';
    }
    notify(result.already
      ? `账号 ${label} 已是当前登录`
      : (result.relaunched ? `已切换到账号 ${label}，正在启动 ${activeTargetName}` : `已切换到账号 ${label}`));
  } catch (error) {
    report(error, { silent: ['PROXY_UNREACHABLE', 'TARGET_NOT_FOUND'].includes(error.code) });
    if (error.code === 'PROXY_UNREACHABLE') showProxyModal(error.message);
    else if (error.code === 'TARGET_NOT_FOUND') {
      pathModalDismissed = false;
      showPathModal(true, `无法启动 ${activeTargetName}`, error.message);
    }
    phase = 'error';
  } finally {
    accountsBusy = false;
    switchingAccount = false;
    serverSwitching = false;
    renderPhase(phase);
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
    const values = await openDialog({
      title: '填写当前账号邮箱',
      message: '新版 Antigravity 不再在登录凭证里保存邮箱，无法自动识别当前账号。请填写现在登录的 Google 邮箱。',
      fields: [{ name: 'email', label: 'Google 账号邮箱', value: error.suggestion || '', placeholder: 'name@gmail.com' }],
      confirmText: '保存',
      validate: input => /^\S+@\S+$/.test(input.email.trim())
    });
    if (!values) throw error;
    return api.captureAccount(values.email.trim());
  }
}

async function captureAccount() {
  if (accountsBusy) return;
  accountsBusy = true;
  try {
    const result = await captureCurrentAccount();
    notify(result.created ? `已保存账号 ${result.email} 的登录档案` : `账号 ${result.email} 的档案已更新`);
  } catch (error) { report(error); } finally { accountsBusy = false; }
  // 同 switchAccount：busy 释放后再刷新，避免刷新被 loadAccounts 的守卫吞掉。
  await loadAccounts();
}

async function removeAccount(id, email) {
  // 必须手输邮箱前半段才能点删除，防止误删。
  const prefix = email.split('@')[0];
  const values = await openDialog({
    title: '删除账号档案',
    message: `将删除 ${email} 在本机保存的登录档案，不影响当前登录。删除后要重新登录并保存，才能再一键切换到它。`,
    fields: [{ name: 'prefix', label: `请输入 ${prefix} 确认删除`, placeholder: prefix }],
    confirmText: '删除',
    danger: true,
    validate: input => input.prefix.trim().toLowerCase() === prefix.toLowerCase()
  });
  if (!values) return;
  try {
    await api.removeAccount(id);
    await loadAccounts();
    notify(`已删除账号档案 ${email}`);
  } catch (error) { report(error); }
}

// 系统文件窗口同一时间只开一个。
let pickingFile = false;
async function exportAccount(id, email) {
  const confirmed = await confirmDialog({
    title: '导出账号',
    message: `导出的文件里有 ${email} 的明文登录凭证，拿到文件的人可以登录这个账号。请只存放在安全的位置。`,
    confirmText: '选择保存位置'
  });
  if (!confirmed) return;
  if (pickingFile) return;
  pickingFile = true;
  try {
    const { path } = await api.browseAccountFile({ mode: 'save', email });
    if (!path) return;
    const result = await api.exportAccount(id, path);
    notify(`已导出 ${email} 到 ${result.path}`, 'warn');
  } catch (error) { report(error); } finally { pickingFile = false; }
}

async function importAccount() {
  if (pickingFile) return;
  pickingFile = true;
  try {
    const { path } = await api.browseAccountFile({ mode: 'open' });
    if (!path) return;
    const result = await api.importAccount(path);
    await loadAccounts();
    notify(result.created ? `已导入账号 ${result.email}` : `已导入并更新账号 ${result.email}`);
  } catch (error) { report(error); } finally { pickingFile = false; }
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
    notify(`添加账号成功: ${result.email}`);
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
    setPredictiveTip(`连接成功 (${res.latencyMs}ms) · 预测示例：「${res.sample}」`, true);
  } catch (error) {
    setPredictiveTip(`${error.message || '连接测试失败'}`, false);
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
    setPredictiveTip(`${error.message || '保存失败'}`, false);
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
    setPredictiveTip(`${error.message || '清空失败'}`, false);
  } finally {
    predictiveBusy = false;
  }
}

function formatCompactTokens(value) {
  const n = Number(value) || 0;
  if (n <= 0) return '0';
  // Switch units at the rounding boundary so 999.96M shows as 1B (not "1000M"), likewise K→M.
  if (n >= 999.95e6) return `${(n / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 999.5e3) return `${(n / 1e6).toFixed(n >= 1e8 ? 1 : 2).replace(/\.?0+$/, '')}M`;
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
  const navTokensBadge = element('navTokensBadge');
  if (navTokensBadge) {
    navTokensBadge.textContent = s.todayTokens > 0 ? formatCompactTokens(s.todayTokens) : (s.totalTokens > 0 ? formatCompactTokens(s.totalTokens) : '0');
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
        setIcon(chevron, isExpanded ? 'chevron-down' : 'chevron-right');
        const name = document.createElement('span');
        name.className = 'token-row-name';
        name.textContent = item.label || item.model || '未知模型';
        headLeft.append(chevron, name);
        if (efforts.length > 0) {
          const countBadge = document.createElement('span');
          countBadge.className = 'token-effort-count';
          countBadge.dataset.effortCount = String(efforts.length);
          countBadge.textContent = isExpanded ? '收起' : `${efforts.length} 挡`;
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
    notify(`本机 Token 统计已刷新（累计 ${formatCompactTokens(data.summary?.totalTokens)}）`);
  } catch (error) {
    report(error);
  } finally {
    tokenUsageBusy = false;
    if (btn) btn.disabled = false;
  }
}

const SKILL_RANGE_LABELS = { '7d': '近 7 天', '30d': '近 30 天', all: '全部累计' };
const SKILL_SOURCE_LABELS = { all: '全部触发', explicit: '仅显式 /skill', implicit: '仅自动触发' };

function syncSkillFilterButtons() {
  document.querySelectorAll('[data-skill-range]').forEach(btn => {
    const active = btn.dataset.skillRange === skillRange;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-skill-source]').forEach(btn => {
    const active = btn.dataset.skillSource === skillSource;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function renderSkillUsage(data = skillUsageData) {
  if (!data) return;
  skillUsageData = data;
  syncSkillFilterButtons();

  const windows = data.windows || {};
  const win = windows[skillRange] || windows['30d'] || windows.all || { summary: {}, skills: [], unused: [] };
  const all30 = windows['30d']?.summary || {};
  const installedList = Array.isArray(data.installedSkills) ? data.installedSkills : [];
  const installedCount = Number(data.installedCount) || installedList.length;

  const navBadge = element('navSkillsBadge');
  if (navBadge) {
    navBadge.textContent = String(all30.totalCalls ?? win.summary?.totalCalls ?? 0);
  }

  const rawSkills = Array.isArray(win.skills) ? win.skills : [];
  const filtered = rawSkills
    .map(item => {
      const explicitCalls = Number(item.explicitCalls) || 0;
      const implicitCalls = Number(item.implicitCalls) || 0;
      const count = skillSource === 'explicit'
        ? explicitCalls
        : skillSource === 'implicit'
          ? implicitCalls
          : (Number(item.totalCalls) || (explicitCalls + implicitCalls));
      const sessions = skillSource === 'explicit'
        ? (Number(item.explicitSessions) || 0)
        : skillSource === 'implicit'
          ? (Number(item.implicitSessions) || 0)
          : (Number(item.sessions) || 0);
      return { ...item, displayCalls: count, displaySessions: sessions };
    })
    .filter(item => item.displayCalls > 0)
    .sort((a, b) =>
      (b.displayCalls - a.displayCalls)
      || (b.displaySessions - a.displaySessions)
      || ((b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''))
      || a.name.localeCompare(b.name)
    );

  const totalDisplayCalls = filtered.reduce((acc, item) => acc + item.displayCalls, 0);
  const totalExplicit = filtered.reduce((acc, item) => acc + (Number(item.explicitCalls) || 0), 0);
  const totalImplicit = filtered.reduce((acc, item) => acc + (Number(item.implicitCalls) || 0), 0);
  const activeInstalledSet = new Set(filtered.filter(item => item.installed).map(item => item.name));
  const activeInstalledCount = activeInstalledSet.size;
  const top = filtered[0] || null;

  const headline = element('skillUsageHeadline');
  if (headline) {
    const rangeLabel = SKILL_RANGE_LABELS[skillRange] || skillRange;
    headline.textContent = top
      ? `${rangeLabel} ${totalDisplayCalls} 次 · Top: ${top.name}`
      : `${rangeLabel}暂无全局自定义 Skill 调用记录`;
  }
  const subBadge = element('skillUsageSubBadge');
  if (subBadge) {
    subBadge.textContent = `已安装 ${installedCount} 个全局 Skill`;
  }

  if (element('skillKpiTotal')) element('skillKpiTotal').textContent = `${totalDisplayCalls} 次`;
  if (element('skillKpiSplit')) {
    element('skillKpiSplit').textContent = skillSource === 'all'
      ? `显式 ${totalExplicit} · 自动 ${totalImplicit}`
      : `${SKILL_SOURCE_LABELS[skillSource]} · ${SKILL_RANGE_LABELS[skillRange]}`;
  }
  if (element('skillKpiCoverage')) {
    element('skillKpiCoverage').textContent = installedCount > 0 ? `${activeInstalledCount} / ${installedCount}` : '0';
  }
  const convCount = skillSource === 'explicit'
    ? (win.summary?.explicitConversationCount || 0)
    : skillSource === 'implicit'
      ? (win.summary?.implicitConversationCount || 0)
      : (win.summary?.conversationCount || 0);
  if (element('skillKpiSessions')) element('skillKpiSessions').textContent = `${convCount} 个会话触发`;

  if (element('skillKpiTop')) {
    element('skillKpiTop').textContent = top ? top.name : '—';
    element('skillKpiTop').title = top ? `${top.name}（${top.displayCalls} 次）` : '';
  }
  if (element('skillKpiTopSub')) {
    element('skillKpiTopSub').textContent = top
      ? `${top.displayCalls} 次 · ${top.displaySessions} 会话 · 占 ${formatPercent(totalDisplayCalls > 0 ? top.displayCalls / totalDisplayCalls : 0)}`
      : '暂无调用记录';
  }

  if (element('skillRankingMeta')) {
    element('skillRankingMeta').textContent = `${SKILL_RANGE_LABELS[skillRange]} · ${SKILL_SOURCE_LABELS[skillSource]} · ${filtered.length} 个 Skill`;
  }

  const rankList = element('skillRankList');
  if (rankList) {
    rankList.replaceChildren();
    if (!filtered.length) {
      const empty = node('div', 'token-empty', `当前筛选（${SKILL_RANGE_LABELS[skillRange]} · ${SKILL_SOURCE_LABELS[skillSource]}）暂无 Skill 调用记录`);
      rankList.appendChild(empty);
    } else {
      const maxCalls = Math.max(1, filtered[0].displayCalls);
      filtered.forEach((item, index) => {
        const row = node('div', 'skill-rank-row' + (index === 0 ? ' is-top1' : ''));
        const share = totalDisplayCalls > 0 ? item.displayCalls / totalDisplayCalls : 0;
        row.title = `${item.name}\n调用 ${item.displayCalls} 次（显式 ${item.explicitCalls} · 自动 ${item.implicitCalls}）\n涉及 ${item.displaySessions} 个会话${item.lastUsedAt ? `\n最近使用：${new Date(item.lastUsedAt).toLocaleString()}` : ''}${item.description ? `\n说明：${item.description}` : ''}`;

        const num = node('span', 'skill-rank-num', String(index + 1));

        const main = node('div', 'skill-rank-main');
        const head = node('div', 'skill-rank-head');
        head.appendChild(node('span', 'skill-name', item.name));
        if (!item.installed) head.appendChild(node('span', 'skill-removed-tag', '已移除'));
        if (item.description) head.appendChild(node('span', 'skill-desc', item.description));

        const track = node('div', 'skill-bar-track');
        if (skillSource === 'all') {
          const expPct = (item.explicitCalls / maxCalls) * 100;
          const impPct = (item.implicitCalls / maxCalls) * 100;
          if (item.explicitCalls > 0) {
            const barE = node('div', 'skill-bar-explicit');
            barE.style.width = `${Math.max(2, expPct).toFixed(1)}%`;
            track.appendChild(barE);
          }
          if (item.implicitCalls > 0) {
            const barI = node('div', 'skill-bar-implicit');
            barI.style.width = `${Math.max(2, impPct).toFixed(1)}%`;
            track.appendChild(barI);
          }
        } else {
          const bar = node('div', skillSource === 'explicit' ? 'skill-bar-explicit' : 'skill-bar-implicit');
          bar.style.width = `${Math.max(2, (item.displayCalls / maxCalls) * 100).toFixed(1)}%`;
          track.appendChild(bar);
        }

        const sub = node('div', 'skill-rank-sub');
        if (skillSource === 'all') {
          if (item.explicitCalls > 0) sub.appendChild(node('span', 'skill-pill skill-pill-explicit', `显式 ${item.explicitCalls}`));
          if (item.implicitCalls > 0) sub.appendChild(node('span', 'skill-pill skill-pill-implicit', `自动 ${item.implicitCalls}`));
        } else {
          sub.appendChild(node('span', skillSource === 'explicit' ? 'skill-pill skill-pill-explicit' : 'skill-pill skill-pill-implicit', `${skillSource === 'explicit' ? '显式' : '自动'} ${item.displayCalls}`));
        }
        sub.appendChild(node('span', '', `${item.displaySessions} 会话`));
        if (item.lastUsedAt) sub.appendChild(agoNode('skill-last-used', '最近 ', item.lastUsedAt));

        main.append(head, track, sub);

        const metrics = node('div', 'skill-rank-metrics');
        metrics.append(
          node('span', 'skill-count-total', `${item.displayCalls} 次`),
          node('span', 'skill-share-pct', formatPercent(share))
        );

        row.append(num, main, metrics);
        rankList.appendChild(row);
      });
    }
  }

  // Build unused list for current window + source filter
  const allTimeLastMap = new Map();
  for (const item of windows.all?.skills || []) {
    if (item.lastUsedAt) allTimeLastMap.set(item.name, item.lastUsedAt);
  }
  for (const item of win.unused || []) {
    if (item.lastUsedAt && !allTimeLastMap.has(item.name)) allTimeLastMap.set(item.name, item.lastUsedAt);
  }
  const unusedItems = installedList
    .filter(item => !activeInstalledSet.has(item.name))
    .map(item => ({
      name: item.name,
      description: item.description || '',
      lastUsedAt: allTimeLastMap.get(item.name) || null
    }));

  if (element('skillUnusedTitle')) {
    element('skillUnusedTitle').textContent = `未调用的已安装 Skill（${unusedItems.length} 个）`;
  }
  if (element('skillUnusedMeta')) {
    element('skillUnusedMeta').textContent = unusedItems.length
      ? `${SKILL_RANGE_LABELS[skillRange]} · ${SKILL_SOURCE_LABELS[skillSource]}内 0 次触发`
      : '当前筛选下全部已安装 Skill 均被调用过';
  }
  const unusedList = element('skillUnusedList');
  if (unusedList) {
    unusedList.replaceChildren();
    if (!unusedItems.length) {
      unusedList.appendChild(node('div', 'token-empty', '已安装的全局自定义 Skill 均已命中'));
    } else {
      for (const item of unusedItems) {
        const chip = node('div', 'skill-unused-chip');
        chip.title = `${item.name}${item.description ? `\n${item.description}` : ''}`;
        chip.appendChild(node('span', 'skill-unused-name', item.name));
        const metaText = item.lastUsedAt ? `历史曾用 · ${ageText(item.lastUsedAt)}` : '从未触发';
        chip.appendChild(node('span', 'skill-unused-meta', metaText));
        unusedList.appendChild(chip);
      }
    }
  }
}

async function loadSkillUsage() {
  if (skillUsageBusy) return;
  skillUsageBusy = true;
  try {
    const data = await api.skillUsage();
    lastSkillUsageAt = Date.now();
    renderSkillUsage(data);
  } catch (error) {
    const subBadge = element('skillUsageSubBadge');
    if (subBadge) subBadge.textContent = '读取失败';
    report(error);
  } finally {
    skillUsageBusy = false;
  }
}

async function refreshSkillUsage() {
  if (skillUsageBusy) return;
  skillUsageBusy = true;
  const btn = element('refreshSkillUsageBtn');
  if (btn) btn.disabled = true;
  try {
    const data = await api.refreshSkillUsage(true);
    lastSkillUsageAt = Date.now();
    renderSkillUsage(data);
    const total30 = data.windows?.['30d']?.summary?.totalCalls || 0;
    notify(`Skill 调用统计已刷新（近 30 天 ${total30} 次）`);
  } catch (error) {
    report(error);
  } finally {
    skillUsageBusy = false;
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
  'refresh-skill-usage': refreshSkillUsage,
  'run-auto-archive': runAutoArchiveNow,
  'open-archive-cleanup': openArchiveCleanupModal,
  'dismiss-archive-cleanup': dismissArchiveCleanupModal,
  'refresh-archive-cleanup': refreshArchiveCleanupList,
  'confirm-archive-cleanup': confirmArchiveCleanupDelete,
  'open-predictive-modal': openPredictiveModal,
  'dismiss-predictive': dismissPredictiveModal,
  'test-predictive': testPredictiveConnection,
  'save-predictive': savePredictiveConfig,
  'clear-predictive-key': clearPredictiveKey
};

document.addEventListener('click', event => {
  const navBtn = event.target.closest('[data-nav]');
  if (navBtn && !navBtn.disabled) {
    switchView(navBtn.dataset.nav);
    return;
  }
  const skillRangeBtn = event.target.closest('[data-skill-range]');
  if (skillRangeBtn && !skillRangeBtn.disabled) {
    const nextRange = skillRangeBtn.dataset.skillRange;
    if (nextRange && nextRange !== skillRange) {
      skillRange = nextRange;
      renderSkillUsage();
    }
    return;
  }
  const skillSourceBtn = event.target.closest('[data-skill-source]');
  if (skillSourceBtn && !skillSourceBtn.disabled) {
    const nextSource = skillSourceBtn.dataset.skillSource;
    if (nextSource && nextSource !== skillSource) {
      skillSource = nextSource;
      renderSkillUsage();
    }
    return;
  }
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
  if (event.key === 'Escape') { dismissPathModal(); dismissProcessModal(); dismissProxyModal(); dismissAccountModal(); dismissPredictiveModal(); dismissArchiveCleanupModal(); }
  if (event.altKey && !event.ctrlKey && !event.metaKey && /^[1-5]$/.test(event.key)) {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    event.preventDefault();
    switchView(VIEWS[Number(event.key) - 1]);
  }
});
element('accountModal')?.addEventListener('click', event => {
  if (event.target === element('accountModal')) dismissAccountModal();
});
element('predictiveModal')?.addEventListener('click', event => {
  if (event.target === element('predictiveModal')) dismissPredictiveModal();
});
element('archiveCleanupModal')?.addEventListener('click', event => {
  if (event.target === element('archiveCleanupModal')) dismissArchiveCleanupModal();
});
element('archiveCleanupSelectAll')?.addEventListener('change', event => {
  const checked = Boolean(event.target.checked);
  archiveCleanupState.selectedIds.clear();
  if (checked) {
    for (const item of archiveCleanupState.items) {
      if (!item.protected) archiveCleanupState.selectedIds.add(item.id);
    }
  }
  renderArchiveCleanupModal();
});
element('archiveCleanupOrphanBox')?.addEventListener('click', event => {
  if (archiveCleanupState.deleting) return;
  if (event.target?.tagName === 'INPUT') return;
  const cb = element('archiveCleanupOrphanCheck');
  if (!cb || cb.disabled) return;
  cb.checked = !cb.checked;
  archiveCleanupState.includeOrphans = cb.checked;
  element('archiveCleanupOrphanBox')?.classList.toggle('is-selected', cb.checked);
  syncArchiveCleanupControls();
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
  hydrateIcons();
  setupDialogs();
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
  void loadSkillUsage();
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
  document.addEventListener('visibilitychange', syncPolling);
  window.addEventListener('easyag-window', event => {
    windowHidden = Boolean(event.detail?.hidden);
    syncPolling();
  });
  syncPolling();
}

async function pollStatus() {
  if (refreshing) return;
  refreshing = true;
  refreshTimeTexts();
  try { renderStatus(await api.status()); }
  catch { /* EventSource and the next poll reconnect without ending the backend session. */ }
  finally { refreshing = false; }
}

// 藏进托盘或最小化后不再轮询；状态变化仍由 EventSource 推送，重新显示时立刻补一次。
function syncPolling() {
  const paused = document.hidden || windowHidden;
  if (paused) {
    clearInterval(pollTimer);
    pollTimer = null;
  } else if (!pollTimer) {
    if (lastPollPaused) void pollStatus();
    pollTimer = setInterval(pollStatus, 3000);
  }
  lastPollPaused = paused;
}

window.addEventListener('pagehide', () => { clearInterval(pollTimer); stream?.close(); });
init().catch(error => { renderPhase('error'); report(error); });
