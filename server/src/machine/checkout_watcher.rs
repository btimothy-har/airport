//! Background fetch watcher for detached controller checkouts.

use crate::contract::{
    ControllerCheckoutUpdatedData as UpdatedData, EventType, ServerEvent, ServerEventData,
};
use crate::store::{Store, now_ms};
use airport_machine::copies::{
    CheckoutStatus, CopyContext, RandomUuid, Repo, fetch_default_branch, inspect_checkout_status,
    read_checkout_head, real,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::run::SystemRunner;
use airport_protocol::Tower;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, watch};

pub fn parse_fetch_interval(raw: Option<&str>) -> Option<Duration> {
    let parsed = raw
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u64>().ok());
    match parsed {
        Some(0) => None,
        Some(ms) => Some(Duration::from_millis(ms.max(10))),
        None => Some(Duration::from_millis(60_000)),
    }
}

pub(crate) fn sanitize_error(raw: &str) -> String {
    let kept: String = raw
        .chars()
        .filter(|c| c.is_whitespace() || !c.is_control())
        .collect();
    let s: String = kept
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect();
    match s.trim_end() {
        "" => "fetch failed".into(),
        t => t.into(),
    }
}

pub trait WatcherClock: Send + Sync {
    fn sleep(&self, dur: Duration) -> impl Future<Output = ()> + Send;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TokioWatcherClock;

impl WatcherClock for TokioWatcherClock {
    fn sleep(&self, dur: Duration) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(dur)
    }
}

#[derive(Debug, Clone)]
pub enum ProbeOutcome {
    Status(CheckoutStatus),
    Failed { head: Option<String>, error: String },
}

pub trait CheckoutProbe: Send + Sync {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> Vec<ProbeOutcome>;
}

pub struct SystemCheckoutProbe;

#[rustfmt::skip]
impl CheckoutProbe for SystemCheckoutProbe {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> Vec<ProbeOutcome> {
        let (r, c, u, e) = (SystemRunner, SystemClock, RandomUuid, ProcessEnv);
        let ctx = CopyContext { runner: &r, env: &e, clock: &c, uuid: &u, user_home: PathBuf::new(), shell: user_shell(&e) };
        let fetched = fetch_default_branch(&ctx, repo);
        checkouts.iter().map(|p| match fetched.as_ref().map_err(Clone::clone).and_then(|t| inspect_checkout_status(&r, p, t)) {
            Ok(s) => ProbeOutcome::Status(s),
            Err(err) => ProbeOutcome::Failed { head: read_checkout_head(&r, p), error: err.message },
        }).collect()
    }
}

#[derive(Debug, Clone)]
enum Cache {
    UpToDate,
    Moved(UpdatedData),
    Failed(UpdatedData),
}

type Entry = (String, Repo, String);

#[rustfmt::skip]
fn to_entry(t: Tower) -> Option<Entry> {
    let ((), r, path) = (t.ended_at.is_none().then_some(())?, t.repo?, t.controller_checkout_path?);
    Some((t.id, Repo { main: r.main.into(), label: r.label }, path))
}
#[rustfmt::skip]
fn to_event(d: UpdatedData) -> ServerEvent {
    let tid = Some(d.tower_id.clone());
    ServerEvent { id: 0, event_type: EventType::ControllerCheckoutUpdated, tower_id: tid, at: now_ms(), data: ServerEventData::ControllerCheckoutUpdated(d) }
}
#[rustfmt::skip]
fn transition(prev: Option<&Cache>, id: &str, path: &str, out: ProbeOutcome) -> (Cache, Option<UpdatedData>) {
    let mut d = UpdatedData { tower_id: id.into(), checkout_path: path.into(), branch: None, head: None, target: None, behind: 0, error: None };
    match out {
        ProbeOutcome::Status(s) if s.behind == 0 => {
            (d.branch, d.head, d.target) = (Some(s.branch), Some(s.head), Some(s.target));
            (Cache::UpToDate, matches!(prev, Some(Cache::Moved(_) | Cache::Failed(_))).then_some(d))
        }
        ProbeOutcome::Status(s) => {
            (d.branch, d.head, d.target, d.behind) = (Some(s.branch), Some(s.head), Some(s.target), s.behind);
            let same = matches!(prev, Some(Cache::Moved(p)) if p.head == d.head && p.target == d.target);
            (Cache::Moved(d.clone()), (!same).then_some(d))
        }
        ProbeOutcome::Failed { head, error } => {
            (d.head, d.error) = (head, Some(sanitize_error(&error)));
            (Cache::Failed(d.clone()), (!matches!(prev, Some(Cache::Failed(_)))).then_some(d))
        }
    }
}

struct Inner {
    store: Arc<Store>,
    tx: broadcast::Sender<ServerEvent>,
    interval: Option<Duration>,
    probe: Arc<dyn CheckoutProbe>,
    sh: watch::Receiver<bool>,
    notify: Notify,
    cache: Mutex<HashMap<String, Cache>>,
}

#[derive(Clone)]
pub struct CheckoutWatcher(Arc<Inner>);

impl CheckoutWatcher {
    pub fn new(
        store: Arc<Store>,
        tx: broadcast::Sender<ServerEvent>,
        interval: Option<Duration>,
        probe: Arc<dyn CheckoutProbe>,
        sh: watch::Receiver<bool>,
    ) -> Self {
        Self(Arc::new(Inner {
            store,
            tx,
            interval,
            probe,
            sh,
            notify: Notify::new(),
            cache: Mutex::default(),
        }))
    }

    pub fn from_env(
        store: Arc<Store>,
        tx: broadcast::Sender<ServerEvent>,
        sh: watch::Receiver<bool>,
    ) -> Self {
        let iv = parse_fetch_interval(std::env::var("AIRPORT_FETCH_INTERVAL_MS").ok().as_deref());
        Self::new(store, tx, iv, Arc::new(SystemCheckoutProbe), sh)
    }

    #[cfg(test)]
    pub(crate) fn for_tests(store: Arc<Store>, tx: broadcast::Sender<ServerEvent>) -> Self {
        Self::new(
            store,
            tx,
            None,
            Arc::new(SystemCheckoutProbe),
            watch::channel(false).1,
        )
    }

    pub fn wake(&self) {
        self.0.notify.notify_one();
    }

    fn cache(&self) -> MutexGuard<'_, HashMap<String, Cache>> {
        self.0.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn initial_event(&self, tower_id: &str) -> Option<ServerEvent> {
        match self.cache().get(tower_id)? {
            Cache::Moved(d) | Cache::Failed(d) => Some(to_event(d.clone())),
            Cache::UpToDate => None,
        }
    }

    pub async fn tick_once(&self) {
        let active = self.active();
        let ids: HashSet<&str> = active.iter().map(|e| e.0.as_str()).collect();
        self.cache().retain(|id, _| ids.contains(id.as_str()));
        let mut by_repo: BTreeMap<PathBuf, Vec<Entry>> = BTreeMap::new();
        for e in active {
            by_repo.entry(real(&e.1.main)).or_default().push(e);
        }
        for (main, group) in by_repo {
            if *self.0.sh.borrow() {
                break;
            }
            self.probe_and_apply(main, group).await;
        }
    }

    pub async fn refresh_tower(&self, tower_id: &str) {
        let Some(e) = self.get_active(tower_id) else {
            self.cache().remove(tower_id);
            return;
        };
        self.probe_and_apply(real(&e.1.main), vec![e]).await;
    }

    pub fn spawn(&self) -> Option<tokio::task::JoinHandle<()>> {
        self.spawn_with_clock(TokioWatcherClock)
    }

    pub fn spawn_with_clock<C: WatcherClock + 'static>(
        &self,
        clock: C,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let interval = self.0.interval?;
        let w = self.clone();
        Some(tokio::spawn(async move {
            let mut sh = w.0.sh.clone();
            while !*sh.borrow() {
                if w.active().is_empty() {
                    w.cache().clear();
                    tokio::select! { biased; _ = sh.changed() => break, _ = w.0.notify.notified() => continue }
                }
                w.tick_once().await;
                if *sh.borrow() || w.active().is_empty() {
                    continue;
                }
                tokio::select! { biased; _ = sh.changed() => break, _ = w.0.notify.notified() => {}, _ = clock.sleep(interval) => {} }
            }
        }))
    }

    #[rustfmt::skip]
    fn active(&self) -> Vec<Entry> {
        self.0.store.list_towers(None, None).unwrap_or_default().into_iter().filter_map(to_entry).collect()
    }
    fn get_active(&self, id: &str) -> Option<Entry> {
        self.0.store.get_tower(id).ok().flatten().and_then(to_entry)
    }
    #[rustfmt::skip]
    async fn probe_and_apply(&self, main: PathBuf, group: Vec<Entry>) {
        let label = group.first().map(|e| e.1.label.clone()).unwrap_or_default();
        let paths: Vec<_> = group.iter().map(|e| PathBuf::from(&e.2)).collect();
        let (probe, repo) = (Arc::clone(&self.0.probe), Repo { main, label });
        let Ok(outs) = tokio::task::spawn_blocking(move || probe.probe_repo(&repo, &paths)).await else { return; };
        for ((id, _, path), outcome) in group.into_iter().zip(outs) {
            let ok = self.get_active(&id).is_some();
            let mut cache = self.cache();
            if !ok { cache.remove(&id); continue; }
            let (next, data) = transition(cache.get(&id), &id, &path, outcome);
            cache.insert(id, next);
            drop(cache);
            if let Some(d) = data { let _ = self.0.tx.send(to_event(d)); }
        }
    }
}
