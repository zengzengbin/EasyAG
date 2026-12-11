# EasyAG v4.3.0 (Windows x64)

[简体中文](#简体中文) · [English](#english)

---

## 简体中文

### 新增与改进（相对 v4.2.0）

- **账号区改版**：当前账号以卡片显示 Claude/GPT 与 Gemini 的 5 小时、每周额度条和重置倒计时；弹窗、菜单、文件选择换成自有界面，字号与图标统一。
- **切号更顺手**：支持右键托盘图标直接切换（带确认框）；切换期间锁住启动按钮，Antigravity 未运行时切号后自动启动。
- **已归档会话清理**：按磁盘占用列出已归档会话与孤儿产物，勾选并二次确认后彻底删除；置顶、星标、运行中和当前打开的会话受保护。
- **缓存命中率**：上下文详情卡显示最近一次请求的缓存命中情况。
- **更省内存**：窗口藏进托盘 3 分钟后释放界面进程；外壳进程不再加载系统输入法。
- **汉化扩充**：词条增至 5500 条。
- **清理**：移除遗留的热更新代码与无关脚本。

### 下载与安装

下载 `EasyAG-v4.3.0-windows-x64.zip`，解压到可写目录后运行 `EasyAntigravity.exe`。请完整保留同级目录中的 `WebView2Loader.dll`、`easyag-node.exe` 和 `backend\`。账号与设置保存在用户目录，直接覆盖升级即可。

---

## English

### What's new since v4.2.0

- **Redesigned account area**: quota cards with 5-hour and weekly bars and reset countdowns for Claude/GPT and Gemini; in-app dialogs, menus and native file pickers; consistent typography and icons.
- **Easier switching**: switch from the tray menu (with confirmation); the launch button stays locked during a switch, and Antigravity starts automatically afterwards.
- **Archived conversation cleanup**: lists archived conversations and orphaned artifacts by disk usage and permanently deletes the ones you confirm; pinned, starred, running and open chats are protected.
- **Cache hit rate** of the latest request in the context detail card.
- **Lower memory use**: the UI is released after 3 minutes in the tray; the native shell no longer loads input methods.
- **5,500 localization entries**.
- Removed leftover hot-update code and unrelated scripts.

### Installation

Download `EasyAG-v4.3.0-windows-x64.zip`, extract everything to a writable folder, and run `EasyAntigravity.exe` (keep `WebView2Loader.dll`, `easyag-node.exe` and `backend\` alongside). Accounts and settings live in your user profile, so you can upgrade in place.
