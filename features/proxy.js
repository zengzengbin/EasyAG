const net = require('node:net');

const COMMON_PROXY_PORTS = [7890, 7897, 10808];

// Pre-launch guard: only checks that something listens on the local proxy
// port (TCP connect), so a forgotten proxy app blocks launch instead of
// silently starting AG with a dead --proxy-server.
function probeProxyPort(port, { host = '127.0.0.1', timeoutMs = 1000 } = {}) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function buildProxyLaunch(port, cdpPort, environment = process.env, enableProxy = true) {
  const args = [
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1'
  ];
  const env = { ...environment };
  if (enableProxy) {
    const proxy = `http://127.0.0.1:${port}`;
    const bypass = 'localhost,127.0.0.1,::1,[::1]';
    args.push(
      `--proxy-server=${proxy}`,
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]'
    );
    Object.assign(env, {
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
      ALL_PROXY: proxy, all_proxy: proxy,
      NO_PROXY: bypass, no_proxy: bypass
    });
  }
  return { args, env };
}

module.exports = { buildProxyLaunch, probeProxyPort, COMMON_PROXY_PORTS };
