use crate::SystemClock;
use crate::http::{BaseUrl, HttpClient, RawResponse, RetryPolicy, Transport, TransportError};
use crate::tower::tower_store::TowerClient;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub(crate) type RecordedCall = (String, String, Option<String>);

#[derive(Clone)]
pub(crate) struct FakeHttp {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
    event_log: Option<Arc<Mutex<Vec<String>>>>,
}

impl FakeHttp {
    pub(crate) fn new(resps: &[RawResponse]) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            resps: Arc::new(Mutex::new(resps.to_vec())),
            event_log: None,
        }
    }

    pub(crate) fn with_event_log(mut self, log: Arc<Mutex<Vec<String>>>) -> Self {
        self.event_log = Some(log);
        self
    }

    fn zero_retry() -> RetryPolicy {
        RetryPolicy {
            window: Duration::ZERO,
            initial_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        }
    }

    pub(crate) fn client(&self) -> HttpClient<Self, SystemClock> {
        HttpClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            Self::zero_retry(),
        )
    }

    pub(crate) fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            Self::zero_retry(),
        )
    }

    pub(crate) fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }

    pub(crate) fn call_pairs(&self) -> Vec<(String, String)> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(m, p, _)| (m.clone(), p.clone()))
            .collect()
    }

    pub(crate) fn has(&self, m: &str, path: &str) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(cm, cp, _)| cm == m && cp == path)
    }

    pub(crate) fn has_delete(&self) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, _, _)| m == "DELETE")
    }

    pub(crate) fn body_of(&self, m: &str, path: &str) -> Option<serde_json::Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(cm, cp, _)| cm == m && cp == path)
            .and_then(|(_, _, b)| b.as_deref())
            .and_then(|s| serde_json::from_str(s).ok())
    }
}

impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        if let Some(log) = &self.event_log {
            log.lock().unwrap().push(format!("http:{m} {path}"));
        }
        self.calls
            .lock()
            .unwrap()
            .push((m.into(), path.into(), body.map(String::from)));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}
