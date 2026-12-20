use std::collections::VecDeque;
use std::sync::Mutex;

#[derive(Clone, Debug)]
pub struct LogEntry {
    pub ts: String,
    pub scope: String,
    pub message: String,
    pub tag: String,
}

pub trait EventSink: Send + Sync {
    fn log(&self, scope: &str, message: &str, tag: &str);
}

#[derive(Default)]
pub struct EventLog {
    entries: Mutex<VecDeque<LogEntry>>,
}

impl EventLog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self, limit: usize) -> Vec<LogEntry> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.iter().rev().take(limit).cloned().collect()
    }

    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

impl EventSink for EventLog {
    fn log(&self, scope: &str, message: &str, tag: &str) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let now = chrono::Utc::now().to_rfc3339();
        entries.push_front(LogEntry {
            ts: now,
            scope: scope.to_string(),
            message: message.to_string(),
            tag: tag.to_string(),
        });
        while entries.len() > 1000 {
            entries.pop_back();
        }
    }
}
