// 面板用的线条小图标：24×24 画布、统一 1.85px 描边、跟随文字颜色（遵循 Apple SF Symbols 视觉一致原则）。
const SVG = 'http://www.w3.org/2000/svg';

const PATHS = {
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M12 2.5v2 M12 19.5v2 M5.3 5.3l1.4 1.4 M17.3 17.3l1.4 1.4 M2.5 12h2 M19.5 12h2 M5.3 18.7l1.4-1.4 M17.3 6.7l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  monitor: 'M4.5 4.5h15a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2z M8.5 20h7 M12 17v3',
  code: 'M9 8l-4 4 4 4 M15 8l4 4-4 4',
  play: 'M8 5.5v13l10-6.5z',
  loader: 'M21 12a9 9 0 1 1-6.2-8.6',
  dot: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z',
  retry: 'M3.5 12a8.5 8.5 0 0 1 14.8-5.7L20.5 8.5 M20.5 3.5v5h-5 M20.5 12a8.5 8.5 0 0 1-14.8 5.7L3.5 15.5 M3.5 20.5v-5h5',
  alert: 'M12 3.5l9.5 17h-19z M12 10v4 M12 17.2v.01',
  user: 'M12 4.5a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M4.5 20.5a7.5 7.5 0 0 1 15 0',
  users: 'M9 5.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 1 0 0-7z M3 19.5a6 6 0 0 1 12 0 M16.5 6.8a3 3 0 0 1 0 5.6 M21 19.5a5 5 0 0 0-3.5-4.7',
  sparkles: 'M12 3l2.1 5.6L19.5 11l-5.4 2.4L12 19l-2.1-5.6L4.5 11l5.4-2.4z M18.5 4.5v3 M17 6h3 M5.5 16.5v2.5 M4.25 17.75h2.5',
  chart: 'M4 19.5h16 M7 16v-5 M12 16V7 M17 16v-8.5',
  sliders: 'M4 7h4 M12 7h8 M10 5a2 2 0 1 0 0 4a2 2 0 1 0 0-4z M4 17h10 M18 17h2 M16 15a2 2 0 1 0 0 4a2 2 0 1 0 0-4z M4 12h7 M15 12h5 M13 10a2 2 0 1 0 0 4a2 2 0 1 0 0-4z',
  terminal: 'M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 17V7A1.5 1.5 0 0 1 4 5.5z M7.5 10l3 2.5-3 2.5 M13 15h4',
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
    path.setAttribute('stroke-width', name === 'more' ? '2.8' : '1.85');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
  }
  svg.appendChild(path);
  return svg;
}

// 把元素里的内容换成指定图标（同名时不重画）。
export function setIcon(target, name) {
  if (!target || (target.dataset.icon === name && target.firstElementChild)) return;
  target.dataset.icon = name;
  target.replaceChildren(icon(name));
}

// 页面里写 <span data-icon="名称"></span> 的位置，初始化时统一画上图标。
export function hydrateIcons(root = document) {
  for (const target of root.querySelectorAll('[data-icon]')) {
    if (!target.firstElementChild) target.replaceChildren(icon(target.dataset.icon));
  }
}
