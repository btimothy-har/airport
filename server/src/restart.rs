use std::time::Duration;
use tokio::sync::watch;

pub const DEFAULT_RESTART_INTERVAL_SECS: u64 = 14_400;
// Exceeds the longest single request (deliveries wait=true: MAX_WAIT_TTL_MS + MAX_GRACE_MS = 65s).
pub const DEFAULT_QUIET_WAIT_SECS: u64 = 75;
const _: () = assert!(
    DEFAULT_QUIET_WAIT_SECS * 1000
        > (crate::deliveries::routes::MAX_WAIT_TTL_MS + crate::deliveries::routes::MAX_GRACE_MS)
            as u64
);
pub const MANAGED_ENV: &str = "AIRPORT_SERVER_MANAGED";
pub const RESTART_INTERVAL_ENV: &str = "AIRPORT_RESTART_INTERVAL_SECS";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestartConfig {
    pub interval: Duration,
    pub quiet_wait: Duration,
}

impl RestartConfig {
    pub fn from_env() -> Option<Self> {
        let managed = std::env::var(MANAGED_ENV).ok();
        let interval = std::env::var(RESTART_INTERVAL_ENV).ok();
        Self::from_values(managed.as_deref(), interval.as_deref())
    }

    pub fn from_values(managed: Option<&str>, interval: Option<&str>) -> Option<Self> {
        if managed.map(str::trim) != Some("1") {
            return None;
        }
        // Invalid or overflowing values fall back to the default so a bad plist edit cannot crash-loop launchd.
        let secs = interval
            .map(str::trim)
            .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(DEFAULT_RESTART_INTERVAL_SECS);
        if secs == 0 {
            return None;
        }
        Some(Self {
            interval: Duration::from_secs(secs),
            quiet_wait: Duration::from_secs(DEFAULT_QUIET_WAIT_SECS),
        })
    }
}

#[derive(Clone)]
pub struct InFlightTracker {
    tx: watch::Sender<usize>,
}

impl Default for InFlightTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl InFlightTracker {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(0);
        Self { tx }
    }

    pub fn track(&self) -> InFlightGuard {
        self.tx.send_modify(|n| *n += 1);
        InFlightGuard {
            tx: self.tx.clone(),
        }
    }

    pub fn count(&self) -> usize {
        *self.tx.borrow()
    }

    pub async fn wait_until_idle(&self) {
        let mut rx = self.tx.subscribe();
        let _ = rx.wait_for(|&n| n == 0).await;
    }
}

pub struct InFlightGuard {
    tx: watch::Sender<usize>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.tx.send_modify(|n| *n -= 1);
    }
}

pub trait Clock: Send + Sync {
    fn sleep(&self, duration: Duration) -> impl Future<Output = ()> + Send;
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TokioClock;

impl Clock for TokioClock {
    fn sleep(&self, duration: Duration) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(duration)
    }
}

fn deferred_message(d: Duration) -> String {
    format!(
        "airport-server serve: scheduled restart deferred (requests in progress for {}s)",
        d.as_secs()
    )
}

pub async fn wait_for_scheduled_restart<C: Clock>(
    cfg: &RestartConfig,
    tracker: &InFlightTracker,
    clock: &C,
    log: &crate::log::RequestLog,
) {
    wait_for_scheduled_restart_with_hook(cfg, tracker, clock, |d| {
        eprintln!("{}", deferred_message(d));
        log.log_lifecycle(
            "scheduled_restart_deferred",
            Some(&format!("requests in progress for {}s", d.as_secs())),
        );
    })
    .await;
}

async fn wait_for_scheduled_restart_with_hook<C: Clock>(
    cfg: &RestartConfig,
    tracker: &InFlightTracker,
    clock: &C,
    mut on_deferred: impl FnMut(Duration),
) {
    loop {
        clock.sleep(cfg.interval).await;
        tokio::select! {
            biased;
            _ = tracker.wait_until_idle() => return,
            _ = clock.sleep(cfg.quiet_wait) => {
                on_deferred(cfg.quiet_wait);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone)]
    struct FakeClock {
        now: watch::Sender<Duration>,
    }

    impl FakeClock {
        fn new() -> Self {
            let (now, _) = watch::channel(Duration::ZERO);
            Self { now }
        }

        fn now(&self) -> Duration {
            *self.now.borrow()
        }

        fn advance(&self, by: Duration) {
            self.now.send_modify(|t| *t += by);
        }
    }

    impl Clock for FakeClock {
        fn sleep(&self, duration: Duration) -> impl Future<Output = ()> + Send {
            let target = self.now() + duration;
            let mut rx = self.now.subscribe();
            async move {
                let _ = rx.wait_for(|&t| t >= target).await;
            }
        }
    }

    async fn settle() {
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
    }

    #[test]
    fn from_values_parses_managed_gate_and_interval_matrix() {
        let default_cfg = Some(RestartConfig {
            interval: Duration::from_secs(14_400),
            quiet_wait: Duration::from_secs(75),
        });
        let custom_3600 = Some(RestartConfig {
            interval: Duration::from_secs(3600),
            quiet_wait: Duration::from_secs(75),
        });

        let cases = &[
            ("unmanaged unset", None, Some("60"), None),
            ("unmanaged empty", Some(""), Some("60"), None),
            ("unmanaged zero", Some("0"), Some("60"), None),
            ("unmanaged true", Some("true"), Some("60"), None),
            ("managed unset interval", Some("1"), None, default_cfg),
            ("managed empty interval", Some("1"), Some(""), default_cfg),
            (
                "managed whitespace interval",
                Some(" 1 "),
                Some("   "),
                default_cfg,
            ),
            (
                "managed custom interval",
                Some("1"),
                Some("3600"),
                custom_3600,
            ),
            (
                "managed trimmed custom interval",
                Some("1"),
                Some(" 3600 "),
                custom_3600,
            ),
            ("managed zero disables", Some("1"), Some("0"), None),
            (
                "managed plus prefix falls back",
                Some("1"),
                Some("+5"),
                default_cfg,
            ),
            (
                "managed negative falls back",
                Some("1"),
                Some("-5"),
                default_cfg,
            ),
            (
                "managed non-numeric falls back",
                Some("1"),
                Some("abc"),
                default_cfg,
            ),
            (
                "managed u64 overflow falls back",
                Some("1"),
                Some("18446744073709551616"),
                default_cfg,
            ),
        ];

        for (label, managed, interval, expected) in cases {
            assert_eq!(
                RestartConfig::from_values(*managed, *interval),
                *expected,
                "case: {label}"
            );
        }
    }

    #[tokio::test]
    async fn in_flight_guard_drop_restores_idle_count_and_wakes_waiter() {
        let tracker = InFlightTracker::new();
        assert_eq!(tracker.count(), 0);

        let guard = tracker.track();
        assert_eq!(tracker.count(), 1);

        let waiter_tracker = tracker.clone();
        let waiter = tokio::spawn(async move {
            waiter_tracker.wait_until_idle().await;
        });

        settle().await;
        assert!(!waiter.is_finished());

        drop(guard);
        assert_eq!(tracker.count(), 0);
        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("wait_until_idle should resolve after guard drop")
            .unwrap();
    }

    #[tokio::test]
    async fn idle_scheduled_restart_fires_after_default_four_hour_interval() {
        let cfg = RestartConfig {
            interval: Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS),
            quiet_wait: Duration::from_secs(DEFAULT_QUIET_WAIT_SECS),
        };
        let tracker = InFlightTracker::new();
        let clock = FakeClock::new();

        let task = tokio::spawn({
            let tracker = tracker.clone();
            let clock = clock.clone();
            async move {
                wait_for_scheduled_restart(&cfg, &tracker, &clock, &crate::log::RequestLog::noop())
                    .await;
                clock.now()
            }
        });

        settle().await;
        clock.advance(Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS - 1));
        settle().await;
        assert!(!task.is_finished(), "must not fire before interval elapses");

        clock.advance(Duration::from_secs(1));
        settle().await;
        assert!(
            task.is_finished(),
            "must fire once interval elapses while idle"
        );
        assert_eq!(
            task.await.unwrap(),
            Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS)
        );
    }

    #[tokio::test]
    async fn busy_then_idle_within_quiet_wait_window_defers_until_idle() {
        let cfg = RestartConfig {
            interval: Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS),
            quiet_wait: Duration::from_secs(DEFAULT_QUIET_WAIT_SECS),
        };
        let tracker = InFlightTracker::new();
        let clock = FakeClock::new();
        let deferred = Arc::new(Mutex::new(Vec::<Duration>::new()));
        let deferred_hook = Arc::clone(&deferred);

        let guard = tracker.track();
        let task = tokio::spawn({
            let tracker = tracker.clone();
            let clock = clock.clone();
            async move {
                wait_for_scheduled_restart_with_hook(&cfg, &tracker, &clock, |d| {
                    deferred_hook.lock().unwrap().push(d);
                })
                .await;
                clock.now()
            }
        });

        settle().await;
        clock.advance(Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS));
        settle().await;
        assert!(
            !task.is_finished(),
            "must not resolve while request is in flight"
        );

        clock.advance(Duration::from_secs(30));
        settle().await;
        assert!(
            !task.is_finished(),
            "must stay pending within quiet-wait window"
        );

        drop(guard);
        settle().await;
        assert!(task.is_finished(), "must resolve immediately once idle");
        assert_eq!(
            task.await.unwrap(),
            Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS + 30)
        );
        assert!(deferred.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn quiet_wait_bound_expiry_defers_once_and_retries_next_interval() {
        let cfg = RestartConfig {
            interval: Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS),
            quiet_wait: Duration::from_secs(DEFAULT_QUIET_WAIT_SECS),
        };
        let tracker = InFlightTracker::new();
        let clock = FakeClock::new();
        let deferred = Arc::new(Mutex::new(Vec::<Duration>::new()));
        let deferred_hook = Arc::clone(&deferred);

        let guard = tracker.track();
        let task = tokio::spawn({
            let tracker = tracker.clone();
            let clock = clock.clone();
            async move {
                wait_for_scheduled_restart_with_hook(&cfg, &tracker, &clock, |d| {
                    deferred_hook.lock().unwrap().push(d);
                })
                .await;
                clock.now()
            }
        });

        settle().await;
        clock.advance(Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS));
        settle().await;
        assert!(!task.is_finished());

        // Advance through the entire quiet-wait window while request stays in flight.
        clock.advance(Duration::from_secs(DEFAULT_QUIET_WAIT_SECS));
        settle().await;
        assert!(
            !task.is_finished(),
            "must defer rather than cut in-flight request"
        );
        assert_eq!(
            *deferred.lock().unwrap(),
            vec![Duration::from_secs(DEFAULT_QUIET_WAIT_SECS)]
        );
        assert_eq!(
            deferred_message(Duration::from_secs(75)),
            "airport-server serve: scheduled restart deferred (requests in progress for 75s)"
        );

        // Request finishes 25s later; restart must wait until the next full interval.
        clock.advance(Duration::from_secs(25));
        drop(guard);
        settle().await;
        assert!(
            !task.is_finished(),
            "must wait for next interval after deferral"
        );

        // Hold a second request across the retry window to prove retries never cut requests either.
        clock.advance(Duration::from_secs(DEFAULT_RESTART_INTERVAL_SECS - 26));
        let guard2 = tracker.track();
        settle().await;
        assert!(
            !task.is_finished(),
            "must not fire early before next window"
        );

        clock.advance(Duration::from_secs(1));
        settle().await;
        assert!(
            !task.is_finished(),
            "retry window must also wait while a request is in flight"
        );

        clock.advance(Duration::from_secs(10));
        drop(guard2);
        settle().await;
        assert!(
            task.is_finished(),
            "must fire immediately once retry window goes idle"
        );
        assert_eq!(
            task.await.unwrap(),
            Duration::from_secs(
                DEFAULT_RESTART_INTERVAL_SECS
                    + DEFAULT_QUIET_WAIT_SECS
                    + DEFAULT_RESTART_INTERVAL_SECS
                    + 10
            )
        );
        assert_eq!(deferred.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn scheduled_restart_deferred_writes_lifecycle_line_to_request_log() {
        let dir = std::env::temp_dir().join(format!("airport-restart-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = crate::log::RequestLog::open(&dir, crate::log::LogConfig::default());
        let cfg = RestartConfig {
            interval: Duration::from_secs(10),
            quiet_wait: Duration::from_secs(5),
        };
        let tracker = InFlightTracker::new();
        let clock = FakeClock::new();
        let guard = tracker.track();

        let task = tokio::spawn({
            let tracker = tracker.clone();
            let clock = clock.clone();
            let log = log.clone();
            async move {
                wait_for_scheduled_restart(&cfg, &tracker, &clock, &log).await;
            }
        });

        settle().await;
        clock.advance(Duration::from_secs(10));
        settle().await;
        clock.advance(Duration::from_secs(5));
        settle().await;
        drop(guard);
        clock.advance(Duration::from_secs(10));
        task.await.unwrap();
        assert!(log.flush());

        let text = std::fs::read_to_string(dir.join("requests.log")).unwrap();
        assert!(
            text.contains(r#" scheduled_restart_deferred detail="requests in progress for 5s""#),
            "expected deferred lifecycle line in requests.log, got:\n{text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
