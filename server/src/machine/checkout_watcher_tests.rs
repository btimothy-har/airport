use super::checkout_watcher::{
    CheckoutProbe, CheckoutWatcher, SystemCheckoutProbe, WatcherClock, parse_fetch_interval,
};
use super::checkout_watcher_state::{ProbeOutcome, RepoProbeResult};
use crate::agents::towers::{checkout_store::set_controller_checkout_path, store::end_tower};
use crate::contract::{
    ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData as UpdatedData, EventType,
    ServerEvent, ServerEventData,
};
use crate::log::RequestLog;
use crate::store::{Store, StoreConfig, StoreError};
use airport_machine::copies::{CheckoutStatus, Repo};
use airport_protocol::{CreateTowerRequest, PlaceRef};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, watch};

type ProbeState = (HashMap<PathBuf, RepoProbeResult>, Vec<(PathBuf, usize)>);

#[derive(Clone, Default)]
struct FakeProbe(Arc<Mutex<ProbeState>>);

impl CheckoutProbe for FakeProbe {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult {
        let mut g = self.0.lock().unwrap();
        g.1.push((repo.main.clone(), checkouts.len()));
        if let Some(RepoProbeResult::Skipped) = g.0.get(&repo.main) {
            return RepoProbeResult::Skipped;
        }
        let outcomes = checkouts
            .iter()
            .map(|p| match g.0.get(p).expect("configured probe outcome") {
                RepoProbeResult::Outcomes(list) => list[0].clone(),
                RepoProbeResult::Skipped => unreachable!(),
            })
            .collect();
        RepoProbeResult::Outcomes(outcomes)
    }
}

fn status_outcome(branch: &str, h: &str, t: &str, ahead: u32, behind: u32) -> ProbeOutcome {
    ProbeOutcome::Status(CheckoutStatus {
        head: h.into(),
        target: t.into(),
        branch: branch.into(),
        ahead,
        behind,
    })
}

fn fetch_failed(kind: ControllerCheckoutErrorKind, h: Option<&str>, detail: &str) -> ProbeOutcome {
    ProbeOutcome::FetchFailed {
        kind,
        head: h.map(Into::into),
        detail: detail.into(),
    }
}

fn unreadable(branch: &str, target: &str, detail: &str) -> ProbeOutcome {
    ProbeOutcome::CheckoutUnreadable {
        branch: branch.into(),
        target: target.into(),
        detail: detail.into(),
    }
}

#[derive(Clone, Default)]
struct FakeClock {
    sleeps: Arc<AtomicUsize>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl WatcherClock for FakeClock {
    async fn sleep(&self, _dur: Duration) {
        self.sleeps.fetch_add(1, Ordering::SeqCst);
        self.entered.notify_one();
        self.release.notified().await;
    }
}

struct Rig {
    dir: PathBuf,
    store: Arc<Store>,
    tx: broadcast::Sender<ServerEvent>,
    rx: broadcast::Receiver<ServerEvent>,
    sh_tx: watch::Sender<bool>,
    probe: FakeProbe,
    w: CheckoutWatcher,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Rig {
    fn new(tag: &str, iv: Option<Duration>) -> Self {
        let dir = super::test_support::unique_temp_dir(tag);
        let store = Arc::new(
            Store::open_for_test(&dir.join("a.db"), &dir, StoreConfig::default()).unwrap(),
        );
        let (tx, rx) = broadcast::channel(32);
        let (sh_tx, sh_rx) = watch::channel(false);
        let probe = FakeProbe::default();
        let w = CheckoutWatcher::new(
            Arc::clone(&store),
            tx.clone(),
            iv,
            Arc::new(probe.clone()),
            sh_rx,
            RequestLog::noop(),
        );
        Self {
            dir,
            store,
            tx,
            rx,
            sh_tx,
            probe,
            w,
        }
    }

    fn add(&self, place: &str, main: Option<&str>, wt: Option<&str>) -> String {
        let repo = main.map(|m| PlaceRef {
            key: m.into(),
            label: "app".into(),
            main: m.into(),
            folder: None,
        });
        let req: CreateTowerRequest = serde_json::from_value(serde_json::json!({
            "place_key": place,
            "repo": repo,
        }))
        .unwrap();
        let t = self.store.create_tower(req, &self.tx).unwrap();
        if let Some(p) = wt {
            set_controller_checkout_path(&self.store, &t.id, p).unwrap();
        }
        t.id
    }

    fn set(&self, wt: &str, out: ProbeOutcome) {
        self.probe
            .0
            .lock()
            .unwrap()
            .0
            .insert(wt.into(), RepoProbeResult::Outcomes(vec![out]));
    }

    fn set_repo_skipped(&self, repo_main: &str) {
        self.probe
            .0
            .lock()
            .unwrap()
            .0
            .insert(repo_main.into(), RepoProbeResult::Skipped);
    }

    fn clear_repo_skipped(&self, repo_main: &str) {
        self.probe
            .0
            .lock()
            .unwrap()
            .0
            .remove(&PathBuf::from(repo_main));
    }

    fn calls(&self) -> Vec<(PathBuf, usize)> {
        self.probe.0.lock().unwrap().1.clone()
    }

    fn drain(&mut self) -> Vec<UpdatedData> {
        std::iter::from_fn(|| self.rx.try_recv().ok())
            .filter_map(|ev| match ev.data {
                ServerEventData::ControllerCheckoutUpdated(d) => {
                    assert_eq!(
                        (ev.id, ev.event_type),
                        (0, EventType::ControllerCheckoutUpdated)
                    );
                    Some(d)
                }
                _ => None,
            })
            .collect()
    }
}

#[test]
fn parses_fetch_interval_env_values() {
    let cases = [
        (None, Some(60_000)),
        (Some("0"), None),
        (Some("1"), Some(10)),
        (Some("9"), Some(10)),
        (Some("10"), Some(10)),
        (Some("60000"), Some(60_000)),
        (Some("-1"), Some(60_000)),
        (Some(""), Some(60_000)),
        (Some("abc"), Some(60_000)),
    ];
    for (raw, ms) in cases {
        assert_eq!(parse_fetch_interval(raw), ms.map(Duration::from_millis));
    }
}

#[tokio::test]
async fn fresh_watcher_reports_behind_force_back_skip_and_recovery_to_same_commit() {
    let mut rig = Rig::new("cw-transitions", None);
    let (repo, wt) = ("/work/app", "/wt/app/ctrl-1");
    let (a, b, c) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
    let t1 = rig.add(repo, Some(repo), Some(wt));
    let _watch = rig.w.watch_tower(&t1);

    let steps: Vec<(&str, Option<ProbeOutcome>, Option<UpdatedData>, bool)> = vec![
        (
            "fresh watcher over checkout already behind",
            Some(status_outcome("main", &a, &b, 0, 2)),
            Some(UpdatedData {
                tower_id: t1.clone(),
                checkout_path: wt.into(),
                branch: Some("main".into()),
                head: Some(a.clone()),
                target: Some(b.clone()),
                ahead: 0,
                behind: 2,
                error_kind: None,
                seq: 1,
            }),
            true,
        ),
        (
            "duplicate behind state emits nothing",
            Some(status_outcome("main", &a, &b, 0, 2)),
            None,
            true,
        ),
        ("skipped tick leaves cached state intact", None, None, true),
        (
            "force-push backwards emits ahead count",
            Some(status_outcome("main", &b, &a, 1, 0)),
            Some(UpdatedData {
                tower_id: t1.clone(),
                checkout_path: wt.into(),
                branch: Some("main".into()),
                head: Some(b.clone()),
                target: Some(a.clone()),
                ahead: 1,
                behind: 0,
                error_kind: None,
                seq: 2,
            }),
            true,
        ),
        (
            "recovery to same commit clears snapshot",
            Some(status_outcome("main", &b, &b, 0, 0)),
            Some(UpdatedData {
                tower_id: t1.clone(),
                checkout_path: wt.into(),
                branch: Some("main".into()),
                head: Some(b.clone()),
                target: Some(b.clone()),
                ahead: 0,
                behind: 0,
                error_kind: None,
                seq: 3,
            }),
            false,
        ),
        (
            "further move to c emits new seq",
            Some(status_outcome("main", &b, &c, 0, 1)),
            Some(UpdatedData {
                tower_id: t1.clone(),
                checkout_path: wt.into(),
                branch: Some("main".into()),
                head: Some(b.clone()),
                target: Some(c.clone()),
                ahead: 0,
                behind: 1,
                error_kind: None,
                seq: 4,
            }),
            true,
        ),
    ];

    for (label, maybe_outcome, want_event, want_snapshot) in steps {
        match maybe_outcome {
            Some(out) => {
                rig.clear_repo_skipped(repo);
                rig.set(wt, out);
            }
            None => rig.set_repo_skipped(repo),
        }
        rig.w.tick_once().await;
        let got = rig.drain();
        match want_event {
            Some(expected) => {
                assert_eq!(got, vec![expected], "step: {label}");
            }
            None => {
                assert!(got.is_empty(), "step: {label}, got: {got:?}");
            }
        }
        assert_eq!(
            rig.w.initial_event(&t1).is_some(),
            want_snapshot,
            "snapshot mismatch on step: {label}"
        );
    }
}

#[tokio::test]
async fn first_tick_failure_uses_fixed_error_kinds_and_recovers() {
    let mut rig = Rig::new("cw-failures", None);
    let (repo, wt) = ("/work/app", "/wt/app/ctrl-1");
    let a = "a".repeat(40);
    let t1 = rig.add(repo, Some(repo), Some(wt));
    let _watch = rig.w.watch_tower(&t1);

    rig.set(
        wt,
        fetch_failed(
            ControllerCheckoutErrorKind::FetchFailed,
            Some(&a),
            "fatal: secret-remote-banner",
        ),
    );
    rig.w.tick_once().await;
    let got = rig.drain();
    assert_eq!(
        got,
        vec![UpdatedData {
            tower_id: t1.clone(),
            checkout_path: wt.into(),
            branch: None,
            head: Some(a.clone()),
            target: None,
            ahead: 0,
            behind: 0,
            error_kind: Some(ControllerCheckoutErrorKind::FetchFailed),
            seq: 1,
        }]
    );
    assert!(
        !serde_json::to_string(&got[0])
            .unwrap()
            .contains("secret-remote-banner")
    );

    // Consecutive failure of the same kind is deduplicated.
    rig.set(
        wt,
        fetch_failed(
            ControllerCheckoutErrorKind::FetchFailed,
            Some(&a),
            "fatal: another-message",
        ),
    );
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty());

    // Transition to a different kind emits a new event.
    rig.set(
        wt,
        fetch_failed(
            ControllerCheckoutErrorKind::NoDefaultBranch,
            Some(&a),
            "origin has no default branch",
        ),
    );
    rig.w.tick_once().await;
    assert_eq!(
        rig.drain(),
        vec![UpdatedData {
            tower_id: t1.clone(),
            checkout_path: wt.into(),
            branch: None,
            head: Some(a.clone()),
            target: None,
            ahead: 0,
            behind: 0,
            error_kind: Some(ControllerCheckoutErrorKind::NoDefaultBranch),
            seq: 2,
        }]
    );

    // Unreadable checkout keeps branch and target.
    rig.set(wt, unreadable("main", &a, "git rev-parse HEAD failed"));
    rig.w.tick_once().await;
    assert_eq!(
        rig.drain(),
        vec![UpdatedData {
            tower_id: t1.clone(),
            checkout_path: wt.into(),
            branch: Some("main".into()),
            head: None,
            target: Some(a.clone()),
            ahead: 0,
            behind: 0,
            error_kind: Some(ControllerCheckoutErrorKind::CheckoutUnreadable),
            seq: 3,
        }]
    );

    // Recovery to same commit emits up-to-date event and clears snapshot.
    rig.set(wt, status_outcome("main", &a, &a, 0, 0));
    rig.w.tick_once().await;
    assert_eq!(
        rig.drain(),
        vec![UpdatedData {
            tower_id: t1.clone(),
            checkout_path: wt.into(),
            branch: Some("main".into()),
            head: Some(a.clone()),
            target: Some(a.clone()),
            ahead: 0,
            behind: 0,
            error_kind: None,
            seq: 4,
        }]
    );
    assert!(rig.w.initial_event(&t1).is_none());
}

#[tokio::test]
async fn validates_branch_ref_names_and_commit_oids() {
    let mut rig = Rig::new("cw-validate", None);
    let (repo, wt) = ("/work/app", "/wt/app/ctrl-1");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let t1 = rig.add(repo, Some(repo), Some(wt));
    let _watch = rig.w.watch_tower(&t1);

    let too_long = "x".repeat(256);
    for bad_branch in [
        "../escape",
        "bad..name",
        "has space",
        "bad.lock",
        "a//b",
        "a@{0}",
        "bad\x07ctrl",
        too_long.as_str(),
    ] {
        rig.set(wt, status_outcome(bad_branch, &a, &b, 0, 1));
        rig.w.tick_once().await;
        for ev in rig.drain() {
            assert_eq!(ev.branch, None, "must reject invalid branch {bad_branch:?}");
        }
    }

    rig.set(wt, status_outcome("release/2026.12", &a, &b, 0, 1));
    rig.w.tick_once().await;
    let got = rig.drain();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].branch.as_deref(), Some("release/2026.12"));

    rig.set(wt, status_outcome("main", "not-an-oid", &b, 0, 1));
    rig.w.tick_once().await;
    let got = rig.drain();
    assert_eq!(got.len(), 1);
    assert_eq!(
        got[0].error_kind,
        Some(ControllerCheckoutErrorKind::CheckoutUnreadable)
    );
    assert_eq!(got[0].head, None);
    assert_eq!(got[0].target.as_deref(), Some(b.as_str()));
}

#[tokio::test]
async fn watches_tower_only_while_controller_stream_is_connected() {
    let mut rig = Rig::new("cw-watch-lifecycle", Some(Duration::from_millis(50)));
    let clock = FakeClock::default();
    let (repo, wt) = ("/work/app", "/wt/app/ctrl-1");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let t1 = rig.add(repo, Some(repo), Some(wt));
    rig.set(wt, status_outcome("main", &a, &b, 0, 1));

    let handle = rig.w.spawn_with_clock(clock.clone()).expect("interval");
    tokio::task::yield_now().await;
    assert_eq!(
        (rig.calls().len(), clock.sleeps.load(Ordering::SeqCst)),
        (0, 0),
        "unwatched tower must not be probed"
    );

    let guard1 = rig.w.watch_tower(&t1);
    let guard2 = rig.w.watch_tower(&t1);
    clock.entered.notified().await;
    assert_eq!(rig.calls().len(), 1);
    assert_eq!(rig.drain().len(), 1);
    assert!(rig.w.initial_event(&t1).is_some());

    // Dropping one of two guards keeps the tower watched.
    drop(guard1);
    assert!(rig.w.initial_event(&t1).is_some());

    // Dropping the last guard clears cached state and stops polling.
    drop(guard2);
    assert!(rig.w.initial_event(&t1).is_none());
    clock.release.notify_one();
    tokio::task::yield_now().await;
    rig.w.tick_once().await;
    assert_eq!(rig.calls().len(), 1);

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn deduplicates_fetch_per_repo_and_prunes_ended_tower() {
    let mut rig = Rig::new("cw-dedup", None);
    let (repo, wt_a, wt_b) = ("/work/app", "/wt/app/ctrl-a", "/wt/app/ctrl-b");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let ta = rig.add("/work/app/pkg-a", Some(repo), Some(wt_a));
    let tb = rig.add("/work/app/pkg-b", Some(repo), Some(wt_b));
    let _wa = rig.w.watch_tower(&ta);
    let _wb = rig.w.watch_tower(&tb);

    rig.set(wt_a, status_outcome("main", &a, &b, 0, 2));
    rig.set(wt_b, status_outcome("main", &a, &b, 0, 1));
    rig.w.tick_once().await;
    assert_eq!(rig.calls(), vec![(PathBuf::from(repo), 2)]);
    let mut ids: Vec<_> = rig.drain().into_iter().map(|d| d.tower_id).collect();
    let mut want = vec![ta.clone(), tb.clone()];
    ids.sort();
    want.sort();
    assert_eq!(ids, want);

    end_tower(&rig.store, &rig.tx, &tb).unwrap();
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty() && rig.w.initial_event(&tb).is_none());
}

#[tokio::test]
async fn store_error_keeps_cache_and_sleeps_instead_of_parking() {
    let mut rig = Rig::new("cw-store-err", Some(Duration::from_millis(50)));
    let clock = FakeClock::default();
    let (repo, wt) = ("/work/app", "/wt/app/ctrl-1");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let t1 = rig.add(repo, Some(repo), Some(wt));
    let _watch = rig.w.watch_tower(&t1);
    rig.set(wt, status_outcome("main", &a, &b, 0, 2));

    let handle = rig.w.spawn_with_clock(clock.clone()).expect("interval");
    clock.entered.notified().await;
    assert!(rig.w.initial_event(&t1).is_some());
    let _ = rig.drain();

    rig.store
        .with_conn(|c| {
            c.execute_batch("PRAGMA foreign_keys = OFF; DROP TABLE towers;")
                .map_err(|e| StoreError::Internal(e.to_string()))
        })
        .unwrap();

    clock.release.notify_one();
    tokio::time::timeout(Duration::from_secs(2), clock.entered.notified())
        .await
        .expect("watcher must sleep the interval on store error, not park silently");
    assert!(
        rig.w.initial_event(&t1).is_some(),
        "store error must preserve cached state"
    );

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn probes_repos_concurrently_and_exits_on_shutdown_despite_hung_probe() {
    struct BlockingProbe {
        slow_repo: PathBuf,
        entered: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: Mutex<Option<mpsc::Receiver<()>>>,
        fast_outcome: ProbeOutcome,
    }
    impl CheckoutProbe for BlockingProbe {
        fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult {
            if repo.main == self.slow_repo {
                if let Some(tx) = self.entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.release.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                return RepoProbeResult::Skipped;
            }
            RepoProbeResult::Outcomes(vec![self.fast_outcome.clone(); checkouts.len()])
        }
    }

    let dir = super::test_support::unique_temp_dir("cw-concurrent");
    let store =
        Arc::new(Store::open_for_test(&dir.join("a.db"), &dir, StoreConfig::default()).unwrap());
    let (tx, mut rx) = broadcast::channel(32);
    let (sh_tx, sh_rx) = watch::channel(false);
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let slow_repo = dir.join("slow-repo");
    let fast_repo = dir.join("fast-repo");
    std::fs::create_dir_all(&slow_repo).unwrap();
    std::fs::create_dir_all(&fast_repo).unwrap();
    let slow_real = airport_machine::copies::real(&slow_repo);
    let probe = Arc::new(BlockingProbe {
        slow_repo: slow_real,
        entered: Mutex::new(Some(entered_tx)),
        release: Mutex::new(Some(release_rx)),
        fast_outcome: status_outcome("main", &a, &b, 0, 1),
    });
    let w = CheckoutWatcher::new(
        Arc::clone(&store),
        tx.clone(),
        Some(Duration::from_secs(60)),
        probe,
        sh_rx,
        RequestLog::noop(),
    );

    let add_tower = |main: &PathBuf, wt: &str| {
        let m = main.to_string_lossy().into_owned();
        let req: CreateTowerRequest = serde_json::from_value(serde_json::json!({
            "place_key": m,
            "repo": PlaceRef { key: m.clone(), label: "r".into(), main: m, folder: None },
        }))
        .unwrap();
        let t = store.create_tower(req, &tx).unwrap();
        set_controller_checkout_path(&store, &t.id, wt).unwrap();
        t.id
    };
    let t_slow = add_tower(&slow_repo, "/wt/slow");
    let t_fast = add_tower(&fast_repo, "/wt/fast");
    let _ws = w.watch_tower(&t_slow);
    let _wf = w.watch_tower(&t_fast);

    let handle = w.spawn_with_clock(FakeClock::default()).expect("interval");
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .expect("slow repo probe should start")
        .unwrap();

    // Fast repo's notice must arrive while slow repo is still hung.
    let ev = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(ev) = rx.recv().await
                && let ServerEventData::ControllerCheckoutUpdated(d) = ev.data
            {
                return d;
            }
        }
    })
    .await
    .expect("fast repo must not be delayed by hung slow repo");
    assert_eq!(ev.tower_id, t_fast);
    assert_eq!(ev.behind, 1);

    // Shutdown must let the watcher loop exit immediately without waiting for the hung probe.
    sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("watcher loop must return on shutdown without waiting for hung probe")
        .unwrap();

    let _ = release_tx.send(());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn system_probe_reports_unreadable_checkout_preserving_branch_and_target() {
    let dir = super::test_support::unique_temp_dir("cw-sys-unreadable");
    let main = dir.join("repo");
    std::fs::create_dir_all(&main).unwrap();
    let run = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(&main)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run(&["init", "-q", "-b", "main"]);
    std::fs::write(main.join("a.txt"), "hi\n").unwrap();
    run(&["add", "a.txt"]);
    run(&[
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "-m",
        "init",
    ]);
    let head = run(&["rev-parse", "HEAD"]);
    let missing = dir.join("missing-checkout");
    let repo = Repo {
        main: main.clone(),
        label: "app".into(),
    };
    let (_sh_tx, sh_rx) = watch::channel(false);
    let result = SystemCheckoutProbe::new(sh_rx).probe_repo(&repo, &[missing]);
    let _ = std::fs::remove_dir_all(&dir);
    match result {
        RepoProbeResult::Outcomes(list) => match &list[0] {
            ProbeOutcome::CheckoutUnreadable { branch, target, .. } => {
                assert_eq!(branch, "main");
                assert_eq!(target, &head);
            }
            other => panic!("expected CheckoutUnreadable, got {other:?}"),
        },
        RepoProbeResult::Skipped => panic!("unexpected Skipped"),
    }
}
