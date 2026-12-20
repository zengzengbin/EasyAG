# EasyAG v5 Rust 重构方案

## 目标与边界

- 基线：EasyAG v4.4.0（内层 `main`，提交 `5b8ee58`）。
- 最终运行时不依赖 Node、`easyag-node.exe`、`ws` 或 localhost HTTP API。
- 启动器面板继续使用 Tauri WebView + HTML/CSS/JavaScript；AG 页面增强仍通过 CDP 执行 JavaScript。所有业务后端、凭据、进程、网络、统计与编排逻辑使用 Rust。
- 保留现有 UI、5 个视图、交互和 v4 数据格式；版本号为 v5.0.0。

## 架构

```text
EasyAntigravity.exe (Tauri Rust)
├─ WebView 面板 ── Tauri commands/events ── Rust AppState
└─ Rust backend
   ├─ config/storage/events       兼容 settings 与原子 JSON 写入
   ├─ credential/accounts         Credential Manager + DPAPI + .agprofile v1
   ├─ discovery/process_control   安装发现与安全进程终止
   ├─ session/cdp                  AG 生命周期、CDP 与渲染器注入
   ├─ language_service             私有 RPC、上下文、轨迹、归档
   ├─ network                      手动额度、预测模型、代理
   ├─ usage                        Token/Skill 只增不减账本
   └─ features                     自动归档、归档清理、日志清理
```

## 兼容契约

- `settings.json`：未知字段保留；默认值与 v4 一致。
- `.agprofile`：明文 header + DPAPI `payloadB64`；header 更新不得解密或重新加密。
- Token ledger：schema 2；Skill ledger：schema 1；bucket 字段与旧版一致。
- 窗口状态、额度缓存、预测密钥、词典与 AG 注入脚本保持可读。
- 任何 token、密钥、完整 credential blob 不得进入日志、错误或 UI 响应。

## 阶段

1. **骨架与契约**：Rust 模块、Tauri IPC、原子存储、配置兼容、UI 传输适配。
2. **Windows 核心**：Credential Manager/DPAPI、账号档案、发现与安全进程控制。
3. **AG 集成**：启动/附加/清理、CDP、语言服务、注入脚本、上下文与预测。
4. **业务功能**：额度、统计、自动归档、归档清理、托盘与窗口生命周期。
5. **去 Node 化**：构建脚本、CI、便携包、文档与许可证清理。
6. **独立验收**：未参与开发的测试员按验收清单审查、自动化和实机测试。

每个阶段完成后运行：

```powershell
cd src-tauri
cargo fmt --all
node ..\scripts\prepare-tauri.cjs x86_64-pc-windows-gnu
cargo test
cargo check
cargo build --release --target x86_64-pc-windows-gnu
```

`EASYAG_TEST_MODE=1` 用于隔离冒烟测试：跳过真实 AG 附加/启动/切号/凭据读写，统计使用临时 mock 目录；正式验收不得使用该模式代替真实 AG 闭环。

浏览器回归与真实 AG 回归在构建后进行。任何阶段未通过不得进入交付。

## 当前状态

- 阶段62 已修复 Tauri 重复解包、旧版档案字段、切换预检、清理快照竞争、窗口显隐和位置恢复、语言服务路径、归档保护及跨时区统计。
- Windows x64 本机验收通过。自动化和实测范围见 [独立验收记录](RUST-ACCEPTANCE.md)。运行时使用 Rust + WebView2，Node 仅用于构建及测试。

## 合并门槛

- 现有功能逐项对齐，无 Node 后端或 Node sidecar。
- Rust 单元/集成测试、前端语法检查、启动器浏览器回归通过。
- 真实 AG 验证：启动、单实例、附加、清理、切号、DPAPI 兼容、额度、汉化、上下文、预测、统计、归档、托盘、窗口记忆与内存回收。
- 便携包结构校验通过，不包含 `easyag-node.exe`、`backend/server.js`、`node_modules`。
- 独立验收员给出明确通过结论。
- 以上全部满足后才合并 `main` 并切换交付目录，保留 v4.4.0 以便回退。
