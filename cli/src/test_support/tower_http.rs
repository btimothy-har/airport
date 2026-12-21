use crate::http::{BaseUrl, HttpClient, RawResponse, RetryPolicy, Transport, TransportError};
use crate::tower::tower_store::TowerClient;
use airport_machine::SystemClock;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub(crate) type RecordedCall = (String, String, Option<String>);

#[derive(Clone)]
pub(crate) struct FakeHttp {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}

impl FakeHttp {
    pub(crate) fn new(resps: &[RawResponse]) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            resps: Arc::new(Mutex::new(resps.to_vec())),
        }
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

    pub(crate) fn store(&self, _home: &Path) -> TowerClient<Self, SystemClock> {
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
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
        self.calls
            .lock()
            .unwrap()
            .push((m.into(), path.into(), body.map(String::from)));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}
