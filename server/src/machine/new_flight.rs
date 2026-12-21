//! `POST /api/v1/machine/towers/{tower_id}/flights` — create worktree, launch flight session, record flight.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use airport_machine::copies::{
    CopyContext, CopyError, RandomUuid, Repo, ServerCopyOptions, could_not_make, drop_fresh,
    make_copy, real,
};
use airport_machine::flight_state::{
    flight_of_session, flight_session_prefix, tower_session_prefix,
};
use airport_machine::host::{Env, ProcessEnv, SystemClock, user_home_from_env};
use airport_machine::launch::{
    LAUNCH_GAP_MS, LAUNCH_LOCK_WAIT_MS, PRODUCT_WORDS, bird_of, normalize_title, pick_callsign,
};
use airport_machine::repo::repo_for;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use airport_machine::text::trim_js;
use airport_protocol::{FlightRecord, NewFlightRequest, NewFlightResponse, PlaceRef, Tower};
use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::agents::flights::store::{list_flights, upsert_flight};
use crate::agents::sessions::store::forget_sessions;
use crate::contract::api_error;
use crate::machine::launch::{LAUNCH_WAIT, LaunchSpec, launch_flight};
use crate::machine::live::{load_active_tower, tower_label};
use crate::places::store::resolve_place;
use crate::routes::{AppState, map_err};
use crate::store::{Store, StoreError, internal};

const FLIGHT_ID_SOURCE: &str = "^[a-z0-9][a-z0-9-]{0,31}$";

fn bad_request(msg: impl Into<String>) -> Response {
    api_error(StatusCode::BAD_REQUEST, "bad_request", msg)
}

fn conflict(msg: impl Into<String>) -> Response {
    api_error(StatusCode::CONFLICT, "conflict", msg)
}

fn unavailable(msg: impl Into<String>) -> Response {
    api_error(StatusCode::SERVICE_UNAVAILABLE, "service_unavailable", msg)
}

fn is_valid_flight_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    (1..=32).contains(&id.len())
        && bytes
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn random_unit() -> f64 {
    let mut buf = [0u8; 8];
    getrandom::getrandom(&mut buf).expect("getrandom");
    ((u64::from_le_bytes(buf) >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
}

fn env_duration_ms(key: &str, default: Duration) -> Duration {
    ProcessEnv
        .get(key)
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(default)
}

fn user_shell() -> String {
    ProcessEnv
        .get("SHELL")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/sh".into())
}

fn git_in(
    runner: &dyn CommandRunner,
    dir: &Path,
    args: &[&str],
    path_env: &[(String, String)],
) -> CommandOutput {
    let d = dir.to_string_lossy();
    let mut full = Vec::with_capacity(args.len() + 2);
    full.extend(["-C", d.as_ref()]);
    full.extend_from_slice(args);
    let mut env_pairs: Vec<(&str, String)> = vec![("LC_ALL", "C".into())];
    for (k, v) in path_env {
        env_pairs.push((k.as_str(), v.clone()));
    }
    runner.run(
        "git",
        &full,
        RunOptions {
            cwd: None,
            env: &env_pairs,
            timeout: None,
        },
    )
}

fn reserved_flight_ids(store: &Store, tower_id: &str) -> Result<HashSet<String>, StoreError> {
    let prefix = tower_session_prefix(tower_id);
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT t.holder,
                        (SELECT u.author FROM ticket_updates u
                         WHERE u.ticket_id = t.id AND u.state = 'done'
                         ORDER BY u.id DESC LIMIT 1)
                 FROM tickets t
                 WHERE t.state IN ('new', 'ready', 'claimed', 'blocked', 'done')",
            )
            .map_err(internal)?;
        let mut out = HashSet::new();
        for row in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                ))
            })
            .map_err(internal)?
        {
            let (holder, done_by) = row.map_err(internal)?;
            if let Some(actor) = holder.as_deref().or(done_by.as_deref())
                && actor.starts_with(&prefix)
            {
                out.insert(flight_of_session(actor).to_string());
            }
        }
        Ok(out)
    })
}

fn place_of(tower: &Tower, label: &str) -> PlaceRef {
    if let Some(repo) = &tower.repo {
        return repo.clone();
    }
    let folder = tower.folder.as_deref().unwrap_or(&tower.place_path);
    PlaceRef {
        key: format!("folder:{folder}"),
        label: label.to_string(),
        main: folder.to_string(),
        folder: Some(true),
    }
}

fn repo_path(given: &str, base: &Path, uhome: &Path) -> PathBuf {
    if given == "~" {
        return uhome.to_path_buf();
    }
    if let Some(rest) = given.strip_prefix("~/") {
        return uhome.join(rest);
    }
    let p = Path::new(given);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    }
}

fn plain_place_text(dir: &Path) -> String {
    format!(
        "{} is a folder, not a git repository; a flight needs a git repository",
        dir.display()
    )
}

fn resolve_target_repo(
    tower: &Tower,
    tlabel: &str,
    id: &str,
    given_repo: Option<&str>,
    uhome: &Path,
    path_env: &[(String, String)],
) -> Result<PlaceRef, String> {
    let runner = SystemRunner;
    let mut repo = place_of(tower, tlabel);
    let ask = |dir: &Path| repo_for(dir, &runner, uhome).map_err(|e| format!("flight {id}: {e}"));
    if let Some(given) = given_repo.filter(|s| !s.is_empty()) {
        let dir = repo_path(given, Path::new(&tower.place_key), uhome);
        let found = ask(&dir)?;
        if found.is_none()
            && dir.is_dir()
            && git_in(
                &runner,
                &dir,
                &["rev-parse", "--is-inside-work-tree"],
                path_env,
            )
            .stdout
            .trim()
                == "true"
        {
            return Err(format!("flight {id}: {}", plain_place_text(&real(&dir))));
        }
        let Some(found) = found else {
            return Err(format!(
                "flight {id}: {given} names no folder, or a bare repository"
            ));
        };
        if real(&dir).to_string_lossy() != tower.place_key
            && real(Path::new(&found.main)).to_string_lossy() != tower.place_key
        {
            return Err(format!(
                "flight {id}: a tower works in its own folder ({}) only, not {}",
                repo.label, found.label
            ));
        }
        repo = found;
    } else if repo.folder == Some(true) {
        let found = ask(Path::new(&repo.main))?;
        let Some(found) = found else {
            return Err(format!(
                "flight {id}: {} names no folder, or a bare repository",
                repo.main
            ));
        };
        if found.folder != Some(true) {
            return Err(format!(
                "flight {id}: {} is in a git repository now: name it with repo",
                repo.main
            ));
        }
        repo = found;
    }
    if repo.folder == Some(true) {
        return Err(format!(
            "flight {id}: {}",
            plain_place_text(Path::new(&repo.main))
        ));
    }
    let main_path = PathBuf::from(&repo.main);
    if git_in(&runner, &main_path, &["rev-parse", "HEAD"], path_env).code != 0 {
        return Err(format!(
            "flight {id}: {} has no commit to start from",
            repo.main
        ));
    }
    if real(&main_path) == real(uhome) {
        return Err(format!(
            "flight {id}: {} is the home folder, where omp makes no session worktree: a flight cannot work in this repository",
            repo.main
        ));
    }
    Ok(repo)
}

pub async fn handle_new_flight(
    state: AppState,
    tower_id: String,
    req: NewFlightRequest,
) -> Response {
    let _tower_guard = state.machine.tower_lock(&tower_id).lock_owned().await;
    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match list_flights(&state.store, &tower.id) {
        Ok(f) => f,
        Err(err) => return map_err(err),
    };
    let reserved = match reserved_flight_ids(&state.store, &tower.id) {
        Ok(r) => r,
        Err(err) => return map_err(err),
    };

    let explicit_id = req.id.filter(|s| !s.is_empty());
    let who = match &explicit_id {
        Some(id) => format!("flight {id}"),
        None => "new flight".to_string(),
    };
    if let Some(id) = &explicit_id {
        if !is_valid_flight_id(id) {
            return bad_request(format!("flight id \"{id}\" must match {FLIGHT_ID_SOURCE}"));
        }
        if PRODUCT_WORDS.contains(&id.as_str()) {
            return bad_request(format!(
                "flight {id}: {id} is a word of the airport ({}): give another name, or leave the name out for a callsign",
                PRODUCT_WORDS.join(", ")
            ));
        }
        if flights.iter().any(|f| f.id == *id) {
            return conflict(format!("flight {id} exists already"));
        }
        if reserved.contains(id) {
            return conflict(format!(
                "flight {id}: a closed flight of this tower had that name and still holds open tickets: give another name, or leave the name out for a callsign"
            ));
        }
    }

    let title = normalize_title(&req.title);
    let title_len = title.encode_utf16().count();
    if !(1..=80).contains(&title_len) {
        return bad_request(format!("{who}: title must be one line of 1-80 characters"));
    }
    if trim_js(&req.charter).is_empty() || req.charter.encode_utf16().count() > 8000 {
        return bad_request(format!("{who}: charter must be 1-8000 characters"));
    }

    let id = match explicit_id {
        Some(id) => id,
        None => {
            let mut taken = reserved;
            let all_towers = match state.store.list_towers(None, None) {
                Ok(t) => t,
                Err(err) => return map_err(err),
            };
            for t in &all_towers {
                match list_flights(&state.store, &t.id) {
                    Ok(list) => {
                        for f in list {
                            taken.insert(f.id);
                        }
                    }
                    Err(err) => return map_err(err),
                }
            }
            let beside: HashSet<String> =
                flights.iter().map(|f| bird_of(&f.id).to_string()).collect();
            match pick_callsign(&taken, &beside, random_unit()) {
                Some(picked) => picked,
                None => return conflict("every callsign is taken: give the flight a name"),
            }
        }
    };

    let Some(uhome) = user_home_from_env(&ProcessEnv) else {
        return map_err(StoreError::Internal("HOME is not set".into()));
    };
    let tlabel = tower_label(&tower).unwrap_or(&tower.place_path).to_string();
    let path_env = state.machine.subprocess_env();
    let repo = {
        let (t, tl, fid, given, uh, pe) = (
            tower.clone(),
            tlabel.clone(),
            id.clone(),
            req.repo.clone(),
            uhome.clone(),
            path_env.clone(),
        );
        match tokio::task::spawn_blocking(move || {
            resolve_target_repo(&t, &tl, &fid, given.as_deref(), &uh, &pe)
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(msg)) => return bad_request(msg),
            Err(err) => return map_err(internal(err)),
        }
    };

    let client = match state.machine.herdr_client() {
        Ok(c) => c,
        Err(_) => return unavailable("Herdr socket is not configured"),
    };
    let place_settings = match resolve_place(&state.store, &tower.place_key) {
        Ok(p) => p,
        Err(err) => return map_err(err),
    };

    let main_path = PathBuf::from(&repo.main);
    let copy_repo = Repo {
        main: main_path.clone(),
        label: repo.label.clone(),
    };
    let copy = {
        let (cr, fid, pk, ps, uh) = (
            copy_repo.clone(),
            id.clone(),
            tower.place_key.clone(),
            place_settings.clone(),
            uhome.clone(),
        );
        match tokio::task::spawn_blocking(move || {
            let runner = SystemRunner;
            let clock = SystemClock;
            let uuid = RandomUuid;
            let copy_ctx = CopyContext {
                runner: &runner,
                env: &ProcessEnv,
                clock: &clock,
                uuid: &uuid,
                user_home: uh,
                shell: user_shell(),
            };
            make_copy(
                &copy_ctx,
                &cr,
                &fid,
                ServerCopyOptions {
                    tower_dir: Path::new(&pk),
                    place: ps.as_ref(),
                },
            )
            .map_err(|e| could_not_make(&fid, e))
        })
        .await
        {
            Ok(Ok(c)) => c,
            Ok(Err(msg)) => return unavailable(msg.to_string()),
            Err(err) => return map_err(internal(err)),
        }
    };

    let drop_worktree = |msg: String, still_running: bool| {
        let (cr, cp, uh) = (copy_repo.clone(), copy.clone(), uhome.clone());
        async move {
            tokio::task::spawn_blocking(move || {
                let runner = SystemRunner;
                let clock = SystemClock;
                let uuid = RandomUuid;
                let copy_ctx = CopyContext {
                    runner: &runner,
                    env: &ProcessEnv,
                    clock: &clock,
                    uuid: &uuid,
                    user_home: uh,
                    shell: user_shell(),
                };
                drop_fresh(&copy_ctx, &cr, &cp, CopyError::new(msg), still_running).to_string()
            })
            .await
            .unwrap_or_else(|e| format!("rollback join failed: {e}"))
        }
    };

    let prefix = flight_session_prefix(&tower.id, &id);
    if let Err(err) = forget_sessions(&state.store, &tower.id, &prefix) {
        let msg = drop_worktree(format!("cannot clear sessions: {err:?}"), false).await;
        return map_err(StoreError::Internal(msg));
    }

    let draft = FlightRecord {
        id: id.clone(),
        title: title.clone(),
        charter: req.charter,
        repo,
        effort: req.effort,
        terminal: String::new(),
        launched: 0,
        copy: (&copy).into(),
    };
    let mut spec = LaunchSpec::new(&tlabel, &main_path, Some(&copy.path));
    spec.user_home = Some(&uhome);
    spec.wait_timeout = env_duration_ms("AIRPORT_LAUNCH_WAIT_MS", LAUNCH_WAIT);
    spec.launch_gap = env_duration_ms(
        "AIRPORT_LAUNCH_GAP_MS",
        Duration::from_millis(LAUNCH_GAP_MS as u64),
    );
    spec.lock_wait = env_duration_ms(
        "AIRPORT_LAUNCH_LOCK_WAIT_MS",
        Duration::from_millis(LAUNCH_LOCK_WAIT_MS as u64),
    );
    let recorded = std::sync::Arc::new(std::sync::Mutex::new(None::<FlightRecord>));
    let upsert_conflict = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let store_cb = std::sync::Arc::clone(&state.store);
    let events_cb = state.events_tx.clone();
    let tower_id_cb = tower.id.clone();
    let recorded_cb = std::sync::Arc::clone(&recorded);
    let conflict_cb = std::sync::Arc::clone(&upsert_conflict);
    let launch_res =
        launch_flight(
            &state,
            &client,
            &tower,
            &draft,
            spec,
            move |next| match upsert_flight(
                &store_cb,
                &events_cb,
                &tower_id_cb,
                &next.id,
                next.clone(),
                Some("none"),
            ) {
                Ok(saved) => {
                    *recorded_cb.lock().unwrap() = Some(saved);
                    Ok(())
                }
                Err(StoreError::Conflict(_)) => {
                    conflict_cb.store(true, std::sync::atomic::Ordering::SeqCst);
                    Err(format!("flight {} exists already", next.id))
                }
                Err(err) => Err(format!("cannot save flight: {err:?}")),
            },
        )
        .await;

    match launch_res {
        Ok(address) => {
            let flight = recorded.lock().unwrap().take().unwrap_or_else(|| {
                let mut f = draft;
                f.terminal = address.clone();
                f
            });
            let text = format!("started {id} · {title} as {address}");
            (
                StatusCode::CREATED,
                Json(NewFlightResponse { flight, text }),
            )
                .into_response()
        }
        Err(err) => {
            let msg = drop_worktree(err.message, err.still_running).await;
            if upsert_conflict.load(std::sync::atomic::Ordering::SeqCst) {
                conflict(msg)
            } else {
                unavailable(msg)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::launch::BIRDS;
    use axum::http::StatusCode;
    use http_body_util::BodyExt;
    use std::sync::Arc;

    #[tokio::test]
    async fn callsign_pick_avoids_other_tower_flights_and_open_ticket_reserved_names() {
        let h = crate::machine::test_support::LaunchHarness::new("callsign-ex", true);
        let main_s = h.main.to_string_lossy().into_owned();
        // Create a second tower and fill 4651 of 4653 callsigns across it, leaving only
        // "owl-3" (reserved by an open ticket on tw_1) and "wren-99" (completely free).
        h.state
            .store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO towers (id, place_key, place_path, created_at) VALUES ('tw_2', '/other', '/other', 1000)",
                    [],
                )
                .map_err(internal)?;
                let tx = c.unchecked_transaction().map_err(internal)?;
                {
                    let mut stmt = tx
                        .prepare(
                            "INSERT INTO flights (tower_id, id, title, charter, repo_json, terminal, launched, copy_json)
                             VALUES ('tw_2', ?1, 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 't', 1, '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}')",
                        )
                        .map_err(internal)?;
                    for bird in BIRDS {
                        for n in 1..=99u32 {
                            let name = format!("{bird}-{n}");
                            if name == "owl-3" || name == "wren-99" {
                                continue;
                            }
                            stmt.execute([&name]).map_err(internal)?;
                        }
                    }
                }
                tx.commit().map_err(internal)?;
                Ok(())
            })
            .unwrap();
        h.seed_claimed_ticket(1, "tw_1/owl-3@t0");
        // Verify tw_1 has kestrel-1 (already in tw_2) and reserved owl-3, so picking fails after wren-99.
        // Since repo is not a git repo, callsign pick succeeds with "wren-99" and reaches repo validation naming "flight wren-99:".
        let resp = handle_new_flight(
            h.state.clone(),
            "tw_1".into(),
            NewFlightRequest {
                id: None,
                title: "Auto".into(),
                charter: "Go".into(),
                repo: Some(main_s),
                effort: None,
            },
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(
            text.contains("flight wren-99:"),
            "expected only free callsign wren-99, got: {text}"
        );

        // Now take wren-99 in tw_2 as well; only ticket-reserved owl-3 remains, so pick must 409.
        h.state
            .store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO flights (tower_id, id, title, charter, repo_json, terminal, launched, copy_json)
                     VALUES ('tw_2', 'wren-99', 'T', 'C', '{\"key\":\"/o\",\"label\":\"o\",\"main\":\"/o\"}', 't', 1, '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"m\"}')",
                    [],
                )
                .map_err(internal)
            })
            .unwrap();
        let resp2 = handle_new_flight(
            h.state.clone(),
            "tw_1".into(),
            NewFlightRequest {
                id: None,
                title: "Auto".into(),
                charter: "Go".into(),
                repo: None,
                effort: None,
            },
        )
        .await;
        assert_eq!(resp2.status(), StatusCode::CONFLICT);
        let body2 = resp2.into_body().collect().await.unwrap().to_bytes();
        assert!(
            String::from_utf8(body2.to_vec())
                .unwrap()
                .contains("every callsign is taken")
        );
        let _ = Arc::strong_count(&h.state.store);
    }
}
