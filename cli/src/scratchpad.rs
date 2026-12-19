use crate::herdr::space_of;
use crate::http::{ServerConfig, encode_segment};
use crate::run::CommandRunner;
use crate::ticket_format::{ServerTower, option_of, stamp, tower_label};
use crate::ticket_views::{lines_of, push_wrapped};
use crate::{AirportError, Env};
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
    let space = match explicit_space {
        Some(s) => s,
        None => space_of(runner, env)?,
    };
    let cfg = ServerConfig::require_from_env(env)?;
    let ctrl = cfg.controller_client(env, &space)?;
    let label = cfg
        .caller_client(env, &space)
        .ok()
        .and_then(|c| {
            c.request_json::<ServerTower>(
                "GET",
                &format!("/api/v1/towers/{}", encode_segment(&space)),
                true,
            )
            .ok()
        })
        .map(|t| tower_label(&t));
    let query = format!(
        "/api/v1/towers/{}/scratchpad?all=true",
        encode_segment(&space)
    );
    let listed: ScratchpadListResponse = ctrl
        .request_json("GET", &query, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(vec![scratchpad_text(
        &space,
        label.as_deref(),
        &listed.entries,
        struck,
        columns,
    )])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_empty_scratchpad_with_and_without_tower_label() {
        assert_eq!(
            scratchpad_text("sp1", Some("alpha"), &[], false, None),
            "Scratchpad of alpha (workspace sp1): 0 entries stand, 0 of them standing rules; 0 struck.\nNo entries."
        );
        assert_eq!(
            scratchpad_text("sp-missing", None, &[], false, None),
            "Scratchpad of workspace sp-missing: 0 entries stand, 0 of them standing rules; 0 struck.\nNo entries."
        );
    }

    #[test]
    fn renders_multiline_struck_entry_with_empty_middle_line_and_evidence() {
        let entries = vec![ScratchpadEntry {
            id: 7,
            tower_id: "sp1".into(),
            at: 0,
            text: "first\n\nthird".into(),
            standing_rule: true,
            evidence: Some("Agreed in review.".into()),
            struck_at: Some(0),
            reason: Some("superseded".into()),
        }];
        let rendered = scratchpad_text("sp1", Some("alpha"), &entries, true, None);
        let norm = |s: &str| {
            regex::Regex::new(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}")
                .unwrap()
                .replace_all(s, "<t>")
                .into_owned()
        };
        assert_eq!(
            norm(&rendered),
            [
                "Scratchpad of alpha (workspace sp1): 0 entries stand, 0 of them standing rules; 1 struck.",
                "",
                "S7 <t>, standing rule, struck <t>",
                "  ~~first~~",
                "",
                "  ~~third~~ [superseded]",
                "  Evidence:",
                "    Agreed in review.",
            ]
            .join("\n")
        );
    }
}
