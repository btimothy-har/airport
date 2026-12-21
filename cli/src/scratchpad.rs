use crate::AirportError;
use crate::flight_state::tower_label;
use crate::http::ServerConfig;
use crate::ops::{find_tower_by_ref, resolve_tower_target, workspace_of};
use crate::ticket_format::option_of;
use crate::ticket_views::{lines_of, push_wrapped};
use airport_machine::Env;
use airport_machine::run::CommandRunner;
use airport_machine::sessions_format::stamp;
use airport_machine::text::encode_segment;
use airport_protocol::{ScratchpadEntry, ScratchpadListResponse};

pub fn scratchpad_text(
    space: &str,
    label: Option<&str>,
    entries: &[ScratchpadEntry],
    struck: bool,
    width: Option<usize>,
) -> String {
    let standing: Vec<&ScratchpadEntry> =
        entries.iter().filter(|e| e.struck_at.is_none()).collect();
    let rules = standing.iter().filter(|e| e.standing_rule).count();
    let struck_count = entries.len() - standing.len();
    let where_part = match label {
        Some(l) => format!("{l} (workspace {space})"),
        None => format!("workspace {space}"),
    };
    let summary = format!(
        "Scratchpad of {where_part}: {} {}, {rules} of them {}; {struck_count} struck.",
        standing.len(),
        if standing.len() == 1 {
            "entry stands"
        } else {
            "entries stand"
        },
        if rules == 1 {
            "a standing rule"
        } else {
            "standing rules"
        }
    );
    let mut out = Vec::new();
    push_wrapped(&mut out, &summary, 0, width);
    let mut shown = standing;
    if struck {
        shown.extend(entries.iter().filter(|e| e.struck_at.is_some()));
    }
    if shown.is_empty() {
        push_wrapped(&mut out, "No entries.", 0, width);
    }
    for entry in shown {
        push_wrapped(&mut out, "", 0, width);
        let mut head = format!("S{} {}", entry.id, stamp(entry.at));
        if entry.standing_rule {
            head.push_str(", standing rule");
        }
        if let Some(st) = entry.struck_at {
            head.push_str(&format!(", struck {}", stamp(st)));
        }
        push_wrapped(&mut out, &head, 0, width);
        if entry.struck_at.is_none() {
            for line in lines_of(&entry.text) {
                push_wrapped(&mut out, line, 2, width);
            }
        } else {
            let reason = entry.reason.as_deref().unwrap_or("");
            let mut body: Vec<String> = lines_of(&entry.text)
                .into_iter()
                .map(|l| {
                    if l.is_empty() {
                        String::new()
                    } else {
                        format!("~~{l}~~")
                    }
                })
                .collect();
            if let Some(last) = body.last_mut() {
                last.push_str(&format!(" [{reason}]"));
            }
            for line in &body {
                push_wrapped(&mut out, line, 2, width);
            }
        }
        if let Some(ev) = entry.evidence.as_deref() {
            push_wrapped(&mut out, "Evidence:", 2, width);
            for line in lines_of(ev) {
                push_wrapped(&mut out, line, 4, width);
            }
        }
    }
    out.join("\n")
}

pub fn run_scratchpad(
    args: &[String],
    env: &dyn Env,
    runner: &dyn CommandRunner,
    columns: Option<usize>,
) -> Result<Vec<String>, AirportError> {
    let explicit_space = option_of(args, "--space", 0)?;
    let struck = args.iter().any(|a| a == "--struck");
    let target = match explicit_space {
        Some(_) => None,
        None => Some(resolve_tower_target(runner, env)?),
    };
    let cfg = ServerConfig::require_from_env(env)?;
    let caller = cfg.caller_client(env, "")?;
    let tower = match (&explicit_space, &target) {
        (Some(id), _) => find_tower_by_ref(&caller, id)?,
        (None, Some(t)) => Some(t.tower(&caller)?),
        _ => unreachable!(),
    };
    let tower_id = tower
        .as_ref()
        .map(|t| t.id.as_str())
        .unwrap_or_else(|| explicit_space.as_deref().unwrap_or(""));
    let ctrl = cfg.controller_client(env, tower_id)?;
    let label = tower
        .as_ref()
        .map(|t| tower_label(t).unwrap_or(&t.place_path).to_string());
    let query = format!(
        "/api/v1/towers/{}/scratchpad?all=true",
        encode_segment(tower_id)
    );
    let listed: ScratchpadListResponse = ctrl
        .request_json("GET", &query, true)
        .map_err(|e| AirportError::new(e.message))?;
    let shown = tower.as_ref().and_then(workspace_of).unwrap_or(tower_id);
    Ok(vec![scratchpad_text(
        shown,
        label.as_deref(),
        &listed.entries,
        struck,
        columns,
    )])
}
