//! Flight role-file rendering and pilot token mint/revoke helpers used by `launch_flight`.

use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::copies::mkdir_0700;
use airport_machine::host::{atomic_symlink, write_file_0600};
use airport_machine::launch::{
    FLIGHT_TEMPLATE, flight_role, flight_role_path, flight_token_id_path, flight_token_path,
};
use airport_protocol::{Callsign, FlightRecord, MintTokenRequest, TokenRole};

use crate::auth::AuthIdentity;
use crate::auth::routes::revoke_and_close;
use crate::auth::store::{RevokeOutcome, mint_token};
use crate::connections::ConnectionRegistry;
use crate::store::Store;

fn tower_controller_identity(space: &str) -> AuthIdentity {
    AuthIdentity {
        role: TokenRole::Controller,
        tower_id: Some(space.into()),
        flight_id: None,
        terminal_key: None,
    }
}

/// Renders `<install_dir>/prompts/templates/FLIGHT_TEMPLATE.md` into
/// `<airport_home>/spaces/<space>/flight-<id>.md` and returns its path.
pub fn write_flight_role(
    install_dir: &Path,
    airport_home: &Path,
    space: &str,
    flight: &FlightRecord,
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
    callsign: &Callsign,
    terminal: &str,
) -> Result<(), String> {
    let minted = mint_token(
        store,
        MintTokenRequest {
            role: TokenRole::Pilot,
            tower_id: Some(space.into()),
            flight_id: Some(callsign.as_str().into()),
            terminal_key: Some(terminal.into()),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{StoreConfig, internal};
    use airport_protocol::{
        FlightEffort, FlightId, FlightStatus, PlaceRef, WorkingCopyKind, WorkingCopyRecord,
    };
    use std::os::unix::fs::PermissionsExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn sample_flight() -> FlightRecord {
        FlightRecord {
            id: FlightId("falcon-10".into()),
            callsign: Callsign("falcon-10".into()),
            status: FlightStatus::Open,
            closed_at: None,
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
            flight_role_path(&ap_home, "tw_1", &Callsign("falcon-10".into()))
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
                    "INSERT INTO towers (id, place_key, folder, label, created_at) VALUES ('tw_1', '/repo', '/repo', '', 1000);
                     INSERT INTO tower_state (tower_id, ended_at) VALUES ('tw_1', NULL);",
                )
                .map_err(internal)
            })
            .unwrap();
        let connections = ConnectionRegistry::new();
        let cs = Callsign("falcon-10".into());
        mint_flight_token(&store, &connections, &ap_home, "tw_1", &cs, "t_new").unwrap();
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
            tower_id: Some("tw_1".into()),
            flight_id: Some("falcon-10".into()),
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
        assert!(
            mint_flight_token(
                &store,
                &connections,
                &ap_home,
                "tw_1",
                &cs,
                "t_fail"
            )
            .is_err()
        );
        assert!(!id_file.exists());
        let live_count: i64 = store
            .with_conn(|c| {
                c.query_row(
                    "SELECT COUNT(*) FROM tokens WHERE flight_id = 'falcon-10' AND revoked_at IS NULL",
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
