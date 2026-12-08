const fs = require('node:fs');
const path = require('node:path');
const { createSettings, assertLaunchSettingsMutable } = require('../core/settings');
const { Events } = require('../core/events');
const { Session } = require('../core/session');
const { writeJson } = require('../core/storage');
const { loadDictionary } = require('../features/i18n');
const { Updater } = require('../features/updater');
const { Accounts } = require('../features/accounts');
const { CdpHub } = require('../adapters/desktop/cdp');
const { rendererSource } = require('../adapters/desktop/renderer');
const { createDesktopAdapter } = require('../adapters/desktop');
const { createHost } = require('./host');
const { createTraySync, noticeText } = require('./tray');
const { createApi } = require('./api');
const { LanguageService } = require('../adapters/desktop/language-service');
const { ContextMonitor } = require('../features/context-monitor');
const { PredictiveInput } = require('../features/predictive-input');
const { QuotaRemote } = require('../features/quota-remote');
const { LogCleanup } = require('../features/log-cleanup');
const { AutoArchive } = require('../features/auto-archive');
const { ArchiveCleanup } = require('../features/archive-cleanup');
const { TokenUsage } = require('../features/token-usage');

function createApplication({ rootDir, dataDir, native = false, testMode = false, fetchBytes, onClose = () => {} }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const events = new Events(dataDir);
  const settings = createSettings(path.join(dataDir, 'settings.json'));
  const desktop = createDesktopAdapter(testMode);
  let dictionary = loadDictionary(rootDir, dataDir);
  const host = createHost({ native, testMode, events });
  // AG 2.34+ 移除了命令行 --csrf_token：会话令牌由 CdpHub 从 hub 页面读取后
  // 经此回调供给统计客户端（闭包惰性求值，metrics 触发时 cdp 已初始化）。
  const languageService = new LanguageService({ profile: desktop.profile, getCsrf: () => cdp.sessionCsrf });
  const contextMonitor = new ContextMonitor(languageService);
  const predictiveInput = new PredictiveInput({
    dataDir,
    settings,
    languageService,
    events,
    proxyPort: () => settings.get().enableProxy ? settings.get().port : null
  });
  const accounts = new Accounts({ dataDir, events });
  const traySync = createTraySync({ listAccounts: () => accounts.list(), send: items => host.trayAccounts(items) });
  // 账号档案或当前登录变化都会写 ACCOUNT 日志，借此刷新托盘菜单。
  events.on('message', item => { if (item?.category === 'ACCOUNT') traySync.schedule(); });
  let switching = false;
  // 额度直连 Google（用户手动触发）：开启免 TUN 代理时经本地代理端口走 CONNECT 隧道；
  // 出站 User-Agent 优先从本机已安装的 Antigravity 桌面版动态提取同源 (version, cl)。
  const quotaRemote = new QuotaRemote({
    accounts, dataDir, events,
    proxyPort: () => settings.get().enableProxy ? settings.get().port : null,
    hubAppDir: testMode ? () => null : () => {
      if (session?.activeTarget?.id === 'hub' && session.activeTarget.appDir) return session.activeTarget.appDir;
      const target = desktop.locate('hub', settings.get());
      return target?.exists ? target.appDir : null;
    }
  });
  const tokenUsage = new TokenUsage({
    dataDir,
    ...(testMode ? { brainDir: path.join(dataDir, 'mock-brain') } : {})
  });
  const logCleanup = new LogCleanup({
    events,
    isRunning: async () => testMode || session?.phase === 'running' || (await desktop.running('hub')) || (await desktop.running('ide'))
  });
  let session;
  let lastStatus = '';
  let autoArchiveCheckedThisSession = false;
  const cdp = new CdpHub({
    profile: desktop.profile,
    source: (binding, target) => rendererSource(dictionary, settings.get(), binding, target),
    onMetrics: id => settings.get().enableContextMonitor && session?.phase === 'running' && !testMode
      ? contextMonitor.sample(id) : Promise.resolve({ conversationId: id, state: 'unavailable', context: null, speed: null }),
    onPredict: (id, knownTurnKey) => settings.get().enablePredictiveInput && session?.phase === 'running' && !testMode
      ? predictiveInput.suggest(id, knownTurnKey) : Promise.resolve({ conversationId: id, state: 'disabled', turnKey: null, suggestion: '' }),
    onPredictActivity: id => {
      if (settings.get().enablePredictiveInput && session?.phase === 'running' && !testMode) {
        predictiveInput.markActive(id);
      }
    },
    onStop: () => { autoArchiveCheckedThisSession = false; contextMonitor.reset(); predictiveInput.reset(); autoArchive.stop(); },
    onStatus: status => {
      if (!autoArchiveCheckedThisSession && (status.cdpSockets || 0) > 0 && !testMode && settings.get().autoArchiveDays > 0) {
        autoArchiveCheckedThisSession = true;
        autoArchive.scheduleAfterConnect();
      }
      const key = JSON.stringify([status.cdpSockets, status.cdpTargets, status.cdpError]);
      if (key === lastStatus) return;
      lastStatus = key;
      events.publish({ status: status.cdpSockets ? '增强功能已连接' : '等待连接', ...session.snapshot(), ...status });
    }
  });
  const autoArchive = new AutoArchive({
    settings,
    languageService,
    events,
    isRunning: () => !testMode && session?.phase === 'running',
    activeConversationIds: () => cdp.activeConversationIds()
  });
  const archiveCleanup = new ArchiveCleanup({
    languageService,
    events,
    isRunning: () => !testMode && session?.phase === 'running',
    activeConversationIds: () => cdp.activeConversationIds(),
    syncTokenUsage: () => tokenUsage.collect(),
    ...(testMode ? { dataDir: path.join(dataDir, 'mock-ag-data') } : {})
  });
  session = new Session({ settings, desktop, cdp, events, host, testMode, onStart: ({ target, pid }) => {
    autoArchiveCheckedThisSession = false;
    contextMonitor.client.profile = target.profile;
    contextMonitor.client.target = target.id;
    contextMonitor.client.parentPid = pid;
    contextMonitor.reset();
    predictiveInput.reset();
    autoArchive.stop();
  }, onStop: () => {
    autoArchiveCheckedThisSession = false;
    autoArchive.stop();
    if (!testMode && settings.get().enableLogCleanup) void logCleanup.run();
  } });
  const updater = new Updater({
    rootDir, dataDir, settings, events,
    ...(fetchBytes ? { fetchBytes } : {}),
    onDictionaryUpdated: async () => {
      dictionary = loadDictionary(app.rootDir, dataDir);
      await cdp.refresh();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count, ...updater.currentState() });
      return count;
    },
    onRuntimeUpdated: async nextRoot => {
      app.rootDir = nextRoot;
    }
  });
  let closing;
  const app = {
    rootDir, dataDir, events, settings, desktop, host, cdp, session, contextMonitor, predictiveInput, logCleanup, autoArchive, archiveCleanup, updater, accounts, quotaRemote, tokenUsage,
    status() {
      const currentSettings = settings.get();
      const allTargets = desktop.discoverAllTargets ? desktop.discoverAllTargets(currentSettings) : {};
      const active = session.activeTarget || (desktop.resolveTarget ? desktop.resolveTarget(currentSettings.targetApp, currentSettings) : { id: 'hub', name: 'Antigravity' });
      const bothInstalled = Boolean(allTargets.hub?.exists && allTargets.ide?.exists);
      return {
        ...currentSettings, ...session.snapshot(), ...cdp.status, ...updater.currentState(),
        ...predictiveInput.keyStatus(),
        ...autoArchive.status(),
        switching,
        dictEntries: Object.keys(dictionary).length,
        capabilities: active.capabilities || desktop.capabilities,
        targets: allTargets,
        activeTarget: active.id,
        targetName: active.name,
        bothInstalled
      };
    },
    async reloadDictionary() {
      dictionary = loadDictionary(rootDir, dataDir);
      await cdp.refresh();
      const count = Object.keys(dictionary).length;
      events.publish({ dictEntries: count });
      return { ok: true, dictEntries: count };
    },
    async configurePredictive(input = {}) {
      const patch = {};
      if (input.baseUrl !== undefined) patch.predictiveBaseUrl = input.baseUrl;
      if (input.model !== undefined) patch.predictiveModel = input.model;
      if (input.reasoningEffort !== undefined) patch.predictiveReasoningEffort = input.reasoningEffort;
      if (input.enablePredictiveInput !== undefined) patch.enablePredictiveInput = input.enablePredictiveInput;
      if (Object.keys(patch).length) settings.update(patch);
      if (input.clearKey === true) predictiveInput.clearApiKey();
      else if (typeof input.apiKey === 'string' && input.apiKey.trim()) predictiveInput.setApiKey(input.apiKey);
      predictiveInput.reset();
      await cdp.refresh();
      const next = settings.get();
      const effortNote = next.predictiveReasoningEffort ? ` · 思考:${next.predictiveReasoningEffort}` : '';
      events.log('SYSTEM', `预测输入配置已更新（模型: ${next.predictiveModel}${effortNote}）`, 'tag-proxy');
      events.publish(app.status());
      return { settings: next, ...predictiveInput.keyStatus() };
    },
    async configure(input) {
      const previous = settings.get();
      assertLaunchSettingsMutable(input, previous, switching ? 'cleaning' : session.phase);
      const next = settings.update(input);
      if (next.enableContextMonitor !== previous.enableContextMonitor) contextMonitor.reset();
      if (next.enablePredictiveInput !== previous.enablePredictiveInput
        || next.predictiveBaseUrl !== previous.predictiveBaseUrl
        || next.predictiveModel !== previous.predictiveModel
        || next.predictiveReasoningEffort !== previous.predictiveReasoningEffort) {
        predictiveInput.reset();
      }
      await cdp.refresh();
      if (next.enableI18n !== previous.enableI18n) events.log('I18N', next.enableI18n ? '汉化已开启' : '汉化已关闭，原文已恢复', 'tag-i18n');
      if (next.enableContextMonitor !== previous.enableContextMonitor) events.log('SYSTEM', next.enableContextMonitor ? '上下文监控已开启（只读）' : '上下文监控已关闭，上下文圆环已移除', 'tag-proxy');
      if (next.enablePredictiveInput !== previous.enablePredictiveInput) {
        const effortTag = next.predictiveReasoningEffort ? ` · ${next.predictiveReasoningEffort}` : '';
        events.log('SYSTEM', next.enablePredictiveInput ? `聊天预测输入已开启（${next.predictiveModel}${effortTag} · Tab 采纳）` : '聊天预测输入已关闭', 'tag-proxy');
      }
      if (next.enableLogCleanup !== previous.enableLogCleanup) {
        events.log('SYSTEM', next.enableLogCleanup ? 'AG 日志自动清理已开启' : 'AG 日志自动清理已关闭', 'tag-proxy');
        if (next.enableLogCleanup && !testMode) void logCleanup.run();
      }
      if (next.autoArchiveDays !== previous.autoArchiveDays) {
        events.log('SYSTEM', next.autoArchiveDays > 0
          ? `闲置会话自动归档已设为 ${next.autoArchiveDays} 天（跳过置顶/星标/运行中）`
          : '闲置会话自动归档已关闭', 'tag-proxy');
        if (next.autoArchiveDays > 0 && !testMode && session.phase === 'running') {
          autoArchive.scheduleAfterConnect(400);
        } else if (!next.autoArchiveDays) {
          autoArchive.stop();
        }
      }
      if (input.enableProxy !== undefined && input.enableProxy !== previous.enableProxy) {
        events.log('SYSTEM', next.enableProxy ? `免 TUN 代理已开启（127.0.0.1:${next.port}）` : '免 TUN 代理已关闭（直连模式）', 'tag-proxy');
      }
      if (input.targetApp !== undefined && input.targetApp !== previous.targetApp) {
        const target = desktop.resolveTarget ? desktop.resolveTarget(next.targetApp, next) : { name: next.targetApp };
        events.log('SYSTEM', `已切换启动目标为: ${target.fullName || target.name}`, 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customHubPath !== undefined && input.customHubPath !== previous.customHubPath) {
        events.log('SYSTEM', next.customHubPath ? `已更新桌面版路径: ${next.customHubPath}` : '已恢复桌面版默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      if (input.customIdePath !== undefined && input.customIdePath !== previous.customIdePath) {
        events.log('SYSTEM', next.customIdePath ? `已更新 IDE 路径: ${next.customIdePath}` : '已恢复 IDE 默认检测路径', 'tag-proxy');
        events.publish(app.status());
      }
      return next;
    },
    async launch() {
      if (switching) return { ok: false, error: '正在切换账号，请稍后再试', code: 'BUSY' };
      return session.launch();
    },
    async cleanAndLaunch() {
      if (switching) return { ok: false, error: '正在切换账号，请稍后再试', code: 'BUSY' };
      return session.cleanAndLaunch();
    },
    // Account switch orchestration: stop Antigravity (a live daemon would
    // overwrite the credential back), apply the profile, then launch with it.
    // 面板和托盘都会调用这里，同一时间只允许一次切换，期间锁住手动启动。
    async switchAccount(id) {
      if (switching || ['preparing', 'launching', 'cleaning'].includes(session.phase)) {
        return { ok: false, error: '正在启动或切换中，请稍后再试', code: 'BUSY' };
      }
      switching = true;
      events.publish({ ...session.snapshot(), switching: true });
      try {
        return await this.switchAccountNow(id);
      } finally {
        switching = false;
        events.publish({ ...session.snapshot(), switching: false });
      }
    },
    async switchAccountNow(id) {
      const state = await accounts.list();
      if (!state.supported) return { ok: false, error: '当前平台不支持账号切换（仅 Windows）', code: 'UNSUPPORTED' };
      const target = state.accounts.find(account => account.id === id);
      if (!target) return { ok: false, error: '账号档案不存在', code: 'NOT_FOUND' };
      if (state.current?.email && state.current.email === target.email) return { ok: true, already: true, email: target.email };
      const stopResult = await session.cleanStop('账号切换');
      if (!stopResult.ok && stopResult.code !== 'TARGET_NOT_FOUND') return stopResult;
      const result = await accounts.switchTo(id);
      if (!result.ok) return result;
      const launched = await session.launch();
      if (!launched.ok) return { ...launched, error: `账号已切换为 ${result.email}，但启动 Antigravity 失败: ${launched.error}` };
      return { ...launched, relaunched: true, email: result.email, switchedEmail: result.email };
    },
    // 托盘确认框点了“是”之后由外壳发来；结果写日志，失败时弹提示框。
    async traySwitch(id) {
      let result;
      try { result = await this.switchAccount(id); } catch (error) { result = { ok: false, error: error.message }; }
      if (result.ok) {
        const email = result.switchedEmail || result.email;
        events.log('SYSTEM', result.already ? `账号 ${email} 已是当前登录` : `已从托盘切换到账号 ${email}`, 'tag-proxy');
      } else {
        events.log('SYSTEM', `托盘切换账号失败: ${result.error}`, 'tag-warn');
        host.notice('切换账号失败', noticeText(result.error));
      }
      void traySync.push().catch(() => {});
      return result;
    },
    syncTray: state => traySync.push(state),
    async start() {
      const port = await api.listen(native ? 0 : 19823);
      events.log('SYSTEM', `EasyAG 桌面内核就绪，已载入 ${Object.keys(dictionary).length} 条汉化词条`, 'tag-proxy');
      if (process.env.EASYAG_READY_FILE) writeJson(process.env.EASYAG_READY_FILE, { port, pid: process.pid });
      if (!native && !testMode) host.open(`http://127.0.0.1:${port}`);
      void traySync.push().catch(() => {});
      void session.attachExisting().catch(error => events.log('SYSTEM', error.message, 'tag-warn')).finally(() => {
        if (!testMode && settings.get().enableLogCleanup) void logCleanup.run();
      });
      return port;
    },
    close(reason) {
      if (closing) return closing;
      closing = (async () => {
        events.log('SYSTEM', '正在退出: ' + reason, 'tag-warn');
        autoArchive.stop();
        traySync.dispose();
        const result = await session.close(reason);
        host.dispose();
        api.close();
        onClose(result);
        return result;
      })();
      return closing;
    }
  };
  const api = createApi(app);
  app.api = api;
  return app;
}

module.exports = { createApplication };
