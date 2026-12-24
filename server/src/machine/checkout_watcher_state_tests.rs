use super::checkout_watcher_state::{
    Cache, CheckoutProbe, ProbeOutcome, RepoProbeResult, SystemCheckoutProbe, transition,
    validate_branch_name,
};
use crate::contract::{
    ControllerCheckoutErrorKind as Kind, ControllerCheckoutUpdatedData as UpdatedData,
};
use airport_machine::copies::{CheckoutStatus, Repo};

fn ev(
    branch: Option<&str>,
    head: Option<&str>,
    target: Option<&str>,
    ahead: u32,
    behind: u32,
    error_kind: Option<Kind>,
    seq: u64,
) -> UpdatedData {
    UpdatedData {
        tower_id: "tw_1".into(),
        checkout_path: "/wt/ctrl-1".into(),
        branch: branch.map(Into::into),
        head: head.map(Into::into),
        target: target.map(Into::into),
        ahead,
        behind,
        error_kind,
        seq,
    }
}

fn st(branch: &str, h: &str, t: &str, ahead: u32, behind: u32) -> ProbeOutcome {
    ProbeOutcome::Status(CheckoutStatus {
        head: h.into(),
        target: t.into(),
        branch: branch.into(),
        ahead,
        behind,
    })
}

#[test]
fn transition_sequence_table_covers_fresh_behind_force_back_errors_and_recovery() {
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let mut seq = 0u64;
    let mut next_seq = || {
        seq += 1;
        seq
    };

    // Sequence 1: fresh watcher over checkout already behind -> dedup -> force-push back -> recover to same commit.
    let mut cache: Option<Cache> = None;
    let rows = [
        (
            "fresh behind",
            st("main", &a, &b, 0, 2),
            Some(ev(Some("main"), Some(&a), Some(&b), 0, 2, None, 1)),
        ),
        ("same behind dedups", st("main", &a, &b, 0, 2), None),
        (
            "force-push backwards",
            st("main", &b, &a, 1, 0),
            Some(ev(Some("main"), Some(&b), Some(&a), 1, 0, None, 2)),
        ),
        (
            "recovery to same commit",
            st("main", &b, &b, 0, 0),
            Some(ev(Some("main"), Some(&b), Some(&b), 0, 0, None, 3)),
        ),
        ("up-to-date stays silent", st("main", &b, &b, 0, 0), None),
    ];
    for (label, outcome, want) in rows {
        let res = transition(cache.as_ref(), "tw_1", "/wt/ctrl-1", outcome, &mut next_seq);
        assert_eq!(res.emit, want, "seq1: {label}");
        cache = Some(res.next);
    }

    // Sequence 2: first tick fails -> dedup -> kind change -> unreadable keeps branch/target -> recover to same commit.
    let mut cache: Option<Cache> = None;
    let err_rows = [
        (
            "first tick fetch failed",
            ProbeOutcome::FetchFailed {
                kind: Kind::FetchFailed,
                head: Some(a.clone()),
                detail: "fatal: secret-remote-banner".into(),
            },
            Some(ev(None, Some(&a), None, 0, 0, Some(Kind::FetchFailed), 4)),
            true,
        ),
        (
            "consecutive same error kind dedups",
            ProbeOutcome::FetchFailed {
                kind: Kind::FetchFailed,
                head: Some(a.clone()),
                detail: "fatal: second".into(),
            },
            None,
            false,
        ),
        (
            "different error kind emits",
            ProbeOutcome::FetchFailed {
                kind: Kind::NoDefaultBranch,
                head: Some(a.clone()),
                detail: "origin has no default branch".into(),
            },
            Some(ev(
                None,
                Some(&a),
                None,
                0,
                0,
                Some(Kind::NoDefaultBranch),
                5,
            )),
            true,
        ),
        (
            "unreadable preserves branch and target",
            ProbeOutcome::CheckoutUnreadable {
                branch: "main".into(),
                target: a.clone(),
                detail: "git rev-parse HEAD failed".into(),
            },
            Some(ev(
                Some("main"),
                None,
                Some(&a),
                0,
                0,
                Some(Kind::CheckoutUnreadable),
                6,
            )),
            true,
        ),
        (
            "recovery from failure to same commit",
            st("main", &a, &a, 0, 0),
            Some(ev(Some("main"), Some(&a), Some(&a), 0, 0, None, 7)),
            false,
        ),
    ];
    for (label, outcome, want, want_log) in err_rows {
        let res = transition(cache.as_ref(), "tw_1", "/wt/ctrl-1", outcome, &mut next_seq);
        assert_eq!(res.emit, want, "seq2: {label}");
        assert_eq!(res.log_detail.is_some(), want_log, "log: {label}");
        if let Some(emitted) = &res.emit {
            assert!(
                !serde_json::to_string(emitted)
                    .unwrap()
                    .contains("secret-remote-banner")
            );
        }
        cache = Some(res.next);
    }
}

#[test]
fn first_observation_up_to_date_emits_once_then_refreshes_silently() {
    let (a, b) = ("a".repeat(40), "b".repeat(40));
    let mut seq = 0u64;
    let mut next_seq = || {
        seq += 1;
        seq
    };
    let first = transition(
        None,
        "tw_1",
        "/wt/ctrl-1",
        st("main", &a, &a, 0, 0),
        &mut next_seq,
    );
    assert_eq!(
        first.emit,
        Some(ev(Some("main"), Some(&a), Some(&a), 0, 0, None, 1))
    );
    let second = transition(
        Some(&first.next),
        "tw_1",
        "/wt/ctrl-2",
        st("trunk", &b, &b, 0, 0),
        &mut next_seq,
    );
    assert_eq!(second.emit, None);
    let Cache::UpToDate(stored) = second.next else {
        panic!("expected Cache::UpToDate");
    };
    assert_eq!(
        stored,
        UpdatedData {
            tower_id: "tw_1".into(),
            checkout_path: "/wt/ctrl-2".into(),
            branch: Some("trunk".into()),
            head: Some(b.clone()),
            target: Some(b),
            ahead: 0,
            behind: 0,
            error_kind: None,
            seq: 1,
        }
    );
}

#[test]
fn validates_branch_ref_names_table() {
    let too_long = "x".repeat(256);
    for (input, want) in [
        ("main", Some("main")),
        ("release/2026.12", Some("release/2026.12")),
        ("../escape", None),
        ("bad..name", None),
        ("has space", None),
        ("bad.lock", None),
        ("a//b", None),
        ("a@{0}", None),
        ("bad\x07ctrl", None),
        (too_long.as_str(), None),
    ] {
        assert_eq!(validate_branch_name(input).as_deref(), want, "{input:?}");
    }
}

#[test]
fn system_probe_reports_unreadable_checkout_preserving_branch_and_target() {
    let dir = super::test_support::unique_temp_dir("cw-sys-unreadable");
    let main = dir.join("repo");
    std::fs::create_dir_all(&main).unwrap();
    let run = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .current_dir(&main)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run(&["init", "-q", "-b", "main"]);
    std::fs::write(main.join("a.txt"), "hi\n").unwrap();
    run(&["add", "a.txt"]);
    run(&[
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "-m",
        "init",
    ]);
    let head = run(&["rev-parse", "HEAD"]);
    let missing = dir.join("missing-checkout");
    let repo = Repo {
        main: main.clone(),
        label: "app".into(),
    };
    let result = SystemCheckoutProbe.probe_repo(&repo, &[missing]);
    let _ = std::fs::remove_dir_all(&dir);
    match result {
        RepoProbeResult::Outcomes(list) => match &list[0] {
            ProbeOutcome::CheckoutUnreadable { branch, target, .. } => {
                assert_eq!(branch, "main");
                assert_eq!(target, &head);
            }
            other => panic!("expected CheckoutUnreadable, got {other:?}"),
        },
        RepoProbeResult::Skipped => panic!("unexpected Skipped"),
    }
}
