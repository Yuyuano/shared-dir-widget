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
    a.as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy())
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
