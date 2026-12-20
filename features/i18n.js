const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('../core/storage');

const DICT_FILES = ['ui_v2.json', 'common.json'];

function sanitizeEntries(source) {
  const clean = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return clean;
  for (const [key, value] of Object.entries(source)) {
    if (typeof key === 'string' && typeof value === 'string' && key.length <= 2000 && value.length <= 2000) {
      clean[key] = value;
    }
  }
  return clean;
}

function loadDictionary(rootDir) {
  const dictionary = {};
  for (const name of DICT_FILES) {
    const file = path.join(rootDir, 'dicts', name);
    if (fs.existsSync(file)) Object.assign(dictionary, sanitizeEntries(readJson(file, {})));
  }
  return dictionary;
}

// This function also runs inside the AG renderer; keep it independent of Node and module globals.
function installI18n(window, document, dictionary, enabled) {
  window.__easyagI18n?.dispose();
  const texts = new Map();
  const attributes = new Map();
  const misses = new Set();
  const ignored = 'script,style,pre,code,textarea,[contenteditable="true"],[data-testid*="message-content"]';
  const ignoredElement = element => element?.closest?.(ignored);
  const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  function matchDynamic(key) {
    // Only match known UI counters; never substitute arbitrary message text.
    const count = key.match(/^(\d+) active conversations$/);
    if (count && dictionary['{count} active conversations']) {
      return dictionary['{count} active conversations'].replace('{count}', count[1]);
    }
    // "See all (N)" link; N varies with list length.
    const seeAll = key.match(/^See all \((\d+)\)$/);
    if (seeAll && dictionary['See all ({count})']) {
      return dictionary['See all ({count})'].replace('{count}', seeAll[1]);
    }
    // "Show N breakdown(s)" disclosure; N varies.
    const breakdown = key.match(/^Show (\d+) breakdowns?$/);
    if (breakdown && dictionary['Show {count} breakdown']) {
      return dictionary['Show {count} breakdown'].replace('{count}', breakdown[1]);
    }
    // "Rules: N tokens" / "Skills: N tokens" budget meters; N varies and may be localized.
    const budget = key.match(/^(Rules|Skills|Subagents|Mcp Tools): ([\d,.]+) tokens$/);
    if (budget && dictionary[budget[1] + ': {n} tokens']) {
      return dictionary[budget[1] + ': {n} tokens'].replace('{n}', budget[2]);
    }
    // Relative time labels like "15m ago", "2h ago", "3d ago".
    const relAgo = key.match(/^(\d+)([smhdw]) ago$/);
    if (relAgo && dictionary['{time} ago']) {
      const agoUnits = { s: '秒', m: '分钟', h: '小时', d: '天', w: '周' };
      return fill(dictionary['{time} ago'], { time: `${relAgo[1]} ${agoUnits[relAgo[2]]}` });
    }
    // Conversation metadata timestamp like "Updated 12:52" or "Updated 5m ago".
    const updated = key.match(/^Updated (\d{1,2}:\d{2}(?:\s?[AP]M)?|\d{4}-\d{2}-\d{2}|Today|Yesterday|\d+[smhdw] ago)$/);
    if (updated && dictionary['Updated {time}']) {
      const timeText = lookup(updated[1]) || updated[1];
      return fill(dictionary['Updated {time}'], { time: timeText });
    }
    // Budget ratio bars like "4,570 / 20,000 tokens (22.9%)" and "(2,836 tokens) 14.2%".
    const budgetRatio = key.match(/^([\d,]+) \/ ([\d,]+) tokens \(([\d.]+)%\)$/);
    if (budgetRatio && dictionary['{used} / {total} tokens ({pct}%)']) {
      return fill(dictionary['{used} / {total} tokens ({pct}%)'], { used: budgetRatio[1], total: budgetRatio[2], pct: budgetRatio[3] });
    }
    const budgetItem = key.match(/^\(([\d,]+) tokens\) ([\d.]+)%$/);
    if (budgetItem && dictionary['({used} tokens) {pct}%']) {
      return fill(dictionary['({used} tokens) {pct}%'], { used: budgetItem[1], pct: budgetItem[2] });
    }
    // Whitelisted runtime-composed labels (AG 2.38+). Variable parts are user data and stay as-is,
    // except known UI values (e.g. "This Computer", "Turbo") which reuse the exact dictionary.
    const current = key.match(/^(Where the agent runs|Branch|Select model|Select project|Agent permissions preset selector), current: (.+)$/);
    if (current && dictionary['{label}, current: {value}'] && typeof dictionary[current[1]] === 'string') {
      const btwSuffix = '. Applies to /btw and messages sent after this turn';
      let rawVal = current[2];
      let suffixText = '';
      if (rawVal.endsWith(btwSuffix) && typeof dictionary['Applies to /btw and messages sent after this turn'] === 'string') {
        rawVal = rawVal.slice(0, -btwSuffix.length);
        suffixText = '。' + dictionary['Applies to /btw and messages sent after this turn'];
      }
      const value = typeof dictionary[rawVal] === 'string' ? dictionary[rawVal] : rawVal;
      return fill(dictionary['{label}, current: {value}'], { label: dictionary[current[1]], value }) + suffixText;
    }
    const shortcut = key.match(/^(Remove shortcut|Shortcut) (\S+) for (.+)$/) || key.match(/^(Add shortcut for) (.+)$/);
    if (shortcut) {
      const action = shortcut[1] === 'Add shortcut for' ? shortcut[2] : shortcut[3];
      const template = dictionary[shortcut[1] === 'Add shortcut for' ? 'Add shortcut for {action}' : shortcut[1] + ' {key} for {action}'];
      if (template && typeof dictionary[action] === 'string') return fill(template, { key: shortcut[2], action: dictionary[action] });
    }
    const composed = [
      [/^Show (\d+) [Mm]ore$/, 'Show {count} More', 'count'],
      [/^See (\d+) more$/, 'See {count} more', 'count'],
      [/^Show all \((\d+)\)$/, 'Show all ({count})', 'count'],
      [/^Show more \((\d+)\)$/, 'Show more ({count})', 'count'],
      [/^Show submitted \((\d+)\)$/, 'Show submitted ({count})', 'count'],
      [/^Showing all (\d+) instances$/, 'Showing all {total} instances', 'total'],
      [/^Project: (.+)$/, 'Project: {name}', 'name'],
      [/^Conversation: (.+)$/, 'Conversation: {title}', 'title'],
      [/^Your plan: (.+)$/, 'Your plan: {plan}', 'plan'],
      [/^Available AI credits: ([\d,.]+)$/, 'Available AI credits: {n}', 'n'],
      [/^Send feedback as (\S+@\S+)$/, 'Send feedback as {email}', 'email'],
      [/^(\d+) files? changed$/, '{count} file changed', 'count']
    ];
    for (const [pattern, template, name] of composed) {
      const match = key.match(pattern);
      if (match && dictionary[template]) return fill(dictionary[template], { [name]: match[1] });
    }
    const pairMatch = [
      [/^No more older messages, showing (\d+) of (\d+)$/, 'No more older messages, showing {current} of {total}', 'current', 'total'],
      [/^Searching older messages…, showing (\d+) of (\d+)$/, 'Searching older messages…, showing {current} of {total}', 'current', 'total'],
      [/^Load older messages, showing (\d+) of (\d+)$/, 'Load older messages, showing {current} of {total}', 'current', 'total'],
      [/^Show in Sidebar \((\d+)\/(\d+)\)$/, 'Show in Sidebar ({filtered}/{total})', 'filtered', 'total'],
      [/^Showing (\d+) of (\d+) instances$/, 'Showing {visible} of {total} instances', 'visible', 'total'],
      [/^(\d+)\/(\d+) steps$/, '{done}/{total} steps', 'done', 'total'],
      [/^(\d+)\/(\d+) steps\. Show plan$/, '{done}/{total} steps. Show plan', 'done', 'total'],
      [/^(\d+)\/(\d+) steps\. Hide plan$/, '{done}/{total} steps. Hide plan', 'done', 'total'],
      [/^Plan, (\d+) of (\d+) steps done$/, 'Plan, {done} of {total} steps done', 'done', 'total'],
      [/^Turn (\d+) of (\d+)$/, 'Turn {current} of {total}', 'current', 'total'],
      [/^(\d+) lines? added, (\d+) lines? removed$/, '{added} lines added, {removed} lines removed', 'added', 'removed']
    ];
    for (const [pattern, template, first, second] of pairMatch) {
      const match = key.match(pattern);
      if (match && dictionary[template]) return fill(dictionary[template], { [first]: match[1], [second]: match[2] });
    }
    // Plugins marketplace shelf & action aria-labels.
    const shelf = key.match(/^(Plugins in|See more in) (.+)$/);
    if (shelf && dictionary[shelf[1] + ' {category}']) {
      const category = typeof dictionary[shelf[2]] === 'string' ? dictionary[shelf[2]] : shelf[2];
      return fill(dictionary[shelf[1] + ' {category}'], { category });
    }
    const pluginAct = key.match(/^(Install|Details for|More actions for|Toggle) ([^.!?,;\n]{1,60})$/);
    if (pluginAct && dictionary[pluginAct[1] + ' {name}']) {
      return fill(dictionary[pluginAct[1] + ' {name}'], { name: pluginAct[2] });
    }
    const presetStatus = key.match(/^Agent permissions preset: ([^,]+), (.+)$/);
    if (presetStatus && dictionary['Agent permissions preset: {preset}, {reason}'] && typeof dictionary[presetStatus[2]] === 'string') {
      const preset = typeof dictionary[presetStatus[1]] === 'string' ? dictionary[presetStatus[1]] : presetStatus[1];
      return fill(dictionary['Agent permissions preset: {preset}, {reason}'], { preset, reason: dictionary[presetStatus[2]] });
    }
    const elapsed = key.match(/^(Worked|Running) for (\d+[dhms](?: \d+[dhms])*)(?: · (\d+) updates?)?$/);
    if (elapsed) {
      const unitMap = { d: '天', h: '小时', m: '分', s: '秒' };
      const formatDuration = raw => raw.split(' ').map(part => {
        const [, num, unit] = part.match(/^(\d+)([dhms])$/);
        return `${num} ${unitMap[unit]}`;
      }).join(' ');
      if (elapsed[1] === 'Worked' && elapsed[3] && dictionary['Worked for {duration} · {count} updates']) {
        return fill(dictionary['Worked for {duration} · {count} updates'], { duration: formatDuration(elapsed[2]), count: elapsed[3] });
      }
      const template = dictionary[elapsed[1] + ' for {duration}'];
      if (!elapsed[3] && template) return fill(template, { duration: formatDuration(elapsed[2]) });
    }
    const quota = key.match(/^(You have used some of your (?:weekly|5-hour) limit, it will fully refresh in )(.+)\.$/);
    if (!quota) return null;
    const template = dictionary[quota[1] + '{time}.'];
    if (!template || !/^\d+ (?:days?|hours?|minutes?|seconds?)(?:, \d+ (?:days?|hours?|minutes?|seconds?))*$/.test(quota[2])) return null;
    const parts = quota[2].split(', ').map(part => {
      const [, number, unit] = part.match(/^(\d+) (\w+)$/);
      return dictionary['{count} ' + unit]?.replace('{count}', number);
    });
    return parts.every(Boolean) ? template.replace('{time}', parts.join('、')) : null;
  }
  function lookup(key) {
    if (typeof dictionary[key] === 'string') return dictionary[key];
    if (misses.has(key) || !/[A-Za-z]/.test(key)) return null;
    const result = matchDynamic(key);
    if (result == null) {
      if (misses.size >= 1000) misses.clear();
      misses.add(key);
    }
    return result;
  }
  function translateText(node) {
    if (ignoredElement(node.parentElement)) return;
    const raw = node.nodeValue;
    if (texts.get(node)?.translated === raw) return;
    const key = raw?.trim();
    const value = key && lookup(key);
    if (!value || value === key) return;
    const translated = raw.replace(key, value);
    texts.set(node, { original: raw, translated });
    node.nodeValue = translated;
  }
  function translateElement(element) {
    if (ignoredElement(element)) return;
    for (const name of ['placeholder', 'title', 'aria-label']) {
      const original = element.getAttribute(name);
      if (attributes.get(element)?.get(name)?.translated === original) continue;
      const key = original?.trim();
      const value = key && lookup(key);
      if (!value || value === key) continue;
      const translated = original.replace(key, value);
      if (!attributes.has(element)) attributes.set(element, new Map());
      attributes.get(element).set(name, { original, translated });
      element.setAttribute(name, translated);
    }
  }
  function translate(root) {
    if (!enabled || !root) return;
    if (root.nodeType === 3) return translateText(root);
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.nodeType === 1) translateElement(root);
    for (const element of root.querySelectorAll('[placeholder],[title],[aria-label]')) translateElement(element);
    const walker = document.createTreeWalker(root, window.NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) translateText(walker.currentNode);
  }
  let lastPrune = 0;
  const observer = new window.MutationObserver(mutations => {
    let hasRemoved = false;
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        if (mutation.removedNodes?.length) hasRemoved = true;
        for (const node of mutation.addedNodes) translate(node);
      }
      if (mutation.type === 'characterData') translateText(mutation.target);
      if (mutation.type === 'attributes') translateElement(mutation.target);
    }
    // Removed conversation nodes should not remain retained throughout long sessions,
    // without scanning the entire map on every streaming token mutation.
    const now = Date.now();
    if (hasRemoved && (now - lastPrune >= 2000 || texts.size > 2000)) {
      lastPrune = now;
      for (const node of texts.keys()) if (!node.isConnected) texts.delete(node);
      for (const element of attributes.keys()) if (!element.isConnected) attributes.delete(element);
    }
  });
  const runtime = {
    dispose() {
      observer.disconnect();
      for (const [node, record] of texts) {
        if (node.nodeValue === record.translated) node.nodeValue = record.original;
      }
      for (const [element, records] of attributes) {
        for (const [name, record] of records) {
          if (element.getAttribute(name) === record.translated) element.setAttribute(name, record.original);
        }
      }
      texts.clear();
      attributes.clear();
      misses.clear();
      if (window.__easyagI18n === runtime) delete window.__easyagI18n;
    }
  };
  window.__easyagI18n = runtime;
  if (enabled) {
    translate(document.body || document.documentElement);
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['placeholder', 'title', 'aria-label'] });
  }
  return runtime;
}

module.exports = { DICT_FILES, loadDictionary, installI18n };
