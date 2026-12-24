//! Unit tests for `ensure_folder_available` CAS release and `claim_before_open` races (rows f, h).

use super::*;
use crate::machine::MachineRuntime;
use crate::machine::test_support::{build_test_app_state, unique_temp_dir};
use airport_machine::controller::SpacePaths;
use airport_machine::env_of;
use airport_protocol::CreateTowerRequest;
use std::sync::Arc;

fn test_state(tag: &str) -> (AppState, PathBuf, PathBuf) {
    let dir = unique_temp_dir(tag);
    let airport_home = dir.join("airport-home");
    fs::create_dir_all(&airport_home).unwrap();
    let env = env_of(&[("AIRPORT_HOME", airport_home.to_str().unwrap())]);
    let machine = Arc::new(MachineRuntime::from_env(
        &env,
        dir.clone(),
        "http://127.0.0.1:9".into(),
        None,
        None,
    ));
    let state = build_test_app_state(&dir, machine, false);
    (state, dir, airport_home)
}

#[test]
fn stale_claim_release_uses_cas_on_token_and_preserves_newer_claim() {
    let (state, dir, _) = test_state("cas-release");
    let place = "/repos/cas-alpha";
    let t = state
        .store
        .create_tower(
            CreateTowerRequest {
                place_key: place.into(),
                label: Some("alpha".into()),
                reports_enabled: None,
                workspace_id: None,
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let new_tok = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(t.id.clone()),
            flight_id: None,
        },
    )
    .unwrap();
    assert!(matches!(
        towers_store::claim_folder(&state.store, &t.id, &new_tok.token_id).unwrap(),
        ClaimOutcome::Claimed(_)
    ));

    // Simulate a concurrent replacement between list_folder_claims and release_folder_claim:
    // the view returns stale 'tok-old' for `place`, while the real table already holds `new_tok`.
    // A CAS delete with `Some("tok-old")` leaves `new_tok` intact; a mutant passing `None` matches
    // the second union branch and deletes `new_tok` from `folder_claims_real`.
    state
        .store
        .with_conn(|conn| {
            conn.execute_batch(
                "ALTER TABLE folder_claims RENAME TO folder_claims_real;
                 CREATE VIEW folder_claims AS
                   SELECT tower_id, 'tok-old' AS token_id, 1000 AS claimed_at FROM folder_claims_real
                   UNION ALL
                   SELECT tower_id, token_id, claimed_at FROM folder_claims_real;
                 CREATE TRIGGER tr_cas_del INSTEAD OF DELETE ON folder_claims
                 BEGIN
                   DELETE FROM folder_claims_real
                   WHERE tower_id = OLD.tower_id AND token_id = OLD.token_id;
                 END;",
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

    let known = HashMap::from([(t.id.clone(), t.clone())]);
    let live = HashMap::new();
    ensure_folder_available(&state, place, None, &[], &known, &live, 100_000).unwrap();

    let remaining: Vec<String> = state
        .store
        .with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT token_id FROM folder_claims_real")
                .unwrap();
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            Ok(rows)
        })
        .unwrap();
    assert_eq!(
        remaining,
        vec![new_tok.token_id],
        "newer claim must survive CAS release"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn claim_before_open_handles_own_earlier_token_reclaim() {
    let (state, dir, airport_home) = test_state("claim-reclaim");
    let place = "/repos/reclaim-alpha";
    let t_a = state
        .store
        .create_tower(
            CreateTowerRequest {
                place_key: place.into(),
                label: Some("alpha".into()),
                reports_enabled: None,
                workspace_id: Some("sp-a".into()),
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let tok_a = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(t_a.id.clone()),
            flight_id: None,
        },
    )
    .unwrap();
    assert!(matches!(
        towers_store::claim_folder(&state.store, &t_a.id, &tok_a.token_id).unwrap(),
        ClaimOutcome::Claimed(_)
    ));

    // Own tower with an earlier token (no symlink on disk) CAS-releases old token and re-claims.
    let p_a = SpacePaths::new(&airport_home, &t_a.id).unwrap();
    let ticket = claim_before_open(&state, &p_a, &t_a, None).unwrap();
    assert!(ticket.minted_here);
    assert_ne!(ticket.token_id, tok_a.token_id);
    let claims_after_a = towers_store::list_folder_claims(&state.store, Some(place)).unwrap();
    assert_eq!(claims_after_a.len(), 1);
    assert_eq!(claims_after_a[0].tower_id, t_a.id);
    assert_eq!(claims_after_a[0].token_id, ticket.token_id);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn claim_before_open_rolls_back_token_and_link_without_releasing_holder_on_lost_race() {
    let (state, dir, airport_home) = test_state("claim-lost-race");
    let place = "/repos/lost-race";
    let t = state
        .store
        .create_tower(
            CreateTowerRequest {
                place_key: place.into(),
                label: Some("alpha".into()),
                reports_enabled: None,
                workspace_id: Some("sp-a".into()),
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let holder_tok = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(t.id.clone()),
            flight_id: None,
        },
    )
    .unwrap();
    assert!(matches!(
        towers_store::claim_folder(&state.store, &t.id, &holder_tok.token_id).unwrap(),
        ClaimOutcome::Claimed(_)
    ));

    // Simulate a concurrent replacement between list_folder_claims and release_folder_claim:
    // list_folder_claims sees stale 'tok-old', so the CAS release leaves holder_tok intact
    // and the retry claim_folder loses the race with Held.
    state
        .store
        .with_conn(|conn| {
            conn.execute_batch(
                "ALTER TABLE folder_claims RENAME TO folder_claims_real;
                 CREATE VIEW folder_claims AS
                   SELECT tower_id, 'tok-old' AS token_id, 1000 AS claimed_at FROM folder_claims_real
                   UNION ALL
                   SELECT tower_id, token_id, claimed_at FROM folder_claims_real;
                 CREATE TRIGGER tr_lost_race_del INSTEAD OF DELETE ON folder_claims
                 BEGIN
                   DELETE FROM folder_claims_real
                   WHERE tower_id = OLD.tower_id AND token_id = OLD.token_id;
                 END;",
            )
            .unwrap();
            Ok(())
        })
        .unwrap();

    let p = SpacePaths::new(&airport_home, &t.id).unwrap();
    let err = claim_before_open(&state, &p, &t, None).unwrap_err();
    assert!(
        err.is_folder_claimed(),
        "expected FolderClaimed, got {err:?}"
    );
    assert!(err.message().contains("workspace sp-a"));

    // (a) Holder's claim is not released.
    let remaining: Vec<String> = state
        .store
        .with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT token_id FROM folder_claims_real WHERE tower_id = ?1")
                .unwrap();
            let rows = stmt
                .query_map(rusqlite::params![&t.id], |r| r.get::<_, String>(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            Ok(rows)
        })
        .unwrap();
    assert_eq!(remaining, vec![holder_tok.token_id.clone()]);

    // (b) Newly minted controller token is revoked (only holder_tok remains active).
    let active_tokens: Vec<String> = auth_store::list_tokens(&state.store)
        .unwrap()
        .into_iter()
        .filter(|tok| tok.tower_id.as_deref() == Some(t.id.as_str()))
        .map(|tok| tok.token_id)
        .collect();
    assert_eq!(active_tokens, vec![holder_tok.token_id]);

    // (c) Newly written controller.token symlink is removed.
    assert!(!p.dir.join("controller.token").exists());

    let _ = fs::remove_dir_all(&dir);
}
