//! End-to-end smoke test for the non-Tauri engine on a local NTFS directory.
//! SMB-specific behavior is covered by the manual acceptance checklist; this
//! test proves the watcher -> reconciler -> pending -> emitter chain is wired.

use shared_dir_widget::config::ScanConfig;
use shared_dir_widget::engine::{Engine, EventSink};
use shared_dir_widget::model::{ScanEvent, ScanState};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Collector {
    events: Mutex<Vec<serde_json::Value>>,
}

impl EventSink for Collector {
    fn emit(&self, event: ScanEvent) {
        if let Ok(value) = serde_json::to_value(event) {
            self.events.lock().unwrap().push(value);
        }
    }
}

impl Collector {
    fn has(&self, kind: &str, name: &str) -> bool {
        self.events.lock().unwrap().iter().any(|event| {
            event.get("type").and_then(|v| v.as_str()) == Some(kind)
                && (event
                    .get("files")
                    .and_then(|v| v.as_array())
                    .is_some_and(|files| {
                        files
                            .iter()
                            .any(|file| file.get("name").and_then(|v| v.as_str()) == Some(name))
                    })
                    || event
                        .get("paths")
                        .and_then(|v| v.as_array())
                        .is_some_and(|paths| {
                            paths
                                .iter()
                                .any(|path| path.as_str().is_some_and(|path| path.ends_with(name)))
                        })
                    || event
                        .get("to")
                        .and_then(|v| v.as_str())
                        .is_some_and(|to| to.ends_with(name)))
        })
    }
}

async fn wait_until<F: FnMut() -> bool>(mut predicate: F, label: &str) {
    for _ in 0..240 {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {label}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn detects_add_modify_rename_delete_on_local_directory() {
    let dir = tempfile::tempdir().unwrap();
    let config = ScanConfig {
        roots: vec![dir.path().to_path_buf()],
        poll_full_interval_secs: 60,
        stability_checks: 1,
        emit_window_ms: 100,
        ..ScanConfig::default()
    };

    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");

    wait_until(
        || {
            let status = engine.status();
            status.state() == ScanState::Online
        },
        "engine online",
    )
    .await;

    let file = dir.path().join("hello.txt");
    std::fs::write(&file, b"one").unwrap();
    wait_until(|| collector.has("added", "hello.txt"), "added event").await;

    std::fs::write(&file, b"one-two").unwrap();
    wait_until(|| collector.has("modified", "hello.txt"), "modified event").await;

    let hits = engine
        .search("HELLO".to_string(), 10)
        .await
        .expect("search command should respond");
    assert!(
        hits.iter().any(|hit| hit.name == "hello.txt"),
        "search did not find hello.txt: {hits:#?}"
    );

    let renamed = dir.path().join("renamed.txt");
    std::fs::rename(&file, &renamed).unwrap();
    for _ in 0..240 {
        if collector.has("moved", "renamed.txt") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        collector.has("moved", "renamed.txt"),
        "moved event missing; events = {:#?}",
        collector.events.lock().unwrap()
    );

    std::fs::remove_file(&renamed).unwrap();
    for _ in 0..240 {
        if collector.has("removed", "renamed.txt") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        collector.has("removed", "renamed.txt"),
        "removed event missing; events = {:#?}",
        collector.events.lock().unwrap()
    );

    engine.stop().await;
}
