//! Flight role-file rendering and pilot token mint/revoke helpers used by `launch_flight`.

use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::copies::mkdir_0700;
use airport_machine::host::{atomic_symlink, write_file_0600};
use airport_machine::launch::{
    FLIGHT_TEMPLATE, flight_role, flight_role_path, flight_token_id_path, flight_token_path,
};
use airport_protocol::{Callsign, FlightId, FlightRecord, MintTokenRequest, TokenRole};

use crate::auth::AuthIdentity;
use crate::auth::routes::revoke_and_close;
use crate::auth::store::{RevokeOutcome, mint_token};
use crate::connections::ConnectionRegistry;
use crate::identifiers::format_flight_label;
use crate::routes::AppState;
use crate::store::Store;

fn tower_controller_identity(space: &str) -> AuthIdentity {
    AuthIdentity {
        role: TokenRole::Controller,
        agent_id: None,
        tower_id: Some(space.into()),
        flight_id: None,
        flight_callsign: None,
        terminal_key: None,
    }
}

/// Renders `<install_dir>/prompts/templates/FLIGHT_TEMPLATE.md` into
/// `<airport_home>/spaces/<space>/flight-<id>.md` and returns its path.
pub fn write_flight_role(
    install_dir: &Path,
    airport_home: &Path,
    space: &str,
    flight: &airport_protocol::UpsertFlightRequest,
    tower_label: &str,
) -> Result<PathBuf, String> {
    let tpl_path = install_dir.join(FLIGHT_TEMPLATE);
    let tpl = fs::read_to_string(&tpl_path)
        .map_err(|e| format!("cannot read {}: {e}", tpl_path.display()))?;
    let role_path = flight_role_path(airport_home, space, &flight.callsign);
    if let Some(p) = role_path.parent() {
        mkdir_0700(p).map_err(|e| format!("cannot create {}: {e}", p.display()))?;
    }
    fs::write(&role_path, flight_role(&tpl, flight, tower_label))
        .map_err(|e| format!("cannot write {}: {e}", role_path.display()))?;
    Ok(role_path)
}

pub fn revoke_flight_token(
    store: &Store,
    connections: &ConnectionRegistry,
    airport_home: &Path,
    space: &str,
    callsign: &Callsign,
) -> Result<(), String> {
    let (link, id_file) = (
        flight_token_path(airport_home, space, callsign),
        flight_token_id_path(airport_home, space, callsign),
    );
    let token_id = fs::read_to_string(&id_file)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !token_id.is_empty() {
        match revoke_and_close(
            store,
            connections,
            &token_id,
            &tower_controller_identity(space),
        ) {
            Ok(RevokeOutcome::Revoked | RevokeOutcome::NotFound) => {}
            Ok(RevokeOutcome::BootstrapProtected) => {
                return Err("cannot revoke bootstrap token".into());
            }
            Ok(RevokeOutcome::Forbidden) => return Err("forbidden revoking token".into()),
            Err(err) => return Err(format!("cannot revoke token: {err:?}")),
        }
    }
    let _ = fs::remove_file(&link);
    let _ = fs::remove_file(&id_file);
    Ok(())
}

pub fn mint_flight_token(
    store: &Store,
    connections: &ConnectionRegistry,
    airport_home: &Path,
    space: &str,
    flight_id: &FlightId,
    callsign: &Callsign,
) -> Result<(), String> {
    let minted = mint_token(
        store,
        MintTokenRequest {
            role: TokenRole::Pilot,
            agent_id: None,
            tower_id: Some(space.into()),
            flight_id: Some(flight_id.clone()),
        },
    )
    .map_err(|e| format!("cannot mint pilot token: {e:?}"))?;
    let target = Path::new(&minted.token_file);
    if !target.is_absolute() {
        let _ = revoke_and_close(
            store,
            connections,
            &minted.token_id,
            &tower_controller_identity(space),
        );
        return Err("server returned a non-absolute token_file path".into());
    }
    let (link, id_file) = (
        flight_token_path(airport_home, space, callsign),
        flight_token_id_path(airport_home, space, callsign),
    );
    let write_res = write_file_0600(&id_file, format!("{}\n", minted.token_id))
        .map_err(|e| format!("cannot write {}: {e}", id_file.display()))
        .and_then(|()| {
            atomic_symlink(target, &link)
                .map_err(|e| format!("cannot symlink {}: {e}", link.display()))
        });
    if let Err(err) = write_res {
        let _ = revoke_and_close(
            store,
            connections,
            &minted.token_id,
            &tower_controller_identity(space),
        );
        let _ = fs::remove_file(&id_file);
        return Err(err);
    }
    Ok(())
}

pub(super) fn close_failed_new_flight(
    state: &AppState,
    tower_id: &str,
    created: &FlightRecord,
    still_running: bool,
) -> Option<String> {
    let label = format_flight_label(&created.callsign, &created.id);
    if still_running {
        return Some(format!(
            "; flight {label} stays open on {} and must be closed",
            created.terminal
        ));
    }
    match crate::agents::flights::close_store::settle_and_close_flight(
        &state.store,
        tower_id,
        &created.id,
        &created.callsign,
        &created.terminal,
    ) {
        Ok(settlement) => {
            for (tok_id, tok_file) in settlement.revoked_tokens {
                state.connections.close_token(&tok_id);
                if let Some(path) = tok_file {
                    let _ = fs::remove_file(path);
                }
            }
            for (agent_id, rid) in settlement.ended_sessions {
                state
                    .connections
                    .close_session_run(tower_id, &agent_id, &rid);
            }
            for ev in settlement.events {
                let _ = state.events_tx.send(ev);
            }
            None
        }
        Err(err) => Some(format!(
            "; flight {label} stays open on {} and must be closed (close failed: {})",
            created.terminal,
            err.message()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{StoreConfig, internal};
    use airport_protocol::{
        FlightEffort, PlaceRef, UpsertFlightRequest, WorkingCopyKind, WorkingCopyRecord,
    };
    use std::os::unix::fs::PermissionsExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn sample_flight() -> UpsertFlightRequest {
        UpsertFlightRequest {
            callsign: Callsign::new("falcon-10"),
            title: "Build launch".into(),
            charter: "Ship it".into(),
            effort: Some(FlightEffort::Lo),
            terminal: String::new(),
            launched: 0,
            repo: PlaceRef {
                key: "/repo".into(),
                label: "repo-a".into(),
                main: "/repo".into(),
                folder: None,
            },
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: "/repo-wt".into(),
                branch: "flight/falcon-10".into(),
                base: "main".into(),
                subfolder: None,
            },
        }
    }

    #[test]
    fn write_flight_role_renders_template_and_errors_when_missing() {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ap-lf-role-{}-{n}", std::process::id()));
        let (install, ap_home) = (dir.join("install"), dir.join("ap"));
        let flight = sample_flight();

        let err = write_flight_role(&install, &ap_home, "tw_1", &flight, "repo-a").unwrap_err();
        assert!(err.contains("cannot read"));

        fs::create_dir_all(install.join("prompts/templates")).unwrap();
        fs::write(
            install.join(FLIGHT_TEMPLATE),
            "Role {{flight}} in {{tower}} ({{where}})",
        )
        .unwrap();
        let path = write_flight_role(&install, &ap_home, "tw_1", &flight, "repo-a").unwrap();
        assert_eq!(
            path,
            flight_role_path(&ap_home, "tw_1", &Callsign::new("falcon-10"))
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "Role falcon-10 in repo-a (in the repo-a repository)"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mint_and_revoke_flight_token_round_trip_and_idempotency() {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ap-lf-tok-{}-{n}", std::process::id()));
        let (srv_home, ap_home) = (dir.join("srv"), dir.join("ap"));
        fs::create_dir_all(&srv_home).unwrap();
        let store = Store::open(
            &srv_home.join("airport.db"),
            &srv_home,
            &srv_home.join("human-token"),
            false,
            StoreConfig::default(),
        )
        .unwrap();
        store
            .with_conn(|c| {
                c.execute_batch(
                    "INSERT INTO towers (id, place_key, label, created_at) VALUES ('tw_1', '/repo', '', 1000);
                     INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_1', NULL);
                     INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                       VALUES ('fl_0000000000000010', 'tw_1', 'falcon-10', 'Build launch', 'Ship it', '{\"key\":\"/repo\",\"label\":\"repo-a\",\"main\":\"/repo\"}', 1000);
                     INSERT INTO flight_state (flight_id, status, copy_json, launched)
                       VALUES ('fl_0000000000000010', 'open', '{\"kind\":\"full\",\"path\":\"/repo-wt\",\"branch\":\"flight/falcon-10\",\"base\":\"main\"}', 1000);
                     INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                       VALUES ('ag_0000000000000010', 'tw_1', 'fl_0000000000000010', 'pilot', 1000);
                    INSERT INTO agent_state (agent_id, since, terminal)
                      VALUES ('ag_0000000000000010', 1000, 't_new');",
                )
                .map_err(internal)
            })
            .unwrap();
        let connections = ConnectionRegistry::new();
        let cs = Callsign::new("falcon-10");
        let fid = FlightId::new("fl_0000000000000010");
        mint_flight_token(&store, &connections, &ap_home, "tw_1", &fid, &cs).unwrap();
        let id_file = flight_token_id_path(&ap_home, "tw_1", &cs);
        let link = flight_token_path(&ap_home, "tw_1", &cs);
        assert_eq!(
            fs::metadata(&id_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(
            fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        let token_id = fs::read_to_string(&id_file).unwrap().trim().to_string();
        assert!(!token_id.is_empty());
        let stored_file: String = store
            .with_conn(|c| {
                c.query_row(
                    "SELECT token_file FROM tokens WHERE token_id = ?1",
                    [&token_id],
                    |r| r.get(0),
                )
                .map_err(internal)
            })
            .unwrap();
        assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from(&stored_file));
        assert!(!fs::read_to_string(&link).unwrap().trim().is_empty());

        let pilot_id = AuthIdentity {
            role: TokenRole::Pilot,
            agent_id: Some(airport_protocol::AgentId::new("ag_0000000000000010")),
            tower_id: Some("tw_1".into()),
            flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000010")),
            flight_callsign: Some(Callsign::new("falcon-10")),
            terminal_key: Some("t_new".into()),
        };
        let (_conn_guard, close_rx) = connections.register(&token_id, &pilot_id, None, None);
        assert!(!*close_rx.borrow());

        revoke_flight_token(&store, &connections, &ap_home, "tw_1", &cs).unwrap();
        assert!(
            *close_rx.borrow(),
            "revoking pilot token must close its open connections"
        );
        assert!(fs::symlink_metadata(&link).is_err() && !id_file.exists());
        let revoked_at: Option<i64> = store
            .with_conn(|c| {
                c.query_row(
                    "SELECT revoked_at FROM tokens WHERE token_id = ?1",
                    [&token_id],
                    |r| r.get(0),
                )
                .map_err(internal)
            })
            .unwrap();
        assert!(revoked_at.is_some());

        // Idempotent when files are already gone.
        revoke_flight_token(&store, &connections, &ap_home, "tw_1", &cs).unwrap();

        // Rollback when symlink rename fails (existing directory at link path): revokes token and removes id file.
        fs::create_dir_all(&link).unwrap();
        assert!(mint_flight_token(&store, &connections, &ap_home, "tw_1", &fid, &cs).is_err());
        assert!(!id_file.exists());
        let live_count: i64 = store
            .with_conn(|c| {
                c.query_row(
                    "SELECT COUNT(*) FROM tokens WHERE agent_id = 'ag_0000000000000010' AND revoked_at IS NULL",
                    [],
                    |r| r.get(0),
                )
                .map_err(internal)
            })
            .unwrap();
        assert_eq!(live_count, 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
