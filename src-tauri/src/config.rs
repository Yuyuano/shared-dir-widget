//! Configuration schema, defaults, validation and atomic persistence.

use crate::pathutil::{fold_path, is_within, normalize_root};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use thiserror::Error;

pub const CONFIG_FILE_NAME: &str = "config.json";
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Error)]
#[error("invalid configuration: {0}")]
pub struct ConfigError(pub String);

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}
fn default_poll_interval() -> u64 {
    300
}
fn default_stability_checks() -> u32 {
    2
}
fn default_offline_backoff() -> Vec<u64> {
    vec![5, 10, 20, 40, 60]
}
fn default_batch_threshold() -> usize {
    200
}
fn default_huge_batch_threshold() -> usize {
    200_000
}
fn default_emit_window_ms() -> u64 {
    500
}
fn default_max_entries_per_root() -> usize {
    500_000
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ScanConfig {
    pub schema_version: u32,
    pub roots: Vec<PathBuf>,
    pub poll_full_interval_secs: u64,
    pub stability_checks: u32,
    pub offline_backoff: Vec<u64>,
    pub batch_threshold: usize,
    pub huge_batch_threshold: usize,
    pub emit_window_ms: u64,
    pub max_entries_per_root: usize,
    /// 全局排除规则（glob，大小写不敏感）。命中相对路径的条目既不进索引也不发事件。
    pub exclude_patterns: Vec<String>,
}

impl Default for ScanConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            roots: Vec::new(),
            poll_full_interval_secs: default_poll_interval(),
            stability_checks: default_stability_checks(),
            offline_backoff: default_offline_backoff(),
            batch_threshold: default_batch_threshold(),
            huge_batch_threshold: default_huge_batch_threshold(),
            emit_window_ms: default_emit_window_ms(),
            max_entries_per_root: default_max_entries_per_root(),
            exclude_patterns: Vec::new(),
        }
    }
}

impl ScanConfig {
    /// Normalize paths, deduplicate roots and verify all ranges.
    pub fn normalized(mut self) -> Result<Self, ConfigError> {
        let mut roots = Vec::with_capacity(self.roots.len());
        let mut seen = HashSet::new();
        for root in &self.roots {
            let normalized = normalize_root(&root.to_string_lossy())
                .map_err(|e| ConfigError::new(format!("root `{}`: {e}", root.display())))?;
            let key = fold_path(&normalized);
            if seen.insert(key) {
                roots.push(normalized);
            }
        }
        self.roots = roots;
        self.validate()?;
        Ok(self)
    }

    /// Validate ranges and reject nested roots (which would duplicate events).
    pub fn validate(&self) -> Result<(), ConfigError> {
        let mut errors = Vec::new();

        if self.poll_full_interval_secs < 30 || self.poll_full_interval_secs > 86_400 {
            errors.push("pollFullIntervalSecs must be within 30..=86400".to_string());
        }
        if self.stability_checks == 0 || self.stability_checks > 10 {
            errors.push("stabilityChecks must be within 1..=10".to_string());
        }
        if self.offline_backoff.is_empty() {
            errors.push("offlineBackoff must not be empty".to_string());
        } else {
            let mut previous = 0u64;
            for value in &self.offline_backoff {
                if *value == 0 || *value > 3_600 {
                    errors.push("offlineBackoff values must be within 1..=3600".to_string());
                    break;
                }
                if *value < previous {
                    errors.push("offlineBackoff must be non-decreasing".to_string());
                    break;
                }
                previous = *value;
            }
        }
        if self.batch_threshold < 20 || self.batch_threshold > 100_000 {
            errors.push("batchThreshold must be within 20..=100000".to_string());
        }
        if self.huge_batch_threshold < self.batch_threshold || self.huge_batch_threshold > 5_000_000
        {
            errors.push("hugeBatchThreshold must be >= batchThreshold and <= 5000000".to_string());
        }
        if self.emit_window_ms < 100 || self.emit_window_ms > 5_000 {
            errors.push("emitWindowMs must be within 100..=5000".to_string());
        }
        if self.max_entries_per_root < 1_000 || self.max_entries_per_root > 5_000_000 {
            errors.push("maxEntriesPerRoot must be within 1000..=5000000".to_string());
        }
        // 排除规则：逐条编译，非法规则直接拒绝保存，避免“存了但不生效”。
        let (_, pattern_errors) = crate::exclude::ExcludeRules::compile(&self.exclude_patterns);
        for error in pattern_errors {
            errors.push(format!("excludePatterns: {error}"));
        }

        for (index, root) in self.roots.iter().enumerate() {
            if normalize_root(&root.to_string_lossy()).is_err() {
                errors.push(format!("root `{}` is not an absolute path", root.display()));
                continue;
            }
            if root.to_string_lossy().starts_with("\\\\?\\") {
                errors.push(format!(
                    "root `{}` must use display form without \\\\?\\ prefix",
                    root.display()
                ));
            }
            for (other_index, other) in self.roots.iter().enumerate() {
                if index == other_index {
                    continue;
                }
                if is_within(root, other) {
                    errors.push(format!(
                        "root `{}` is nested inside `{}`; nested roots produce duplicate events",
                        root.display(),
                        other.display()
                    ));
                }
            }
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(ConfigError(errors.join("; ")))
        }
    }

    /// Configuration used by `start_scan`: roots are mandatory.
    pub fn for_start(self) -> Result<Self, ConfigError> {
        let config = self.normalized()?;
        if config.roots.is_empty() {
            return Err(ConfigError::new("at least one root is required"));
        }
        Ok(config)
    }

    /// 配置用于运行中的引擎热更新：根集合对运行中的引擎不可变，始终保留
    /// `current.roots`（无论传入的是空 roots 还是新 roots），只接受阈值类字段的变化。
    /// 根目录变更必须由 `stop_scan` → `start_scan` 完成。
    pub fn for_start_or_keep_roots(mut self, current: &ScanConfig) -> Result<Self, ConfigError> {
        self.roots = current.roots.clone();
        self.normalized()
    }

    pub fn backoff_sequence(&self) -> Vec<u64> {
        if self.offline_backoff.is_empty() {
            default_offline_backoff()
        } else {
            self.offline_backoff.clone()
        }
    }

    /// 编译后的排除规则（每条调用都会重新编译；调用方应在配置变更时缓存）。
    pub fn exclude_rules(&self) -> crate::exclude::ExcludeRules {
        crate::exclude::ExcludeRules::compile(&self.exclude_patterns).0
    }
}

/// Load a config file; a missing file yields defaults.
pub fn load_config(path: &Path) -> Result<ScanConfig, ConfigError> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let config: ScanConfig = serde_json::from_str(&text)
                .map_err(|e| ConfigError::new(format!("parse {}: {e}", path.display())))?;
            config.normalized()
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ScanConfig::default()),
        Err(error) => Err(ConfigError::new(format!(
            "read {}: {error}",
            path.display()
        ))),
    }
}

/// Write the config atomically (temp file in the same directory + rename).
pub fn save_config(path: &Path, config: &ScanConfig) -> Result<(), ConfigError> {
    let config = config.clone().normalized()?;
    let parent = path
        .parent()
        .ok_or_else(|| ConfigError::new("config path has no parent directory"))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| ConfigError::new(format!("create {}: {e}", parent.display())))?;

    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&config)
        .map_err(|e| ConfigError::new(format!("serialize config: {e}")))?;
    {
        use std::io::Write;
        let mut file = std::fs::File::create(&tmp)
            .map_err(|e| ConfigError::new(format!("create {}: {e}", tmp.display())))?;
        file.write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|e| ConfigError::new(format!("write {}: {e}", tmp.display())))?;
    }

    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        ConfigError::new(format!("replace {}: {e}", path.display()))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_contract() {
        let config = ScanConfig::default();
        assert_eq!(config.poll_full_interval_secs, 300);
        assert_eq!(config.stability_checks, 2);
        assert_eq!(config.offline_backoff, vec![5, 10, 20, 40, 60]);
        assert_eq!(config.batch_threshold, 200);
        assert_eq!(config.huge_batch_threshold, 200_000);
        assert_eq!(config.emit_window_ms, 500);
        assert_eq!(config.max_entries_per_root, 500_000);
    }

    #[test]
    fn rejects_invalid_ranges() {
        let config = ScanConfig {
            poll_full_interval_secs: 1,
            stability_checks: 0,
            offline_backoff: vec![60, 5],
            batch_threshold: 1,
            huge_batch_threshold: 0,
            emit_window_ms: 1,
            max_entries_per_root: 1,
            ..ScanConfig::default()
        };
        let error = config.validate().unwrap_err().to_string();
        assert!(error.contains("pollFullIntervalSecs"));
        assert!(error.contains("stabilityChecks"));
        assert!(error.contains("offlineBackoff"));
    }

    #[test]
    fn rejects_nested_roots() {
        let config = ScanConfig {
            roots: vec![
                PathBuf::from("\\\\server\\share"),
                PathBuf::from("\\\\server\\share\\sub"),
            ],
            ..ScanConfig::default()
        };
        assert!(config
            .validate()
            .unwrap_err()
            .to_string()
            .contains("nested"));
    }

    #[test]
    fn deduplicates_and_normalizes_roots() {
        let config = ScanConfig {
            roots: vec![
                PathBuf::from("\\\\server\\share\\"),
                PathBuf::from("//server/share"),
            ],
            ..ScanConfig::default()
        };
        let config = config.normalized().unwrap();
        assert_eq!(config.roots, vec![PathBuf::from("\\\\server\\share")]);
    }

    #[test]
    fn roundtrips_config_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CONFIG_FILE_NAME);
        let config = ScanConfig {
            roots: vec![PathBuf::from("\\\\server\\share")],
            ..ScanConfig::default()
        };
        save_config(&path, &config).unwrap();
        let loaded = load_config(&path).unwrap();
        assert_eq!(loaded.roots, config.roots);
    }

    #[test]
    fn missing_config_is_default() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            load_config(&dir.path().join("missing.json")).unwrap(),
            ScanConfig::default()
        );
    }

    #[test]
    fn exclude_patterns_are_validated_and_optional() {
        // 旧配置没有该字段：默认空列表，反序列化不受影响。
        let legacy = r#"{"roots":[],"pollFullIntervalSecs":300}"#;
        let config: ScanConfig = serde_json::from_str(legacy).unwrap();
        assert!(config.exclude_patterns.is_empty());
        config.validate().unwrap();

        // 合法规则通过。
        let config = ScanConfig {
            exclude_patterns: vec!["*.tmp".into(), "node_modules\\**".into()],
            ..ScanConfig::default()
        };
        config.validate().unwrap();

        // 非法规则被拒绝。
        let config = ScanConfig {
            exclude_patterns: vec!["[unclosed".into()],
            ..ScanConfig::default()
        };
        let error = config.validate().unwrap_err().to_string();
        assert!(error.contains("excludePatterns"));
    }

    #[test]
    fn normalized_config_keeps_exclude_patterns() {
        let config = ScanConfig {
            roots: vec![PathBuf::from("\\\\server\\share")],
            exclude_patterns: vec!["*.tmp".into()],
            ..ScanConfig::default()
        };
        let normalized = config.normalized().unwrap();
        assert_eq!(normalized.exclude_patterns, vec!["*.tmp".to_string()]);
        assert_eq!(normalized.exclude_rules().len(), 1);
    }

    #[test]
    fn hot_update_always_keeps_current_roots() {
        let current = ScanConfig {
            roots: vec![PathBuf::from("\\\\server\\old")],
            ..ScanConfig::default()
        };
        let incoming = ScanConfig {
            roots: vec![PathBuf::from("\\\\server\\new")],
            stability_checks: 4,
            ..ScanConfig::default()
        };
        let merged = incoming.for_start_or_keep_roots(&current).unwrap();
        assert_eq!(merged.roots, vec![PathBuf::from("\\\\server\\old")]);
        assert_eq!(merged.stability_checks, 4);

        let empty_roots = ScanConfig {
            stability_checks: 3,
            ..ScanConfig::default()
        }
        .for_start_or_keep_roots(&current)
        .unwrap();
        assert_eq!(empty_roots.roots, vec![PathBuf::from("\\\\server\\old")]);
        assert_eq!(empty_roots.stability_checks, 3);
    }
}
