use super::test_support::{FixedClock, SandboxRunner, Scratch, run_git};
use super::{CopyContext, RandomUuid, ServerCopyOptions, make_copy};
use airport_machine::env_of;
use std::collections::HashSet;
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
