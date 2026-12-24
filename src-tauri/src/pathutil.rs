//! Windows path normalization shared by every module.
//!
//! Rules:
//! - paths are stored as display UNC (`\\server\share\...`) or absolute local
//!   (`C:\...`) without a trailing separator (except a drive root);
//! - map keys are folded with `fold_path`;
//! - Win32 calls get a `\\?\` / `\\?\UNC\` prefixed UTF-16 string.

use std::path::{Component, Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum PathError {
    #[error("path is empty")]
    Empty,
    #[error("path must be absolute: {0}")]
    Relative(String),
    #[error("invalid path: {0}")]
    Invalid(String),
    /// 路径包含 `..`：内部与对外 API 都不接受，避免越出已配置根。
    #[error("path must not contain `..`: {0}")]
    ParentDir(String),
}

/// Normalize user/config input into the canonical display form.
pub fn normalize_root(input: &str) -> Result<PathBuf, PathError> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(PathError::Empty);
    }

    let mut text = raw.replace('/', "\\");
    if text.starts_with("\\\\?\\UNC\\") {
        text = format!("\\\\{}", &text["\\\\?\\UNC\\".len()..]);
    } else if text.starts_with("\\\\?\\") {
        text = text["\\\\?\\".len()..].to_string();
    }

    if text.starts_with("\\\\.\\") {
        return Err(PathError::Invalid(raw.to_string()));
    }

    let path = PathBuf::from(&text);
    if !path.is_absolute() {
        return Err(PathError::Relative(raw.to_string()));
    }

    // `..` 一律拒绝：规范化后仍可能通过 `join` 逃出根目录，内部与 IPC 都不接受。
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(PathError::ParentDir(raw.to_string()));
    }

    // Trim trailing separators but keep "C:\" and "\\server\share".
    while text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    if text.ends_with(':') {
        text.push('\\');
    }
    if text.len() == 2 && text.ends_with(':') {
        return Err(PathError::Relative(raw.to_string()));
    }

    let normalized = PathBuf::from(text);
    if normalized.components().next().is_none() {
        return Err(PathError::Invalid(raw.to_string()));
    }
    Ok(normalized)
}

/// Fold a path into the case-insensitive key used by the index.
pub fn fold_path(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

/// Case-insensitive name folding for `HashMap` keys inside one directory.
pub fn fold_name(name: &str) -> String {
    name.to_lowercase()
}

/// UTF-16, NUL-terminated path with the long-path prefix required by Win32.
pub fn wide_api_path(path: &Path) -> Vec<u16> {
    let text = path.to_string_lossy();
    let prefixed = if text.starts_with("\\\\?\\") {
        text.to_string()
    } else if let Some(rest) = text.strip_prefix("\\\\") {
        format!("\\\\?\\UNC\\{rest}")
    } else {
        format!("\\\\?\\{text}")
    };
    prefixed.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Return the path relative to `base` if `path` is inside it, case-insensitively.
pub fn strip_prefix_ci(path: &Path, base: &Path) -> Option<PathBuf> {
    let mut it = path.components();
    for base_component in base.components() {
        let component = it.next()?;
        if !component_eq(component, base_component) {
            return None;
        }
    }
    let rest: PathBuf = it.collect();
    if rest.as_os_str().is_empty() {
        Some(PathBuf::new())
    } else {
        Some(rest)
    }
}

fn component_eq(a: Component<'_>, b: Component<'_>) -> bool {
    // 与 `fold_path` 保持一致：两边都用 Unicode 小写折叠，避免非 ASCII 路径在
    // “索引键折叠”与“根归属判断”之间出现不一致。
    a.as_os_str()
        .to_string_lossy()
        .to_lowercase()
        .eq(&b.as_os_str().to_string_lossy().to_lowercase())
}

/// 通知里相对路径中的单个名称是否可安全地 `join` 到根下。
///
/// `FILE_NOTIFY_INFORMATION` 由服务端提供，理论上可能返回绝对路径、`..` 或
/// 盘符前缀；这类名称绝不能参与索引写入或目录枚举，否则会越出已配置的根。
pub fn is_safe_child_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    // 名称必须是单段：出现分隔符说明这是相对路径，交给调用方逐段校验。
    !name.contains(['\\', '/'])
}

/// 校验通知里的相对路径（可能含 `\` 分隔的多段）是否仍位于根内。
///
/// 规则：非空、不是绝对路径（无前导分隔符、无盘符）、每段都不是 `.` / `..`、
/// 不含 `:`（盘符或可变数据流）。通过校验后 `parent.join(relative)` 不会逃出根。
pub fn is_safe_relative_path(relative: &str) -> bool {
    if relative.is_empty() {
        return false;
    }
    let text = relative.replace('/', "\\");
    if text.starts_with('\\') || text.starts_with("\\\\") {
        return false;
    }
    if text.contains(':') {
        return false;
    }
    text.split('\\')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

pub fn is_within(path: &Path, base: &Path) -> bool {
    strip_prefix_ci(path, base).is_some()
}

/// Parent directory, preserving the canonical form for a root-level entry.
pub fn parent_dir(path: &Path) -> Option<PathBuf> {
    path.parent().map(|p| {
        let s = p.to_string_lossy();
        if s.is_empty() {
            path.to_path_buf()
        } else {
            p.to_path_buf()
        }
    })
}

/// Format a display path for a child of `parent`.
pub fn child_path(parent: &Path, name: &str) -> PathBuf {
    parent.join(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_unc_and_trailing_slashes() {
        assert_eq!(
            normalize_root("\\\\server\\share\\docs\\").unwrap(),
            PathBuf::from("\\\\server\\share\\docs")
        );
        assert_eq!(
            normalize_root("//server/share").unwrap(),
            PathBuf::from("\\\\server\\share")
        );
    }

    #[test]
    fn strips_long_path_prefix() {
        assert_eq!(
            normalize_root("\\\\?\\UNC\\server\\share").unwrap(),
            PathBuf::from("\\\\server\\share")
        );
        assert_eq!(
            normalize_root("\\\\?\\C:\\data").unwrap(),
            PathBuf::from("C:\\data")
        );
    }

    #[test]
    fn rejects_relative_and_device_paths() {
        assert!(normalize_root("relative\\path").is_err());
        assert!(normalize_root("\\\\.\\PhysicalDrive0").is_err());
    }

    #[test]
    fn creates_long_path_utf16() {
        let wide = wide_api_path(Path::new("\\\\server\\share\\a.txt"));
        let text = String::from_utf16(&wide[..wide.len() - 1]).unwrap();
        assert_eq!(text, "\\\\?\\UNC\\server\\share\\a.txt");
    }

    #[test]
    fn prefix_matching_is_case_insensitive_and_boundary_safe() {
        let base = Path::new("\\\\Server\\Share");
        assert!(is_within(Path::new("\\\\server\\share\\a\\b.txt"), base));
        assert!(!is_within(Path::new("\\\\server\\share2\\a.txt"), base));
        assert_eq!(
            strip_prefix_ci(Path::new("\\\\SERVER\\SHARE\\a\\b.txt"), base).unwrap(),
            PathBuf::from("a\\b.txt")
        );
    }

    #[test]
    fn folds_names() {
        assert_eq!(fold_name("Ä.TXT"), "ä.txt");
    }
}
