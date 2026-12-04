// 面板用的线条小图标：24×24 画布、跟随文字颜色，替代各系统显示不一的表情和符号。
const SVG = 'http://www.w3.org/2000/svg';

const PATHS = {
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  monitor: 'M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M8 20h8 M12 16v4',
  code: 'M9 8l-4 4 4 4 M15 8l4 4-4 4',
  play: 'M8 5.5v13l10-6.5z',
  loader: 'M21 12a9 9 0 1 1-6.2-8.6',
  dot: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z',
  retry: 'M3 12a9 9 0 0 1 15.5-6.2L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15.5 6.2L3 16 M3 21v-5h5',
  alert: 'M12 3l10 18H2z M12 10v4 M12 17.5v.01',
  user: 'M12 4a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M4 21a8 8 0 0 1 16 0',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-up': 'M6 15l6-6 6 6',
  'chevron-right': 'M9 6l6 6-6 6',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  x: 'M6 6l12 12 M18 6L6 18'
};
// 实心图形；其余都是描边线条。
const FILLED = new Set(['play', 'dot']);

export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `ico ico-${name}`);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', PATHS[name] || '');
  if (FILLED.has(name)) path.setAttribute('fill', 'currentColor');
  else {
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', name === 'more' ? '3' : '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
  }
  svg.appendChild(path);
  return svg;
}

// 把元素里的内容换成指定图标（同名时不重画）。
export function setIcon(target, name) {
  if (!target || target.dataset.icon === name && target.firstElementChild) return;
  target.dataset.icon = name;
  target.replaceChildren(icon(name));
}

// 页面里写 <span data-icon="名称"></span> 的位置，初始化时统一画上图标。
export function hydrateIcons(root = document) {
  for (const target of root.querySelectorAll('[data-icon]')) {
    if (!target.firstElementChild) target.replaceChildren(icon(target.dataset.icon));
  }
}
