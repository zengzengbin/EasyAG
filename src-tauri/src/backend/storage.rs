use crate::backend::common::AppResult;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let mut text = String::new();
    File::open(path).ok()?.read_to_string(&mut text).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

pub fn read_json_or<T: serde::de::DeserializeOwned>(path: &Path, fallback: T) -> T {
    read_json(path).unwrap_or(fallback)
}

pub fn read_json_value_or(path: &Path, fallback: serde_json::Value) -> serde_json::Value {
    read_json(path).unwrap_or(fallback)
}

/// Atomic rename-after-fsync, matching v4's reader visibility contract.
pub fn write_json(path: &Path, value: &serde_json::Value) -> AppResult<()> {
    let mut bytes =
        serde_json::to_vec_pretty(value).map_err(|e| format!("JSON 序列化失败: {e}"))?;
    bytes.push(b'\n');
    write_bytes_atomic(path, &bytes)
}

pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| "文件路径没有父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("data"),
        uuid::Uuid::new_v4()
    ));
    let result = (|| -> AppResult<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .map_err(|e| format!("创建临时文件失败: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入文件失败: {e}"))?;
        file.sync_all().map_err(|e| format!("刷新文件失败: {e}"))?;
        drop(file);
        fs::rename(&temporary, path).map_err(|e| format!("替换文件失败: {e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_json_round_trip_handles_bom() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/settings.json");
        write_json(&path, &serde_json::json!({"enabled": true})).unwrap();
        assert_eq!(
            read_json::<serde_json::Value>(&path).unwrap()["enabled"],
            true
        );
        fs::write(&path, "\u{feff}{\"legacy\":1}").unwrap();
        assert_eq!(read_json::<serde_json::Value>(&path).unwrap()["legacy"], 1);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }
}
