use super::*;
use airport_machine::transcripts::first_line;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};

fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("airport-sess-{label}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn parse_sessions_edge_bounds_and_flags() {
    let ok: &[(&[&str], Option<&str>, usize)] = &[
        (&["--limit", "1"], None, 1),
        (&["--limit", "50"], None, 50),
        (&["f1", "--limit", "3"], Some("f1"), 3),
    ];
    for &(args, flight, limit) in ok {
        let got = parse_sessions(&argv(args)).unwrap();
        assert_eq!(got, (flight.map(String::from), limit));
    }
    for args in [
        &["--limit", ""][..],
        &["--limit", "-1"],
        &["--limit", "2.5"],
        &["--limit", "10x"],
    ] {
        let msg = parse_sessions(&argv(args)).unwrap_err().message;
        assert_eq!(msg, "sessions needs a limit of 1 to 50");
    }
}

#[test]
fn first_line_file_title_and_code_point_cap() {
    let dir = temp_dir("first-line");
    let put = |n: &str, b: &str| {
        let p = dir.join(n);
        fs::write(&p, b).unwrap();
        p
    };
    let ok = put(
        "ok.jsonl",
        r#"{"type":"title","title":"Fix\tthe\u001b[31m door"}"#,
    );
    assert_eq!(
        file_title(&ok).unwrap().as_deref(),
        Some("Fix the\u{fffd}[31m door")
    );
    assert_eq!(
        file_title(&put(
            "other.jsonl",
            "{\"type\":\"message\",\"title\":\"x\"}\n"
        ))
        .unwrap(),
        None
    );
    assert_eq!(
        file_title(&put(
            "nel.jsonl",
            "{\"type\":\"title\",\"title\":\"\\u0085\"}\n"
        ))
        .unwrap()
        .as_deref(),
        Some("\u{fffd}")
    );
    let huge = format!(
        "{{\"type\":\"title\",\"title\":\"{}\"}}\n",
        "a".repeat(9000)
    );
    let long = put("long.jsonl", &huge);
    assert_eq!(first_line(&long).unwrap(), None);
    assert_eq!(file_title(&long).unwrap(), None);
    assert_eq!(first_line(&dir.join("missing.jsonl")).unwrap(), None);
    let _ = fs::remove_dir_all(&dir);
}
