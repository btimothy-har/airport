use super::checkout_watcher::{CheckoutWatcher, WatcherClock, parse_fetch_interval};
use super::checkout_watcher_state::{CheckoutProbe, ProbeOutcome, RepoProbeResult};
use crate::agents::towers::{checkout_store::set_controller_checkout_path, end_store::end_tower};
use crate::auth::{AuthIdentity, TokenRole};
use crate::connections::{ConnectionGuard, ConnectionRegistry};
use crate::contract::{
    ControllerCheckoutUpdatedData as UpdatedData, EventType, ServerEvent, ServerEventData,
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
        let outs = checkouts
            .iter()
            .map(|p| match &g.0[p] {
                RepoProbeResult::Outcomes(list) => list[0].clone(),
                RepoProbeResult::Skipped => unreachable!(),
            })
            .collect();
        RepoProbeResult::Outcomes(outs)
    }
}

fn behind(h: &str, t: &str, behind: u32) -> ProbeOutcome {
    ProbeOutcome::Status(CheckoutStatus {
        head: h.into(),
        target: t.into(),
        branch: "main".into(),
        ahead: 0,
        behind,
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
        let connections = ConnectionRegistry::new();
        let (tx, rx) = broadcast::channel(32);
        let (sh_tx, sh_rx) = watch::channel(false);
        let probe = FakeProbe::default();
        let w = CheckoutWatcher::new(
            Arc::clone(&store),
            Arc::clone(&connections),
            tx.clone(),
            iv,
            Arc::new(probe.clone()),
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

    fn connect_controller(&self, tower_id: &str) -> ConnectionGuard {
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

    fn set(&self, wt: &str, out: ProbeOutcome) {
        self.probe
            .0
            .lock()
            .unwrap()
            .0
            .insert(wt.into(), RepoProbeResult::Outcomes(vec![out]));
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
    let mut rig = Rig::new("cw-watch", Some(Duration::from_millis(50)));
    let clock = FakeClock::default();
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let t1 = rig.add("/work/app", Some("/work/app"), Some("/wt/app/ctrl-1"));
    rig.set("/wt/app/ctrl-1", behind(&a, &b, 1));

    let handle = rig.w.spawn_with_clock(clock.clone()).expect("interval");
    tokio::task::yield_now().await;
    assert_eq!(
        (rig.calls().len(), clock.sleeps.load(Ordering::SeqCst)),
        (0, 0)
    );

    let conn = rig.connect_controller(&t1);
    clock.entered.notified().await;
    assert_eq!(rig.calls().len(), 1);
    assert_eq!(rig.drain().len(), 1);
    assert!(rig.w.initial_event(&t1).is_some());

    drop(conn);
    clock.release.notify_one();
    tokio::task::yield_now().await;
    rig.w.tick_once().await;
    assert_eq!(rig.calls().len(), 1);
    assert!(rig.w.initial_event(&t1).is_none());

    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn deduplicates_fetch_per_repo_skips_locked_and_prunes_ended_tower() {
    let mut rig = Rig::new("cw-dedup", None);
    let (repo, wt_a, wt_b) = ("/work/app", "/wt/app/ctrl-a", "/wt/app/ctrl-b");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let ta = rig.add("/work/app/pkg-a", Some(repo), Some(wt_a));
    let tb = rig.add("/work/app/pkg-b", Some(repo), Some(wt_b));
    let _ca = rig.connect_controller(&ta);
    let _cb = rig.connect_controller(&tb);

    rig.set(wt_a, behind(&a, &b, 2));
    rig.set(wt_b, behind(&a, &b, 1));
    rig.w.tick_once().await;
    assert_eq!(rig.calls(), vec![(PathBuf::from(repo), 2)]);
    let mut ids: Vec<_> = rig.drain().into_iter().map(|d| d.tower_id).collect();
    ids.sort();
    let mut want = vec![ta.clone(), tb.clone()];
    want.sort();
    assert_eq!(ids, want);

    // Skipped tick (fetch lock held) keeps cached state intact.
    rig.probe
        .0
        .lock()
        .unwrap()
        .0
        .insert(repo.into(), RepoProbeResult::Skipped);
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty() && rig.w.initial_event(&ta).is_some());
    rig.probe.0.lock().unwrap().0.remove(&PathBuf::from(repo));

    end_tower(&rig.store, &rig.tx, &tb).unwrap();
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty() && rig.w.initial_event(&tb).is_none());
}

#[tokio::test]
async fn store_error_keeps_cache_and_sleeps_instead_of_parking() {
    let mut rig = Rig::new("cw-store-err", Some(Duration::from_millis(50)));
    let clock = FakeClock::default();
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let t1 = rig.add("/work/app", Some("/work/app"), Some("/wt/app/ctrl-1"));
    let _conn = rig.connect_controller(&t1);
    rig.set("/wt/app/ctrl-1", behind(&a, &b, 2));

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
    let connections = ConnectionRegistry::new();
    let (tx, mut rx) = broadcast::channel(32);
    let (sh_tx, sh_rx) = watch::channel(false);
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let (slow_repo, fast_repo) = (dir.join("slow-repo"), dir.join("fast-repo"));
    std::fs::create_dir_all(&slow_repo).unwrap();
    std::fs::create_dir_all(&fast_repo).unwrap();
    let probe = Arc::new(BlockingProbe {
        slow_repo: airport_machine::copies::real(&slow_repo),
        entered: Mutex::new(Some(entered_tx)),
        release: Mutex::new(Some(release_rx)),
        fast_outcome: behind(&a, &b, 1),
    });
    let w = CheckoutWatcher::new(
        Arc::clone(&store),
        Arc::clone(&connections),
        tx.clone(),
        Some(Duration::from_secs(60)),
        probe,
        sh_rx,
        RequestLog::noop(),
    );

    let add_and_connect = |main: &PathBuf, wt: &str| {
        let m = main.to_string_lossy().into_owned();
        let req: CreateTowerRequest = serde_json::from_value(serde_json::json!({
            "place_key": m,
            "repo": PlaceRef { key: m.clone(), label: "r".into(), main: m, folder: None },
        }))
        .unwrap();
        let t = store.create_tower(req, &tx).unwrap();
        set_controller_checkout_path(&store, &t.id, wt).unwrap();
        let id = AuthIdentity {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(t.id.clone()),
            flight_id: None,
            flight_callsign: None,
            terminal_key: None,
        };
        let (guard, _rx) = connections.register("tok", &id, None, None);
        (t.id, guard)
    };
    let (_t_slow, _gs) = add_and_connect(&slow_repo, "/wt/slow");
    let (t_fast, _gf) = add_and_connect(&fast_repo, "/wt/fast");

    let handle = w.spawn_with_clock(FakeClock::default()).expect("interval");
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .unwrap()
        .unwrap();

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
    assert_eq!((ev.tower_id, ev.behind), (t_fast, 1));

    sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
    let _ = release_tx.send(());
    let _ = std::fs::remove_dir_all(&dir);
}
