# EasyAG v4.2.0 (Windows x64)

[简体中文](#简体中文) · [English](#english)

---

## 简体中文

EasyAG v4.2.0 Windows x64 便携版发布。在多账号一键切换、可逆汉化与上下文圆环基础上，新增**多账号双池实时额度**、**AG 聊天预测输入**、**本机 Token 持久化累加账本**、**免 TUN 代理启动前端口预检**与**退出进程树彻底清理**。

### 新增与改进（相对 v4.1.0）

- **多账号实时额度双框**：手动点击「刷新额度」按账号直查 `Claude/GPT 周 N%` 与 `Gemini 周 N%` 双框着色标签（悬停查看 5h / 每周剩余比例与重置时间）；支持免 TUN 本地代理 CONNECT 隧道、并行请求加速、`access_token` 内存缓存及 60s 冷却防连点，无后台静默轮询。
- **AG 聊天预测输入（Ghost Text）**：支持接入任意 OpenAI 兼容轻量模型（可配 Base URL、模型名、思考强度 `reasoning_effort` 与独立加密域外的本机密钥 `predictive-secret.json`）；仅在对话刚完成回复时触发预测，于输入框展示浅灰预测词（`Tab` 一键上屏、`Esc` 忽略，手动输入/发送/跨轮自动淘汰旧词，翻阅历史旧会话静默跳过）。
- **本机 Token 持久化累加账本**：只读汇总本机全部账号的 `transcript.jsonl` 用量至持久化累加账本（清理 `brain` 目录不丢历史、零对话正文落盘）；按模型底座全量聚合，点击模型可展开 `XHigh / High / Medium / Low` 思考强度二级分布，「按天汇总」展示近 30 天并支持顶栏吸顶与多级随处收起。
- **上下文圆环增量化与压缩统计**：适配 AG 2.34+ 会话令牌获取；改为 8 条尾部锚点增量采样（稳态耗时 ~11ms），圆环悬停与详情卡片新增会话自动压缩次数（`已压缩 N 次`），切号面板刷新死锁已修复。
- **清爽四面板与进程治理**：默认仅展开「账号矩阵」，其余三面板清爽收起并显示单行状态摘要；开启免 TUN 代理时启动前先 TCP 探测本地代理端口，未就绪即弹窗拦截；退出 EasyAG 时连带清理同安装目录的 `Antigravity.exe`（含孤儿 `sidecar_sdk`）与 `language_server*.exe`。

### 下载与安装

下载 `EasyAG-v4.2.0-windows-x64.zip`，解压到可写目录后运行 `EasyAntigravity.exe`。请完整保留同级目录中的 `WebView2Loader.dll`、`easyag-node.exe` 和 `backend\`。

---

## English

EasyAG v4.2.0 portable release for Windows 10/11 x64. Building on DPAPI-encrypted multi-account switching, reversible Chinese localization, and the context ring, v4.2.0 introduces **dual-pool live quota chips**, **predictive chat ghost-text input**, **a persistent local Token ledger**, **pre-launch proxy port preflight**, and **full process-tree cleanup on exit**.

### Highlights Since v4.1.0

- **Dual-Pool Live Quota Chips**: Manually click "Refresh Quota" (`刷新额度`) to inspect per-account `Claude/GPT` and `Gemini` weekly remaining percentages with color-coded chips and hover tooltips (5h + weekly windows & reset times), local HTTP CONNECT proxy support, parallelized lookup, in-memory token caching, and a 60s cooldown guard (no background polling).
- **Predictive Chat Input (Ghost Text)**: Connect any OpenAI-compatible lightweight endpoint (`/chat/completions` with configurable `reasoning_effort`; API key isolated in `predictive-secret.json` and never exposed to AG's DOM or logs). Generates next-step suggestions only when a reply freshly completes — press `Tab` to accept, `Esc` to dismiss; automatically retires stale suggestions on manual typing/submission and skips old historical sessions.
- **Persistent Local Token Ledger**: Read-only aggregation of local Antigravity `transcript.jsonl` logs into a monotonically-increasing ledger (`token-usage-ledger.json`, zero conversation text persisted, survives `brain` cleanup). Groups usage by base model family with expandable reasoning-effort tiers (`XHigh / High / Medium / Low`) plus a recent 30-day daily breakdown.
- **Incremental Context Ring & Compaction Counter**: Compatible with AG 2.34+ session CSRF tokens; 8-entry tail-anchored incremental sampling (~11ms steady-state) and automatic context compaction count display on Desktop & IDE.
- **Clean 4-Panel Dashboard, Proxy Preflight & Process Hygiene**: Opens cleanly with only Account Matrix expanded by default; pre-checks `127.0.0.1:<port>` TCP reachability before launching under TUN-free proxy mode; terminates orphaned `sidecar_sdk` and `language_server` processes cleanly when exiting EasyAG.

### Installation

Download `EasyAG-v4.2.0-windows-x64.zip`, extract all files to a writable folder, and run `EasyAntigravity.exe` (keep `WebView2Loader.dll`, `easyag-node.exe`, and `backend\` alongside the executable).

---

## Checksum / 校验

SHA-256 (`EasyAG-v4.2.0-windows-x64.zip`): See GitHub Release notes.
