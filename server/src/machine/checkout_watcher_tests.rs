use super::checkout_watcher::{CheckoutWatcher, WatcherClock, parse_fetch_interval};
use super::checkout_watcher_state::{CheckoutProbe, ProbeOutcome, RepoProbeResult};
use crate::agents::towers::checkout_store::set_controller_checkout_path;
use crate::auth::{AuthIdentity, TokenRole};
use crate::connections::{ConnectionGuard, ConnectionRegistry};
use crate::contract::{
    ControllerCheckoutUpdatedData as UpdatedData, EventType, ServerEvent, ServerEventData,
};
use crate::log::RequestLog;
use crate::store::{Store, StoreConfig, StoreError};
use airport_machine::copies::{CheckoutStatus, Repo};
use airport_protocol::{CreateTowerRequest, PlaceRef};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, watch};

struct FnProbe<F>(F);
impl<F: Fn(&Repo, &[PathBuf]) -> RepoProbeResult + Send + Sync> CheckoutProbe for FnProbe<F> {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult {
        (self.0)(repo, checkouts)
    }
}

fn behind(n: u32) -> ProbeOutcome {
    ProbeOutcome::Status(CheckoutStatus {
        head: "a".repeat(40),
        target: "b".repeat(40),
        branch: "main".into(),
        ahead: 0,
        behind: n,
    })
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
    connections: Arc<ConnectionRegistry>,
    tx: broadcast::Sender<ServerEvent>,
    rx: broadcast::Receiver<ServerEvent>,
    sh_tx: watch::Sender<bool>,
    w: CheckoutWatcher,
}
impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
impl Rig {
    fn new(tag: &str, iv: Option<Duration>, probe: impl CheckoutProbe + 'static) -> Self {
        let dir = super::test_support::unique_temp_dir(tag);
        let store = Arc::new(
            Store::open_for_test(&dir.join("a.db"), &dir, StoreConfig::default()).unwrap(),
        );
        let connections = ConnectionRegistry::new();
        let (tx, rx) = broadcast::channel(32);
        let (sh_tx, sh_rx) = watch::channel(false);
        let w = CheckoutWatcher::new(
            Arc::clone(&store),
            Arc::clone(&connections),
            tx.clone(),
            iv,
            Arc::new(probe),
            sh_rx,
            RequestLog::noop(),
        );
        Self {
            dir,
            store,
            connections,
            tx,
            rx,
            sh_tx,
            w,
        }
    }

    fn add(&self, place: &str, main: &str, wt: &str) -> String {
        let repo = PlaceRef {
            key: main.into(),
            label: "app".into(),
            main: main.into(),
            folder: None,
        };
        let req: CreateTowerRequest =
            serde_json::from_value(serde_json::json!({ "place_key": place, "repo": repo }))
                .unwrap();
        let t = self.store.create_tower(req, &self.tx).unwrap();
        set_controller_checkout_path(&self.store, &t.id, wt).unwrap();
        t.id
    }

    fn connect(&self, tower_id: &str) -> ConnectionGuard {
        let id = AuthIdentity {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(tower_id.into()),
            flight_id: None,
            flight_callsign: None,
            terminal_key: None,
        };
        let (guard, _rx) = self.connections.register("tok", &id, None, None);
        self.w.wake();
        guard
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
    for (raw, ms) in [
        (None, Some(60_000)),
        (Some("0"), None),
        (Some("1"), Some(10)),
        (Some("9"), Some(10)),
        (Some("10"), Some(10)),
        (Some("60000"), Some(60_000)),
        (Some("-1"), Some(60_000)),
        (Some(""), Some(60_000)),
        (Some("abc"), Some(60_000)),
    ] {
        assert_eq!(parse_fetch_interval(raw), ms.map(Duration::from_millis));
    }
}

#[tokio::test]
async fn watches_tower_only_while_controller_stream_is_connected() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&calls);
    let mut rig = Rig::new(
        "cw-watch",
        Some(Duration::from_millis(50)),
        FnProbe(move |_: &Repo, xs: &[PathBuf]| {
            c.fetch_add(1, Ordering::SeqCst);
            RepoProbeResult::Outcomes(vec![behind(1); xs.len()])
        }),
    );
    let clock = FakeClock::default();
    let t1 = rig.add("/work/app", "/work/app", "/wt/app/ctrl-1");

    let handle = rig.w.spawn_with_clock(clock.clone()).expect("interval");
    tokio::task::yield_now().await;
    assert_eq!(
        (
            calls.load(Ordering::SeqCst),
            clock.sleeps.load(Ordering::SeqCst)
        ),
        (0, 0)
    );

    let conn = rig.connect(&t1);
    clock.entered.notified().await;
    assert_eq!((calls.load(Ordering::SeqCst), rig.drain().len()), (1, 1));
    assert!(rig.w.initial_event(&t1).is_some());

    drop(conn);
    clock.release.notify_one();
    tokio::task::yield_now().await;
    assert!(rig.w.tick_once().await);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(rig.w.initial_event(&t1).is_none());

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn deduplicates_fetch_per_repo_and_skips_when_fetch_lock_is_held() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let skip = Arc::new(AtomicBool::new(false));
    let (c, s) = (Arc::clone(&calls), Arc::clone(&skip));
    let mut rig = Rig::new(
        "cw-dedup",
        None,
        FnProbe(move |r: &Repo, xs: &[PathBuf]| {
            c.lock().unwrap().push((r.main.clone(), xs.len()));
            if s.load(Ordering::SeqCst) {
                RepoProbeResult::Skipped
            } else {
                RepoProbeResult::Outcomes(vec![behind(2); xs.len()])
            }
        }),
    );
    let ta = rig.add("/work/app/pkg-a", "/work/app", "/wt/app/ctrl-a");
    let tb = rig.add("/work/app/pkg-b", "/work/app", "/wt/app/ctrl-b");
    let (_ca, _cb) = (rig.connect(&ta), rig.connect(&tb));

    rig.w.tick_once().await;
    assert_eq!(
        *calls.lock().unwrap(),
        vec![(PathBuf::from("/work/app"), 2)]
    );
    let mut ids: Vec<_> = rig.drain().into_iter().map(|d| d.tower_id).collect();
    ids.sort();
    let mut want = vec![ta.clone(), tb];
    want.sort();
    assert_eq!(ids, want);

    skip.store(true, Ordering::SeqCst);
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty() && rig.w.initial_event(&ta).is_some());
}

#[tokio::test]
async fn store_error_keeps_cache_and_sleeps_instead_of_parking() {
    let mut rig = Rig::new(
        "cw-store-err",
        Some(Duration::from_millis(50)),
        FnProbe(|_: &Repo, xs: &[PathBuf]| RepoProbeResult::Outcomes(vec![behind(2); xs.len()])),
    );
    let clock = FakeClock::default();
    let t1 = rig.add("/work/app", "/work/app", "/wt/app/ctrl-1");
    let _conn = rig.connect(&t1);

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
    assert!(rig.w.initial_event(&t1).is_some());

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn probes_repos_concurrently_and_exits_on_shutdown_despite_hung_probe() {
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (entered, release) = (Mutex::new(Some(entered_tx)), Mutex::new(Some(release_rx)));
    let slow_dir = super::test_support::unique_temp_dir("cw-slow");
    let fast_dir = super::test_support::unique_temp_dir("cw-fast");
    let slow_real = airport_machine::copies::real(&slow_dir);
    let mut rig = Rig::new(
        "cw-conc",
        Some(Duration::from_secs(60)),
        FnProbe(move |repo: &Repo, xs: &[PathBuf]| {
            if repo.main == slow_real {
                if let Some(tx) = entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                return RepoProbeResult::Skipped;
            }
            RepoProbeResult::Outcomes(vec![behind(1); xs.len()])
        }),
    );
    let (slow_s, fast_s) = (
        slow_dir.to_string_lossy().into_owned(),
        fast_dir.to_string_lossy().into_owned(),
    );
    let (ts, t_fast) = (
        rig.add(&slow_s, &slow_s, "/wt/slow"),
        rig.add(&fast_s, &fast_s, "/wt/fast"),
    );
    let (_gs, _gf) = (rig.connect(&ts), rig.connect(&t_fast));

    let handle = rig
        .w
        .spawn_with_clock(FakeClock::default())
        .expect("interval");
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .unwrap()
        .unwrap();

    let ev = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(ev) = rig.rx.recv().await
                && let ServerEventData::ControllerCheckoutUpdated(d) = ev.data
            {
                return d;
            }
        }
    })
    .await
    .expect("fast repo must not be delayed by hung slow repo");
    assert_eq!((ev.tower_id, ev.behind), (t_fast, 1));

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
    let _ = release_tx.send(());
    let _ = std::fs::remove_dir_all(&slow_dir);
    let _ = std::fs::remove_dir_all(&fast_dir);
}
