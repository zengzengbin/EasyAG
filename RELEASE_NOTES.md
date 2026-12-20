# EasyAG v5.0.0 (Windows x64, Rust)

从 GitHub Releases 下载 Windows x64 压缩包，完整解压到单独目录。升级前保留完整 v4 目录以便回退。

- 启动器通过 Tauri IPC 调用 Rust 后端，运行时无需 Node、后台 HTTP 服务或 backend 目录。
- 继续使用 v4 的账号档案、设置和统计账本。切号前先校验档案、目标路径和代理，清理过程中重新核对进程身份。
- 适配 AG 2.42 的语言服务目录，恢复上下文指标与归档列表。跨时区重扫保留历史总量。
- 归档清理前检查两份账本。孤立产物清理会复查官方清单、活动会话、轨迹文件、最近写入和链接。

---

# EasyAG v4.4.0 (Windows x64)

[简体中文](#简体中文) · [English](#english)

---

## 简体中文

### 新增与改进（相对 v4.3.0）

- **全新桌面界面（Apple HIG 重构）**：升级为左侧边栏（常驻桌面版/IDE 切换与启动控制台 + 账号与额度 / Skill 统计 / Token 统计 / 增强与设置 / 运行日志 5 视图，`Alt+1~5` 快速切换）+ 右侧独立滚动画布；优化浅/深双色对比度与 `<720px` 窄窗排版。
- **全局自定义 Skill 调用统计**：只读解析本机 `transcript.jsonl` 与 `~/.gemini/config/skills/`，区分显式 `/skill` 与自动读取 `SKILL.md` 调用并按轮次去重，按 frontmatter `name` 归一化，支持 7 天 / 30 天 / 全部时间窗口、未调用技能折叠清单以及只增不减的本机持久化账本 `skill-usage-ledger.json`（清理归档会话不丢历史）。
- **窗口自适应与更快内存回收**：默认启动尺寸调整为 `1040×720`（最小 `680×540`），跨重启记忆窗口尺寸、位置与最大化状态（按屏幕工作区安全夹紧）；点击最小化 `-` 与关闭 `×` 统一收进托盘并暂停前端轮询，30 秒后自动释放 WebView2 内存并修剪外壳工作集（后台外壳约 5–6 MB）。
- **AG 2.42 全页汉化升级（7,870 条）**：补齐 AG 2.42 静态词条与全部 15 个设置子页、插件市场、弹窗漏译；扩展相对时间（`15m ago`）、`Updated ...`、步骤计划（`4/4 steps`）、轮次（`Turn X of Y`）、变更统计（`N file(s) changed` / `lines added`）、历史消息加载、Token 预算条与模型选择器 `/btw` 后缀等动态模板；加入未命中缓存与死节点 2 秒防抖清理，减轻长会话流式输出开销。
- **Windows 进程清理修复**：增强受限后台进程探测与清理回退，解决清理后仍误报同名进程阻塞启动的问题。

### 下载与安装

下载 `EasyAG-v4.4.0-windows-x64.zip`，解压到可写目录后运行 `EasyAntigravity.exe`。请完整保留同级目录中的 `WebView2Loader.dll`、`easyag-node.exe` 和 `backend\`。账号、设置与统计账本均保存在用户目录，直接覆盖升级即可。

---

## English

### What's new since v4.3.0

- **Redesigned desktop UI (Apple HIG)**: Left sidebar (pinned Desktop/IDE launch cockpit + 5 flat views for Accounts & Quota, Skill Analytics, Token Ledger, Enhancements & Settings, and Live Logs with `Alt+1~5` shortcuts) paired with an independent full-width workspace, refined light/dark contrast, and responsive `<720px` layout.
- **Global Custom Skill Analytics**: Read-only scan of local `transcript.jsonl` and `~/.gemini/config/skills/` tracking both explicit `/skill` and automatic `SKILL.md` reads with per-turn deduplication, frontmatter `name` normalization, 7d/30d/all-time filters, collapsible unused-skills list, and an append-only local ledger (`skill-usage-ledger.json`).
- **Adaptive Window & Faster Memory Reclaim**: Default window size `1040×720` (`680×540` min) with cross-restart geometry persistence clamped to display work area; both minimize (`-`) and close (`×`) hide to tray, pause polling, and destroy WebView2 after 30 seconds while trimming shell working set (~5–6 MB idle shell).
- **AG 2.42 Full-Page Localization (7,870 entries)**: Added AG 2.42 static strings across all settings panels, plugins marketplace, and popovers plus dynamic templates (relative timestamps, step plans, turn counters, diff counts, older-message loaders, token budgets, and model selector `/btw` suffix), with bounded miss caching and 2s throttled dead-node pruning during streaming.
- **Windows Process Cleanup Fix**: Improved restricted background process detection and cleanup fallback to prevent false-positive same-name process blocks on restart.

### Installation

Download `EasyAG-v4.4.0-windows-x64.zip`, extract everything to a writable folder, and run `EasyAntigravity.exe` (keep `WebView2Loader.dll`, `easyag-node.exe` and `backend\` alongside). Accounts, settings, and ledgers live in your user profile, so you can upgrade in place.
