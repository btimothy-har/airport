use super::test_support::{FixedClock, Intercept, SandboxRunner, Scratch, SeqUuid, run_git};
use super::{CopyContext, RandomUuid, ServerCopyOptions, make_copy};
use crate::run::CommandOutput;
use crate::test_env::env_of;
use std::collections::HashSet;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

#[test]
fn seven_concurrent_copies_succeed_with_distinct_paths_and_checked_out_branches() {
    let fix = Arc::new(Scratch::new("seven-conc"));
    let ts = UNIX_EPOCH + Duration::from_secs(1_796_740_943); // 2026-12-08
    let handles: Vec<_> = (0..7)
        .map(|i| {
            let fix = Arc::clone(&fix);
            std::thread::spawn(move || {
                let clock = FixedClock(ts);
                let env = env_of(&[]);
                let ctx = CopyContext {
                    runner: &SandboxRunner,
                    env: &env,
                    clock: &clock,
                    uuid: &RandomUuid,
                    user_home: fix.home.clone(),
                    shell: "/bin/sh".into(),
                };
                make_copy(
                    &ctx,
                    &fix.repo("alpha"),
                    &format!("f{i}"),
                    ServerCopyOptions {
                        tower_dir: &fix.main_dir,
                        place: None,
                    },
                )
            })
        })
        .collect();

    let mut paths = HashSet::new();
    let mut branches = HashSet::new();
    for h in handles {
        let copy = h.join().unwrap().expect("concurrent copy should succeed");
        assert!(paths.insert(copy.path.clone()), "duplicate path");
        assert!(branches.insert(copy.branch.clone()), "duplicate branch");
        let name = copy.path.file_name().unwrap().to_str().unwrap();
        assert_eq!(copy.branch, format!("wt/{name}"));
        let head = run_git(&copy.path, &["symbolic-ref", "--short", "HEAD"]);
        assert_eq!(head.trim(), copy.branch);
    }
    assert_eq!(paths.len(), 7);
    assert_eq!(branches.len(), 7);
}

#[test]
fn occupied_candidate_name_by_folder_patch_or_branch_is_resampled() {
    let taken_uuid = "11111111-1111-4111-8111-111111111111";
    let free_uuid = "22222222-2222-4222-8222-222222222222";
    let ts = UNIX_EPOCH + Duration::from_secs(1_796_740_943);

    for kind in ["folder", "patch", "branch"] {
        let fix = Scratch::new(&format!("occ-{kind}"));
        let dir = fix.home.join(".airport/wt/alpha");
        fs::create_dir_all(&dir).unwrap();
        let clock = FixedClock(ts);
        let stamp = super::stamp_of(ts);
        let taken = format!("{stamp}-{taken_uuid}");
        let free = format!("{stamp}-{free_uuid}");

        match kind {
            "folder" => fs::create_dir(dir.join(&taken)).unwrap(),
            "patch" => fs::write(dir.join(format!("{taken}.patch")), "x").unwrap(),
            "branch" => {
                run_git(&fix.main_dir, &["branch", &format!("wt/{taken}")]);
            }
            _ => unreachable!(),
        }

        let env = env_of(&[]);
        let uuid = SeqUuid::new(&[taken_uuid, free_uuid]);
        let ctx = CopyContext {
            runner: &SandboxRunner,
            env: &env,
            clock: &clock,
            uuid: &uuid,
            user_home: fix.home.clone(),
            shell: "/bin/sh".into(),
        };
        let copy = make_copy(
            &ctx,
            &fix.repo("alpha"),
            "f1",
            ServerCopyOptions {
                tower_dir: &fix.main_dir,
                place: None,
            },
        )
        .unwrap();
        assert_eq!(
            copy.path,
            dir.join(&free),
            "occupied {kind} must be skipped by resampling"
        );
    }
}

#[test]
fn partial_copy_refuses_sparse_root_without_extra_paths_and_fails_closed_on_unreadable_sparse_config()
 {
    let fix = Scratch::new_sparse("sparse-edges");
    let clock = FixedClock(UNIX_EPOCH + Duration::from_secs(1_796_740_943));
    let env = env_of(&[]);

    // 1. Sparse checkout at repo root with no extra_paths is refused before creating any copy.
    let ctx = fix.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let err = make_copy(
        &ctx,
        &fix.repo("alpha"),
        "f7",
        ServerCopyOptions {
            tower_dir: &fix.main_dir,
            place: None,
        },
    )
    .unwrap_err();
    assert!(
        err.message
            .contains("open the tower in a subfolder, or set --extra-path"),
        "unexpected error: {}",
        err.message
    );

    // 2. Git error reading core.sparseCheckout fails closed.
    let broken = Intercept::new(|prog, args, _| {
        if prog == "git" && args.contains(&"core.sparseCheckout") {
            Some(CommandOutput {
                code: 128,
                stdout: String::new(),
                stderr: "fatal: bad config\n".into(),
            })
        } else {
            None
        }
    });
    let ctx2 = fix.ctx(&broken, &env, &clock, &RandomUuid);
    let err2 = make_copy(
        &ctx2,
        &fix.repo("alpha"),
        "f8",
        ServerCopyOptions {
            tower_dir: &fix.main_dir.join("areas/team-a"),
            place: None,
        },
    )
    .unwrap_err();
    assert!(
        err2.message.contains("git cannot read core.sparseCheckout"),
        "unexpected error: {}",
        err2.message
    );
}
