// Optional real Chromium layout check. Uses a synthetic host, never a logged-in AG.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { CdpConnection } = require('../adapters/desktop/cdp');
const { waitForBrowserPage } = require('./browser-ready.cjs');
const { installContextWidget } = require('../features/context-widget');
const { installPredictiveWidget } = require('../features/predictive-widget');
const { currentConversationId } = require('../features/conversation-context');
const id = '11111111-1111-1111-1111-111111111111';
const otherId = '22222222-2222-2222-2222-222222222222';
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function main() {
  const executable = process.argv.slice(2).find(arg => arg !== '--ide');
  const ide = process.argv.includes('--ide');
  if (!executable || !fs.existsSync(executable)) throw new Error('Supply an installed Chromium executable');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-context-browser-'));
  const html = `<!doctype html><html><head><meta charset="utf-8">${ide ? '<meta http-equiv="Content-Security-Policy" content="require-trusted-types-for &apos;script&apos;; trusted-types &apos;none&apos;">' : ''}<style>
    body{background:#202124;color:#eee;font:13px system-ui;padding:40px;margin:0}
    .composer{width:min(650px,100%);border:1px solid #555;padding:10px;box-sizing:border-box}
    .editor-wrap{position:relative;width:100%}
    [contenteditable]{height:80px;padding:8px;background:transparent;outline:none}
    #native-placeholder{pointer-events:none;position:absolute;left:8px;top:8px;margin:0;opacity:.6}
    #actions{display:flex;flex-direction:row;align-items:center;gap:6px;height:32px}
    button{white-space:nowrap;background:#333;color:#eee;border:1px solid #555;padding:5px}#send{margin-left:auto}
  </style></head><body><div class="antigravity-agent-side-panel"><div class="composer" id="${ide ? 'antigravity.agentSidePanelInputBox' : 'composer'}"><div class="editor-wrap"><div id="editor" contenteditable="true" role="combobox" aria-expanded="false">Synthetic host; no real conversation.</div><p id="native-placeholder">输入任何内容</p></div>
  <div id="actions"><button data-testid="model-selector-trigger">Model selection</button><button id="send">Send</button></div></div></div>
  <script>window.calls=[];window.predState='ready';window.predTurn='1:m1';window.predText='运行测试并同步到交付目录';window.predDelay=0;
  window.sample=(event)=>({conversationId:event.conversationId,state:'live',sampledAt:Date.now(),context:{usedTokens:110000,maxTokens:256000,usedFraction:110000/256000,compactionCount:1,model:'Synthetic model',endpointModel:'gemini-3.8-flash-k'},speed:{tokensPerSecond:52,ttftSeconds:0.7,basis:'response',model:'Synthetic model',endpointModel:'gemini-3.8-flash-k'},cache:{hitRate:68105/70768,cacheReadTokens:68105,totalInputTokens:70768}});
  window.ideOwner={props:{cascadeId:'${id}'}};
  if (${ide}) document.querySelector('.antigravity-agent-side-panel').__k={__k:[{__e:document.getElementById('antigravity.agentSidePanelInputBox'),__:ideOwner}]};
  const bridge=event=>{calls.push(event);if(event.type==='context-metrics')queueMicrotask(()=>window.__easyagContext?.receive(event.requestId,sample(event)));if(event.type==='predictive-suggest'){const reply=()=>window.__easyagPredictive?.receive(event.requestId,{conversationId:event.conversationId,state:window.predState||'ready',turnKey:window.predTurn,suggestion:window.predText});if(window.predDelay>0)setTimeout(reply,window.predDelay);else queueMicrotask(reply);}};
  const readCid=${ide ? `(win,doc)=>(${currentConversationId.toString()})(win,doc,'ide')` : 'undefined'};
  (${installContextWidget.toString()})(window,document,true,bridge,readCid);
  (${installPredictiveWidget.toString()})(window,document,true,bridge,readCid);</script></body></html>`;
  const server = http.createServer((_, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(html); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const browser = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--disable-default-apps', '--disable-extensions', '--no-proxy-server', `--user-data-dir=${profile}`, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' });
  let socket;
  try {
    let port;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]); break; }
      catch { await sleep(100); }
    }
    assert.ok(port, 'Browser debug endpoint starts');
    const target = await waitForBrowserPage(port, browser);
    socket = await new CdpConnection(target.webSocketDebuggerUrl).open();
    const evaluate = async expression => {
      const result = await socket.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result?.value;
    };
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    const fixtureFile = path.join(profile, 'workbench.html');
    if (ide) fs.writeFileSync(fixtureFile, html);
    await socket.command('Page.navigate', { url: ide ? pathToFileURL(fixtureFile).href : `http://127.0.0.1:${server.address().port}/c/${id}` });
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await evaluate("Boolean(document.getElementById('easyag-context-monitor'))")) break;
      await sleep(100);
    }
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('context-value').textContent"), '43');
    if (ide) assert.equal(await evaluate("(()=>{try{document.createElement('div').innerHTML='';return false}catch(error){return error instanceof TypeError}})()"), true, 'Fixture must enforce Trusted Types');
    assert.doesNotMatch(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('strip').textContent"), /上下文|风险|压缩/);
    const layout = await evaluate("(()=>{const n=document.getElementById('easyag-context-monitor');n.style.display='flex';const b=n.shadowRoot.getElementById('trigger');return {hidden:n.hidden,node:n.getBoundingClientRect().toJSON(),button:b.getBoundingClientRect().toJSON(),scroll:b.scrollWidth,controls:[...document.querySelectorAll('#actions button')].map(c=>({rect:c.getBoundingClientRect().toJSON(),scroll:c.scrollWidth,width:c.clientWidth}))};})()");
    assert.equal(layout.hidden, false, JSON.stringify(layout));
    const nativeHit = "(()=>{const b=document.getElementById('send'),r=b.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b;})()";
    assert.equal(await evaluate(nativeHit), true);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click()");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').matches(':popover-open')"), true);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('compactions').textContent"), '1 次');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('cache').previousElementSibling.textContent"), '最近请求缓存命中');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('cache').textContent"), '96.2% (68.1K / 70.8K)');
    assert.match(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').title"), /已压缩 1 次/);
    assert.doesNotMatch(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').title"), /缓存/);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('speed').textContent"), '52.0 tok/s');
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('endpoint').textContent"), 'gemini-3.8-flash-k');
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('close').click()");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click();document.getElementById('send').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,composed:true}))");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await evaluate("(()=>{const n=document.getElementById('easyag-context-monitor'),r=n.getBoundingClientRect(),b=document.createElement('button');b.id='floating-host-control';b.textContent='Host';b.style.cssText='position:fixed;z-index:99999;left:'+r.left+'px;top:'+r.top+'px;width:'+r.width+'px;height:'+r.height+'px';document.body.appendChild(b);})()");
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), true, 'A visible floating native control wins over the indicators');
    await evaluate("document.getElementById('floating-host-control').remove()"); await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), false);
    await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('trigger').click();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').shadowRoot.getElementById('details').hidden"), true);
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 260, height: 500, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), true);
    assert.equal(await evaluate(nativeHit), true, 'Hidden widget does not intercept Send');
    await socket.command('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(1200);
    assert.equal(await evaluate("document.getElementById('easyag-context-monitor').hidden"), false);
    await evaluate(ide ? `window.ideOwner.props.cascadeId='${otherId}'` : `history.pushState({},'', '/c/${otherId}')`); await sleep(1200);
    assert.equal(await evaluate('calls.at(-1).conversationId'), otherId);
    await evaluate(`(${installContextWidget.toString()})(window,document,false,()=>{})`);
    assert.equal(await evaluate("Boolean(document.getElementById('easyag-context-monitor'))"), false);
    assert.equal(await evaluate(nativeHit), true);
    // Predictive ghost-text widget assertions: non-empty hidden, empty visible + placeholder coordination,
    // native menu yield, Tab acceptance into contenteditable, Escape dismissal, and clean disposal.
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Non-empty editor hides ghost text');
    await evaluate("document.getElementById('editor').textContent = ''");
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.hidden === false")) break;
      await sleep(100);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').shadowRoot.getElementById('ghost-text').textContent"), '运行测试并同步到交付目录');
    assert.equal(await evaluate("document.getElementById('native-placeholder').style.visibility"), 'hidden');
    assert.equal(await evaluate("(()=>{const e=document.getElementById('editor'),r=e.getBoundingClientRect();return document.elementFromPoint(r.left+20,r.top+16)===e;})()"), true, 'Ghost overlay never blocks editor pointer hit');
    await evaluate("document.getElementById('editor').setAttribute('aria-expanded','true')");
    await sleep(150);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Native @ or / popup hides ghost text');
    assert.equal(await evaluate("document.getElementById('native-placeholder').style.visibility"), '');
    await evaluate("document.getElementById('editor').setAttribute('aria-expanded','false')");
    await sleep(150);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false);
    await evaluate("document.getElementById('editor').focus()");
    await socket.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(100);
    assert.equal(await evaluate("document.getElementById('editor').textContent"), '运行测试并同步到交付目录');
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true);
    assert.equal(await evaluate("document.getElementById('native-placeholder').style.visibility"), '');
    // New turn + Escape dismissal
    await evaluate("window.predTurn='2:m2';window.predText='提交当前改动';document.getElementById('editor').textContent=''");
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '提交当前改动' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false);
    await evaluate("document.getElementById('editor').focus()");
    await socket.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(100);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true);
    assert.equal(await evaluate("document.getElementById('native-placeholder').style.visibility"), '');
    // Regression: when user ignores prediction (neither Tab nor Escape), types manually, submits,
    // and AI completes the next turn, the previous turn's prediction must never flash or linger
    // (including while the next turn's prediction is still loading or returns unavailable).
    await evaluate("window.predState='ready';window.predTurn='3:m3';window.predText='上一轮旧预测词';window.predDelay=0");
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '上一轮旧预测词' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false);
    await evaluate("document.getElementById('editor').focus()");
    await socket.command('Input.insertText', { text: '我自己输入的新问题' });
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Manual typing hides and retires current turn suggestion');
    await evaluate("window.predDelay=450;window.predState='unavailable'");
    await socket.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await evaluate("document.getElementById('editor').textContent=''");
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Old suggestion never flashes right after Enter clears editor');
    await evaluate("(()=>{const b=document.createElement('button');b.id='stop-gen';b.setAttribute('aria-label','停止生成');b.textContent='Stop';document.getElementById('actions').appendChild(b);})()");
    await sleep(150);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true);
    await evaluate("document.getElementById('stop-gen').remove()");
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Old suggestion never flashes when AI finishes next turn');
    await sleep(520);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Unavailable response on next turn never leaves old suggestion visible');
    await evaluate("window.predDelay=0;window.predState='ready';window.predTurn='4:m4';window.predText='下一轮全新预测词'");
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '下一轮全新预测词' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').shadowRoot.getElementById('ghost-text').textContent"), '下一轮全新预测词');
    // Regression: while AG waits for a subagent or background task (`idle-status-text` / `live-status-row`),
    // predictive input must immediately hide ghost text and stop polling until the async work finishes.
    await evaluate("(()=>{const bar=document.createElement('div');bar.id='async-toolbar';bar.setAttribute('data-testid','cascade-system-message-toolbar');const btn=document.createElement('button');btn.id='subagent-wait';btn.type='button';btn.setAttribute('data-testid','idle-status-text');btn.setAttribute('data-cascade-id','33333333-3333-3333-3333-333333333333');btn.textContent='Waiting for subagent';bar.appendChild(btn);const panel=document.querySelector('.antigravity-agent-side-panel');panel.insertBefore(bar,panel.firstChild);window.predTurn='5:m5-mid';window.predText='审查完直接修复定稿';})()");
    await sleep(150);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Subagent wait state hides ghost text');
    assert.equal(await evaluate("document.getElementById('native-placeholder').style.visibility"), '', 'Subagent wait state restores native placeholder');
    const suggestCallsBeforeWait = await evaluate("calls.filter(c => c.type === 'predictive-suggest').length");
    await sleep(1500);
    assert.equal(await evaluate("calls.filter(c => c.type === 'predictive-suggest').length"), suggestCallsBeforeWait, 'No predictive-suggest poll while waiting for subagent');
    await evaluate("(()=>{const s=document.getElementById('subagent-wait');s.removeAttribute('data-cascade-id');s.textContent='2 tasks running';})()");
    await sleep(400);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Background task running state keeps ghost text hidden');
    await evaluate("(()=>{document.getElementById('async-toolbar').remove();window.predTurn='6:m6-final';window.predText='导出最终成片并归档';})()");
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '导出最终成片并归档' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false, 'Prediction resumes once subagent finishes');
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').shadowRoot.getElementById('ghost-text').textContent"), '导出最终成片并归档');
    // Regression: background parallel conversations running in the left sidebar or auxiliary pane
    // must NEVER suppress predictive input on the active idle conversation, and route switching
    // must remember per-conversation dismissals while reporting predictive-activity on submit.
    await evaluate("(()=>{const sb=document.createElement('nav');sb.id='parallel-sidebar';sb.setAttribute('data-testid','sidebar-split');const link=document.createElement('a');link.href='/c/99999999-9999-9999-9999-999999999999';const st=document.createElement('span');st.setAttribute('data-testid','idle-status-text');st.setAttribute('data-cascade-id','99999999-9999-9999-9999-999999999999');st.textContent='Waiting for subagent';const lr=document.createElement('div');lr.setAttribute('data-testid','live-status-row');lr.textContent='Working';link.append(st,lr);sb.appendChild(link);const aux=document.createElement('aside');aux.id='parallel-aux';aux.setAttribute('data-testid','aux-pane-split');const auxSt=document.createElement('span');auxSt.setAttribute('data-testid','idle-status-text');auxSt.textContent='2 tasks running';aux.appendChild(auxSt);document.body.insertBefore(sb,document.body.firstChild);document.body.appendChild(aux);window.predTurn='7:m7-parallel';window.predText='并行会话互不干扰';})()");
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '并行会话互不干扰' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false, 'Sidebar/aux parallel running indicators never block active conversation prediction');
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').shadowRoot.getElementById('ghost-text').textContent"), '并行会话互不干扰');
    // Dismiss on current route (otherId), switch to id, then switch back to otherId -> dismissed turn stays hidden even after poll returns it
    await evaluate("document.getElementById('editor').focus()");
    await socket.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true);
    await evaluate("window.predTurn='1:id-ready';window.predText='另一并行会话建议'");
    await evaluate(ide ? `window.ideOwner.props.cascadeId='${id}'` : `history.pushState({},'', '/c/${id}')`);
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await evaluate("document.getElementById('easyag-predictive-input')?.shadowRoot?.getElementById('ghost-text')?.textContent === '另一并行会话建议' && !document.getElementById('easyag-predictive-input').hidden")) break;
      await sleep(120);
    }
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), false, 'Switched parallel conversation shows its own prediction immediately');
    const callsBeforeReturn = await evaluate("calls.filter(c => c.type === 'predictive-suggest').length");
    await evaluate("window.predTurn='7:m7-parallel';window.predText='并行会话互不干扰'");
    await evaluate(ide ? `window.ideOwner.props.cascadeId='${otherId}'` : `history.pushState({},'', '/c/${otherId}')`);
    for (let attempt = 0; attempt < 25; attempt++) {
      if ((await evaluate("calls.filter(c => c.type === 'predictive-suggest').length")) > callsBeforeReturn) break;
      await sleep(100);
    }
    await sleep(80);
    assert.equal(await evaluate("document.getElementById('easyag-predictive-input').hidden"), true, 'Returning to previous conversation keeps dismissed turn hidden');
    await evaluate("document.getElementById('editor').focus()");
    await socket.command('Input.insertText', { text: '发一条新并行消息' });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await socket.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(80);
    assert.equal(await evaluate(`calls.some(c => c.type === 'predictive-activity' && c.conversationId === '${otherId}')`), true, 'Submitting emits predictive-activity for background completion tracking');
    await evaluate("document.getElementById('parallel-sidebar').remove();document.getElementById('parallel-aux').remove();document.getElementById('editor').textContent=''");
    await evaluate(`(${installPredictiveWidget.toString()})(window,document,false,()=>{})`);
    assert.equal(await evaluate("Boolean(document.getElementById('easyag-predictive-input'))"), false);
    console.log(`PASS: ${ide ? 'IDE Trusted Types and same-URL switching' : 'desktop routing'}, context ring, details, close/reopen, Escape/outside click, narrow recovery, native hit targets, predictive ghost text + Tab/Escape and cleanup`);
  } finally {
    if (socket) { try { await socket.command('Browser.close'); } catch { /* Browser may already be closed. */ } socket.close(); }
    if (browser.exitCode === null) browser.kill();
    await new Promise(resolve => server.close(resolve));
    // Browser profiles are retained in the system temporary directory if Chromium still owns files.
    if (path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(profile).startsWith('easyag-context-browser-')) {
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Browser may still own this task-created profile. */ }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
