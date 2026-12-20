use super::*;
use crate::test_env::env_of;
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
        (&[], None, 20),
        (&["--limit", "1"], None, 1),
        (&["--limit", "50"], None, 50),
        (&["--other", "f1", "--limit", "3"], Some("f1"), 3),
        (&[""], None, 20),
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
fn parse_instant_ms_validates_calendar_dates_and_leap_years() {
    assert_eq!(parse_instant_ms("1970-01-01T00-00-00-000Z"), Some(0));
    let nov = parse_instant_ms("2026-11-18T10-00-00-000Z");
    assert_eq!(nov, Some(1_794_996_000_000));
    assert!(parse_instant_ms("2024-02-29T23-59-59-999Z").is_some());
    assert_eq!(
        parse_instant_ms("2000-02-29T00-00-00-000Z"),
        Some(951_782_400_000)
    );
    for bad in [
        "2026-02-29",
        "2026-02-30",
        "2100-02-29",
        "2026-04-31",
        "2026-13-01",
        "2026-00-01",
    ] {
        assert_eq!(parse_instant_ms(&format!("{bad}T00-00-00-000Z")), None);
    }
    for bad in [
        "2026-01-01T24-00-00-000Z",
        "2026-01-01T00-60-00-000Z",
        "٢٠٢٦-١١-١٨T١٠-٠٠-٠٠-٠٠٠Z",
        "not-a-date",
    ] {
        assert_eq!(parse_instant_ms(bad), None);
    }
}

#[test]
fn omp_sessions_folder_follows_env_precedence() {
    let dir = temp_dir("omp");
    let (xdg, home, agent) = (dir.join("xdg"), dir.join("home"), dir.join("agent"));
    fs::create_dir_all(&xdg).unwrap();
    let e1 = env_of(&[("XDG_DATA_HOME", xdg.to_str().unwrap())]);
    let p1 = omp_sessions_folder(&e1, Some(&home)).unwrap();
    assert_eq!(p1, home.join(".omp/agent/sessions"));
    fs::create_dir_all(xdg.join("omp")).unwrap();
    let p2 = omp_sessions_folder(&e1, Some(&home)).unwrap();
    assert_eq!(p2, xdg.join("omp/sessions"));
    let e2 = env_of(&[
        ("PI_CODING_AGENT_DIR", agent.to_str().unwrap()),
        ("XDG_DATA_HOME", xdg.to_str().unwrap()),
    ]);
    let p3 = omp_sessions_folder(&e2, Some(&home)).unwrap();
    assert_eq!(p3, agent.join("sessions"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn first_line_file_title_and_code_point_cap() {
    let tags: String = std::iter::repeat_n('\u{e0041}', 600).collect();
    assert_eq!(title_of(&format!("{tags}hidden")), "");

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
            "blank.jsonl",
            "{\"type\":\"title\",\"title\":\"   \"}\n"
        ))
        .unwrap(),
        None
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

#[test]
fn session_files_skips_control_char_folders_and_matches_whole_omp_names() {
    let dir = temp_dir("files");
    let (ok, bad) = (dir.join("--work--"), dir.join("bad\x1bdir"));
    fs::create_dir_all(&ok).unwrap();
    fs::create_dir_all(&bad).unwrap();
    let good = ok.join("2026-11-20T01-02-03-456Z_o1.jsonl");
    fs::write(&good, "{}\n").unwrap();
    fs::write(ok.join("not-a-session_o2.jsonl"), "{}\n").unwrap();
    fs::write(bad.join("2026-11-20T01-02-03-456Z_o3.jsonl"), "{}\n").unwrap();
    let found = session_files(&dir, &["o1", "o2", "o3"]);
    assert_eq!(found.get("o1"), Some(&good));
    assert!(!found.contains_key("o2") && !found.contains_key("o3"));
    let _ = fs::remove_dir_all(&dir);
}
