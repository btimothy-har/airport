//! Background fetch watcher for detached controller checkouts.

pub(crate) use super::checkout_watcher_probe::SystemCheckoutProbe;
use super::checkout_watcher_state::{Cache, RepoProbeResult, transition};
use crate::contract::{
    ControllerCheckoutUpdatedData as UpdatedData, EventType, ServerEvent, ServerEventData,
};
use crate::log::{RequestLog, classify_store_error};
use crate::store::{Store, StoreError, now_ms};
use airport_machine::copies::{Repo, real};
use airport_protocol::Tower;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{Notify, broadcast, watch};
use tokio::task::JoinSet;

pub(crate) fn parse_fetch_interval(raw: Option<&str>) -> Option<Duration> {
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

pub(crate) trait WatcherClock: Send + Sync {
    fn sleep(&self, dur: Duration) -> impl Future<Output = ()> + Send;
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct TokioWatcherClock;

impl WatcherClock for TokioWatcherClock {
    fn sleep(&self, dur: Duration) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(dur)
    }
}

pub(crate) trait CheckoutProbe: Send + Sync {
    fn probe_repo(&self, repo: &Repo, checkouts: &[PathBuf]) -> RepoProbeResult;
}

type Entry = (String, Repo, String);

fn to_entry(t: Tower) -> Option<Entry> {
    if t.ended_at.is_some() {
        return None;
    }
    let repo = t.repo?;
    let path = t.controller_checkout_path?;
    Some((
        t.id,
        Repo {
            main: repo.main.into(),
            label: repo.label,
        },
        path,
    ))
}

fn to_event(data: UpdatedData) -> ServerEvent {
    let tower_id = Some(data.tower_id.clone());
    ServerEvent {
        id: 0,
        event_type: EventType::ControllerCheckoutUpdated,
        tower_id,
        at: now_ms(),
        data: ServerEventData::ControllerCheckoutUpdated(data),
    }
}

struct Inner {
    store: Arc<Store>,
    tx: broadcast::Sender<ServerEvent>,
    interval: Option<Duration>,
    probe: Arc<dyn CheckoutProbe>,
    sh: watch::Receiver<bool>,
    log: RequestLog,
    notify: Notify,
    cache: Mutex<HashMap<String, Cache>>,
    watched: Mutex<HashMap<String, usize>>,
    next_seq: AtomicU64,
    store_err_logged: AtomicBool,
}

pub struct WatchGuard {
    watcher: CheckoutWatcher,
    tower_id: String,
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        self.watcher.unwatch_tower(&self.tower_id);
    }
}

#[derive(Clone)]
pub struct CheckoutWatcher(Arc<Inner>);

impl CheckoutWatcher {
    pub(crate) fn new(
        store: Arc<Store>,
        tx: broadcast::Sender<ServerEvent>,
        interval: Option<Duration>,
        probe: Arc<dyn CheckoutProbe>,
        sh: watch::Receiver<bool>,
        log: RequestLog,
    ) -> Self {
        Self(Arc::new(Inner {
            store,
            tx,
            interval,
            probe,
            sh,
            log,
            notify: Notify::new(),
            cache: Mutex::default(),
            watched: Mutex::default(),
            next_seq: AtomicU64::new(1),
            store_err_logged: AtomicBool::new(false),
        }))
    }

    pub fn from_env(
        store: Arc<Store>,
        tx: broadcast::Sender<ServerEvent>,
        sh: watch::Receiver<bool>,
        log: RequestLog,
    ) -> Self {
        let iv = parse_fetch_interval(std::env::var("AIRPORT_FETCH_INTERVAL_MS").ok().as_deref());
        let probe = Arc::new(SystemCheckoutProbe::new(sh.clone()));
        Self::new(store, tx, iv, probe, sh, log)
    }

    #[cfg(test)]
    pub(crate) fn for_tests(store: Arc<Store>, tx: broadcast::Sender<ServerEvent>) -> Self {
        let sh = watch::channel(false).1;
        let probe = Arc::new(SystemCheckoutProbe::new(sh.clone()));
        Self::new(store, tx, None, probe, sh, RequestLog::noop())
    }

    pub fn watch_tower(&self, tower_id: &str) -> WatchGuard {
        let mut watched = self.watched();
        let count = watched.entry(tower_id.to_string()).or_insert(0);
        *count += 1;
        let first = *count == 1;
        drop(watched);
        if first {
            self.wake();
        }
        WatchGuard {
            watcher: self.clone(),
            tower_id: tower_id.to_string(),
        }
    }

    fn unwatch_tower(&self, tower_id: &str) {
        let mut watched = self.watched();
        let remove = match watched.get_mut(tower_id) {
            Some(count) if *count > 1 => {
                *count -= 1;
                false
            }
            Some(_) => {
                watched.remove(tower_id);
                true
            }
            None => false,
        };
        drop(watched);
        if remove {
            self.cache().remove(tower_id);
        }
    }

    pub fn wake(&self) {
        self.0.notify.notify_one();
    }

    fn cache(&self) -> MutexGuard<'_, HashMap<String, Cache>> {
        self.0.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn watched(&self) -> MutexGuard<'_, HashMap<String, usize>> {
        self.0.watched.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn is_watched(&self, tower_id: &str) -> bool {
        self.watched().contains_key(tower_id)
    }

    fn log_store_error_once(&self, err: &StoreError) {
        if !self.0.store_err_logged.swap(true, Ordering::SeqCst) {
            self.0
                .log
                .log_job_error("checkout_watcher", classify_store_error(err));
        }
    }
    fn clear_store_error_flag(&self) {
        self.0.store_err_logged.store(false, Ordering::SeqCst);
    }

    pub fn initial_event(&self, tower_id: &str) -> Option<ServerEvent> {
        match self.cache().get(tower_id)? {
            Cache::Moved(d) | Cache::Failed(d) => Some(to_event(d.clone())),
            Cache::UpToDate => None,
        }
    }

    pub(crate) async fn tick_once(&self) {
        let active = match self.active() {
            Ok(list) => {
                self.clear_store_error_flag();
                list
            }
            Err(err) => {
                self.log_store_error_once(&err);
                return;
            }
        };
        let ids: HashSet<&str> = active.iter().map(|e| e.0.as_str()).collect();
        self.cache().retain(|id, _| ids.contains(id.as_str()));

        let mut by_repo: BTreeMap<PathBuf, Vec<Entry>> = BTreeMap::new();
        for e in active {
            by_repo.entry(real(&e.1.main)).or_default().push(e);
        }

        let mut join_set = JoinSet::new();
        for (main, group) in by_repo {
            let label = group.first().map(|e| e.1.label.clone()).unwrap_or_default();
            let paths: Vec<_> = group.iter().map(|e| PathBuf::from(&e.2)).collect();
            let probe = Arc::clone(&self.0.probe);
            let repo = Repo { main, label };
            join_set.spawn_blocking(move || (group, probe.probe_repo(&repo, &paths)));
        }

        let mut sh = self.0.sh.clone();
        loop {
            if *sh.borrow() {
                break;
            }
            let next = tokio::select! {
                biased;
                _ = sh.changed() => break,
                res = join_set.join_next() => res,
            };
            let Some(joined) = next else {
                break;
            };
            let Ok((group, result)) = joined else {
                continue;
            };
            self.apply_repo_result(group, result);
        }
    }

    fn apply_repo_result(&self, group: Vec<Entry>, result: RepoProbeResult) {
        let RepoProbeResult::Outcomes(outcomes) = result else {
            return;
        };
        for ((id, _, path), outcome) in group.into_iter().zip(outcomes) {
            if !self.is_watched(&id) {
                self.cache().remove(&id);
                continue;
            }
            match self.get_active(&id) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    self.cache().remove(&id);
                    continue;
                }
                Err(err) => {
                    self.log_store_error_once(&err);
                    continue;
                }
            }
            let mut cache = self.cache();
            let res = transition(cache.get(&id), &id, &path, outcome, || {
                self.0.next_seq.fetch_add(1, Ordering::SeqCst)
            });
            cache.insert(id, res.next);
            drop(cache);
            if let Some(detail) = res.log_detail {
                self.0.log.log_job_error("checkout_watcher", &detail);
            }
            if let Some(data) = res.emit {
                let _ = self.0.tx.send(to_event(data));
            }
        }
    }

    pub fn spawn(&self) -> Option<tokio::task::JoinHandle<()>> {
        self.spawn_with_clock(TokioWatcherClock)
    }

    pub(crate) fn spawn_with_clock<C: WatcherClock + 'static>(
        &self,
        clock: C,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let interval = self.0.interval?;
        let w = self.clone();
        Some(tokio::spawn(async move {
            let mut sh = w.0.sh.clone();
            while !*sh.borrow() {
                match w.active() {
                    Ok(list) if list.is_empty() => {
                        w.clear_store_error_flag();
                        w.cache().clear();
                        tokio::select! {
                            biased;
                            _ = sh.changed() => break,
                            _ = w.0.notify.notified() => continue,
                        }
                    }
                    Ok(_) => {
                        w.clear_store_error_flag();
                    }
                    Err(err) => {
                        w.log_store_error_once(&err);
                        tokio::select! {
                            biased;
                            _ = sh.changed() => break,
                            _ = w.0.notify.notified() => {}
                            _ = clock.sleep(interval) => {}
                        }
                        continue;
                    }
                }
                tokio::select! {
                    biased;
                    _ = sh.changed() => break,
                    _ = w.tick_once() => {}
                }
                if *sh.borrow() {
                    break;
                }
                if matches!(&w.active(), Ok(list) if list.is_empty()) {
                    continue;
                }
                tokio::select! {
                    biased;
                    _ = sh.changed() => break,
                    _ = w.0.notify.notified() => {}
                    _ = clock.sleep(interval) => {}
                }
            }
        }))
    }

    fn active(&self) -> Result<Vec<Entry>, StoreError> {
        let watched_ids: HashSet<String> = self.watched().keys().cloned().collect();
        if watched_ids.is_empty() {
            return Ok(Vec::new());
        }
        let towers = self.0.store.list_towers(None, None)?;
        Ok(towers
            .into_iter()
            .filter(|t| watched_ids.contains(&t.id))
            .filter_map(to_entry)
            .collect())
    }

    fn get_active(&self, id: &str) -> Result<Option<Entry>, StoreError> {
        if !self.is_watched(id) {
            return Ok(None);
        }
        Ok(self.0.store.get_tower(id)?.and_then(to_entry))
    }
}
