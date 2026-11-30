const { readJson, writeJson } = require('./storage');

const PREDICTIVE_REASONING_EFFORTS = Object.freeze(['', 'none', 'minimal', 'low', 'medium', 'high']);
const AUTO_ARCHIVE_DAYS = Object.freeze([0, 7, 14, 30]);

const DEFAULTS = Object.freeze({
  port: 7890,
  enableI18n: true,
  enableContextMonitor: true,
  enableProxy: true,
  enableLogCleanup: true,
  autoArchiveDays: 0,
  enablePredictiveInput: false,
  predictiveBaseUrl: 'https://apihub.agnes-ai.com/v1',
  predictiveModel: 'agnes-3.0-flash',
  predictiveReasoningEffort: 'low',
  targetApp: 'auto',
  customHubPath: '',
  customIdePath: ''
});

function normalizeSettings(input = {}, previous = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置必须是对象');
  const result = { ...DEFAULTS, ...previous };
  if (input.port !== undefined) {
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口必须是 1–65535 的整数');
    result.port = port;
  }
  for (const key of ['enableI18n', 'enableContextMonitor', 'enableProxy', 'enableLogCleanup', 'enablePredictiveInput']) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`);
      result[key] = input[key];
    }
  }
  if (input.autoArchiveDays !== undefined) {
    const days = Number(input.autoArchiveDays);
    if (!AUTO_ARCHIVE_DAYS.includes(days)) throw new Error('自动归档周期仅支持 关闭 / 7 / 14 / 30 天');
    result.autoArchiveDays = days;
  }
  if (input.predictiveBaseUrl !== undefined) {
    if (typeof input.predictiveBaseUrl !== 'string') throw new Error('predictiveBaseUrl 必须是字符串');
    const url = input.predictiveBaseUrl.trim();
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error('预测模型接口地址格式无效'); }
      if (!['http:', 'https:'].includes(parsed.protocol) || url.length > 300) {
        throw new Error('预测模型接口地址仅支持 http/https');
      }
      result.predictiveBaseUrl = url.replace(/\/+$/, '');
    } else {
      result.predictiveBaseUrl = DEFAULTS.predictiveBaseUrl;
    }
  }
  if (input.predictiveModel !== undefined) {
    if (typeof input.predictiveModel !== 'string') throw new Error('predictiveModel 必须是字符串');
    const model = input.predictiveModel.trim();
    if (model.length > 120) throw new Error('预测模型名称过长');
    result.predictiveModel = model || DEFAULTS.predictiveModel;
  }
  if (input.predictiveReasoningEffort !== undefined) {
    if (typeof input.predictiveReasoningEffort !== 'string') throw new Error('predictiveReasoningEffort 必须是字符串');
    const effort = input.predictiveReasoningEffort.trim().toLowerCase();
    if (!PREDICTIVE_REASONING_EFFORTS.includes(effort)) throw new Error('预测模型思考强度无效');
    result.predictiveReasoningEffort = effort;
  }
  if (input.targetApp !== undefined) {
    if (!['auto', 'hub', 'ide'].includes(input.targetApp)) throw new Error('启动目标必须是 auto、hub 或 ide');
    result.targetApp = input.targetApp;
  }
  for (const key of ['customHubPath', 'customIdePath']) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string') throw new Error(`${key} 必须是字符串`);
      result[key] = input[key].trim();
    }
  }
  return result;
}

function createSettings(file) {
  let value;
  try { value = normalizeSettings(readJson(file, {})); } catch { value = { ...DEFAULTS }; }
  return {
    get: () => ({ ...value }),
    update(input) {
      const next = normalizeSettings(input, value);
      writeJson(file, next);
      value = next;
      return this.get();
    }
  };
}

function assertLaunchSettingsMutable(input, previous, phase) {
  if (!['running', 'preparing', 'launching', 'cleaning'].includes(phase)) return;
  if (input.port !== undefined && Number(input.port) !== previous.port) {
    throw new Error('代理端口将在 AG 退出后才能修改');
  }
  if (input.enableProxy !== undefined && input.enableProxy !== previous.enableProxy) {
    throw new Error('代理模式将在 AG 退出后才能修改');
  }
  if (input.targetApp !== undefined && input.targetApp !== previous.targetApp) {
    throw new Error('启动目标将在 AG 退出后才能修改');
  }
  if (input.customHubPath !== undefined && input.customHubPath !== previous.customHubPath) {
    throw new Error('桌面版路径将在 AG 退出后才能修改');
  }
  if (input.customIdePath !== undefined && input.customIdePath !== previous.customIdePath) {
    throw new Error('IDE 路径将在 AG 退出后才能修改');
  }
}

module.exports = { DEFAULTS, PREDICTIVE_REASONING_EFFORTS, AUTO_ARCHIVE_DAYS, normalizeSettings, createSettings, assertLaunchSettingsMutable };
