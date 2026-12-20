const commands = {
  '/api/status': 'status',
  '/api/logs': 'logs',
  '/api/config': 'configure',
  '/api/browse-exe': 'browse_exe',
  '/api/accounts/browse': 'browse_account_file',
  '/api/set-target-path': 'set_target_path',
  '/api/launch': 'launch',
  '/api/clean-and-launch': 'clean_and_launch',
  '/api/theme': 'set_theme',
  '/api/hide': 'hide',
  '/api/accounts': 'accounts',
  '/api/accounts/capture': 'capture_account',
  '/api/accounts/meta': 'set_account_meta',
  '/api/accounts/switch': 'switch_account',
  '/api/accounts/remove': 'remove_account',
  '/api/accounts/import': 'import_account',
  '/api/accounts/export': 'export_account',
  '/api/quota/refresh': 'refresh_quota',
  '/api/predictive/config': 'configure_predictive',
  '/api/predictive/test': 'test_predictive',
  '/api/token-usage': 'token_usage',
  '/api/token-usage/refresh': 'refresh_token_usage',
  '/api/skill-usage': 'skill_usage',
  '/api/skill-usage/refresh': 'refresh_skill_usage',
  '/api/auto-archive/run': 'run_auto_archive',
  '/api/archive-cleanup/list': 'list_archived_cleanup',
  '/api/archive-cleanup/delete': 'delete_archived_cleanup'
};

function tauriInvoke() {
  return globalThis.__TAURI__?.core?.invoke || globalThis.__TAURI_INTERNALS__?.invoke;
}

const noArgCommands = new Set(['status', 'launch', 'clean_and_launch', 'hide', 'accounts', 'refresh_quota', 'token_usage', 'skill_usage', 'list_archived_cleanup']);

function routeParts(route) {
  const url = new URL(route, 'http://easyag.local');
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
}

async function request(route, { body, method = body === undefined ? 'GET' : 'POST', timeoutMs = 20000 } = {}) {
  const invoke = tauriInvoke();
  const { path, query } = routeParts(route);
  if (invoke && commands[path]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // Tauri binds this single envelope directly to the Rust args parameter.
      const args = noArgCommands.has(commands[path]) ? {} : { args: { ...(body || {}), ...query } };
      const data = await invoke(commands[path], args);
      if (data?.ok === false) throw Object.assign(new Error(data.error || '请求失败'), { code: data.code, suggestion: data.suggestion });
      return data;
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('请求超时，请检查本地代理或网络连接');
      const message = typeof error === 'string' ? error : (error?.message || String(error));
      throw Object.assign(new Error(message), {
        code: typeof error === 'object' ? error?.code : undefined,
        suggestion: typeof error === 'object' ? error?.suggestion : undefined
      });
    } finally { clearTimeout(timer); }
  }

  // Developer/browser-regression transport. Packaged v5 uses Tauri IPC only.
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

function subscribeEvents(onMessage) {
  const invoke = tauriInvoke();
  if (invoke && globalThis.__TAURI__?.event?.listen) {
    let closed = false;
    let unlisten;
    globalThis.__TAURI__.event.listen('backend:event', event => {
      if (!closed) onMessage({ data: JSON.stringify(event.payload) });
    }).then(fn => { if (closed) fn(); else unlisten = fn; }).catch(() => {});
    return {
      close() { closed = true; unlisten?.(); },
      set onmessage(handler) { onMessage = handler; }
    };
  }
  const stream = new EventSource('/api/events');
  return stream;
}

export { request, subscribeEvents };
export const api = {
  status: () => request('/api/status'),
  logs: () => request('/api/logs?limit=200'),
  configure: body => request('/api/config', { body }),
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
