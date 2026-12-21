//! Read-only listing of earlier sessions of the tower's folder.

use crate::AirportError;
use crate::auth::airport_home;
use crate::flight_state::tower_label;
use crate::http::{ServerConfig, get_json};
use crate::ops::{TowerContext, workspace_of};
use airport_machine::Env;
use airport_machine::controller::is_local_space_id;
use airport_machine::copies::real;
use airport_machine::flight_state::{flight_of_session, flight_session_key, tower_session_prefix};
use airport_machine::sessions_format::{
    DEFAULT_SESSIONS, MAX_SESSIONS, SESSIONS_MARK, entry_lines, file_title, title_of,
};
use airport_machine::text::encode_segment;
use airport_machine::text::scrub;
use airport_machine::transcripts::{
    controller_files, omp_sessions_folder, session_files, times_of,
};
use airport_protocol::{
    FlightListResponse, MachineSessionEntry, MachineSessionKind, SessionListResponse,
    TicketListResponse, Tower, TowerListResponse,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
pub fn parse_sessions(args: &[String]) -> Result<(Option<String>, usize), AirportError> {
    let limit = match args.iter().position(|a| a == "--limit") {
        None => DEFAULT_SESSIONS,
        Some(at) => {
            let raw = args.get(at + 1).map(String::as_str).unwrap_or("");
            let n = (!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))
                .then(|| raw.parse::<usize>().ok())
                .flatten();
            match n {
                Some(n) if (1..=MAX_SESSIONS).contains(&n) => n,
                _ => {
                    return Err(AirportError::new(format!(
                        "sessions needs a limit of 1 to {MAX_SESSIONS}"
                    )));
                }
            }
        }
    };
    let flight = args
        .iter()
        .enumerate()
        .find(|(i, a)| !a.starts_with("--") && (*i == 0 || args[i - 1] != "--limit"))
        .map(|(_, a)| a.clone())
        .filter(|s| !s.is_empty());
    Ok((flight, limit))
}

pub fn run_sessions(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    flight: Option<&str>,
    limit: usize,
    env: &dyn Env,
    override_home: Option<&Path>,
) -> Result<String, AirportError> {
    let folder_of = |t: &Tower| real(Path::new(t.folder.as_deref().unwrap_or(&t.place_path)));
    let folder = folder_of(&ctx.tower);
    let list_client = cfg.caller_client(env, &ctx.space)?;
    let towers = get_json::<TowerListResponse>(&list_client, "/api/v1/towers")?.towers;
    let home = airport_home(env)?;
    let mut places = Vec::new();
    for t in towers.into_iter().filter(|t| folder_of(t) == folder) {
        let enc = encode_segment(&t.id);
        let flights =
            get_json::<FlightListResponse>(&list_client, &format!("/api/v1/towers/{enc}/flights"))?
                .flights;
        let prefix = encode_segment(&tower_session_prefix(&t.id));
        let rows = get_json::<SessionListResponse>(
            &cfg.caller_client(env, &t.id)?,
            &format!("/api/v1/towers/{enc}/sessions?prefix={prefix}"),
        )?
        .sessions;
        places.push((t, flights, rows));
    }

    let omp_ids: Vec<&str> = places
        .iter()
        .flat_map(|(_, _, rows)| rows.iter())
        .filter_map(|r| r.omp_session_id.as_deref().filter(|s| !s.is_empty()))
        .collect();
    let files = session_files(&omp_sessions_folder(env, override_home)?, &omp_ids);

    let mut entries: Vec<(MachineSessionEntry, String, Option<String>, Option<PathBuf>)> =
        Vec::new();
    for (listed, flights, rows) in places {
        if !is_local_space_id(&listed.id) {
            return Err(AirportError::new(format!(
                "not a local workspace id: {}",
                listed.id
            )));
        }
        let shown_space = workspace_of(&listed).unwrap_or(&listed.id);
        let label_title = title_of(tower_label(&listed).unwrap_or(&listed.place_path));
        for (id, file) in controller_files(&home.join("spaces").join(&listed.id).join("sessions"))?
        {
            let times = times_of(&file)?;
            entries.push((
                MachineSessionEntry {
                    name: "controller".into(),
                    kind: MachineSessionKind::Controller,
                    title: Some(label_title.clone()),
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
            let times = file.as_deref().map(times_of).transpose()?.flatten();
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
        return Ok(match flight {
            Some(f) if any => format!("no earlier session of {}", scrub(f)),
            _ => "no earlier sessions".into(),
        });
    }

    let more = entries.len().saturating_sub(limit);
    entries.truncate(limit);
    let mut held: HashMap<String, Vec<i64>> = HashMap::new();
    for item in
        get_json::<TicketListResponse>(&ctx.caller, "/api/v1/tickets?state=claimed")?.tickets
    {
        if let Some(holder) = item.ticket.holder {
            held.entry(holder).or_default().push(item.ticket.id);
        }
    }

    let head = format!(
        "Earlier sessions of the {} tower's folder, newest first {SESSIONS_MARK}:",
        scrub(tower_label(&ctx.tower).unwrap_or(&ctx.tower.place_path))
    );
    let mut out = vec![head];
    for (mut e, workspace, key, file) in entries {
        if matches!(
            e.kind,
            MachineSessionKind::Closed | MachineSessionKind::Earlier
        ) && let Some(t) = file.as_deref().map(file_title).transpose()?.flatten()
        {
            e.title = Some(t);
        }
        if let Some(ids) = key.as_deref().and_then(|s| held.get(s)) {
            e.held_tickets = ids.clone();
        }
        out.extend(entry_lines(&e, &workspace));
    }
    if more > 0 {
        out.push(format!("{more} more: name a flight or raise the limit"));
    }
    Ok(out.join("\n"))
}

#[cfg(test)]
#[path = "sessions_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sessions_order_tests.rs"]
mod order_tests;
