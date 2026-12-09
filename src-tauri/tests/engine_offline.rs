//! Offline -> recovery smoke test: a missing root must surface as offline and
//! heal without restarting the engine once the share becomes reachable.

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
                        }))
        })
    }

    fn has_recovered(&self) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event.get("type").and_then(|v| v.as_str()) == Some("recovered"))
    }
}

async fn wait_until<F: FnMut() -> bool>(mut predicate: F, label: &str) {
    for _ in 0..300 {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {label}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn missing_root_goes_offline_then_recovers_without_restart() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("share");
    let config = ScanConfig {
        roots: vec![root.clone()],
        poll_full_interval_secs: 60,
        stability_checks: 1,
        emit_window_ms: 100,
        offline_backoff: vec![1],
        ..ScanConfig::default()
    };
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");

    wait_until(
        || engine.status().state() == ScanState::Offline,
        "offline state",
    )
    .await;

    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("recovered.txt"), b"data").unwrap();

    wait_until(
        || engine.status().state() == ScanState::Online,
        "recovered online state",
    )
    .await;
    wait_until(
        || collector.has("added", "recovered.txt"),
        "added after recovery",
    )
    .await;
    assert!(
        collector.has_recovered(),
        "recovery should emit a recovered marker"
    );

    engine.stop().await;
}
