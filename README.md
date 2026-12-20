<p align="center">
  <img src="assets/logo-128.png" width="88" alt="EasyAG">
</p>

<h1 align="center">EasyAG</h1>

<p align="center">
  <strong>Antigravity 多账号一键切换 · 双池实时额度 · Skill 统计 · 聊天预测输入 · 本机 Token 账本 · 可逆汉化 · 上下文圆环</strong><br>
  <strong>Multi-Account Switcher · Live Quota · Skill Analytics · Predictive Input · Token Ledger · Reversible Localization · Context Ring</strong><br>
  Windows 10/11 x64 · Portable / 便携版
</p>

<p align="center">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D6?logo=windows">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
  <a href="https://github.com/zengzengbin/EasyAG/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/zengzengbin/EasyAG?display_name=tag"></a>
</p>

<p align="center">
  <a href="#简体中文"><strong>简体中文</strong></a> · <a href="#english"><strong>English</strong></a>
</p>

> EasyAG 是基于 MIT 开源项目 [EasyAntigravity](https://github.com/DSDS-CMHL/EasyAntigravity) 二次开发的 Windows 个人增强便携版，与 Google 官方无关。<br>
> EasyAG is a Windows-only personal fork based on the MIT-licensed [EasyAntigravity](https://github.com/DSDS-CMHL/EasyAntigravity) project and is not affiliated with Google.

![EasyAG v5.0.0 Dashboard](assets/screenshot-panel.png)

<details>
<summary>深色主题 / Dark Theme</summary>
<p><img src="assets/screenshot-panel-dark.png" width="520" alt="EasyAG Dark Theme"></p>
</details>

---

## 简体中文

### 这是什么

EasyAG 是专为 **Antigravity（桌面版 & IDE 版）** 打造的 Windows 便携启动器与增强面板：把多个 Google 账号保存为本机 **DPAPI 加密档案**，需要时一键停净并切换；提供手动触发的**双池实时额度显示**、**AG 聊天框下一步预测输入（Ghost Text）**、**本机全历史 Token 累加账本**、**可逆界面汉化**以及**增量上下文监控圆环**。所有凭据与统计均留在本机，不做额度池化、不做 Token API 中继、不自动换号。

### 核心功能

#### 1. 多账号一键切换与实时额度
- **DPAPI 加密档案**：将当前登录的 Antigravity 账号加密保存到本地（`Windows CurrentUser DPAPI`），明文头仅存邮箱、别名、备注、时间戳与 `refreshHash`，Token 不落明文；兼容 AG 2.33+ 无内嵌邮箱的新版凭证。
- **干净切换**：切换时自动停净 Antigravity 与后台语言服务（防止旧守护进程把旧凭证写回），写入目标凭证后自动重启。
- **双池实时额度**：点击「刷新额度」按账号查询 `Claude/GPT 周 N%` 与 `Gemini 周 N%` 双框着色徽章，悬停可看 `5h` / `每周` 剩余百分比与重置时间；支持免 TUN 本地代理隧道，内置 60s 冷却保护，无后台轮询。
- **托盘直接切换**：右键托盘图标 →「切换账号」，确认后自动停净并以新账号重启。
- **导入与导出**：支持导出/导入账号 JSON 备份（**导出文件包含明文登录凭证，严禁分享给他人**）。

#### 2. AG 聊天预测输入（Ghost Text）
- **外部轻量模型驱动（本机直连优先）**：支持接入任意 OpenAI 兼容 `/chat/completions` 接口（如 OpenAI、DeepSeek、SiliconFlow、各类聚合网关或本地 Ollama），可配置思考强度 `reasoning_effort`（`none / minimal / low / medium / high`）并支持一键连通性测试；默认走**本机直连优先 + 3s 握手超时自动回退本地代理**（国内可达接口免绕代理更快更省流，海外受阻接口自动记忆代理路由）；API Key 独立保存在本机 `predictive-secret.json`，永不注入页面 DOM 或写入日志。
- **无侵入与多会话并行友好**：仅在对话**刚完成回复**时触发一次预测（翻阅历史旧会话静默跳过不耗费 Token，等待子 Agent / 后台任务期间自动避让），严格隔离左侧边栏并行运行会话干扰，支持后台长对话完成后切回正常预测；以独立 Shadow DOM 浮层渲染浅灰建议词——按 `Tab` 一键填入输入框，按 `Esc` 忽略。

#### 3. 本机 Skill 与 Token 持久化累加账本
- **全局自定义 Skill 调用统计**：只读扫描 `~/.gemini/config/skills/` 与 `transcript.jsonl`，同时统计显式 `/skill` 与自动读取 `SKILL.md` 调用（同轮自动去重、按 frontmatter `name` 归一化），提供 7 天 / 30 天 / 全部时间窗口、未调用技能折叠清单以及只增不减账本 `skill-usage-ledger.json`（零对话正文落盘）。
- **只增不减 Token 账本**：只读解析本机 `%USERPROFILE%\.gemini\antigravity\brain` 下的 `transcript.jsonl` 用量（全账号本机汇总，零对话正文落盘）；采用持久化累加账本 `token-usage-ledger.json`，即使日后手动清理或删除 `brain` 目录，已入账历史统计依然完整保留。
- **二级模型与近 30 天趋势**：按模型底座（如 `Gemini 4 Carbon`、`Claude Opus 5.5`）全量合并，点击模型行可展开 `XHigh / High / Medium / Low` 等思考强度二级分布；「按天汇总」展示近 30 天明细，支持面板顶栏吸顶与多级独立收起。

#### 4. 可逆汉化与增量上下文圆环
- **可逆中文界面**（桌面版）：通过 CDP 动态翻译 7,870 条界面词条与高频动态模板（覆盖 AG 2.42 主界面、设置子页与插件市场），代码块与编辑区严格豁免，流式输出自动防抖清理；关闭开关即时还原英文，不修改任何安装文件。
- **增量上下文圆环**（桌面版 & IDE 版）：8 条尾部锚点增量采样（稳态耗时约 `11ms`），实时展示上下文占用百分比、模型输出速度（`tok/s`）以及会话**自动压缩次数**（`已压缩 N 次`）。

#### 5. 启动预检、闲置会话归档与进程治理
- **免 TUN 代理与端口预检**：支持 `7890` / `7897` / `10808` 及自定义本地 HTTP 代理端口；启动前先 TCP 探测 `127.0.0.1:<端口>`（1s 超时），代理未开时立即弹窗拦截并提示本机可用端口。
- **闲置会话自动软归档**：在「链路与界面」提供 `关闭（默认） / 7天 / 14天 / 30天` 四挡可选及「立即整理」按钮；仅在启动连接、切号重连或手动触发时调用官方本地 `ConversationService` 按最后更新时间软归档超期会话（无常驻后台轮询，强制豁免置顶、星标、运行中及当前正打开的对话，可在 AG「已归档」筛选中随时恢复，不影响持久化 Token 账本）。
- **已归档会话彻底清理**：按磁盘占用列出已归档会话，手动勾选并二次确认后删除（置顶、星标、运行中与当前打开的会话受保护）。
- **后台省内存与窗口记忆**：默认 `1040×720` 并跨重启记住窗口大小/位置；最小化或关闭藏进托盘 30 秒后自动释放 WebView2 界面进程内存并修剪工作集，重新打开时自动重建。
- **彻底退出清理与日志瘦身**：关闭主窗口默认驻留系统托盘；通过托盘「退出应用」退出时，连带清理同安装目录的 `Antigravity.exe`（含脱离父进程的孤儿 `sidecar_sdk`）与 `language_server*.exe`；仅在 AG 未运行时自动清理 `%APPDATA%\Antigravity\logs` 下超过 64MB 的 `.log` 文件。

**EasyAG v5** 的后端已完全使用 Rust：账号凭据、进程管理、CDP、网络请求、统计与编排均不再依赖 Node。启动器面板仍通过 Tauri WebView 展示，以便保留现有桌面交互与 AG 页面增强能力。

### 明确不做

- ❌ **不池化额度 / 不自动换号**：无额度耗尽自动 failover 或后台轮换。
- ❌ **不做多账号 API 中继**：不把 Antigravity 账号封装成对外 API 服务。
- ❌ **不支持同时多开账号**：同一时刻仅运行单个 Antigravity 实例。
- ❌ **无自动更新 / 不接入上游热更新通道**。
- ❌ **仅支持 Windows 10/11 x64**（不提供 macOS / Linux 版本）。

### 下载与安装

1. 从 [GitHub Releases](https://github.com/zengzengbin/EasyAG/releases/tag/v5.0.0) 下载 `EasyAG-5.0.0-windows-x64.zip`。
2. 解压到任意可写目录（如 `D:\EasyAG`），**请勿直接在压缩包内双击运行**。
3. 确认解压目录包含以下完整同级文件：

   ```text
   EasyAG/
   ├─ EasyAntigravity.exe
   ├─ WebView2Loader.dll（如有）
   ├─ README.md
   ├─ RELEASE_NOTES.md
   ├─ LICENSE
   └─ THIRD-PARTY-NOTICES.md
   ```

4. 双击运行 `EasyAntigravity.exe`。

> **运行环境要求**：Windows 10 / 11 x64，以及 Microsoft Edge WebView2 Runtime（Windows 10/11 通常已自带；若缺失请从 [微软官网](https://developer.microsoft.com/microsoft-edge/webview2/) 安装）。无需安装 Node.js、Rust 或 Python。如果压缩包附带 `WebView2Loader.dll`，请保留在程序同级目录。
>
> **关于 SmartScreen 提示**：本开源便携包未做商业代码签名，首次运行若弹出 Windows SmartScreen 提示，可核对 Release 页面公布的 SHA-256 后点击「更多信息 → 仍要运行」。

### 快速开始

1. 打开 EasyAG，选择启动目标（桌面版 / IDE 版）及本地代理端口（无代理环境可关闭「免 TUN 进程代理」）。
2. 点击 **「启动 Antigravity」**，在 Antigravity 内完成 Google 账号登录。
3. 回到 EasyAG「账号矩阵」，点击 **「保存当前」** 将该账号存为加密档案。
4. 需要添加新账号时，点击 **「添加账号」** 按引导切换登录并保存；之后点账号右侧「切换」即可一键切号（也可右键托盘图标 →「切换账号」），点底部 **「刷新额度」** 查看各账号周剩余百分比。
5. 如需启用聊天预测输入：展开「链路与界面」，点击「AG 聊天预测输入」右侧 **「设置」**，填入兼容接口地址、模型名与 API Key，点击「测试连接」通过后保存并打开开关即可。

> **注意**：汉化、上下文圆环与聊天预测输入均需由 EasyAG 启动 Antigravity 才能挂载 CDP 注入；若 Antigravity 已在外部提前打开，请点击「清理并重新启动」。

### 安全与隐私说明

- 所有用户数据保存在 `%LOCALAPPDATA%\com.easyag.launcher.tauri\`：
  - `accounts/*.agprofile`：Windows DPAPI（CurrentUser）加密的账号凭证档案；
  - `predictive-secret.json`：预测输入模型 API Key（不出后端、不入页面 DOM、不进日志）；
  - `token-usage-ledger.json`：仅保存按天与按模型的聚合数值统计，**不保存任何对话文本或文件路径**。
- 多账号切换虽仅在本机操作凭证，仍可能涉及 Google 服务条款限制；请仅管理个人自有账号并自行评估风险。

### 本地开发与构建

环境要求：Node.js 22+、Rust 工具链（Windows MSVC 或 MinGW-w64 GNU）与 Microsoft Edge（用于无头浏览器回归测试）。

```powershell
# 安装依赖并执行全量语法与单元测试
npm ci
npm run check
npm test

# Rust 后端测试与原生构建（先准备嵌入的 WebView 资源）
node scripts/prepare-tauri.cjs x86_64-pc-windows-gnu
cargo test --manifest-path src-tauri/Cargo.toml
cargo build --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu

# 运行真实 Edge 无头浏览器回归（启动器 / 桌面上下文与预测 / IDE Trusted Types）
node test/launcher-browser.cjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
node test/context-browser.cjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
node test/context-browser.cjs --ide "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
```

构建原生便携壳（MinGW-w64 GNU 示例）：

```powershell
node scripts/prepare-tauri.cjs x86_64-pc-windows-gnu
cd src-tauri
cargo build --release --target x86_64-pc-windows-gnu
```

---

## English

### Overview

**EasyAG** is a portable Windows launcher and companion dashboard for **Antigravity (Desktop & IDE)**. It lets you save multiple Google accounts as **Windows DPAPI-encrypted local profiles** for one-click clean switching, and enhances your workflow with **manual dual-pool live quota badges**, **ghost-text predictive chat input**, **a persistent local Token usage ledger**, **reversible Chinese UI localization**, and **an incremental context monitor ring**. Everything runs locally on your machine — no quota pooling, no token relay server, and no automatic account rotation.

### Key Features

#### 1. One-Click Multi-Account Switching & Live Quota
- **DPAPI-Encrypted Profiles**: Stores Antigravity login credentials encrypted under `Windows CurrentUser DPAPI`. Plaintext headers contain only email, alias, note, timestamps, and `refreshHash` — never raw tokens. Fully compatible with AG 2.33+ email-less credentials.
- **Clean Switch Orchestration**: Automatically stops Antigravity and its background language server before writing the target credential (preventing live daemons from overwriting the token back), then relaunches Antigravity seamlessly.
- **Dual-Pool Live Quota Chips**: Click **Refresh Quota (`刷新额度`)** to query each account's `Claude/GPT` and `Gemini` weekly remaining percentages with color-coded badges (`>50%` green / `20–50%` amber / `≤20%` red) and hover tooltips showing `5h` + `weekly` windows and reset times. Supports local HTTP CONNECT proxies and enforces a 60s cooldown with zero background polling.
- **Tray Switching**: Right-click the tray icon, pick an account, confirm, and EasyAG restarts Antigravity with it.
- **Profile Backup**: Import and export profiles as JSON (**exported JSON files contain live credentials — store them securely and never share them**).

#### 2. Predictive Chat Input (Ghost Text)
- **Bring Your Own Lightweight Model (Direct-First Routing)**: Connect any OpenAI-compatible `/chat/completions` endpoint (OpenAI, DeepSeek, SiliconFlow, API gateways, or local Ollama) with configurable `reasoning_effort` (`none / minimal / low / medium / high`) and built-in connection testing. Uses **direct-first routing with sticky 3s-handshake fallback to your local proxy** so domestic/CDN-reachable endpoints respond faster without proxy overhead. Your API key is isolated in `predictive-secret.json` and never exposed to AG's DOM or logs.
- **Non-Intrusive & Parallel-Safe Overlay**: Fires at most once per newly completed assistant turn (skipping older historical chats and yielding while subagents or background tasks run), and isolates panel scope so parallel conversations running in the sidebar never block the active chat. Press `Tab` to accept into the composer or `Esc` to dismiss.

#### 3. Persistent Local Skill & Token Ledgers
- **Global Custom Skill Analytics**: Read-only scan of `~/.gemini/config/skills/` and `transcript.jsonl`, counting both explicit `/skill` and automatic `SKILL.md` reads with per-turn deduplication, frontmatter `name` normalization, 7d/30d/all-time windows, collapsible unused skills, and append-only `skill-usage-ledger.json`.
- **Monotonic Token Ledger**: Read-only parser over local `%USERPROFILE%\.gemini\antigravity\brain` `transcript.jsonl` logs across all accounts on the device. Persists aggregated counts in `token-usage-ledger.json` (zero conversation text saved), preserving historical totals even after you clean up or delete `brain` directories.
- **2-Level Model & Effort Breakdown**: Aggregates usage by base model family (e.g., `Gemini 4 Carbon`, `Claude Opus 5.5`) with expandable reasoning-effort tiers (`XHigh / High / Medium / Low`), plus a recent 30-day daily summary and sticky collapsible headers.

#### 4. Reversible Localization & Incremental Context Ring
- **Reversible Chinese UI** (Desktop): Dynamically translates 7,870 UI strings and dynamic templates (AG 2.42 settings, plugins, and chat UI) via CDP while strictly excluding code blocks, editors, and terminal areas; toggling off restores original English text instantly without touching installation files.
- **Incremental Context Ring** (Desktop & IDE): Tail-anchored incremental trajectory sampling (~`11ms` steady-state) displaying context window usage %, generation speed (`tok/s`), and automatic **context compaction count**.

#### 5. Launch Preflight, Auto-Archive & Process-Tree Hygiene
- **TUN-Free Proxy & Port Preflight**: Passes local HTTP proxy flags (`7890` / `7897` / `10808` / custom) to Antigravity after verifying `127.0.0.1:<port>` via a 1s TCP preflight probe — blocking broken launches upfront if your proxy client isn't running.
- **Optional Inactive Conversation Auto-Archive**: Choose `Off (default) / 7d / 14d / 30d` plus a one-click **Organize Now (`立即整理`)** action under *Network & UI*. Soft-archives inactive conversations via local `ConversationService` once on launch/account-switch without background polling — automatically protecting pinned, starred, running, and currently open chats (restorable anytime in AG's *Archived* filter without affecting the Token ledger).
- **Archived Conversation Cleanup**: Lists archived conversations by disk usage and permanently deletes the ones you select, after a second confirmation; pinned, starred, running, and open chats are protected.
- **Low Idle Memory & Window Persistence**: Defaults to `1040×720` and remembers window geometry across restarts; minimizing or closing hides to tray and releases WebView2 memory after 30 seconds while trimming shell working set.
- **Complete Process-Tree Cleanup & Log Pruning**: Closing the main window minimizes EasyAG to the system tray; choosing **Quit** from the tray cleanly terminates `Antigravity.exe` (including orphaned `sidecar_sdk` workers) and `language_server*.exe` under the active installation path. Oversized direct `.log` files (`>64MB` in `%APPDATA%\Antigravity\logs`) are safely pruned only while Antigravity is not running.

### Explicit Non-Goals

- ❌ **No quota pooling or automatic failover** when an account runs out of quota.
- ❌ **No multi-account API proxy/relay server**.
- ❌ **No concurrent multi-instance execution** (Antigravity uses one active credential at a time).
- ❌ **No auto-updater or upstream hot-update channel**.
- ❌ **Windows 10/11 x64 only** (macOS and Linux are not supported).

### Download & Installation

1. Download `EasyAG-5.0.0-windows-x64.zip` from [GitHub Releases](https://github.com/zengzengbin/EasyAG/releases/tag/v5.0.0).
2. Extract the archive to a writable directory (e.g., `D:\EasyAG`). **Do not run directly from inside the ZIP archive.**
3. Keep all extracted files together in the same directory:
   - Keep all extracted files together, including `WebView2Loader.dll` when supplied. No Node runtime or `backend/` directory is shipped.
4. Launch `EasyAntigravity.exe`.

> **System Requirements**: Windows 10 / 11 x64 and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (preinstalled on most Windows 10/11 systems). No Node.js, Rust, or Python installation is needed.
>
> **Windows SmartScreen Note**: Release binaries are unsigned. If SmartScreen prompts "Windows protected your PC", verify the ZIP SHA-256 checksum listed in the Release notes, then click *More info → Run anyway*.

### Quick Start

1. Open EasyAG, pick your launch target (**Desktop** or **IDE**), and select your local proxy port (or disable **TUN-Free Proxy** for direct connections).
2. Click **Launch Antigravity (`启动 Antigravity`)** and sign in to your Google account inside Antigravity.
3. Return to EasyAG and click **Save Current (`保存当前`)** to encrypt and store the profile.
4. Click **Add Account (`添加账号`)** to sign in to additional accounts and save them. Click **Switch (`切换`)** on any saved row, or use the tray menu, to switch accounts in one click, or click **Refresh Quota (`刷新额度`)** to check weekly remaining quota.
5. *(Optional)* Expand **Network & UI (`链路与界面`)** → click **Settings (`设置`)** next to Predictive Input to configure an OpenAI-compatible endpoint, test connectivity, and enable `Tab` ghost-text completions.

> **Important**: Antigravity must be launched through EasyAG for CDP-based enhancements (localization, context ring, predictive input) to attach. If Antigravity is already running externally, click **Clean & Relaunch (`清理并重新启动`)**.

### Security & Privacy

- All user data stays locally under `%LOCALAPPDATA%\com.easyag.launcher.tauri\`:
  - `accounts/*.agprofile` — encrypted via Windows DPAPI (`CurrentUser`);
  - `predictive-secret.json` — stores your predictive model API key locally (never sent to AG's renderer DOM or written to logs);
  - `token-usage-ledger.json` — stores aggregated token counters only, with **zero prompt or conversation text persisted**.
- Switching between multiple accounts may still be subject to Google's Terms of Service. Use only accounts you own and assume responsibility for account usage.

### Development & Building from Source

Prerequisites: Node.js 22+, Rust toolchain (`x86_64-pc-windows-msvc` or `x86_64-pc-windows-gnu`), and Microsoft Edge (for headless browser regressions).

```powershell
npm ci
npm run check
npm test
node scripts/prepare-tauri.cjs x86_64-pc-windows-gnu
cargo test --manifest-path src-tauri/Cargo.toml
cargo build --release --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-gnu
node test/launcher-browser.cjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
node test/context-browser.cjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
node test/context-browser.cjs --ide "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
```

### Credits & License

- Upstream project: [DSDS-CMHL/EasyAntigravity](https://github.com/DSDS-CMHL/EasyAntigravity) (MIT)
- Community localization dictionary contributions including [nicktan @ linux.do](https://linux.do/t/topic/2896116)
- Context monitoring inspiration: [Antigrative Dashboard / AG Pulse](https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard) (MIT)
- Multi-account quota endpoint reference: Antigravity-Manager community research

Licensed under the [MIT License](LICENSE). Third-party notices are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). EasyAG is not affiliated with Google.
