//! Thin wrapper around the Win32 attribute APIs used by the scanner.
//!
//! `GetFileAttributesExW` is used instead of `metadata()` so that reparse
//! points can be detected and long paths can be queried without following
//! symlinks. A portable fallback keeps the crate testable off Windows.

use crate::model::FileEntry;
use std::io;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug)]
pub struct WinAttr {
    pub is_dir: bool,
    pub reparse: bool,
    pub size: u64,
    pub mtime: SystemTime,
}

#[cfg(windows)]
pub fn attributes(path: &Path) -> io::Result<WinAttr> {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        GetFileAttributesExW, GetFileExInfoStandard, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, WIN32_FILE_ATTRIBUTE_DATA,
    };

    let wide = crate::pathutil::wide_api_path(path);
    let mut data = WIN32_FILE_ATTRIBUTE_DATA::default();
    unsafe {
        GetFileAttributesExW(
            PCWSTR(wide.as_ptr()),
            GetFileExInfoStandard,
            &mut data as *mut _ as *mut c_void,
        )
    }
    .map_err(|error| io::Error::from_raw_os_error((error.code().0 as u32 & 0xFFFF) as i32))?;

    let is_dir = data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
    let reparse = data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0;
    let size = ((data.nFileSizeHigh as u64) << 32) | data.nFileSizeLow as u64;
    Ok(WinAttr {
        is_dir,
        reparse,
        size: if is_dir { 0 } else { size },
        mtime: filetime_to_systemtime(data.ftLastWriteTime),
    })
}

#[cfg(windows)]
fn filetime_to_systemtime(filetime: windows::Win32::Foundation::FILETIME) -> SystemTime {
    // FILETIME is 100-ns intervals since 1601-01-01.
    const EPOCH_DIFF_SECS: u64 = 11_644_473_600;
    let ticks = ((filetime.dwHighDateTime as u64) << 32) | filetime.dwLowDateTime as u64;
    let secs = ticks / 10_000_000;
    let nanos = ((ticks % 10_000_000) * 100) as u32;
    if secs >= EPOCH_DIFF_SECS {
        UNIX_EPOCH + Duration::new(secs - EPOCH_DIFF_SECS, nanos)
    } else {
        UNIX_EPOCH - Duration::new(EPOCH_DIFF_SECS - secs, 0)
    }
}

#[cfg(not(windows))]
pub fn attributes(path: &Path) -> io::Result<WinAttr> {
    let metadata = std::fs::symlink_metadata(path)?;
    let is_dir = metadata.is_dir();
    let mtime = metadata.modified().unwrap_or(UNIX_EPOCH);
    Ok(WinAttr {
        is_dir,
        reparse: metadata.file_type().is_symlink(),
        size: if is_dir { 0 } else { metadata.len() },
        mtime,
    })
}

/// Read all direct children of `dir`. Returns `Err` if the directory cannot be
/// enumerated or an entry's attributes cannot be read for a reason other than
/// "it vanished between readdir and stat" (vanished entries are skipped so the
/// diff can see them as removals).
pub fn read_dir_entries(dir: &Path) -> io::Result<Vec<(FileEntry, bool)>> {
    let mut entries = Vec::new();
    for item in std::fs::read_dir(dir)? {
        let item = match item {
            Ok(item) => item,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let path = item.path();
        match attributes(&path) {
            Ok(attr) => entries.push((
                FileEntry {
                    name,
                    is_dir: attr.is_dir,
                    size: attr.size,
                    mtime: attr.mtime,
                },
                attr.reparse,
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(entries)
}

/// Stat one path for the stability checker. `Ok(None)` means the path is gone.
pub fn stat_entry(path: &Path) -> io::Result<Option<FileEntry>> {
    match attributes(path) {
        Ok(attr) => Ok(Some(FileEntry {
            name: path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.display().to_string()),
            is_dir: attr.is_dir,
            size: attr.size,
            mtime: attr.mtime,
        })),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_attributes_and_children() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), b"hello").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();

        let entries = read_dir_entries(dir.path()).unwrap();
        assert_eq!(entries.len(), 2);
        let file = entries
            .iter()
            .find(|(entry, _)| entry.name == "a.txt")
            .unwrap();
        assert!(!file.0.is_dir);
        assert_eq!(file.0.size, 5);

        let stat = stat_entry(&dir.path().join("a.txt")).unwrap().unwrap();
        assert_eq!(stat.name, "a.txt");
        assert!(stat_entry(&dir.path().join("missing")).unwrap().is_none());
    }
}
