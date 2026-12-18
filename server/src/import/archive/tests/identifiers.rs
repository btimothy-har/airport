use super::*;

#[test]
fn rejects_invalid_json_space_in_an_admitted_directory_without_echoing_it() {
    for (dir, space) in [("west", "private/owner"), ("human", "human")] {
        let tmp = TempDir::new("invalid-json-space");
        write_tower(tmp.path(), dir, tower_doc(space, "West"));

        let err = towers(tmp.path()).expect_err("invalid JSON space must be refused");
        assert!(err.contains("store.json has invalid space"), "{err}");
        assert!(!err.contains(space), "{err}");
    }
}

#[test]
fn rejects_invalid_scratchpad_owners_without_echoing_them() {
    let legacy = legacy_db();
    for (case, owner) in [
        ("reserved human", "human"),
        ("slash delimiter", "private/owner"),
        ("at delimiter", "private@owner"),
        ("control character", "private\u{85}owner"),
    ] {
        let scratch = scratch_db();
        scratch
            .execute(
                "INSERT INTO entries (id, space, text, at) VALUES (7, ?1, 'note', 10)",
                [owner],
            )
            .unwrap();

        let err = copy(&target_db(), &legacy, &scratch, &[]).expect_err(case);
        assert!(
            err.contains("scratchpad entry 7 has invalid space owner"),
            "{case}: {err}"
        );
        assert!(
            !err.contains("private") && !err.contains(owner),
            "{case}: {err}"
        );
    }
}
