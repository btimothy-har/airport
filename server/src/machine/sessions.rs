//! Read-only listing of earlier sessions of a tower's folder (`GET /api/v1/machine/towers/{tower_id}/sessions`).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use airport_machine::flight_state::{flight_of_session, flight_session_key, tower_session_prefix};
use airport_machine::host::ProcessEnv;
use airport_machine::sessions_format::{
    DEFAULT_SESSIONS, MAX_SESSIONS, SESSIONS_MARK, entry_lines, file_title, title_of,
};
use airport_machine::text::prompt_line;
use airport_machine::transcripts::{
    controller_files, omp_sessions_folder, session_files, times_of,
};
use airport_protocol::{MachineSessionEntry, MachineSessionKind, MachineSessionsResponse};
use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::agents::flights::store::list_flights;
use crate::agents::sessions::store::list_sessions as list_session_rows;
use crate::contract::api_error;
use crate::machine::live::tower_label;
use crate::routes::{AppState, map_err};
use crate::store::{Store, StoreError, internal};

#[derive(Debug, Deserialize)]
pub struct MachineSessionsQuery {
    pub flight_id: Option<String>,
    /// Legacy callsign query parameter — rejected with HTTP 400 when supplied.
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
    if query.flight.as_deref().is_some_and(|s| !s.is_empty()) {
        return map_err(StoreError::BadRequest(
            "query parameter 'flight' is not accepted; pass 'flight_id' (fl_<16 hex>) or 'controller'".into(),
        ));
    }
    let flight_filter = match query.flight_id.as_deref().filter(|s| !s.is_empty()) {
        None => None,
        Some("controller") => Some("controller".to_string()),
        Some(raw) => match crate::identifiers::parse_flight_id("flight_id", raw) {
            Ok(fid) => Some(fid.into_inner()),
            Err(e) => return map_err(e),
        },
    };
    let store = state.store.clone();
    let home = state.machine.airport_home.clone();
    match tokio::task::spawn_blocking(move || {
        build_sessions(&store, &home, &tower_id, flight_filter.as_deref(), limit)
    })
    .await
    {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err(err)) => map_err(err),
        Err(err) => map_err(internal(err)),
    }
}

fn bad_limit() -> Response {
    api_error(
        StatusCode::BAD_REQUEST,
        "bad_request",
        format!("sessions needs a limit of 1 to {MAX_SESSIONS}"),
    )
}

fn claimed_tickets_by_flight(
    store: &Store,
) -> Result<HashMap<airport_protocol::FlightId, Vec<i64>>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, holding_flight_id FROM tickets
                 WHERE state = 'claimed' AND holding_flight_id IS NOT NULL
                 ORDER BY id ASC",
            )
            .map_err(internal)?;
        let mut held: HashMap<airport_protocol::FlightId, Vec<i64>> = HashMap::new();
        for row in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    airport_protocol::FlightId::new(r.get::<_, String>(1)?),
                ))
            })
            .map_err(internal)?
        {
            let (id, fid) = row.map_err(internal)?;
            held.entry(fid).or_default().push(id);
        }
        Ok(held)
    })
}

fn agent_flight_ids(
    store: &Store,
) -> Result<HashMap<airport_protocol::AgentId, airport_protocol::FlightId>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT id, flight_id FROM agents WHERE flight_id IS NOT NULL")
            .map_err(internal)?;
        let mut map = HashMap::new();
        for row in stmt
            .query_map([], |r| {
                Ok((
                    airport_protocol::AgentId::new(r.get::<_, String>(0)?),
                    airport_protocol::FlightId::new(r.get::<_, String>(1)?),
                ))
            })
            .map_err(internal)?
        {
            let (aid, fid) = row.map_err(internal)?;
            map.insert(aid, fid);
        }
        Ok(map)
    })
}

fn build_sessions(
    store: &Store,
    home: &Path,
    tower_id: &str,
    flight: Option<&str>,
    limit: usize,
) -> Result<MachineSessionsResponse, StoreError> {
    let tower = store
        .get_tower(tower_id)?
        .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    let mut places = Vec::new();
    for t in store
        .list_all_towers()?
        .into_iter()
        .filter(|t| t.place_key == tower.place_key)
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

    let agent_flights = agent_flight_ids(store)?;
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
                        flight_id: None,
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
                    0_i64,
                ));
            }
        }
        for row in rows {
            if !row.key.contains('@') {
                continue;
            }
            let name = flight_of_session(&row.key).to_string();
            let stored = flights.iter().find(|f| f.pilot_agent_id == row.agent_id);
            let current = stored
                .filter(|f| flight_session_key(&listed.id, &f.callsign, &f.terminal) == row.key);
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
                    flight_id: agent_flights.get(&row.agent_id).cloned(),
                    kind,
                    title: current.map(|f| title_of(&f.title)),
                    tower_id: listed.id.clone(),
                    terminal: row.terminal,
                    worktree: row.worktree.filter(|s| !s.is_empty()),
                    started_at: times.map(|t| t.0),
                    updated_at: times.map(|t| t.1),
                    omp_session_id: omp,
                    session_file: file.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    held_tickets: Vec::new(),
                },
                shown_space.to_string(),
                Some(row.agent_id),
                file,
                row.started_at,
            ));
        }
    }

    let kind_rank = |k: MachineSessionKind| match k {
        MachineSessionKind::Listed => 0_u8,
        MachineSessionKind::Earlier => 1,
        MachineSessionKind::Closed => 2,
        MachineSessionKind::Controller => 3,
    };
    entries.sort_by_key(|(e, _, _, _, run_started_at)| {
        (
            std::cmp::Reverse(e.started_at),
            kind_rank(e.kind),
            std::cmp::Reverse(*run_started_at),
        )
    });
    let mut seen_omp: HashSet<String> = HashSet::new();
    let mut seen_file: HashSet<String> = HashSet::new();
    entries.retain(|(e, _, _, _, _)| {
        let dup_omp = e
            .omp_session_id
            .as_deref()
            .is_some_and(|id| seen_omp.contains(id));
        let dup_file = e
            .session_file
            .as_deref()
            .is_some_and(|p| seen_file.contains(p));
        if dup_omp || dup_file {
            return false;
        }
        if let Some(id) = &e.omp_session_id {
            seen_omp.insert(id.clone());
        }
        if let Some(p) = &e.session_file {
            seen_file.insert(p.clone());
        }
        true
    });
    let any = !entries.is_empty();
    if let Some(f) = flight {
        entries.retain(|(e, _, _, _, _)| {
            if f == "controller" {
                e.kind == MachineSessionKind::Controller
            } else {
                e.flight_id.as_ref().map(|fid| fid.as_str()) == Some(f)
            }
        });
    }
    if entries.is_empty() {
        let text = match flight {
            Some(f) if any => format!("no earlier session of {}", prompt_line(f)),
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
    let held = claimed_tickets_by_flight(store)?;
    let mut lines = vec![format!(
        "Earlier sessions of the {} tower's folder, newest first {SESSIONS_MARK}:",
        prompt_line(tower_label(&tower))
    )];
    let mut sessions = Vec::with_capacity(entries.len());
    for (mut entry, workspace, agent_id, path, _) in entries {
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
        if entry.kind != MachineSessionKind::Earlier
            && let Some(ids) = agent_id
                .as_ref()
                .and_then(|aid| agent_flights.get(aid))
                .and_then(|fid| held.get(fid))
        {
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
