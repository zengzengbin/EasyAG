use crate::backend::common::{ok, AppResult};
use crate::backend::events::EventSink;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Preparing,
    Launching,
    Running,
    Cleaning,
    Error,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Preparing => "preparing",
            Self::Launching => "launching",
            Self::Running => "running",
            Self::Cleaning => "cleaning",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Watch {
    Running,
    Exited,
    Superseded,
}

struct Inner {
    phase: Phase,
    generation: u64,
    active_target: Option<Value>,
    child: Option<tokio::process::Child>,
    had_session: bool,
    switching: bool,
}

#[derive(Default)]
pub struct Session {
    inner: Mutex<Inner>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            generation: 0,
            active_target: None,
            child: None,
            had_session: false,
            switching: false,
        }
    }
}

fn launch_arguments(port: u16, proxy_enabled: bool) -> Vec<String> {
    let mut args = vec![
        "--remote-debugging-port=9333".to_string(),
        "--remote-debugging-address=127.0.0.1".to_string(),
    ];
    if proxy_enabled {
        args.push(format!("--proxy-server=http://127.0.0.1:{port}"));
        args.push("--proxy-bypass-list=localhost;127.0.0.1;[::1]".to_string());
    }
    args
}

pub struct LaunchOptions<'a> {
    pub executable: &'a Path,
    pub target: Value,
    pub settings: &'a Value,
    pub events: &'a dyn EventSink,
}

impl Session {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn phase(&self) -> Phase {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).phase
    }

    pub fn set_phase(&self, phase: Phase) {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).phase = phase;
    }

    pub fn set_switching(&self, value: bool) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .switching = value;
    }

    pub fn try_begin_switch(&self) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.switching
            || matches!(
                inner.phase,
                Phase::Preparing | Phase::Launching | Phase::Cleaning
            )
        {
            return Err("正在启动或切换中，请稍后再试".into());
        }
        inner.switching = true;
        Ok(())
    }

    pub fn end_switch(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .switching = false;
    }

    fn try_begin_launch(&self, allow_switching: bool) -> AppResult<bool> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.switching && !allow_switching {
            return Err("正在切换账号，请稍后再试".into());
        }
        match inner.phase {
            Phase::Running => return Ok(false),
            Phase::Preparing | Phase::Launching | Phase::Cleaning => {
                return Err("正在启动，请稍候".into());
            }
            _ => {}
        }
        inner.generation += 1;
        inner.phase = Phase::Preparing;
        Ok(true)
    }

    pub fn try_begin_cleaning(&self, allow_switching: bool, force: bool) -> AppResult<u64> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !force {
            if inner.switching && !allow_switching {
                return Err("正在切换账号，请稍后再试".into());
            }
            if matches!(
                inner.phase,
                Phase::Preparing | Phase::Launching | Phase::Cleaning
            ) {
                return Err("当前正在处理启动，请稍候".into());
            }
        }
        // Detach before signalling the old process. Its watcher must never
        // reset the replacement session or stop its new CDP connection.
        inner.generation += 1;
        inner.child = None;
        inner.phase = Phase::Cleaning;
        Ok(inner.generation)
    }

    pub fn finish_cleaning(&self, generation: u64, success: bool) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.generation != generation || inner.phase != Phase::Cleaning {
            return false;
        }
        inner.active_target = None;
        inner.phase = if success { Phase::Idle } else { Phase::Error };
        true
    }

    pub fn is_switching(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .switching
    }

    pub fn active_target(&self) -> Option<Value> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_target
            .clone()
    }

    pub fn try_attach(&self, target: Value) -> Option<u64> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.switching || inner.phase != Phase::Idle {
            return None;
        }
        inner.generation += 1;
        inner.active_target = Some(target);
        inner.phase = Phase::Running;
        inner.had_session = true;
        Some(inner.generation)
    }

    pub fn running_generation(&self) -> Option<u64> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (inner.phase == Phase::Running).then_some(inner.generation)
    }

    pub fn poll_exit(
        &self,
        generation: u64,
        attached_alive: impl FnOnce() -> AppResult<bool>,
    ) -> Watch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.generation != generation || inner.phase != Phase::Running {
            return Watch::Superseded;
        }
        if let Some(child) = inner.child.as_mut() {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                return Watch::Running;
            }
        } else {
            // Never hold the session mutex across a Win32 process scan.
            drop(inner);
            if !matches!(attached_alive(), Ok(false)) {
                return Watch::Running;
            }
            inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation || inner.phase != Phase::Running {
                return Watch::Superseded;
            }
        }
        // Keep launches blocked until CDP teardown has finished.
        inner.child = None;
        inner.phase = Phase::Cleaning;
        Watch::Exited
    }

    pub fn snapshot(&self) -> Value {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let target = inner
            .active_target
            .clone()
            .unwrap_or_else(|| json!({"id":"hub","name":"Antigravity"}));
        let pid = inner
            .child
            .as_ref()
            .and_then(|child| child.id().map(|id| id as u64));
        json!({
            "phase": inner.phase.as_str(),
            "clientRunning": inner.phase == Phase::Running,
            "pid": pid,
            "activeTarget": target.get("id").and_then(Value::as_str).unwrap_or("hub"),
            "targetName": target.get("name").or_else(|| target.get("appName")).and_then(Value::as_str).unwrap_or("Antigravity"),
            "switching": inner.switching
        })
    }

    pub async fn launch(&self, options: LaunchOptions<'_>) -> AppResult<Value> {
        self.launch_inner(options, false).await
    }

    pub async fn launch_for_switch(&self, options: LaunchOptions<'_>) -> AppResult<Value> {
        self.launch_inner(options, true).await
    }

    async fn launch_inner(
        &self,
        options: LaunchOptions<'_>,
        allow_switching: bool,
    ) -> AppResult<Value> {
        if !self.try_begin_launch(allow_switching)? {
            return Ok(ok(json!({"alreadyRunning": true})));
        }
        let generation = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation;
        if !options.executable.is_file() {
            self.set_phase(Phase::Error);
            return Err(format!(
                "未找到 Antigravity: {}",
                options.executable.display()
            ));
        }
        let port = options
            .settings
            .get("port")
            .and_then(Value::as_u64)
            .unwrap_or(7890) as u16;
        let proxy_enabled = options
            .settings
            .get("enableProxy")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if proxy_enabled {
            if let Err(error) = self.assert_proxy_reachable(port).await {
                self.set_phase(Phase::Error);
                return Err(error);
            }
        }
        if self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation
            != generation
        {
            return Err("启动已取消".into());
        }
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.phase = Phase::Launching;
            inner.active_target = Some(options.target.clone());
        }
        let mut command = Command::new(options.executable);
        command.args(launch_arguments(port, proxy_enabled));
        if proxy_enabled {
            command.env("HTTP_PROXY", format!("http://127.0.0.1:{port}"));
            command.env("HTTPS_PROXY", format!("http://127.0.0.1:{port}"));
            command.env("http_proxy", format!("http://127.0.0.1:{port}"));
            command.env("https_proxy", format!("http://127.0.0.1:{port}"));
            command.env("ALL_PROXY", format!("http://127.0.0.1:{port}"));
            command.env("all_proxy", format!("http://127.0.0.1:{port}"));
            command.env("NO_PROXY", "localhost,127.0.0.1,::1,[::1]");
            command.env("no_proxy", "localhost,127.0.0.1,::1,[::1]");
        }
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                self.set_phase(Phase::Error);
                return Err(format!("启动 Antigravity 失败: {error}"));
            }
        };
        let pid = child.id();
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                drop(inner);
                let _ = child.start_kill();
                return Err("启动已取消".to_string());
            }
            inner.child = Some(child);
            inner.phase = Phase::Running;
            inner.had_session = true;
        }
        let name = options
            .target
            .get("name")
            .or_else(|| options.target.get("appName"))
            .and_then(Value::as_str)
            .unwrap_or("Antigravity");
        let network = if proxy_enabled {
            format!("本地代理 127.0.0.1:{port}")
        } else {
            "直连网络".to_string()
        };
        options.events.log(
            "SYSTEM",
            &format!("{name} 已启动（{network}），增强功能正在连接"),
            "tag-proxy",
        );
        let _ = pid;
        Ok(ok(
            json!({"target": options.target.get("id").and_then(Value::as_str).unwrap_or("hub")}),
        ))
    }

    pub async fn assert_proxy_reachable(&self, port: u16) -> AppResult<()> {
        let reachable = tokio::time::timeout(
            Duration::from_secs(1),
            tokio::net::TcpStream::connect(("127.0.0.1", port)),
        )
        .await
        .map(|result| result.is_ok())
        .unwrap_or(false);
        if reachable {
            return Ok(());
        }
        let mut alternatives = Vec::new();
        for candidate in [7890u16, 7897, 10808] {
            if candidate != port
                && tokio::time::timeout(
                    Duration::from_millis(300),
                    tokio::net::TcpStream::connect(("127.0.0.1", candidate)),
                )
                .await
                .map(|result| result.is_ok())
                .unwrap_or(false)
            {
                alternatives.push(candidate.to_string());
            }
        }
        let hint = if alternatives.is_empty() {
            "请先打开代理软件（Mihomo / Clash Verge / v2rayN 等），或关闭「免 TUN 进程代理」改用直连。".to_string()
        } else {
            format!(
                "检测到 {} 端口可用，请切换端口后重试。",
                alternatives.join(" / ")
            )
        };
        Err(format!(
            "本地代理 127.0.0.1:{port} 无法连接，已阻止启动。{hint}"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn failed_cleanup_allows_retry_and_releases_the_old_target() {
        let session = Session::new();
        session.try_attach(json!({"id":"ide"})).unwrap();
        let generation = session.try_begin_cleaning(false, false).unwrap();
        assert!(session.try_begin_cleaning(false, false).is_err());
        assert!(session.finish_cleaning(generation, false));
        assert_eq!(session.phase(), Phase::Error);
        assert!(session.active_target().is_none());
        assert!(session.try_begin_cleaning(false, false).is_ok());
    }

    #[test]
    fn attached_exit_waits_for_confirmed_absence_and_cdp_shutdown() {
        let session = Session::new();
        let generation = session.try_attach(json!({"id":"hub"})).unwrap();
        assert_eq!(session.poll_exit(generation, || Ok(true)), Watch::Running);
        assert_eq!(
            session.poll_exit(generation, || Err("unknown".into())),
            Watch::Running
        );
        assert_eq!(session.poll_exit(generation, || Ok(false)), Watch::Exited);
        assert!(session.try_begin_launch(false).is_err());
        assert!(session.finish_cleaning(generation, true));
        assert_eq!(session.phase(), Phase::Idle);
        assert!(session.active_target().is_none());
        assert!(session.try_begin_launch(false).unwrap());
        assert!(session.try_attach(json!({})).is_none());
    }

    #[test]
    fn obsolete_exit_probe_cannot_reset_a_replacement_session() {
        let session = Session::new();
        let old = session.try_attach(json!({"id":"hub"})).unwrap();
        let result = session.poll_exit(old, || {
            let cleaning = session.try_begin_cleaning(false, false)?;
            assert!(session.finish_cleaning(cleaning, true));
            session.try_attach(json!({"id":"ide"})).unwrap();
            Ok(false)
        });
        assert_eq!(result, Watch::Superseded);
        assert_eq!(
            session.poll_exit(old, || panic!("stale scan")),
            Watch::Superseded
        );
        assert!(!session.finish_cleaning(old, true));
        assert_eq!(session.phase(), Phase::Running);
        assert_eq!(session.snapshot()["activeTarget"], "ide");
    }

    #[test]
    fn launch_arguments_match_v4_proxy_and_cdp_contract() {
        let args = launch_arguments(7890, true);
        assert_eq!(args[0], "--remote-debugging-port=9333");
        assert_eq!(args[1], "--remote-debugging-address=127.0.0.1");
        assert!(args.contains(&"--proxy-server=http://127.0.0.1:7890".to_string()));
        assert!(args.contains(&"--proxy-bypass-list=localhost;127.0.0.1;[::1]".to_string()));
        assert_eq!(launch_arguments(7890, false).len(), 2);
    }

    #[test]
    fn switch_reservation_is_atomic() {
        let session = Arc::new(Session::new());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let session = session.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    session.try_begin_switch().is_ok()
                })
            })
            .collect();
        let successes = handles
            .into_iter()
            .filter_map(|handle| handle.join().ok())
            .filter(|success| *success)
            .count();
        assert_eq!(successes, 1);
    }

    #[test]
    fn launch_reservation_blocks_concurrent_switch() {
        let session = Session::new();
        assert_eq!(session.try_begin_launch(false).unwrap(), true);
        assert!(session.try_begin_switch().is_err());
        assert!(session.try_begin_launch(false).is_err());
    }

    #[tokio::test]
    async fn proxy_check_rejects_unused_port_with_actionable_error() {
        let session = Session::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let error = session.assert_proxy_reachable(port).await.unwrap_err();
        assert!(error.contains("已阻止启动"));
        assert!(error.contains("直连") || error.contains("端口可用"));
    }

    #[test]
    fn snapshot_never_contains_credentials() {
        let session = Session::new();
        let snapshot = session.snapshot();
        assert_eq!(snapshot["phase"], "idle");
        assert!(snapshot.get("token").is_none());
    }
}
