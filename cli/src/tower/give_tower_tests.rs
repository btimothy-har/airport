use super::controller_command::CONTROLLER_TEMPLATE;
use super::give_tower::{check_server_api_version, require_install_dir};
use super::types::AppSpace;
use crate::SystemClock;
use crate::http::{BaseUrl, HttpClient, RawResponse, RetryPolicy, Transport, TransportError};
use crate::places::SERVER_OLDER_MESSAGE;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)]
struct FakeHttp {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}
impl FakeHttp {
    fn new(resps: &[RawResponse]) -> Self {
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
    fn client(&self) -> HttpClient<Self, SystemClock> {
        HttpClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            Self::zero_retry(),
        )
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls.lock().unwrap().push((m.into(), path.into()));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

#[test]
fn check_server_api_version_accepts_current_and_fails_closed_on_older_or_missing() {
    let ok_http = FakeHttp::new(&[raw(
        200,
        r#"{"status":"ok","version":"0.1.0","commit":"abc","api_version":1}"#,
    )]);
    check_server_api_version(&ok_http.client()).unwrap();

    for resp in [
        raw(200, r#"{"status":"ok","version":"0.1.0"}"#),
        raw(200, r#"{"status":"ok","version":"0.1.0","api_version":0}"#),
        raw(404, ""),
    ] {
        assert_eq!(
            check_server_api_version(&FakeHttp::new(&[resp]).client())
                .unwrap_err()
                .message,
            SERVER_OLDER_MESSAGE
        );
    }
}

#[test]
fn require_install_dir_refuses_missing_install_and_app_space_requires_explicit_null_machine() {
    assert_eq!(
        require_install_dir(None).unwrap_err().message,
        format!("cannot read {CONTROLLER_TEMPLATE}: airport is not installed")
    );
    assert_eq!(
        require_install_dir(Some(Path::new("/inst"))).unwrap(),
        Path::new("/inst")
    );

    let local: AppSpace =
        serde_json::from_str(r#"{"id":"sp1","folder":"/a","machine":null}"#).unwrap();
    let omitted: AppSpace = serde_json::from_str(r#"{"id":"sp1","folder":"/a"}"#).unwrap();
    let remote: AppSpace =
        serde_json::from_str(r#"{"id":"sp1","folder":"/a","machine":"m1"}"#).unwrap();
    assert!(local.is_local_machine());
    assert!(!omitted.is_local_machine());
    assert!(!remote.is_local_machine());
}
