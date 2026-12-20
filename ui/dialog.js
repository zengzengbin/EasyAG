// 面板自有的表单弹窗、行内菜单与轻提示；只用 textContent 写入，账号数据不会被当成 HTML 解析。
const element = id => document.getElementById(id);
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled)';

let activeDialog = null;

function closeDialog(result) {
  if (!activeDialog) return;
  const { resolve, opener } = activeDialog;
  activeDialog = null;
  element('formModal').style.display = 'none';
  if (opener?.isConnected) opener.focus?.({ preventScroll: true });
  resolve(result);
}

// fields: [{ name, label, value, placeholder, maxLength, multiline }]
// validate(values) 返回 false 时确认按钮保持禁用。取消返回 null，确认返回 { [name]: value }。
export function openDialog({ title, message = '', fields = [], confirmText = '确定', danger = false, validate = null }) {
  closeDialog(null);
  closeMenu();
  const modal = element('formModal');
  const form = element('formModalForm');
  const body = element('formModalFields');
  const confirmBtn = element('formModalConfirm');
  element('formModalTitle').textContent = title;
  const desc = element('formModalDesc');
  desc.textContent = message;
  desc.style.display = message ? '' : 'none';
  confirmBtn.textContent = confirmText;
  confirmBtn.classList.toggle('danger', danger);
  body.replaceChildren();
  for (const field of fields) {
    const label = document.createElement('label');
    label.className = 'predictive-field';
    const caption = document.createElement('span');
    caption.className = 'predictive-field-label';
    caption.textContent = field.label;
    const input = document.createElement(field.multiline ? 'textarea' : 'input');
    if (!field.multiline) input.type = 'text';
    else input.rows = 2;
    input.className = 'predictive-input form-input';
    input.name = field.name;
    input.value = field.value || '';
    input.placeholder = field.placeholder || '';
    if (field.maxLength) input.maxLength = field.maxLength;
    input.spellcheck = false;
    input.autocomplete = 'off';
    label.append(caption, input);
    body.appendChild(label);
  }
  const values = () => Object.fromEntries([...body.querySelectorAll('[name]')].map(input => [input.name, input.value]));
  const refresh = () => { confirmBtn.disabled = validate ? !validate(values()) : false; };
  form.oninput = refresh;
  form.onsubmit = event => {
    event.preventDefault();
    if (!confirmBtn.disabled) closeDialog(values());
  };
  refresh();
  return new Promise(resolve => {
    activeDialog = { resolve, opener: document.activeElement };
    modal.style.display = 'flex';
    // 危险操作默认聚焦取消，避免回车误删。
    const first = body.querySelector('[name]');
    if (first) { first.focus(); first.select?.(); }
    else (danger ? element('formModalCancel') : confirmBtn).focus();
  });
}

export function confirmDialog(options) {
  return openDialog(options).then(result => result !== null);
}

let activeMenu = null;

export function closeMenu(refocus = false) {
  if (!activeMenu) return;
  const { menu, anchor } = activeMenu;
  activeMenu = null;
  menu.remove();
  anchor.setAttribute('aria-expanded', 'false');
  if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
}

// items: [{ label, danger, onSelect }]，菜单挂在 body 上用固定定位，不会被面板裁切。
export function openMenu(anchor, items) {
  const toggling = activeMenu?.anchor === anchor;
  closeMenu();
  if (toggling) return;
  const menu = document.createElement('div');
  menu.className = 'row-menu';
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-menu-item' + (item.danger ? ' danger' : '');
    button.setAttribute('role', 'menuitem');
    button.textContent = item.label;
    button.addEventListener('click', () => { closeMenu(true); item.onSelect(); });
    menu.appendChild(button);
  }
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const below = rect.bottom + 4 + menu.offsetHeight <= window.innerHeight;
  menu.style.top = `${below ? rect.bottom + 4 : Math.max(4, rect.top - 4 - menu.offsetHeight)}px`;
  menu.style.left = `${Math.max(4, Math.min(rect.right, window.innerWidth - 4) - menu.offsetWidth)}px`;
  anchor.setAttribute('aria-expanded', 'true');
  activeMenu = { menu, anchor };
  menu.querySelector('button').focus({ preventScroll: true });
}

const TOAST_LIMIT = 3;

export function toast(message, kind = 'ok') {
  const stack = element('toastStack');
  if (!stack || !message) return;
  const text = String(message);
  // 同一句话连续出现时只刷新，不堆叠。
  for (const old of stack.children) if (old.textContent === text) old.remove();
  const item = document.createElement('div');
  item.className = `toast toast-${kind}`;
  item.textContent = text;
  stack.appendChild(item);
  while (stack.children.length > TOAST_LIMIT) stack.firstElementChild.remove();
  setTimeout(() => item.remove(), kind === 'error' ? 6000 : 3500);
}

export function setupDialogs() {
  for (const id of ['formModalClose', 'formModalCancel']) element(id).addEventListener('click', () => closeDialog(null));
  const modal = element('formModal');
  // 按下和松开都在遮罩上才算点空白处，避免在输入框里拖选文字时误关。
  let pressedBackdrop = false;
  modal.addEventListener('mousedown', event => { pressedBackdrop = event.target === modal; });
  modal.addEventListener('click', event => { if (event.target === modal && pressedBackdrop) closeDialog(null); });
  // 捕获阶段处理：弹窗/菜单打开时 Esc 只关最上层，不连带关掉下面的引导弹窗。
  document.addEventListener('keydown', event => {
    if (activeMenu) {
      const buttons = [...activeMenu.menu.querySelectorAll('button')];
      const index = buttons.indexOf(document.activeElement);
      if (event.key === 'Escape') { closeMenu(true); event.preventDefault(); event.stopPropagation(); }
      else if (event.key === 'Tab') closeMenu(true);
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        buttons[(index + step + buttons.length) % buttons.length].focus();
        event.preventDefault();
      }
      return;
    }
    if (!activeDialog) return;
    if (event.key === 'Escape') { closeDialog(null); event.preventDefault(); event.stopPropagation(); }
    else if (event.key === 'Tab') {
      const targets = [...modal.querySelectorAll(FOCUSABLE)];
      const edge = event.shiftKey ? targets[0] : targets[targets.length - 1];
      if (document.activeElement === edge || !modal.contains(document.activeElement)) {
        (event.shiftKey ? targets[targets.length - 1] : targets[0]).focus();
        event.preventDefault();
      }
    }
  }, true);
  document.addEventListener('mousedown', event => {
    if (activeMenu && !activeMenu.menu.contains(event.target) && !activeMenu.anchor.contains(event.target)) closeMenu();
  });
  window.addEventListener('resize', () => closeMenu());
  document.addEventListener('scroll', event => {
    if (activeMenu && event.target.contains?.(activeMenu.anchor)) closeMenu();
  }, true);
}
