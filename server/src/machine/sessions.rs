//! Read-only listing of earlier sessions of a tower's folder (`GET /api/v1/machine/towers/{tower_id}/sessions`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use airport_machine::copies::real;
use airport_machine::flight_state::{flight_of_session, flight_session_key, tower_session_prefix};
use airport_machine::host::{Env, ProcessEnv, user_home_from_env};
use airport_machine::sessions_format::{
    DEFAULT_SESSIONS, MAX_SESSIONS, SESSIONS_MARK, entry_lines, file_title, title_of,
};
use airport_machine::text::scrub;
use airport_machine::transcripts::{
    controller_files, omp_sessions_folder, session_files, times_of,
};
use airport_protocol::{MachineSessionEntry, MachineSessionKind, MachineSessionsResponse, Tower};
use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::agents::flights::store::list_flights;
use crate::agents::sessions::store::list_sessions as list_session_rows;
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use crate::store::{Store, StoreError, internal};

#[derive(Debug, Default, Deserialize)]
pub struct MachineSessionsQuery {
    pub flight: Option<String>,
    pub limit: Option<String>,
}

pub async fn handle_list_sessions(
    state: AppState,
    tower_id: String,
    query: MachineSessionsQuery,
) -> Response {
    let limit = match query.limit.as_deref() {
        None => DEFAULT_SESSIONS,
        Some(raw) if raw.bytes().all(|b| b.is_ascii_digit()) => match raw.parse::<usize>() {
            Ok(n) if (1..=MAX_SESSIONS).contains(&n) => n,
            _ => return bad_limit(),
        },
        Some(_) => return bad_limit(),
    };
    let flight = query.flight.filter(|s| !s.is_empty());
    let store = state.store.clone();
    match tokio::task::spawn_blocking(move || {
        build_sessions(&store, &tower_id, flight.as_deref(), limit)
    })
    .await
    {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => map_err(err),
        Err(err) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            err.to_string(),
        ),
    }
}

fn bad_limit() -> Response {
    api_error(
        StatusCode::BAD_REQUEST,
        "bad_request",
        format!("sessions needs a limit of 1 to {MAX_SESSIONS}"),
    )
}

fn airport_home(env: &dyn Env) -> Result<PathBuf, StoreError> {
    if let Some(h) = env.get("AIRPORT_HOME").filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(h));
    }
    if let Some(xdg) = env.get("XDG_STATE_HOME").filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(xdg).join("airport"));
    }
    user_home_from_env(env)
        .map(|h| h.join(".local/state/airport"))
        .ok_or_else(|| StoreError::Internal("HOME is not set".into()))
}

fn tower_label(t: &Tower) -> &str {
    t.label
        .as_deref()
        .or(t.repo_label.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            Path::new(&t.place_path)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(&t.place_path)
}

fn claimed_tickets_by_holder(store: &Store) -> Result<HashMap<String, Vec<i64>>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, holder FROM tickets WHERE state = 'claimed' AND holder IS NOT NULL ORDER BY id ASC",
            )
            .map_err(internal)?;
        let mut held: HashMap<String, Vec<i64>> = HashMap::new();
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(internal)?
        {
            let (id, holder) = row.map_err(internal)?;
            held.entry(holder).or_default().push(id);
        }
        Ok(held)
    })
}

fn build_sessions(
    store: &Store,
    tower_id: &str,
    flight: Option<&str>,
    limit: usize,
) -> Result<MachineSessionsResponse, StoreError> {
    let tower = store
        .get_tower(tower_id)?
        .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    let folder_of = |t: &Tower| real(Path::new(t.folder.as_deref().unwrap_or(&t.place_path)));
    let target = folder_of(&tower);
    let home = airport_home(&ProcessEnv)?;

    let mut places = Vec::new();
    for t in store
        .list_all_towers()?
        .into_iter()
        .filter(|t| folder_of(t) == target)
    {
        let flights = list_flights(store, &t.id)?;
        let rows = list_session_rows(store, &t.id, Some(&tower_session_prefix(&t.id)))?;
        places.push((t, flights, rows));
    }

    let omp_ids: Vec<&str> = places
        .iter()
        .flat_map(|(_, _, r)| r.iter())
        .filter_map(|r| r.omp_session_id.as_deref().filter(|s| !s.is_empty()))
        .collect();
    let files = session_files(
        &omp_sessions_folder(&ProcessEnv, None).map_err(internal)?,
        &omp_ids,
    );

    let mut entries = Vec::new();
    for (listed, flights, rows) in places {
        let shown_space = listed.workspace_id.as_deref().unwrap_or(&listed.id);
        if (1..=80).contains(&listed.id.len())
            && listed
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            let label = title_of(tower_label(&listed));
            let dir = home.join("spaces").join(&listed.id).join("sessions");
            for (id, file) in controller_files(&dir).map_err(internal)? {
                let times = times_of(&file).map_err(internal)?;
                entries.push((
                    MachineSessionEntry {
                        name: "controller".into(),
                        kind: MachineSessionKind::Controller,
                        title: Some(label.clone()),
                        tower_id: listed.id.clone(),
                        terminal: None,
                        worktree: None,
                        started_at: times.map(|t| t.0),
                        updated_at: times.map(|t| t.1),
                        omp_session_id: Some(id),
                        session_file: Some(file.to_string_lossy().into_owned()),
                        held_tickets: Vec::new(),
                    },
                    shown_space.to_string(),
                    None,
                    Some(file),
                ));
            }
        }
        for row in rows {
            let name = flight_of_session(&row.key).to_string();
            let stored = flights.iter().find(|f| f.id == name);
            let current =
                stored.filter(|f| flight_session_key(&listed.id, &f.id, &f.terminal) == row.key);
            let kind = match (stored, current) {
                (None, _) => MachineSessionKind::Closed,
                (Some(_), Some(_)) => MachineSessionKind::Listed,
                (Some(_), None) => MachineSessionKind::Earlier,
            };
            let omp = row.omp_session_id.filter(|s| !s.is_empty());
            let file = omp.as_deref().and_then(|id| files.get(id).cloned());
            let times = file
                .as_deref()
                .map(times_of)
                .transpose()
                .map_err(internal)?
                .flatten();
            entries.push((
                MachineSessionEntry {
                    name,
                    kind,
                    title: current.map(|f| title_of(&f.title)),
                    tower_id: listed.id.clone(),
                    terminal: Some(row.terminal),
                    worktree: row.worktree.filter(|s| !s.is_empty()),
                    started_at: times.map(|t| t.0),
                    updated_at: times.map(|t| t.1),
                    omp_session_id: omp,
                    session_file: file.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    held_tickets: Vec::new(),
                },
                shown_space.to_string(),
                Some(row.key),
                file,
            ));
        }
    }

    entries.sort_by_key(|(e, _, _, _)| std::cmp::Reverse(e.started_at));
    let any = !entries.is_empty();
    if let Some(f) = flight {
        entries.retain(|(e, _, _, _)| {
            if f == "controller" {
                e.kind == MachineSessionKind::Controller
            } else {
                e.name == f
            }
        });
    }
    if entries.is_empty() {
        let text = match flight {
            Some(f) if any => format!("no earlier session of {}", scrub(f)),
            _ => "no earlier sessions".into(),
        };
        return Ok(MachineSessionsResponse {
            sessions: Vec::new(),
            more: 0,
            text,
        });
    }

    let more = entries.len().saturating_sub(limit) as i64;
    entries.truncate(limit);
    let held = claimed_tickets_by_holder(store)?;
    let mut lines = vec![format!(
        "Earlier sessions of the {} tower's folder, newest first {SESSIONS_MARK}:",
        scrub(tower_label(&tower))
    )];
    let mut sessions = Vec::with_capacity(entries.len());
    for (mut entry, workspace, key, path) in entries {
        if matches!(
            entry.kind,
            MachineSessionKind::Closed | MachineSessionKind::Earlier
        ) && let Some(t) = path
            .as_deref()
            .map(file_title)
            .transpose()
            .map_err(internal)?
            .flatten()
        {
            entry.title = Some(t);
        }
        if let Some(ids) = key.as_deref().and_then(|k| held.get(k)) {
            entry.held_tickets = ids.clone();
        }
        lines.extend(entry_lines(&entry, &workspace));
        sessions.push(entry);
    }
    if more > 0 {
        lines.push(format!("{more} more: name a flight or raise the limit"));
    }
    Ok(MachineSessionsResponse {
        sessions,
        more,
        text: lines.join("\n"),
    })
}
