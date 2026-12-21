use std::path::Path;
use std::time::Duration;

use super::types::{HerdrEndpoint, HerdrError, ReconnectPolicy, Timeouts};

#[test]
fn resolves_socket_path_from_env() {
    let f = HerdrEndpoint::resolve_from_vars;
    assert_eq!(
        f(
            Some("/c.sock"),
            Some("d"),
            Some("/r"),
            Some("/s"),
            Some("/h")
        )
        .unwrap()
        .socket_path(),
        Path::new("/c.sock")
    );
    assert_eq!(
        f(Some(""), Some("d"), Some("/r"), Some("/s"), Some("/h"))
            .unwrap()
            .socket_path(),
        Path::new("/r/herdr-core/d.sock")
    );
    assert_eq!(
        f(None, None, None, Some("/s"), Some("/h"))
            .unwrap()
            .socket_path(),
        Path::new("/s/herdr-core/default/default.sock")
    );
    assert_eq!(
        f(None, Some(""), Some(""), Some(""), Some("/h"))
            .unwrap()
            .socket_path(),
        Path::new("/h/.local/state/herdr-core/default/default.sock")
    );
    assert!(matches!(
        f(None, None, None, None, None),
        Err(HerdrError::MissingSocketPath)
    ));
}

#[test]
fn clamps_caps_and_floors_backoff_and_timeouts() {
    let ms = Duration::from_millis;
    let p = ReconnectPolicy {
        initial_delay: ms(20),
        max_delay: ms(50),
        multiplier: 2,
    };
    assert_eq!((p.initial(), p.next(ms(40))), (ms(20), ms(50)));
    let clamped = ReconnectPolicy {
        initial_delay: ms(200),
        max_delay: ms(25),
        multiplier: 0,
    };
    assert_eq!((clamped.initial(), clamped.next(ms(25))), (ms(25), ms(25)));
    let z = ReconnectPolicy {
        initial_delay: Duration::ZERO,
        max_delay: Duration::ZERO,
        multiplier: 0,
    };
    assert_eq!((z.initial(), z.next(Duration::ZERO)), (ms(10), ms(10)));
    let t = Timeouts {
        request: Duration::ZERO,
        feed_idle: Duration::ZERO,
    };
    assert_eq!(
        (t.effective_request(), t.effective_feed_idle()),
        (ms(10), ms(10))
    );
}
