//! `POST /api/v1/machine/towers/{tower_id}/flights` — create worktree, launch flight session, record flight.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use airport_machine::TerminalState;
use airport_machine::copies::{
    CopyContext, CopyError, RandomUuid, Repo, ServerCopyOptions, could_not_make, drop_fresh,
    make_copy,
};
use airport_machine::flight_state::{flight_of_session, tower_session_prefix};
use airport_machine::host::{ProcessEnv, SystemClock, user_home_from_env, user_shell};
use airport_machine::launch::{PRODUCT_WORDS, bird_of, normalize_title, pick_callsign};
use airport_machine::run::SystemRunner;
use airport_protocol::{Callsign, FlightRecord, NewFlightRequest, NewFlightResponse};
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::agents::flights::store::{list_flights, upsert_flight};
use crate::agents::require_tower_access;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::machine::flight_repo::resolve_target_repo;
use crate::machine::launch::{LaunchErrorKind, LaunchSpec, launch_flight};
use crate::machine::live::{
    conflict, controller_terminal, herdr_unavailable, load_active_tower, read_live_terminals,
    tower_label,
};
use crate::places::store::resolve_place;
use crate::routes::{AppState, map_err};
use crate::store::{StoreError, internal};
use crate::tickets::reserved::open_ticket_actors_with_prefix;

const FLIGHT_ID_SOURCE: &str = "^[a-z][a-z0-9-]{0,23}$";
const MAX_CHARTER_CHARS: usize = 8000;

fn bad_request(msg: impl Into<String>) -> Response {
    api_error(StatusCode::BAD_REQUEST, "bad_request", msg)
}

fn bad_gateway(code: &'static str, msg: impl Into<String>) -> Response {
    api_error(StatusCode::BAD_GATEWAY, code, msg)
}

fn store_err_msg(err: &StoreError) -> &str {
    match err {
        StoreError::BadRequest(m)
        | StoreError::Forbidden(m)
        | StoreError::NotFound(m)
        | StoreError::Conflict(m)
        | StoreError::Internal(m) => m,
    }
}

fn is_valid_flight_id_syntax(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=24).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn random_unit() -> f64 {
    let mut buf = [0u8; 8];
    getrandom::getrandom(&mut buf).expect("getrandom");
    ((u64::from_le_bytes(buf) >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
}

fn with_copy_ctx<T>(user_home: PathBuf, f: impl FnOnce(&CopyContext<'_>) -> T) -> T {
    let (runner, clock, uuid) = (SystemRunner, SystemClock, RandomUuid);
    let ctx = CopyContext {
        runner: &runner,
        env: &ProcessEnv,
        clock: &clock,
        uuid: &uuid,
        user_home,
        shell: user_shell(&ProcessEnv),
    };
    f(&ctx)
}

pub async fn new_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    AxumPath(tower_id): AxumPath<String>,
    payload: Result<Json<NewFlightRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return bad_request(err.body_text()),
    };
    handle_new_flight(state, tower_id, req).await
}

pub async fn handle_new_flight(
    state: AppState,
    tower_id: String,
    req: NewFlightRequest,
) -> Response {
    let tower_guard = state.machine.tower_lock(&tower_id).lock_owned().await;
    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match list_flights(&state.store, &tower.id) {
        Ok(f) => f,
        Err(err) => return map_err(err),
    };
    let reserved: HashSet<String> =
        match open_ticket_actors_with_prefix(&state.store, &tower_session_prefix(&tower.id)) {
            Ok(actors) => actors
                .iter()
                .map(|a| flight_of_session(a).to_string())
                .collect(),
            Err(err) => return map_err(err),
        };

    let explicit_id = req.id;
    let who = match &explicit_id {
        Some(id) => format!("flight {id}"),
        None => "new flight".to_string(),
    };
    if let Some(id) = &explicit_id {
        if !is_valid_flight_id_syntax(id.as_str()) {
            return bad_request(format!("flight id \"{id}\" must match {FLIGHT_ID_SOURCE}"));
        }
        if PRODUCT_WORDS.contains(&id.as_str()) {
            return bad_request(format!(
                "flight {id}: {id} is a word of the airport ({}): give another name, or leave the name out for a callsign",
                PRODUCT_WORDS.join(", ")
            ));
        }
        if flights.iter().any(|f| f.callsign == *id) {
            return conflict(format!("flight {id} exists already"));
        }
        if reserved.contains(id.as_str()) {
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
    if req.charter.trim().is_empty() || req.charter.chars().count() > MAX_CHARTER_CHARS {
        return bad_request(format!("{who}: charter must be 1-8000 characters"));
    }

    let id = match explicit_id {
        Some(id) => id,
        None => {
            let taken = match excluded_callsigns(&state.store, &reserved) {
                Ok(t) => t,
                Err(err) => return map_err(err),
            };
            let beside: HashSet<String> = flights
                .iter()
                .map(|f| bird_of(f.callsign.as_str()).to_string())
                .collect();
            match pick_callsign(&taken, &beside, random_unit()) {
                Some(picked) => Callsign::new(picked),
                None => return conflict("every callsign is taken: give the flight a name"),
            }
        }
    };

    let Some(uhome) = user_home_from_env(&ProcessEnv) else {
        return map_err(StoreError::Internal("HOME is not set".into()));
    };
    let tlabel = tower_label(&tower).to_string();
    let path_env = state.machine.subprocess_env();
    let repo = {
        let (t, tl, fid, given, uh, pe) = (
            tower.clone(),
            tlabel.clone(),
            id.clone(),
            req.repo.clone(),
            uhome.clone(),
            path_env,
        );
        match tokio::task::spawn_blocking(move || {
            resolve_target_repo(&t, &tl, fid.as_str(), given.as_deref(), &uh, &pe)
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
        Err(_) => return herdr_unavailable(),
    };
    let parent_terminal: Option<String> = match &tower.controller {
        Some(ctrl) => match read_live_terminals(&state) {
            Ok(live) => controller_terminal(&live, &tower.id, &ctrl.terminal)
                .is_some_and(|t| t.state == TerminalState::Live)
                .then(|| ctrl.terminal.clone()),
            Err(resp) => return resp,
        },
        None => None,
    };
    let place_settings = match resolve_place(&state.store, &tower.place_key) {
        Ok(p) => p,
        Err(err) => return map_err(err),
    };

    // Move the tower lock and the entire make_copy -> forget_sessions -> launch_flight -> drop_fresh
    // pipeline into one spawned task so a dropped HTTP request cannot orphan a worktree or lift R1.
    let charter = req.charter;
    let effort = req.effort;
    let join = tokio::spawn(async move {
        let _guard = tower_guard;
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
                place_settings,
                uhome.clone(),
            );
            match tokio::task::spawn_blocking(move || {
                with_copy_ctx(uh, |ctx| {
                    make_copy(
                        ctx,
                        &cr,
                        fid.as_str(),
                        ServerCopyOptions {
                            tower_dir: Path::new(&pk),
                            place: ps.as_ref(),
                        },
                    )
                    .map_err(|e| could_not_make(fid.as_str(), e))
                })
            })
            .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(msg)) => return bad_gateway("worktree_failed", msg.to_string()),
                Err(err) => return map_err(internal(err)),
            }
        };

        let drop_worktree = |msg: String, still_running: bool| {
            let (cr, cp, uh) = (copy_repo.clone(), copy.clone(), uhome.clone());
            async move {
                tokio::task::spawn_blocking(move || {
                    with_copy_ctx(uh, |ctx| {
                        drop_fresh(ctx, &cr, &cp, CopyError::new(msg), still_running).to_string()
                    })
                })
                .await
                .unwrap_or_else(|e| format!("rollback join failed: {e}"))
            }
        };

        let draft = airport_protocol::UpsertFlightRequest {
            callsign: id.clone(),
            title: title.clone(),
            charter,
            repo,
            effort,
            terminal: String::new(),
            launched: 0,
            copy: (&copy).into(),
        };
        let mut spec = LaunchSpec::new(&tlabel, &main_path, Some(&copy.path));
        spec.parent = parent_terminal.as_deref();
        spec.record_before_wait = true;
        let recorded = Arc::new(Mutex::new(None::<FlightRecord>));
        let upsert_conflict = Arc::new(AtomicBool::new(false));
        let (store_cb, events_cb, tower_id_cb) = (
            Arc::clone(&state.store),
            state.events_tx.clone(),
            tower.id.clone(),
        );
        let (recorded_cb, conflict_cb) = (Arc::clone(&recorded), Arc::clone(&upsert_conflict));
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
                    next.callsign.as_str(),
                    next.clone(),
                    Some("none"),
                ) {
                    Ok(saved) => {
                        *recorded_cb.lock().unwrap() = Some(saved);
                        Ok(())
                    }
                    Err(StoreError::Conflict(msg)) => {
                        conflict_cb.store(true, Ordering::SeqCst);
                        if msg.contains("already exists") {
                            Err(format!("flight {} exists already", next.callsign))
                        } else {
                            Err(msg)
                        }
                    }
                    Err(err) => Err(store_err_msg(&err).to_string()),
                },
            )
            .await;

        match launch_res {
            Ok(address) => {
                let flight = recorded
                    .lock()
                    .unwrap()
                    .take()
                    .expect("record ran before launch_flight returned Ok");
                let text = format!("started {id} · {title} as {address}");
                (
                    StatusCode::CREATED,
                    Json(NewFlightResponse { flight, text }),
                )
                    .into_response()
            }
            Err(err) => {
                if !err.still_running
                    && let Some(created) = recorded.lock().unwrap().take()
                    && let Ok(settlement) =
                        crate::agents::flights::close_store::settle_and_delete_flight(
                            &state.store,
                            &tower.id,
                            &created.id,
                            &created.callsign,
                            &created.terminal,
                        )
                {
                    for (tok_id, tok_file) in settlement.revoked_tokens {
                        state.connections.close_token(&tok_id);
                        if let Some(path) = tok_file {
                            let _ = std::fs::remove_file(path);
                        }
                    }
                    for (sk, rid) in settlement.ended_sessions {
                        state.connections.close_session_run(&tower.id, &sk, &rid);
                    }
                    for ev in settlement.events {
                        let _ = state.events_tx.send(ev);
                    }
                }
                let msg = drop_worktree(err.message, err.still_running).await;
                if upsert_conflict.load(Ordering::SeqCst)
                    || err.kind == LaunchErrorKind::SharedWorktree
                {
                    conflict(msg)
                } else if err.kind == LaunchErrorKind::Internal {
                    map_err(StoreError::Internal(msg))
                } else {
                    bad_gateway("launch_failed", msg)
                }
            }
        }
    });

    match join.await {
        Ok(resp) => resp,
        Err(err) => map_err(internal(err)),
    }
}

#[cfg(test)]
#[path = "new_flight_tests.rs"]
mod tests;

pub(super) fn excluded_callsigns(
    store: &crate::store::Store,
    reserved: &HashSet<String>,
) -> Result<HashSet<String>, StoreError> {
    let mut taken = reserved.clone();
    for t in &store.list_towers(None, None)? {
        for f in list_flights(store, &t.id)? {
            taken.insert(f.callsign.into_inner());
        }
    }
    Ok(taken)
}
