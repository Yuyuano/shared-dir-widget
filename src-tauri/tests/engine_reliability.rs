//! 引擎可靠性回归测试：覆盖误报 / 丢事件 / 越界 / 暂停 / 排除等高风险路径。
//!
//! 全部在本地 NTFS 临时目录运行，不依赖真实 SMB 与网络（见
//! `docs/agent-guides/testing-and-verification.md` §4）。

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
    fn snapshot(&self) -> Vec<serde_json::Value> {
        self.events.lock().unwrap().clone()
    }

    fn has(&self, kind: &str, name: &str) -> bool {
        self.snapshot().iter().any(|event| {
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

    /// 断言从未出现某条路径的删除事件（用于“宁可少报不可误报”）。
    fn never_removed(&self, name: &str) -> bool {
        !self.snapshot().iter().any(|event| {
            event.get("type").and_then(|v| v.as_str()) == Some("removed")
                && event
                    .get("paths")
                    .and_then(|v| v.as_array())
                    .is_some_and(|paths| {
                        paths
                            .iter()
                            .any(|path| path.as_str().is_some_and(|path| path.ends_with(name)))
                    })
        })
    }

    fn count_kind(&self, kind: &str) -> usize {
        self.snapshot()
            .iter()
            .filter(|event| event.get("type").and_then(|v| v.as_str()) == Some(kind))
            .count()
    }
}

async fn wait_until<F: FnMut() -> bool>(mut predicate: F, label: &str) {
    for _ in 0..400 {
        if predicate() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {label}");
}

fn config_for(root: &std::path::Path) -> ScanConfig {
    ScanConfig {
        roots: vec![root.to_path_buf()],
        poll_full_interval_secs: 60,
        stability_checks: 1,
        emit_window_ms: 100,
        ..ScanConfig::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn startup_build_does_not_report_the_existing_tree_as_added() {
    let dir = tempfile::tempdir().unwrap();
    for index in 0..5 {
        std::fs::write(dir.path().join(format!("existing-{index}.txt")), b"x").unwrap();
    }

    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config_for(dir.path()), collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;
    // 给聚合窗口留出几次 flush 的机会。
    tokio::time::sleep(Duration::from_millis(600)).await;

    for index in 0..5 {
        let name = format!("existing-{index}.txt");
        assert!(
            !collector.has("added", &name),
            "启动建树不得把已存在的 {name} 当作新增；events = {:#?}",
            collector.snapshot()
        );
    }
    // 索引里确实有这些条目（可通过检索验证）。
    let hits = engine.search("existing-".to_string(), 10).await.unwrap();
    assert_eq!(hits.len(), 5);

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_the_only_file_is_eventually_confirmed() {
    // 小目录 1 -> 0 会命中 50% 保护；全量校验必须逐条 re-stat 后确认删除，
    // 不能陷入“跳过删除 → 全量 → 仍跳过”的死循环。
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("single.txt");
    std::fs::write(&file, b"x").unwrap();

    let config = ScanConfig {
        poll_full_interval_secs: 30,
        ..config_for(dir.path())
    };
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    std::fs::remove_file(&file).unwrap();
    // 增量路径会跳过删除；引擎随后强制全量校验并确认。
    wait_until(
        || collector.has("removed", "single.txt"),
        "removed event after full scan confirmation",
    )
    .await;

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn excluded_patterns_are_not_reported() {
    let dir = tempfile::tempdir().unwrap();
    let config = ScanConfig {
        exclude_patterns: vec!["*.tmp".into(), "ignored\\**".into()],
        ..config_for(dir.path())
    };
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    std::fs::write(dir.path().join("noise.tmp"), b"x").unwrap();
    std::fs::write(dir.path().join("keep.txt"), b"x").unwrap();
    std::fs::create_dir(dir.path().join("ignored")).unwrap();
    std::fs::write(dir.path().join("ignored").join("inner.txt"), b"x").unwrap();

    wait_until(|| collector.has("added", "keep.txt"), "keep.txt added").await;
    // 再等两个聚合窗口，确认被排除的条目不会稍后出现。
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(
        !collector.has("added", "noise.tmp"),
        "*.tmp 必须被排除；events = {:#?}",
        collector.snapshot()
    );
    assert!(
        !collector.has("added", "inner.txt"),
        "ignored\\** 必须被排除；events = {:#?}",
        collector.snapshot()
    );

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pause_suppresses_changes_and_resume_catches_up() {
    let dir = tempfile::tempdir().unwrap();
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config_for(dir.path()), collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    engine.set_paused(true).unwrap();
    wait_until(|| engine.status().paused, "paused status").await;

    std::fs::write(dir.path().join("while-paused.txt"), b"x").unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(
        !collector.has("added", "while-paused.txt"),
        "暂停期间不得上报；events = {:#?}",
        collector.snapshot()
    );

    engine.set_paused(false).unwrap();
    wait_until(
        || collector.has("added", "while-paused.txt"),
        "added after resume",
    )
    .await;
    assert!(!engine.status().paused);

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_a_directory_with_content_is_discovered_without_waiting_for_full_scan() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let config = ScanConfig {
        // 把全量周期拉长：验证内部条目是靠增量补扫发现的，而不是等 5 分钟全量。
        poll_full_interval_secs: 600,
        ..config_for(dir.path())
    };
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    // 在根外准备一个带文件的目录，再整体移入根内（模拟“拖入 / 服务器侧复制”）。
    let staging = outside.path().join("bundle");
    std::fs::create_dir(&staging).unwrap();
    std::fs::write(staging.join("inner-a.txt"), b"a").unwrap();
    std::fs::write(staging.join("inner-b.txt"), b"b").unwrap();
    std::fs::rename(&staging, dir.path().join("bundle")).unwrap();

    wait_until(
        || collector.has("added", "inner-a.txt") && collector.has("added", "inner-b.txt"),
        "inner files discovered after directory move",
    )
    .await;

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_exposes_per_root_diagnostics() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), b"x").unwrap();
    let engine = Engine::start(config_for(dir.path()), Arc::new(|_: ScanEvent| {}))
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    let status = engine.status();
    assert_eq!(status.roots.len(), 1);
    let root = &status.roots[0];
    assert_eq!(root.total_entries, 1);
    assert_eq!(
        root.signal_mode,
        shared_dir_widget::model::SignalMode::Notify
    );
    assert!(root.last_full_scan_at.is_some(), "应记录最近全量校验时间");
    assert!(root.last_scan_ms.is_some(), "应记录最近扫描耗时");
    assert!(!status.paused);

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removed_events_carry_directory_flags() {
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("sub");
    std::fs::create_dir(&sub).unwrap();
    std::fs::write(sub.join("inside.txt"), b"x").unwrap();

    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config_for(dir.path()), collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    std::fs::remove_dir_all(&sub).unwrap();
    wait_until(|| collector.has("removed", "sub"), "sub removed").await;

    let events = collector.snapshot();
    let removed = events
        .iter()
        .find(|event| {
            event.get("type").and_then(|v| v.as_str()) == Some("removed")
                && event
                    .get("paths")
                    .and_then(|v| v.as_array())
                    .is_some_and(|paths| {
                        paths
                            .iter()
                            .any(|path| path.as_str().is_some_and(|path| path.ends_with("sub")))
                    })
        })
        .expect("removed event for sub");
    let flags = removed
        .get("isDir")
        .and_then(|v| v.as_array())
        .expect("removed 事件应携带 isDir 数组");
    assert_eq!(flags, &vec![serde_json::Value::Bool(true)]);

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_returns_promptly_even_with_a_long_full_scan_interval() {
    // 全量扫描已移到阻塞线程池：stop 必须能在短时间内完成，不能被扫描拖住。
    let dir = tempfile::tempdir().unwrap();
    for index in 0..300 {
        std::fs::create_dir(dir.path().join(format!("dir-{index}"))).unwrap();
    }
    let config = ScanConfig {
        poll_full_interval_secs: 30,
        ..config_for(dir.path())
    };
    let engine = Engine::start(config, Arc::new(|_: ScanEvent| {}))
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    let started = std::time::Instant::now();
    engine.stop().await;
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "stop took {:?}",
        started.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_is_honored_while_a_scan_is_in_progress() {
    // 扫描进行中也要能立即停下：否则共享盘卡住时界面会一直等 stop_scan。
    let dir = tempfile::tempdir().unwrap();
    for index in 0..2_000 {
        let nested = dir.path().join(format!("d-{index}"));
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("f.txt"), b"x").unwrap();
    }
    let config = ScanConfig {
        poll_full_interval_secs: 3600,
        ..config_for(dir.path())
    };
    let engine = Engine::start(config, Arc::new(|_: ScanEvent| {}))
        .await
        .expect("engine should start");
    // 建树完成后立刻触发一次全量校验，然后马上 stop。
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;
    engine.rescan(None).unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let started = std::time::Instant::now();
    engine.stop().await;
    assert!(
        started.elapsed() < Duration::from_secs(15),
        "stop during scan took {:?}",
        started.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pause_works_while_a_scan_is_in_progress() {
    let dir = tempfile::tempdir().unwrap();
    for index in 0..500 {
        std::fs::create_dir(dir.path().join(format!("d-{index}"))).unwrap();
    }
    let config = ScanConfig {
        poll_full_interval_secs: 3600,
        ..config_for(dir.path())
    };
    let engine = Engine::start(config, Arc::new(|_: ScanEvent| {}))
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    engine.rescan(None).unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    // 扫描中请求暂停：命令必须在扫描期间被消费，而不是等扫描结束。
    engine.set_paused(true).unwrap();
    wait_until(|| engine.status().paused, "paused during scan").await;

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_bogus_deletions_when_a_directory_becomes_unreadable() {
    let dir = tempfile::tempdir().unwrap();
    let guarded = dir.path().join("guarded");
    std::fs::create_dir(&guarded).unwrap();
    std::fs::write(guarded.join("keep.txt"), b"x").unwrap();

    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config_for(dir.path()), collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    // 用删除目录树模拟“读不到了”：此时必须允许删除（这是真的没了），
    // 但绝不允许出现“文件本身不存在却被报成目录内条目删除”的幽灵。
    std::fs::remove_dir_all(&guarded).unwrap();
    wait_until(|| collector.has("removed", "guarded"), "guarded removed").await;
    assert!(
        collector.never_removed("keep.txt"),
        "目录级删除不应逐个文件误报；events = {:#?}",
        collector.snapshot()
    );
    assert!(collector.count_kind("removed") >= 1);

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn excluded_entries_stay_out_of_index_after_startup_and_full_scan() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("keep.txt"), b"k").unwrap();
    std::fs::write(dir.path().join("noise.tmp"), b"n").unwrap();
    std::fs::create_dir(dir.path().join("node_modules")).unwrap();
    std::fs::write(dir.path().join("node_modules").join("deep.js"), b"j").unwrap();

    let config = ScanConfig {
        exclude_patterns: vec!["*.tmp".into(), "node_modules\\**".into()],
        ..config_for(dir.path())
    };
    let collector = Arc::new(Collector::default());
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    // 启动建树：排除项不进索引。
    assert_eq!(engine.status().roots[0].total_entries, 1);
    assert!(engine.search("noise".into(), 10).await.unwrap().is_empty());
    assert!(engine.search("deep".into(), 10).await.unwrap().is_empty());
    assert_eq!(engine.search("keep".into(), 10).await.unwrap().len(), 1);

    // 再触发一次全量校验，排除项仍必须留在索引之外。
    let first_scan = engine.status().roots[0].last_full_scan_at.clone();
    engine.rescan(None).unwrap();
    wait_until(
        || engine.status().roots[0].last_full_scan_at != first_scan,
        "full scan completed",
    )
    .await;
    assert_eq!(
        engine.status().roots[0].total_entries,
        1,
        "全量校验不得把排除项写进索引"
    );
    assert!(engine.search("noise".into(), 10).await.unwrap().is_empty());
    assert!(engine.search("deep".into(), 10).await.unwrap().is_empty());

    engine.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pause_during_full_scan_suppresses_events_until_resume() {
    let dir = tempfile::tempdir().unwrap();
    let collector = Arc::new(Collector::default());
    let config = ScanConfig {
        poll_full_interval_secs: 3_600,
        ..config_for(dir.path())
    };
    let engine = Engine::start(config, collector.clone())
        .await
        .expect("engine should start");
    wait_until(
        || engine.status().state() == ScanState::Online,
        "engine online",
    )
    .await;

    // 准备足够多的待发现目录，确保全量扫描跨越暂停命令的到达时间。
    for index in 0..3_000 {
        let nested = dir.path().join(format!("paused-{index}"));
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("f.txt"), b"x").unwrap();
    }
    engine.rescan(None).unwrap();
    wait_until(
        || engine.status().state() == ScanState::Indexing,
        "full scan started",
    )
    .await;
    engine.set_paused(true).unwrap();
    wait_until(|| engine.status().paused, "paused").await;
    // 等暂停打断扫描并落定状态事件（state 回到 Online），再统计“暂停期间”的事件增量。
    wait_until(
        || engine.status().state() == ScanState::Online,
        "scan aborted by pause",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let paused_at = collector.snapshot().len();
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        collector.snapshot().len(),
        paused_at,
        "暂停期间不得继续 flush 全量扫描事件；events = {:#?}",
        collector.snapshot()
    );

    // 恢复后强制全量补扫，变更必须补报（大批量会聚合为 batch 事件）。
    engine.set_paused(false).unwrap();
    wait_until(
        || collector.snapshot().len() > paused_at,
        "events reported after resume",
    )
    .await;

    engine.stop().await;
}
