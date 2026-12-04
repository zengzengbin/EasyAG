// 托盘“切换账号”菜单：后台把账号列表推给原生外壳；外壳弹确认框后，把切号请求写回后台的标准输入。

const MAX_ID_LENGTH = 200;
const MAX_NOTICE_LENGTH = 300;

// 菜单只需要 id、显示名和是否当前账号；不带任何凭证字段。
function trayItems(state) {
  if (!state?.supported || !Array.isArray(state.accounts)) return [];
  return state.accounts.map(account => {
    const alias = typeof account.alias === 'string' && account.alias.trim() ? account.alias.trim() : '';
    return {
      id: String(account.id),
      label: alias ? `${alias}（${account.email}）` : String(account.email || account.id),
      active: Boolean(account.active)
    };
  });
}

// 外壳写来的一行：旧版的纯文本 quit，或 JSON 命令。认不出的一律忽略。
function parseHostLine(line) {
  const text = String(line || '').trim();
  if (text === 'quit') return { cmd: 'quit' };
  if (!text.startsWith('{')) return null;
  let message;
  try { message = JSON.parse(text); } catch { return null; }
  if (message?.cmd === 'switch_account' && typeof message.id === 'string' && message.id && message.id.length <= MAX_ID_LENGTH) {
    return { cmd: 'switch_account', id: message.id };
  }
  return null;
}

// 提示框只放一句能看懂的话：凭据脚本失败时错误里带着整段 PowerShell 命令和输出，只取其中的关键报错。
function noticeText(error) {
  const text = String(error || '未知错误');
  if (!text.startsWith('Command failed:')) return text.length > MAX_NOTICE_LENGTH ? `${text.slice(0, MAX_NOTICE_LENGTH)}…` : text;
  const reason = text.match(/([A-Za-z]+ (?:transform )?failed, error \d+)/)?.[1];
  return reason ? `读写账号凭据失败（${reason}），档案可能已损坏或不属于当前 Windows 用户。` : '读写账号凭据失败，详情见运行日志。';
}

// 列表变了才推送；账号事件密集时合并成一次。
function createTraySync({ listAccounts, send, delayMs = 300 }) {
  let last = '';
  let timer = null;
  async function push(state) {
    const items = trayItems(state || await listAccounts());
    const key = JSON.stringify(items);
    if (key === last) return false;
    last = key;
    send(items);
    return true;
  }
  return {
    push,
    schedule() {
      clearTimeout(timer);
      timer = setTimeout(() => { void push().catch(() => {}); }, delayMs);
      timer.unref?.();
    },
    dispose() { clearTimeout(timer); }
  };
}

module.exports = { trayItems, parseHostLine, noticeText, createTraySync };
