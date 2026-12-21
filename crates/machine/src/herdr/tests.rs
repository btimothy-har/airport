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

#[test]
fn decodes_rpc_responses_and_maps_errors() {
    use super::types::RpcErrorKind;
    use super::wire::{decode_response, encode_request};
    type V = serde_json::Value;

    assert!(
        encode_request(1, "hello", serde_json::json!({"generation": 1}))
            .unwrap()
            .ends_with('\n')
    );
    assert!(matches!(
        decode_response::<V>(r#"{"jsonrpc":"2.0","id":2,"result":{}}"#, 1),
        Err(HerdrError::Protocol(_))
    ));
    assert!(matches!(
        decode_response::<V>(r#"{"jsonrpc":"2.0","id":1}"#, 1),
        Err(HerdrError::Protocol(_))
    ));

    for (data, expected) in [
        (r#"{"kind":"not_found"}"#, RpcErrorKind::NotFound),
        (r#"{"kind":"invalid_params"}"#, RpcErrorKind::InvalidParams),
        (
            r#"{"kind":"unsupported_generation"}"#,
            RpcErrorKind::UnsupportedGeneration,
        ),
        (
            r#"{"kind":"machine_unknown"}"#,
            RpcErrorKind::MachineUnknown,
        ),
        (r#"{"kind":"unavailable"}"#, RpcErrorKind::Unavailable),
        (r#"{"kind":"custom"}"#, RpcErrorKind::Other("custom".into())),
        (r#""scalar""#, RpcErrorKind::Other(String::new())),
    ] {
        let line = format!(
            r#"{{"jsonrpc":"2.0","id":1,"error":{{"code":-32000,"data":{data},"message":"m"}}}}"#
        );
        assert!(
            matches!(decode_response::<V>(&line, 1), Err(HerdrError::Rpc { kind, .. }) if kind == expected)
        );
    }
}

#[test]
fn decodes_snapshots_and_notifications_leniently() {
    use super::types::{CoreInfo, FinishReason, StatusState, StreamEvent, TerminalState};
    use super::wire::{ParsedNotification, WireSubscribeResult, into_snapshot, parse_notification};

    let sub: WireSubscribeResult = serde_json::from_str(
        r#"{"seq":4,"terminals":[{"address":"t1","state":"starting","labels":null,"argv":null,"cwd":null,"foreground":{"name":"sh","argv":["sh"],"cwd":"/w"},"status":{}},42]}"#,
    ).unwrap();
    let snap = into_snapshot(
        CoreInfo {
            id: "c1".into(),
            name: "h".into(),
        },
        sub,
    );
    assert_eq!((snap.seq, snap.terminals.len()), (4, 1));
    assert_eq!(
        snap.terminals[0].state,
        TerminalState::Other("starting".into())
    );
    assert_eq!(snap.terminals[0].foreground.as_ref().unwrap().pid, None);
    assert_eq!(
        snap.terminals[0].status.as_ref().unwrap().state,
        StatusState::Other(String::new())
    );

    assert!(matches!(
        parse_notification(r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#).unwrap(),
        ParsedNotification::Ignored
    ));
    assert!(matches!(
        parse_notification(
            r#"{"jsonrpc":"2.0","method":"event","params":{"seq":1,"type":"doc","data":{}}}"#
        )
        .unwrap(),
        ParsedNotification::Ignored
    ));
    assert!(matches!(parse_notification(r#"{"jsonrpc":"2.0","method":"event","params":{"seq":2,"terminal":"t1","type":"foreground","data":null}}"#).unwrap(), ParsedNotification::Ignored));
    let fin = parse_notification(r#"{"jsonrpc":"2.0","method":"event","params":{"seq":3,"terminal":"t1","type":"finished","data":{"reason":"exited","exit_code":7}}}"#).unwrap();
    assert!(
        matches!(fin, ParsedNotification::Event { seq: 3, event } if matches!(*event, StreamEvent::TerminalEnded { ref terminal, ref end } if terminal == "t1" && end.reason == Some(FinishReason::Exited) && end.exit_code == Some(7)))
    );
}
