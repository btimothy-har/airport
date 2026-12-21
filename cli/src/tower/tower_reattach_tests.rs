use super::tower_tab::{EnsureOutcome, FolderClaimContext, ensure_controller};
use super::tower_tab_tests::{
    RecordingRunner, TabFixture, fail, listed, mk_space, mk_tower, ok, raw,
};
use crate::test_support::FakeHttp;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[test]
fn reattach_refills_missing_folder_and_repo_from_workspace() {
    let f = TabFixture::new("refill", 5_000);
    let sp = mk_space("sp2", &f.folder, vec![]);
    let empty_known = HashMap::new();
    let no_live = || None;
    let cc = FolderClaimContext::new(&[], &empty_known, &no_live);
    let mut bare = mk_tower("tw_0000000000000001", &f.folder);
    bare.place_path = "/other/path".into();
    bare.workspace_id = None;
    bare.folder = None;
    bare.repo = None;
    bare.controller = None;
    fs::create_dir_all(Path::new(&f.folder).join(".git")).unwrap();
    let updated = serde_json::to_string(&mk_tower("tw_0000000000000001", &f.folder)).unwrap();
    let folder_git = f.folder.clone();
    let runner = RecordingRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("git", "rev-parse") => ok(&format!("{folder_git}/.git\n")),
        ("git", "worktree") => ok(&format!(
            "worktree {folder_git}\nHEAD abc\nbranch refs/heads/main\n"
        )),
        ("herdr-app", "ls") => ok(
            r#"{"spaces":[{"id":"sp2","name":"alpha","folder":"/tmp","tabs":[{"id":"tb1","name":"tower","terminals":[{"pane":"p1","terminal":"t1"}]}]}]}"#,
        ),
        ("herdr-app", "do") if args[1] == "tab.new" => ok(r#"{"tab":"tb1","terminal":"t1"}"#),
        ("herdr-app", "do") if args[1] == "tab.move" || args[1] == "pane.split" => ok("{}"),
        ("hc", "label") => ok("{}"),
        _ => fail("unexpected"),
    });
    let http = FakeHttp::new(&[
        listed(&bare),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &f.mint_json("tok1")),
        raw(200, &f.claim_json("tw_0000000000000001", "tok1")),
        raw(200, &updated),
    ]);
    assert_eq!(
        ensure_controller(&f.ctx(&runner), &http.store(&f.home), &sp, true, Some(&cc)).unwrap(),
        EnsureOutcome::Created
    );
    let patch = http
        .body_of("PATCH", "/api/v1/towers/tw_0000000000000001")
        .unwrap();
    assert_eq!(patch["folder"], f.folder);
    assert_eq!(patch["repo"]["main"], f.folder);
    assert_eq!(patch["workspace_id"], "sp2");
}
