// AG chat composer ghost-text predictive input widget.
// Renders inside an isolated Shadow DOM overlay without mutating Lexical/React VDOM nodes,
// coordinates with AG's native placeholder, yields to IME composition & native popups,
// and accepts suggestions on Tab via native editing commands with CDP Input.insertText fallback.
function installPredictiveWidget(win, doc, enabled, report, readConversationId) {
  win.__easyagPredictive?.dispose();
  if (!enabled) return;
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let node, shadow, ghostTextNode, hintNode, composer, hiddenPlaceholder = null;
  let route = '', turnKey = null, suggestion = '', acceptedTurnKey = null, dismissedTurnKey = null;
  let pending = null, lastFetch = 0, sequence = 0, composing = false, disposed = false;
  let lastActivityRoute = '', lastActivityAt = 0;
  let observer, resizeObserver, frame, boundEditor = null;
  const routeMemory = new Map();

  const conversationId = () => {
    if (readConversationId) return readConversationId(win, doc);
    const id = win.location.pathname.match(/\/c\/([^/]+)/)?.[1];
    return id && GUID.test(id) ? id.toLowerCase() : null;
  };

  const visible = element => element?.isConnected && !element.closest('[hidden],[inert]')
    && element.getClientRects().length && win.getComputedStyle(element).visibility !== 'hidden';

  function safeLayout(pair) {
    const style = win.getComputedStyle(pair.row), branchStyle = win.getComputedStyle(pair.branch);
    if (!['flex', 'inline-flex'].includes(style.display) || style.flexDirection !== 'row'
      || ['absolute', 'fixed'].includes(style.position) || ['absolute', 'fixed'].includes(branchStyle.position)
      || pair.row.closest('header,[role="banner"]')) return false;
    const r = pair.row.getBoundingClientRect(), e = pair.editor.getBoundingClientRect(), p = pair.row.parentElement.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && e.width > 0 && e.height > 0
      && Math.max(0, r.top - e.bottom, e.top - r.bottom) <= 48
      && Math.min(r.bottom, e.bottom) - Math.max(r.top, e.top) <= 2
      && Math.min(r.right, e.right) > Math.max(r.left, e.left) && p.height <= e.height + r.height + 96;
  }

  function findComposer() {
    const editors = [...doc.querySelectorAll('[contenteditable="true"][role="textbox"],[contenteditable="true"][role="combobox"]')].filter(visible);
    const pairs = [];
    for (const anchor of doc.querySelectorAll('[data-testid="model-selector-trigger"]')) {
      if (!visible(anchor)) continue;
      for (const editor of editors) {
        let row = anchor.parentElement, distance = 0;
        while (row?.parentElement && !row.parentElement.contains(editor) && row.parentElement !== doc.body) { row = row.parentElement; distance++; }
        if (!row || row.contains(editor) || !row.parentElement?.contains(editor) || [doc.body, doc.documentElement].includes(row.parentElement)) continue;
        let branch = anchor;
        while (branch.parentElement !== row) branch = branch.parentElement;
        const pair = { row, branch, editor, anchor, distance };
        if (safeLayout(pair)) pairs.push(pair);
      }
    }
    pairs.sort((a, b) => a.distance - b.distance);
    return pairs.length && (pairs.length === 1 || pairs[0].distance < pairs[1].distance) ? pairs[0] : null;
  }

  function isEditorEmpty(editor) {
    if (!editor?.isConnected) return false;
    const raw = (editor.textContent || '').replace(/[\u200B\uFEFF\n\r]/g, '').trim();
    return raw.length === 0;
  }

  function hasNavigationChrome(el) {
    return Boolean(el?.querySelector?.('nav, aside, [role="navigation"], [data-testid="sidebar-split"], [data-testid="aux-pane-split"]'));
  }

  function panelScope(found) {
    let scope = found?.row?.parentElement;
    if (!scope) return null;
    while (scope.parentElement && scope.parentElement !== doc.body && scope.parentElement !== doc.documentElement) {
      if (scope.matches?.('[data-testid="overview-panel-host"], .antigravity-agent-side-panel')) break;
      const parent = scope.parentElement;
      if (parent.matches?.('[data-testid="aux-pane-split"], [data-testid="sidebar-split"]')) break;
      if (!hasNavigationChrome(scope) && hasNavigationChrome(parent)) break;
      const triggers = [...parent.querySelectorAll('[data-testid="model-selector-trigger"]')].filter(visible);
      if (triggers.length > 1) break;
      scope = parent;
    }
    return scope;
  }

  function isForeignSurface(el) {
    return Boolean(el?.closest?.('nav, aside, [role="navigation"], [data-testid="sidebar-split"], [data-testid="aux-pane-split"], a[href*="/c/"]'));
  }

  function isAsyncWaitStatus(el) {
    if (!visible(el) || isForeignSurface(el)) return false;
    if (el.hasAttribute('data-cascade-id') || el.querySelector?.('[data-testid^="idle-status-browser"]')) return true;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (/^(?:waiting\s+for\s+(?:user|your)\s+(?:input|answer)|等待(?:用户|你的)(?:输入|回答))[.。!！]*$/i.test(text)) return false;
    return /\b(?:waiting\s+for\b|(?:\d+\s+)?(?:subagents?|tasks?|subagents\/tasks)\s+(?:running|blocked)\b|using\s+browser\b|working\b)|^(?:运行中|工作中)$|等待(?:子智能体|子代理|定时器|计时器|后台任务|批准|审批|你的批准)|(?:子智能体|子代理|任务|后台任务).*(?:运行中|正在运行|阻塞|受阻)|正在使用浏览器/i.test(text);
  }

  function isGeneratingDom(found) {
    const box = found?.row?.parentElement;
    if (!box) return false;
    for (const btn of box.querySelectorAll('button')) {
      if (!visible(btn) || btn.disabled) continue;
      const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.getAttribute('data-testid') || ''}`;
      if (/\b(?:stop|cancel)\b|停止|终止|中断|取消(?:生成|执行|任务|并停止|\s*[(（])/i.test(label)) return true;
    }
    const scope = panelScope(found);
    if (!scope) return false;
    for (const row of scope.querySelectorAll('[data-testid="live-status-row"]')) {
      if (visible(row) && !isForeignSurface(row)) return true;
    }
    for (const status of scope.querySelectorAll('[data-testid="idle-status-text"]')) {
      if (isAsyncWaitStatus(status)) return true;
    }
    return false;
  }

  function notifyActivity(force = false) {
    if (!enabled || disposed || !route) return;
    const now = Date.now();
    if (!force && lastActivityRoute === route && now - lastActivityAt < 4000) return;
    lastActivityRoute = route;
    lastActivityAt = now;
    try {
      report({ type: 'predictive-activity', conversationId: route });
    } catch {}
  }

  function saveRouteMemory(id) {
    if (!id) return;
    if (routeMemory.has(id)) routeMemory.delete(id);
    routeMemory.set(id, { acceptedTurnKey, dismissedTurnKey });
    while (routeMemory.size > 32) routeMemory.delete(routeMemory.keys().next().value);
  }

  function retireActiveSuggestion() {
    if (turnKey && turnKey !== acceptedTurnKey) {
      dismissedTurnKey = turnKey;
    }
    suggestion = '';
  }

  function restorePlaceholder() {
    if (!hiddenPlaceholder) return;
    try {
      if (hiddenPlaceholder.el?.isConnected) {
        hiddenPlaceholder.el.style.visibility = hiddenPlaceholder.prev;
      }
    } catch {}
    hiddenPlaceholder = null;
  }

  function hideNativePlaceholder(editor) {
    const parent = editor?.parentElement;
    if (!parent) return;
    const candidate = [...parent.children].find(el => {
      if (el === editor || el === node) return false;
      const cs = win.getComputedStyle(el);
      return cs.pointerEvents === 'none' && cs.position === 'absolute';
    });
    if (!candidate) { restorePlaceholder(); return; }
    if (hiddenPlaceholder?.el === candidate) return;
    restorePlaceholder();
    hiddenPlaceholder = { el: candidate, prev: candidate.style.visibility || '' };
    candidate.style.visibility = 'hidden';
  }

  function createNode() {
    node = doc.createElement('span');
    node.id = 'easyag-predictive-input';
    node.hidden = true;
    node.style.cssText = 'position:absolute;pointer-events:none;user-select:none;z-index:1;display:none;overflow:hidden;max-width:100%;box-sizing:border-box;';
    shadow = node.attachShadow({ mode: 'open' });
    function make(tag, attrs, ...children) {
      const element = doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) element.setAttribute(k, v);
      for (const child of children) element.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
      return element;
    }
    shadow.appendChild(make('style', {}, `
      :host{pointer-events:none;user-select:none;color:inherit}
      .wrap{display:inline-flex;align-items:center;gap:6px;max-width:100%;overflow:hidden;white-space:nowrap}
      .ghost{opacity:.46;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
      .hint{flex:none;font:600 10px/1.35 system-ui,-apple-system,sans-serif;opacity:.48;border:1px solid currentColor;border-radius:4px;padding:0 4px}
    `));
    ghostTextNode = make('span', { id: 'ghost-text', class: 'ghost' }, '');
    hintNode = make('kbd', { id: 'ghost-hint', class: 'hint' }, 'Tab');
    shadow.appendChild(make('span', { class: 'wrap' }, ghostTextNode, hintNode));
  }

  function canShowGhost() {
    if (!enabled || disposed || !composer?.editor?.isConnected || !node?.isConnected) return false;
    if (!suggestion || !turnKey || turnKey === acceptedTurnKey || turnKey === dismissedTurnKey) return false;
    if (composing || !isEditorEmpty(composer.editor)) return false;
    if (composer.editor.getAttribute('aria-expanded') === 'true') return false;
    if (isGeneratingDom(composer)) return false;
    return true;
  }

  function render() {
    if (!node || !shadow) return;
    if (!canShowGhost()) {
      node.hidden = true;
      node.style.display = 'none';
      restorePlaceholder();
      return;
    }
    const ed = composer.editor;
    const cs = win.getComputedStyle(ed);
    const padLeft = Number.parseFloat(cs.paddingLeft) || 0;
    const padRight = Number.parseFloat(cs.paddingRight) || 0;
    const padTop = Number.parseFloat(cs.paddingTop) || 0;
    const availWidth = ed.clientWidth - padLeft - padRight;
    if (availWidth < 96) {
      node.hidden = true;
      node.style.display = 'none';
      restorePlaceholder();
      return;
    }
    node.style.left = `${ed.offsetLeft + padLeft}px`;
    node.style.top = `${ed.offsetTop + padTop}px`;
    node.style.maxWidth = `${Math.max(0, availWidth)}px`;
    node.style.font = cs.font || `${cs.fontSize} ${cs.fontFamily}`;
    node.style.fontSize = cs.fontSize;
    node.style.lineHeight = cs.lineHeight;
    node.style.color = cs.color;
    ghostTextNode.textContent = suggestion;
    hideNativePlaceholder(ed);
    node.hidden = false;
    node.style.display = 'flex';
  }

  const onCompositionStart = () => { composing = true; render(); };
  const onCompositionEnd = () => {
    composing = false;
    if (composer?.editor && !isEditorEmpty(composer.editor)) retireActiveSuggestion();
    schedule();
  };
  const onInput = () => {
    if (composer?.editor && !isEditorEmpty(composer.editor)) retireActiveSuggestion();
    schedule();
  };

  function bindEditor(editor) {
    if (boundEditor === editor) return;
    unbindEditor();
    if (!editor) return;
    boundEditor = editor;
    boundEditor.addEventListener('compositionstart', onCompositionStart);
    boundEditor.addEventListener('compositionend', onCompositionEnd);
    boundEditor.addEventListener('input', onInput);
    boundEditor.addEventListener('focus', schedule);
    boundEditor.addEventListener('blur', schedule);
  }

  function unbindEditor() {
    if (!boundEditor) return;
    boundEditor.removeEventListener('compositionstart', onCompositionStart);
    boundEditor.removeEventListener('compositionend', onCompositionEnd);
    boundEditor.removeEventListener('input', onInput);
    boundEditor.removeEventListener('focus', schedule);
    boundEditor.removeEventListener('blur', schedule);
    boundEditor = null;
  }

  function syncRoute() {
    const next = conversationId();
    if (next === route) return;
    saveRouteMemory(route);
    route = next;
    const mem = next ? routeMemory.get(next) : null;
    turnKey = null;
    suggestion = '';
    acceptedTurnKey = mem?.acceptedTurnKey || null;
    dismissedTurnKey = mem?.dismissedTurnKey || null;
    pending = null;
    lastFetch = 0;
    composing = false;
    render();
  }

  function mount() {
    syncRoute();
    const found = route && findComposer();
    if (!found || !found.editor?.parentElement) {
      restorePlaceholder();
      unbindEditor();
      node?.remove();
      composer = null;
      resizeObserver?.disconnect();
      return;
    }
    const parent = found.editor.parentElement;
    const changed = composer?.editor !== found.editor || node?.parentElement !== parent;
    composer = found;
    bindEditor(found.editor);
    if (isGeneratingDom(found)) {
      notifyActivity(false);
      retireActiveSuggestion();
      turnKey = null;
      pending = null;
      lastFetch = 0;
    }
    if (!node) createNode();
    if (!node.isConnected || changed) {
      restorePlaceholder();
      parent.appendChild(node);
      resizeObserver?.disconnect();
      if (typeof win.ResizeObserver === 'function') {
        resizeObserver ||= new win.ResizeObserver(schedule);
        resizeObserver.observe(found.editor);
        resizeObserver.observe(parent);
      }
    }
    render();
  }

  function poll() {
    if (!enabled || disposed || doc.hidden || !route || !composer?.editor?.isConnected) return;
    if (composing || !isEditorEmpty(composer.editor) || isGeneratingDom(composer)) return;
    if (pending && Date.now() - pending.at < 22000) return;
    // Poll gently once we already hold a ready/dismissed/accepted prediction for the current turn;
    // when a new turn finishes, totalSteps advances and backend returns the new turnKey.
    const interval = turnKey ? 2800 : 1800;
    if (Date.now() - lastFetch < interval) return;
    const requestId = String(++sequence);
    pending = { requestId, conversationId: route, at: Date.now() };
    lastFetch = Date.now();
    try {
      report({ type: 'predictive-suggest', requestId, conversationId: route, knownTurnKey: turnKey || '' });
    } catch {
      pending = null;
    }
  }

  function receive(requestId, result) {
    if (disposed || !result?.conversationId || result.conversationId !== conversationId()) return;
    const matchesPending = Boolean(pending && pending.requestId === requestId && pending.conversationId === result.conversationId);
    if (matchesPending) pending = null;
    else if (result.state !== 'ready') return;
    if (result.state === 'ready' && typeof result.suggestion === 'string' && result.suggestion && result.turnKey) {
      turnKey = result.turnKey;
      suggestion = (result.turnKey === acceptedTurnKey || result.turnKey === dismissedTurnKey) ? '' : result.suggestion;
    } else if (result.state === 'throttled') {
      // Released pending lock; pull lastFetch back so the next timer tick retries promptly after the 900ms window.
      lastFetch = Math.min(lastFetch, Date.now() - (turnKey ? 1800 : 800));
    } else if (result.state === 'waiting' || result.state === 'unavailable' || result.state === 'disabled' || result.state === 'unconfigured') {
      turnKey = null;
      suggestion = '';
    } else if ((result.state === 'empty' || result.state === 'stale') && result.turnKey) {
      turnKey = result.turnKey;
      suggestion = '';
    }
    render();
  }

  function acceptSuggestion(text) {
    const ed = composer?.editor;
    if (!ed?.isConnected) return;
    ed.focus({ preventScroll: true });
    try {
      const sel = win.getSelection?.();
      if (sel && (!sel.rangeCount || !ed.contains(sel.anchorNode))) {
        const range = doc.createRange();
        range.selectNodeContents(ed);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {}
    try { doc.execCommand('insertText', false, text); } catch {}
    win.queueMicrotask(() => {
      if (!disposed && composer?.editor === ed && isEditorEmpty(ed)) {
        try { report({ type: 'predictive-insert', conversationId: route, text }); } catch {}
      }
    });
  }

  function onPointerDown(event) {
    const box = composer?.row?.parentElement;
    const ed = composer?.editor;
    if (!box || !ed || isEditorEmpty(ed)) return;
    const btn = event.target?.closest?.('button');
    if (!btn || !box.contains(btn) || btn === composer.anchor || btn.closest('#easyag-context-monitor')) return;
    notifyActivity(true);
    retireActiveSuggestion();
    turnKey = null;
    pending = null;
    lastFetch = 0;
  }

  function onKeyDown(event) {
    const ed = composer?.editor;
    if (!ed || !(event.target === ed || ed.contains(event.target))) return;
    if (event.isComposing || event.keyCode === 229 || composing) {
      render();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !isEditorEmpty(ed)) {
      notifyActivity(true);
      retireActiveSuggestion();
      turnKey = null;
      pending = null;
      lastFetch = 0;
      render();
      return;
    }
    if (!canShowGhost()) return;
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      const accepted = suggestion;
      acceptedTurnKey = turnKey;
      suggestion = '';
      render();
      acceptSuggestion(accepted);
    } else if (event.key === 'Escape' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const detailsOpen = doc.getElementById('easyag-context-monitor')?.shadowRoot?.getElementById('details')?.matches?.(':popover-open');
      if (detailsOpen) return;
      event.preventDefault();
      dismissedTurnKey = turnKey;
      suggestion = '';
      render();
    }
  }

  function schedule() {
    if (disposed || frame !== undefined) return;
    frame = win.requestAnimationFrame(() => {
      frame = undefined;
      if (!disposed) { mount(); poll(); }
    });
  }

  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('pointerdown', onPointerDown, true);
  win.addEventListener('resize', schedule);
  observer = new win.MutationObserver(records => {
    if (records.some(r => r.target !== node && !node?.contains(r.target))) schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-expanded', 'hidden', 'disabled'] });
  const timer = win.setInterval(() => { mount(); poll(); }, 1200);

  win.__easyagPredictive = {
    receive,
    dispose() {
      disposed = true;
      pending = null;
      suggestion = '';
      turnKey = null;
      restorePlaceholder();
      unbindEditor();
      node?.remove();
      win.clearInterval(timer);
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      observer.disconnect();
      resizeObserver?.disconnect();
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerdown', onPointerDown, true);
      win.removeEventListener('resize', schedule);
      delete win.__easyagPredictive;
    }
  };
  mount();
  poll();
}

module.exports = { installPredictiveWidget };
