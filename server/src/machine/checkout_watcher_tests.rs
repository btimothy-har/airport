use super::checkout_watcher::{
    CheckoutProbe, CheckoutWatcher, ProbeOutcome, WatcherClock, parse_fetch_interval,
};
use crate::agents::towers::{checkout_store::set_controller_checkout_path, store::end_tower};
use crate::contract::{
    ControllerCheckoutUpdatedData as UpdatedData, EventType, ServerEvent, ServerEventData,
};
use crate::store::{Store, StoreConfig};
use airport_machine::copies::{CheckoutStatus, Repo};
use airport_protocol::{CreateTowerRequest, PlaceRef};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, watch};

type ProbeState = (HashMap<PathBuf, ProbeOutcome>, Vec<(PathBuf, usize)>);
#[derive(Clone, Default)]
struct FakeProbe(Arc<Mutex<ProbeState>>);

impl CheckoutProbe for FakeProbe {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> Vec<ProbeOutcome> {
        let mut g = self.0.lock().unwrap();
        g.1.push((repo.main.clone(), checkouts.len()));
        checkouts.iter().map(|p| g.0[p].clone()).collect()
    }
}

fn ok(h: &str, t: &str, behind: u32) -> ProbeOutcome {
    ProbeOutcome::Status(CheckoutStatus {
        head: h.into(),
        target: t.into(),
        branch: "main".into(),
        behind,
    })
}
fn err(h: Option<&str>, msg: &str) -> ProbeOutcome {
    ProbeOutcome::Failed {
        head: h.map(Into::into),
        error: msg.into(),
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

#[rustfmt::skip]
impl Rig {
    fn new(tag: &str, iv: Option<Duration>) -> Self {
        let dir = super::test_support::unique_temp_dir(tag);
        let store = Arc::new(Store::open_for_test(&dir.join("a.db"), &dir, StoreConfig::default()).unwrap());
        let ((tx, rx), (sh_tx, sh_rx), probe) = (broadcast::channel(32), watch::channel(false), FakeProbe::default());
        let w = CheckoutWatcher::new(Arc::clone(&store), tx.clone(), iv, Arc::new(probe.clone()), sh_rx);
        Self { dir, store, tx, rx, sh_tx, probe, w }
    }
    fn add(&self, place: &str, main: Option<&str>, wt: Option<&str>) -> String {
        let repo = main.map(|m| PlaceRef { key: m.into(), label: "app".into(), main: m.into(), folder: None });
        let req: CreateTowerRequest = serde_json::from_value(serde_json::json!({ "place_key": place, "repo": repo })).unwrap();
        let t = self.store.create_tower(req, &self.tx).unwrap();
        if let Some(p) = wt { set_controller_checkout_path(&self.store, &t.id, p).unwrap(); }
        t.id
    }
    fn set(&self, wt: &str, out: ProbeOutcome) { self.probe.0.lock().unwrap().0.insert(wt.into(), out); }
    fn calls(&self) -> Vec<(PathBuf, usize)> { self.probe.0.lock().unwrap().1.clone() }
    fn drain(&mut self) -> Vec<UpdatedData> {
        std::iter::from_fn(|| self.rx.try_recv().ok()).filter_map(|ev| match ev.data {
            ServerEventData::ControllerCheckoutUpdated(d) => { assert_eq!((ev.id, ev.event_type), (0, EventType::ControllerCheckoutUpdated)); Some(d) }
            _ => None,
        }).collect()
    }
}

#[test]
fn parses_fetch_interval_env_values() {
    #[rustfmt::skip]
    let cases = [
        (None, Some(60_000)), (Some("0"), None), (Some("1"), Some(10)), (Some("9"), Some(10)),
        (Some("10"), Some(10)), (Some("60000"), Some(60_000)), (Some("-1"), Some(60_000)),
        (Some(""), Some(60_000)), (Some("abc"), Some(60_000)),
    ];
    for (raw, ms) in cases {
        assert_eq!(parse_fetch_interval(raw), ms.map(Duration::from_millis));
    }
}

#[tokio::test]
async fn state_machine_transitions_deduplicate_sanitize_and_prune() {
    let mut rig = Rig::new("cw-sm", None);
    let (repo, wt, wt2) = ("/work/app", "/wt/app/ctrl-1", "/wt/app/ctrl-2");
    let (a, b, c) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
    let t1 = rig.add(repo, Some(repo), Some(wt));
    let long_err = format!("fatal:\x07bad\n{}\r\ntail", "x".repeat(250));
    #[rustfmt::skip]
    let steps = [
        (ok(&a, &a, 0), false, None, false),              (ok(&a, &a, 0), false, None, false),
        (ok(&a, &b, 2), false, Some((2, false)), true),   (ok(&a, &b, 2), false, None, true),
        (ok(&a, &c, 3), false, Some((3, false)), true),   (ok(&c, &c, 0), true, Some((0, false)), false),
        (err(Some(&c), &long_err), false, Some((0, true)), true), (err(Some(&c), "e2"), false, None, true),
        (ok(&a, &b, 1), false, Some((1, false)), true),   (err(None, "gone"), false, Some((0, true)), true),
        (ok(&b, &b, 0), false, Some((0, false)), false),
    ];
    for (i, (outcome, refresh, want, init)) in steps.into_iter().enumerate() {
        rig.set(wt, outcome);
        if refresh {
            rig.w.refresh_tower(&t1).await;
        } else {
            rig.w.tick_once().await;
        }
        let got = rig.drain();
        assert_eq!(got.len(), usize::from(want.is_some()), "step {i}");
        if let Some((behind, is_err)) = want {
            assert_eq!(
                (got[0].behind, got[0].error.is_some()),
                (behind, is_err),
                "step {i}"
            );
            if let Some(e) = &got[0].error {
                assert!(e.chars().count() <= 200 && !e.chars().any(char::is_control));
            }
        }
        assert_eq!(rig.w.initial_event(&t1).is_some(), init, "step {i}");
    }
    let t2 = rig.add("/work/app/web", Some(repo), Some(wt2));
    rig.set(wt2, ok(&a, &b, 2));
    rig.w.tick_once().await;
    assert_eq!(rig.drain().len(), 1);
    end_tower(&rig.store, &rig.tx, &t2).unwrap();
    rig.w.tick_once().await;
    assert!(rig.drain().is_empty() && rig.w.initial_event(&t2).is_none());
}

#[tokio::test]
async fn deduplicates_fetch_per_repo_and_notifies_each_tower() {
    let mut rig = Rig::new("cw-dedup", None);
    let (repo, wt_a, wt_b) = ("/work/app", "/wt/app/ctrl-a", "/wt/app/ctrl-b");
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let (ta, tb) = (
        rig.add("/work/app/pkg-a", Some(repo), Some(wt_a)),
        rig.add("/work/app/pkg-b", Some(repo), Some(wt_b)),
    );
    rig.set(wt_a, ok(&a, &b, 2));
    rig.set(wt_b, ok(&a, &b, 1));
    rig.w.tick_once().await;
    assert_eq!(rig.calls(), vec![(PathBuf::from(repo), 2)]);
    let mut ids: Vec<_> = rig.drain().into_iter().map(|d| d.tower_id).collect();
    let mut want = vec![ta, tb];
    ids.sort();
    want.sort();
    assert_eq!(ids, want);
}

#[tokio::test]
async fn parks_when_empty_wakes_on_open_ticks_on_clock_and_shuts_down_cleanly() {
    let rig = Rig::new("cw-loop", Some(Duration::from_millis(50)));
    let clock = FakeClock::default();
    rig.add("/work/plain", None, None);
    let handle = rig.w.spawn_with_clock(clock.clone()).expect("interval");
    tokio::task::yield_now().await;
    assert_eq!(
        (rig.calls().len(), clock.sleeps.load(Ordering::SeqCst)),
        (0, 0)
    );
    rig.set("/wt/app/ctrl-1", ok(&"a".repeat(40), &"a".repeat(40), 0));
    rig.add("/work/app", Some("/work/app"), Some("/wt/app/ctrl-1"));
    rig.w.wake();
    clock.entered.notified().await;
    assert_eq!(
        (rig.calls().len(), clock.sleeps.load(Ordering::SeqCst)),
        (1, 1)
    );
    clock.release.notify_one();
    clock.entered.notified().await;
    assert_eq!(
        (rig.calls().len(), clock.sleeps.load(Ordering::SeqCst)),
        (2, 2)
    );
    rig.sh_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .unwrap()
        .unwrap();
}
