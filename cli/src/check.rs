//! `airport check [--dry-run]`: inspects the caller's own tower on the machine and settles
//! confirmed-gone flights and own-tower orphaned session claims with two-sighting safety.

use crate::auth::airport_home;
use crate::flight_state::{
    SESSION_ENDED, STARTING_MS, end_terminal, flight_session_key, tower_session_prefix,
};
use crate::herdr::{TerminalInfo, hc_json, live_terminals, space_of};
use crate::http::{HttpClient, ServerConfig, encode_segment};
use crate::places::{SERVER_OLDER_MESSAGE, is_server_older};
use crate::run::CommandRunner;
use crate::ticket_format::terminal_of_session;
use crate::tower::controller_command::SpacePaths;
use crate::tower::earlier_flights::GONE_CONFIRM_MS;
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    ReleaseAllTicketsRequest, ReleaseAllTicketsResponse, SessionPresence, TicketListResponse,
    TowerStatusFlight, TowerStatusResponse,
};
use serde::Deserialize;
use serde::de::IgnoredAny;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const CHECK_USAGE: &str = "usage: airport check [--dry-run]";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CheckArgs {
    pub dry_run: bool,
}

pub fn parse_check_args(args: &[String]) -> Result<CheckArgs, AirportError> {
    let mut dry_run = false;
    for arg in args {
        if arg == "--dry-run" {
            dry_run = true;
        } else {
            return Err(AirportError::new(CHECK_USAGE));
        }
    }
    Ok(CheckArgs { dry_run })
}

#[derive(Deserialize)]
struct TerminalGet {
    labels: Option<serde_json::Value>,
    argv: Option<serde_json::Value>,
}

fn format_ticket_ids(ids: &[i64]) -> String {
    ids.iter()
        .map(|id| format!("#{id}"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn status_label(status: &TowerStatusResponse) -> &str {
    status
        .label
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| Path::new(&status.place_path).file_name()?.to_str())
        .unwrap_or(&status.place_path)
}

fn flight_marker_path(space_dir: &Path, flight_id: &str) -> PathBuf {
    space_dir.join("gone").join(flight_id)
}

fn holder_marker_path(space_dir: &Path, holder: &str) -> PathBuf {
    let sanitized: String = holder
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    space_dir.join("gone-holders").join(sanitized)
}

fn read_marker(path: &Path, expected_key: &str, now: i64) -> Result<Option<i64>, AirportError> {
    let text = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(AirportError::new(e.to_string())),
    };
    let mut lines = text.lines();
    let Some(first) = lines.next().map(str::trim) else {
        return Ok(None);
    };
    let Some(second) = lines.next().map(str::trim) else {
        return Ok(None);
    };
    if second != expected_key || first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }
    let Some(since) = first.parse::<i64>().ok().filter(|&v| v <= now) else {
        return Ok(None);
    };
    Ok(Some(since))
}

fn write_marker(path: &Path, now: i64, key: &str) -> Result<(), AirportError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| AirportError::new(e.to_string()))?;
    }
    fs::write(path, format!("{now}\n{key}\n")).map_err(|e| AirportError::new(e.to_string()))
}

fn remove_marker(path: &Path) -> Result<(), AirportError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AirportError::new(e.to_string())),
    }
}

fn remaining_seconds(now: i64, since: i64) -> i64 {
    let rem_ms = GONE_CONFIRM_MS.saturating_sub(now.saturating_sub(since));
    ((rem_ms + 999) / 1000).max(1)
}

fn revoke_flight_token_with(
    caller: &HttpClient,
    home: &Path,
    space: &str,
    id: &str,
) -> Result<(), AirportError> {
    let dir = home.join("spaces").join(space);
    let link = dir.join(format!("flight-{id}.token"));
    let id_file = dir.join(format!("flight-{id}.token-id"));
    let token_id = fs::read_to_string(&id_file)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !token_id.is_empty() {
        let path = format!("/api/v1/tokens/{}", encode_segment(&token_id));
        match caller.request_json::<IgnoredAny>("DELETE", &path, true) {
            Ok(_) => {}
            Err(e) if e.status == 404 => {}
            Err(e) => return Err(AirportError::new(e.message)),
        }
    }
    let _ = fs::remove_file(&link);
    let _ = fs::remove_file(&id_file);
    Ok(())
}

fn release_all_with(
    caller: &HttpClient,
    session: &str,
    reason: &str,
) -> Result<Vec<i64>, AirportError> {
    let req = ReleaseAllTicketsRequest {
        holder: session.into(),
        reason: reason.into(),
    };
    let res: ReleaseAllTicketsResponse = caller
        .post_json("/api/v1/tickets/release-all", &req, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(res.tickets.into_iter().map(|t| t.id).collect())
}

fn remove_flight_record(
    caller: &HttpClient,
    space: &str,
    flight_id: &str,
    expected_terminal: &str,
) -> Result<(), AirportError> {
    let path = format!(
        "/api/v1/towers/{}/flights/{}?expected_terminal={}",
        encode_segment(space),
        encode_segment(flight_id),
        encode_segment(expected_terminal)
    );
    caller
        .request_json::<IgnoredAny>("DELETE", &path, true)
        .map(|_| ())
        .map_err(|e| {
            if e.status == 409 {
                AirportError::new(format!(
                    "flight {flight_id} was started or closed by another command"
                ))
            } else {
                AirportError::new(e.message)
            }
        })
}

fn verify_and_end_lingering_terminal(
    runner: &dyn CommandRunner,
    space: &str,
    home_str: &str,
    flight: &TowerStatusFlight,
) -> Result<(), String> {
    let reading = match hc_json::<TerminalGet>(runner, &["get", &flight.terminal, "--json"]) {
        Ok(v) => Some(v),
        Err(e) if e.kind.as_deref() == Some("not_found") => None,
        Err(e) => return Err(e.message),
    };
    let Some(info) = reading else {
        return Ok(());
    };
    let Some(label) = info
        .labels
        .as_ref()
        .and_then(|v| v.get("flight"))
        .and_then(serde_json::Value::as_str)
    else {
        return Err("terminal has no flight label".into());
    };
    let reused = label != flight.id
        || info
            .argv
            .as_ref()
            .and_then(serde_json::Value::as_array)
            .is_some_and(|argv| {
                !(argv.iter().any(|a| a.as_str() == Some(space))
                    && argv.iter().any(|a| a.as_str() == Some(home_str)))
            });
    if !reused && let Some(left) = end_terminal(runner, &flight.terminal) {
        return Err(format!(
            "terminal {} could not be ended ({left})",
            flight.terminal
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn check_flight(
    caller: &HttpClient,
    runner: &dyn CommandRunner,
    home: &Path,
    space: &str,
    space_dir: &Path,
    flight: &TowerStatusFlight,
    live: &HashMap<String, TerminalInfo>,
    now: i64,
    dry_run: bool,
) -> Result<String, AirportError> {
    let marker = flight_marker_path(space_dir, &flight.id);
    let term_info = live.get(&flight.terminal);
    let is_live = term_info.is_some_and(|i| i.state == "live");
    let status = term_info.and_then(|i| i.status.as_deref());

    if is_live {
        if status == Some("blocked") {
            if !dry_run {
                remove_marker(&marker)?;
            }
            return Ok(format!(
                "- {} ({}): blocked on a dialog",
                flight.id, flight.terminal
            ));
        }
        if status == Some("error") {
            if !dry_run {
                remove_marker(&marker)?;
            }
            return Ok(format!(
                "- {} ({}): terminal error",
                flight.id, flight.terminal
            ));
        }
        if status.is_some() {
            if !dry_run {
                remove_marker(&marker)?;
            }
            return Ok(format!("- {} ({}): ok", flight.id, flight.terminal));
        }
        if now.saturating_sub(flight.launched) < STARTING_MS {
            if !dry_run {
                remove_marker(&marker)?;
            }
            return Ok(format!("- {} ({}): starting", flight.id, flight.terminal));
        }
    }

    // Terminal is gone (absent, non-live, or live without agent status past STARTING_MS).
    if flight.presence == Some(SessionPresence::Live) {
        if !dry_run {
            remove_marker(&marker)?;
        }
        return Ok(format!("- {} ({}): {outcome}", flight.id, flight.terminal));
    }

    let since = read_marker(&marker, &flight.terminal, now)?;
    let Some(since) = since else {
        if dry_run {
            return Ok(format!(
                "- {} ({}): gone (first sighting; dry run)",
                flight.id, flight.terminal
            ));
        }
        write_marker(&marker, now, &flight.terminal)?;
        return Ok(format!(
            "- {} ({}): gone (first sighting; run again after 30s to settle)",
            flight.id, flight.terminal
        ));
    };

    if now.saturating_sub(since) < GONE_CONFIRM_MS {
        let rem = remaining_seconds(now, since);
        return Ok(format!(
            "- {} ({}): gone (waiting for confirmation; {rem}s remaining)",
            flight.id, flight.terminal
        ));
    }

    if dry_run {
        let mut held_ids: Vec<i64> = flight.holds.iter().map(|t| t.id).collect();
        held_ids.sort_unstable();
        held_ids.dedup();
        return Ok(if held_ids.is_empty() {
            format!(
                "- {} ({}): gone, would close (dry run)",
                flight.id, flight.terminal
            )
        } else {
            format!(
                "- {} ({}): gone, would close (would release {}; dry run)",
                flight.id,
                flight.terminal,
                format_ticket_ids(&held_ids)
            )
        });
    }

    if is_live {
        let home_str = home.to_string_lossy();
        if let Err(reason) = verify_and_end_lingering_terminal(runner, space, &home_str, flight) {
            return Ok(format!(
                "- {} ({}): gone, left ({reason})",
                flight.id, flight.terminal
            ));
        }
    }

    revoke_flight_token_with(caller, home, space, &flight.id)?;
    let session = flight_session_key(space, &flight.id, &flight.terminal);
    let mut released = release_all_with(caller, &session, SESSION_ENDED)?;
    released.sort_unstable();
    released.dedup();

    if let Err(err) = remove_flight_record(caller, space, &flight.id, &flight.terminal) {
        return Ok(format!(
            "- {} ({}): gone, left ({})",
            flight.id, flight.terminal, err.message
        ));
    }
    remove_marker(&marker)?;

    Ok(if released.is_empty() {
        format!(
            "- {} ({}): gone, closed (working copy stays at {})",
            flight.id, flight.terminal, flight.copy.path
        )
    } else {
        format!(
            "- {} ({}): gone, closed (released {}; working copy stays at {})",
            flight.id,
            flight.terminal,
            format_ticket_ids(&released),
            flight.copy.path
        )
    })
}

/// Runs `airport check [--dry-run]` for the caller's own tower.
pub fn run_check(
    args: &[String],
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
) -> Result<String, AirportError> {
    let parsed = parse_check_args(args)?;
    let space = space_of(runner, env)?;
    let cfg = ServerConfig::require_from_env(env)?;
    let caller = cfg.caller_client(env, &space)?;
    let status_path = format!("/api/v1/towers/{}/status", encode_segment(&space));
    let status: TowerStatusResponse = match caller.request_json("GET", &status_path, true) {
        Ok(s) => s,
        Err(err) if is_server_older(&err) => return Err(AirportError::new(SERVER_OLDER_MESSAGE)),
        Err(err) if err.status == 404 => {
            return Err(AirportError::new("this workspace has no tower yet"));
        }
        Err(err) => return Err(AirportError::new(err.message)),
    };

    let tickets_path = format!(
        "/api/v1/tickets?place={}&state=claimed&state=blocked",
        encode_segment(&status.place_key)
    );
    let claimed_tickets = caller
        .request_json::<TicketListResponse>("GET", &tickets_path, true)
        .map_err(|e| AirportError::new(e.message))?
        .tickets;

    let live = live_terminals(runner)?;
    let home = airport_home(env)?;
    let paths = SpacePaths::new(&home, &space)?;
    let now = clock.epoch_ms();
    let label = status_label(&status);
    let dry_suffix = if parsed.dry_run { " (dry run)" } else { "" };

    let header = match status.flights.len() {
        0 => format!("Tower {label}: no flights to check{dry_suffix}"),
        1 => format!("Tower {label}: 1 flight checked{dry_suffix}"),
        n => format!("Tower {label}: {n} flights checked{dry_suffix}"),
    };
    let mut lines = vec![header];

    for flight in &status.flights {
        let line = check_flight(
            &caller,
            runner,
            &home,
            &space,
            &paths.dir,
            flight,
            &live,
            now,
            parsed.dry_run,
        )?;
        lines.push(line);
    }

    let own_prefix = tower_session_prefix(&space);
    let active_sessions: HashSet<String> = status
        .flights
        .iter()
        .map(|f| flight_session_key(&space, &f.id, &f.terminal))
        .collect();
    let mut orphaned: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    for item in claimed_tickets {
        if let Some(holder) = item.ticket.holder
            && holder.starts_with(&own_prefix)
            && !active_sessions.contains(&holder)
            && terminal_of_session(&holder).is_some()
        {
            orphaned.entry(holder).or_default().push(item.ticket.id);
        }
    }

    for (holder, mut ticket_ids) in orphaned {
        ticket_ids.sort_unstable();
        ticket_ids.dedup();
        let Some(term) = terminal_of_session(&holder) else {
            continue;
        };
        let marker = holder_marker_path(&paths.dir, &holder);
        if live.get(term).is_some_and(|i| i.state == "live") {
            if !parsed.dry_run {
                remove_marker(&marker)?;
            }
            continue;
        }
        let short_holder = holder.strip_prefix(&own_prefix).unwrap_or(&holder);
        let ids_str = format_ticket_ids(&ticket_ids);
        let since = read_marker(&marker, &holder, now)?;
        let Some(since) = since else {
            if parsed.dry_run {
                lines.push(format!(
                    "- holder {short_holder} (holds {ids_str}): gone (first sighting; dry run)"
                ));
            } else {
                write_marker(&marker, now, &holder)?;
                lines.push(format!(
                    "- holder {short_holder} (holds {ids_str}): gone (first sighting; run again after 30s to settle)"
                ));
            }
            continue;
        };
        if now.saturating_sub(since) < GONE_CONFIRM_MS {
            let rem = remaining_seconds(now, since);
            lines.push(format!(
                "- holder {short_holder} (holds {ids_str}): gone (waiting for confirmation; {rem}s remaining)"
            ));
            continue;
        }
        if parsed.dry_run {
            lines.push(format!(
                "- holder {short_holder}: would release {ids_str} (dry run)"
            ));
            continue;
        }
        let mut released = release_all_with(&caller, &holder, SESSION_ENDED)?;
        released.sort_unstable();
        released.dedup();
        remove_marker(&marker)?;
        let rel_str = if released.is_empty() {
            ids_str
        } else {
            format_ticket_ids(&released)
        };
        lines.push(format!("- holder {short_holder}: released {rel_str}"));
    }

    Ok(lines.join("\n"))
}

#[cfg(test)]
#[path = "check_tests.rs"]
mod tests;
