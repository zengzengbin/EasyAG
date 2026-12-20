export async function request(route, { body, method = body === undefined ? 'GET' : 'POST', timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('请求超时，请检查本地代理或网络连接')), timeoutMs);
  try {
    const response = await fetch(route, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const data = await response.json();
    if (!response.ok || data?.ok === false) {
      throw Object.assign(new Error(data?.error || `请求失败 (${response.status})`), { code: data?.code, suggestion: data?.suggestion });
    }
    return data;
  } finally { clearTimeout(timeout); }
}

export const api = {
  status: () => request('/api/status'),
  logs: () => request('/api/logs?limit=200'),
  configure: body => request('/api/config', { body }),
  // 系统文件窗口由用户决定何时关闭，不能套用普通请求的 20 秒超时。
  browseExe: target => request('/api/browse-exe', { body: { target }, timeoutMs: 600000 }),
  browseAccountFile: body => request('/api/accounts/browse', { body, timeoutMs: 600000 }),
  setTargetPath: ({ target, path }) => request('/api/set-target-path', { body: { target, path } }),
  launch: () => request('/api/launch', { method: 'POST' }),
  cleanAndLaunch: () => request('/api/clean-and-launch', { method: 'POST', timeoutMs: 60000 }),
  setTheme: theme => request('/api/theme', { body: { theme }, method: 'POST' }),
  hide: () => request('/api/hide', { method: 'POST' }),
  accounts: () => request('/api/accounts', { timeoutMs: 60000 }),
  captureAccount: email => request('/api/accounts/capture', { body: email ? { email } : {}, timeoutMs: 60000 }),
  setAccountMeta: (id, meta) => request('/api/accounts/meta', { body: { id, ...meta }, timeoutMs: 60000 }),
  switchAccount: id => request('/api/accounts/switch', { body: { id }, method: 'POST', timeoutMs: 120000 }),
  removeAccount: id => request('/api/accounts/remove', { body: { id }, method: 'POST', timeoutMs: 60000 }),
  importAccount: path => request('/api/accounts/import', { body: { path }, method: 'POST', timeoutMs: 60000 }),
  exportAccount: (id, path) => request('/api/accounts/export', { body: { id, path }, method: 'POST', timeoutMs: 60000 }),
  refreshQuota: () => request('/api/quota/refresh', { method: 'POST', timeoutMs: 120000 }),
  configurePredictive: body => request('/api/predictive/config', { body, method: 'POST', timeoutMs: 20000 }),
  testPredictive: body => request('/api/predictive/test', { body, method: 'POST', timeoutMs: 20000 }),
  tokenUsage: () => request('/api/token-usage', { timeoutMs: 20000 }),
  refreshTokenUsage: (force = false) => request('/api/token-usage/refresh', { body: { force }, method: 'POST', timeoutMs: 30000 }),
  skillUsage: () => request('/api/skill-usage', { timeoutMs: 20000 }),
  refreshSkillUsage: (force = false) => request('/api/skill-usage/refresh', { body: { force }, method: 'POST', timeoutMs: 30000 }),
  runAutoArchive: days => request('/api/auto-archive/run', { body: days !== undefined ? { days } : {}, method: 'POST', timeoutMs: 30000 }),
  listArchivedCleanup: () => request('/api/archive-cleanup/list', { timeoutMs: 190000 }),
  deleteArchivedCleanup: body => request('/api/archive-cleanup/delete', { body, method: 'POST', timeoutMs: 310000 })
};
