const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg' };
function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 64 * 1024) throw new Error('请求内容过大');
  }
  return body ? JSON.parse(body) : {};
}

function serveFile(response, base, relative) {
  const target = path.resolve(base, relative);
  if (!target.startsWith(path.resolve(base) + path.sep)) return json(response, { ok: false, error: '无效路径' }, 403);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return json(response, { ok: false, error: '文件不存在' }, 404);
  response.writeHead(200, { 'Content-Type': TYPES[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const stream = fs.createReadStream(target);
  stream.on('error', () => response.destroy());
  stream.pipe(response);
}

function createApi(app) {
  const streams = new Map();
  const server = http.createServer(async (request, response) => {
    try {
      const host = request.headers.host || '';
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) {
        return json(response, { ok: false, error: '无效的本地请求' }, 403);
      }
      const url = new URL(request.url, 'http://127.0.0.1');
      const route = url.pathname;
      const method = request.method;
      const origin = request.headers.origin;
      if (method !== 'GET' && origin && origin !== `http://${host}`) {
        return json(response, { ok: false, error: '不允许跨站修改设置' }, 403);
      }
      if (method === 'GET' && route === '/') return serveFile(response, app.rootDir, 'index.html');
      if (method === 'GET' && (route.startsWith('/ui/') || route.startsWith('/assets/'))) {
        const directory = route.startsWith('/ui/') ? 'ui' : 'assets';
        return serveFile(response, path.join(app.rootDir, directory), decodeURIComponent(route.slice(directory.length + 2)));
      }
      if (method === 'GET' && route === '/api/ping') { response.end('pong'); return; }
      if (method === 'GET' && route === '/api/status') return json(response, app.status());
      if (method === 'GET' && route === '/api/logs') {
        const limit = Number.parseInt(url.searchParams.get('limit') || '100', 10);
        return json(response, app.events.logs(Number.isFinite(limit) ? limit : 100));
      }
      if (method === 'GET' && route === '/api/events') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write(': connected\n\n');
        const send = item => {
          if (response.destroyed) return;
          if (!response.write(`data: ${JSON.stringify(item)}\n\n`)) response.destroy();
        };
        app.events.on('message', send);
        streams.set(response, send);
        response.on('close', () => { app.events.off('message', send); streams.delete(response); });
        return;
      }
      if (method === 'POST' && route === '/api/config') {
        const data = await readBody(request);
        await app.configure(data);
        return json(response, { ok: true, settings: app.settings.get(), status: app.status() });
      }
      if (method === 'POST' && route === '/api/predictive/config') {
        const data = await readBody(request);
        const result = await app.configurePredictive(data);
        return json(response, { ok: true, ...result, status: app.status() });
      }
      if (method === 'POST' && route === '/api/predictive/test') {
        const data = await readBody(request);
        const result = await app.predictiveInput.testConnection(data);
        return json(response, result, result.ok ? 200 : 400);
      }
      if (method === 'POST' && route === '/api/browse-exe') {
        const data = await readBody(request);
        const target = data.target || 'hub';
        const title = target === 'ide'
          ? '选择 Antigravity IDE 可执行文件 (Antigravity IDE.exe)'
          : '选择 Antigravity 桌面版可执行文件 (Antigravity.exe)';
        const selected = await app.host.browseExecutable?.({ title });
        if (selected) {
          const field = target === 'ide' ? 'customIdePath' : 'customHubPath';
          await app.configure({ [field]: selected });
          return json(response, { ok: true, path: selected, settings: app.settings.get(), status: app.status() });
        }
        return json(response, { ok: false, canceled: true });
      }
      if (method === 'POST' && route === '/api/set-target-path') {
        const data = await readBody(request);
        const target = data.target || 'hub';
        const targetPath = (data.path || '').trim();
        const field = target === 'ide' ? 'customIdePath' : 'customHubPath';
        if (!targetPath) {
          await app.configure({ [field]: '' });
          return json(response, { ok: true, path: '', settings: app.settings.get(), status: app.status() });
        }
        if (!fs.existsSync(targetPath)) {
          return json(response, { ok: false, error: '指定的文件路径不存在，请检查后重试' }, 400);
        }
        await app.configure({ [field]: targetPath });
        return json(response, { ok: true, path: targetPath, settings: app.settings.get(), status: app.status() });
      }
      if (method === 'POST' && route === '/api/launch') {
        const result = await (app.launch ? app.launch() : app.session.launch());
        return json(response, result, result.ok ? 200 : 409);
      }
      if (method === 'GET' && route === '/api/accounts') {
        const state = await app.accounts.list();
        void app.syncTray?.(state).catch(() => {});
        return json(response, app.quotaRemote.decorate(state));
      }
      if (method === 'POST' && route === '/api/quota/refresh') {
        return json(response, await app.quotaRemote.refresh());
      }
      if (method === 'GET' && route === '/api/token-usage') {
        return json(response, app.tokenUsage.collect());
      }
      if (method === 'POST' && route === '/api/token-usage/refresh') {
        const data = await readBody(request);
        return json(response, app.tokenUsage.collect({ forceRescan: Boolean(data.force) }));
      }
      if (method === 'GET' && route === '/api/skill-usage') {
        return json(response, app.skillUsage.collect());
      }
      if (method === 'POST' && route === '/api/skill-usage/refresh') {
        const data = await readBody(request);
        return json(response, app.skillUsage.collect({ forceRescan: Boolean(data.force) }));
      }
      if (method === 'POST' && route === '/api/auto-archive/run') {
        const data = await readBody(request);
        const result = await app.autoArchive.run({ days: data.days, manual: true });
        if (result.ok) app.events.publish(app.status());
        return json(response, result, result.ok ? 200 : 400);
      }
      if (method === 'GET' && route === '/api/archive-cleanup/list') {
        const result = await app.archiveCleanup.listArchived();
        return json(response, result, result.ok ? 200 : 400);
      }
      if (method === 'POST' && route === '/api/archive-cleanup/delete') {
        const data = await readBody(request);
        const result = await app.archiveCleanup.deleteSelected({
          conversationIds: data.conversationIds,
          orphanBrainIds: data.orphanBrainIds
        });
        return json(response, result, result.ok ? 200 : 400);
      }
      if (method === 'POST' && route === '/api/accounts/capture') {
        if (app.status?.().switching) return json(response, { ok: false, error: '正在切换账号，请稍后再试', code: 'BUSY' }, 409);
        const data = await readBody(request);
        return json(response, await app.accounts.capture(data.email));
      }
      if (method === 'POST' && route === '/api/accounts/meta') {
        const data = await readBody(request);
        return json(response, await app.accounts.setMeta(data.id, { alias: data.alias, note: data.note }));
      }
      if (method === 'POST' && route === '/api/accounts/switch') {
        const data = await readBody(request);
        const result = await app.switchAccount(data.id);
        return json(response, result, result.ok ? 200 : 409);
      }
      if (method === 'POST' && route === '/api/accounts/remove') {
        if (app.status?.().switching) return json(response, { ok: false, error: '正在切换账号，请稍后再试', code: 'BUSY' }, 409);
        const data = await readBody(request);
        const result = await app.accounts.remove(data.id);
        if (result.ok) app.quotaRemote.forget(result.email);
        return json(response, result);
      }
      if (method === 'POST' && route === '/api/accounts/browse') {
        const data = await readBody(request);
        return json(response, { ok: true, path: await app.host.browseAccountFile({ mode: data.mode, email: data.email }) });
      }
      if (method === 'POST' && route === '/api/accounts/import') {
        if (app.status?.().switching) return json(response, { ok: false, error: '正在切换账号，请稍后再试', code: 'BUSY' }, 409);
        const data = await readBody(request);
        return json(response, await app.accounts.importFrom(data.path));
      }
      if (method === 'POST' && route === '/api/accounts/export') {
        const data = await readBody(request);
        return json(response, await app.accounts.exportTo(data.id, data.path));
      }
      if (method === 'POST' && route === '/api/clean-and-launch') {
        const result = await (app.cleanAndLaunch ? app.cleanAndLaunch() : app.session.cleanAndLaunch());
        return json(response, result, result.ok ? 200 : 409);
      }
      if (method === 'POST' && route === '/api/theme') {
        const data = await readBody(request);
        if (data.theme === 'light' || data.theme === 'dark') app.host.setTheme?.(data.theme);
        return json(response, { ok: true });
      }
      if (method === 'POST' && route === '/api/hide') { app.host.hide(); return json(response, { ok: true }); }
      if (method === 'POST' && route === '/api/quit') {
        json(response, { ok: true });
        void app.close('收到退出请求');
        return;
      }
      return json(response, { ok: false, error: 'not found', url: request.url }, 404);
    } catch (error) {
      app.events.log('SYSTEM', error.message, 'tag-warn');
      if (!response.headersSent) {
        const payload = { ok: false, error: error.message };
        if (error.code) payload.code = error.code;
        if (error.suggestion) payload.suggestion = error.suggestion;
        json(response, payload, 400);
      } else response.end();
    }
  });
  return {
    server,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
      });
    },
    close() {
      for (const [response, send] of streams) {
        app.events.off('message', send);
        response.end();
      }
      streams.clear();
      server.close();
      server.closeIdleConnections();
    }
  };
}

module.exports = { createApi, readBody };
