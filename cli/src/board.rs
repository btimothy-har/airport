//! `airport board <space id> [--scope ...] [--assignee ...] [--label ...] [--find ...]`,
//! matching `boardJson` and `formatBoard` in `program/board/board.ts` byte-for-byte in server mode,
//! except that transport faults (status 0) print the shared HTTP client's message.

use crate::flight_state::tower_label;
use crate::http::{ClientError, HttpClient, ServerConfig, Transport, encode_segment};
use crate::text::{scrub, trim_js};
use crate::ticket_format::{
    Badge, Chip, LatestItem, SHOWN, ago, chips_of, holder_text, https_url, latest_of, log_line,
    option_of, pull_text, state_badge, waits_for_text, who,
};
use crate::{AirportError, Clock, Env, SystemClock};
use airport_protocol::{
    FlightListResponse, FlightRecord, ListedTicket, TicketListResponse, TicketPlace,
    TicketPlaceListResponse, TicketState, Tower,
};
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::{BTreeSet, HashMap, HashSet};

pub const NO_TICKETS_ANYWHERE: &str = "no repository has tickets yet";

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BoardQuery {
    pub scope: Option<String>,
    pub assignee: Option<String>,
    pub label: Option<String>,
    pub find: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ScopeKind {
    Tower,
    Repo(TicketPlace),
    All,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeRow {
    pub id: String,
    pub text: String,
    kind: ScopeKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedScope {
    pub scopes: Vec<ScopeRow>,
    pub chosen: ScopeRow,
    pub repos: Vec<TicketPlace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Choice {
    pub id: String,
    pub text: String,
}
impl Choice {
    fn new(id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            text: text.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Filter {
    pub id: &'static str,
    pub name: &'static str,
    pub chosen: String,
    pub text: String,
    pub default: &'static str,
    pub set: bool,
    pub choices: Vec<Choice>,
}
impl Filter {
    fn new(
        id: &'static str,
        name: &'static str,
        chosen: String,
        text: String,
        default: &'static str,
        choices: Vec<Choice>,
    ) -> Self {
        let set = chosen != default;
        Self {
            id,
            name,
            chosen,
            text,
            default,
            set,
            choices,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: i64,
    pub title: String,
    pub badge: Badge,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_text: Option<String>,
    pub depth: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub under_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<Chip>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_text: Option<String>,
    pub ago: String,
    pub latest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub id: &'static str,
    pub name: &'static str,
    pub about: &'static str,
    pub empty: &'static str,
    pub in_columns: bool,
    pub count: usize,
    pub rows: Vec<Row>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub label: String,
    pub watch: &'static str,
    pub watch_file: &'static str,
    pub filters: Vec<Filter>,
    pub queues: Vec<Queue>,
    pub multi_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub empty: Option<&'static str>,
}

fn label_among(repo: &TicketPlace, repos: &[TicketPlace]) -> TicketPlace {
    let dup = repos
        .iter()
        .any(|other| other.key != repo.key && other.label == repo.label);
    TicketPlace {
        key: repo.key.clone(),
        label: if dup {
            format!("{} ({})", repo.label, repo.key)
        } else {
            repo.label.clone()
        },
    }
}

pub fn resolve_scope(
    tower_repos: &[TicketPlace],
    ticket_repos: &[TicketPlace],
    query: &BoardQuery,
) -> Result<ResolvedScope, AirportError> {
    let labels = tower_repos
        .iter()
        .map(|r| r.label.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let mut scopes = Vec::with_capacity(ticket_repos.len() + 2);
    scopes.push(ScopeRow {
        id: "tower".into(),
        text: format!("this tower ({labels})"),
        kind: ScopeKind::Tower,
    });
    for repo in ticket_repos {
        scopes.push(ScopeRow {
            id: repo.key.clone(),
            text: label_among(repo, ticket_repos).label,
            kind: ScopeKind::Repo(repo.clone()),
        });
    }
    scopes.push(ScopeRow {
        id: "all".into(),
        text: "every repository".into(),
        kind: ScopeKind::All,
    });
    let scope = query.scope.as_deref().unwrap_or("tower");
    let chosen = scopes
        .iter()
        .find(|row| row.id == scope)
        .cloned()
        .ok_or_else(|| AirportError::new(format!("no repository {scope} has tickets")))?;
    let repos = match &chosen.kind {
        ScopeKind::Repo(r) => vec![label_among(r, ticket_repos)],
        ScopeKind::Tower => tower_repos
            .iter()
            .map(|r| label_among(r, tower_repos))
            .collect(),
        ScopeKind::All => ticket_repos
            .iter()
            .map(|r| label_among(r, ticket_repos))
            .collect(),
    };
    Ok(ResolvedScope {
        scopes,
        chosen,
        repos,
    })
}

fn queue_index(state: TicketState) -> usize {
    match state {
        TicketState::New => 0,
        TicketState::Ready => 1,
        TicketState::Claimed | TicketState::Blocked => 2,
        TicketState::Done => 3,
        TicketState::Closed => 4,
    }
}

fn nested(list: &[(ListedTicket, LatestItem)]) -> Vec<(&(ListedTicket, LatestItem), u8)> {
    let ids: HashSet<i64> = list.iter().map(|(t, _)| t.ticket.id).collect();
    let mut out = Vec::with_capacity(list.len());
    for top in list
        .iter()
        .filter(|(t, _)| t.ticket.parent.is_none_or(|p| !ids.contains(&p)))
    {
        out.push((top, 0));
        for child in list
            .iter()
            .filter(|(t, _)| t.ticket.parent == Some(top.0.ticket.id))
        {
            out.push((child, 1));
        }
    }
    out
}

pub fn format_board(
    tower: &Tower,
    flights: &[FlightRecord],
    resolved: &ResolvedScope,
    listed: Vec<ListedTicket>,
    now_ms: i64,
    query: &BoardQuery,
) -> Board {
    let space = tower.id.as_str();
    let repo_labels: HashMap<&str, &str> = resolved
        .repos
        .iter()
        .map(|r| (r.key.as_str(), r.label.as_str()))
        .collect();
    let titles: HashMap<i64, String> = listed
        .iter()
        .map(|t| (t.ticket.id, t.ticket.title.clone()))
        .collect();
    let assignee_of = |t: &ListedTicket| {
        t.ticket
            .holder
            .as_deref()
            .map(|h| scrub(who(h, Some(space))))
    };

    let mut names = BTreeSet::new();
    let mut labels_in_scope = BTreeSet::new();
    let mut place_counts: HashMap<&str, usize> = HashMap::new();
    let mut position_texts: HashMap<i64, String> = HashMap::new();
    for item in &listed {
        if let Some(name) = assignee_of(item) {
            names.insert(name);
        }
        for lbl in &item.labels {
            labels_in_scope.insert(lbl.name.0.clone());
        }
        if item.ticket.state == TicketState::Ready {
            let count = place_counts
                .entry(item.ticket.place_key.as_str())
                .or_insert(0);
            *count += 1;
            position_texts.insert(item.ticket.id, format!("#{count} in queue"));
        }
    }

    let assignee = query.assignee.as_deref().filter(|s| !s.is_empty());
    let label = query
        .label
        .as_deref()
        .map(|s| trim_js(s).to_lowercase())
        .filter(|s| !s.is_empty());
    let needle = query
        .find
        .as_deref()
        .map(trim_js)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let mut buckets: [Vec<(ListedTicket, LatestItem)>; 5] = Default::default();
    for item in listed {
        let ok_assignee = match assignee {
            None => true,
            Some("-") => item.ticket.holder.is_none(),
            Some(want) => assignee_of(&item).as_deref() == Some(want),
        };
        let ok_label = match &label {
            None => true,
            Some(want) => item.labels.iter().any(|l| l.name.0 == *want),
        };
        let ok_find = match &needle {
            None => true,
            Some(want) => format!("#{} {}", item.ticket.id, item.ticket.title)
                .to_lowercase()
                .contains(want),
        };
        if ok_assignee && ok_label && ok_find {
            let latest = latest_of(&item);
            buckets[queue_index(item.ticket.state)].push((item, latest));
        }
    }

    // Stable sorts: tickets that tie keep the server's order, matching Array.prototype.sort in TS.
    buckets[2].sort_by(|(a, _), (b, _)| {
        let first = who(a.ticket.holder.as_deref().unwrap_or(""), Some(space));
        let second = who(b.ticket.holder.as_deref().unwrap_or(""), Some(space));
        first.cmp(second)
    });
    buckets[3].sort_by_key(|(_, latest)| Reverse(latest.at()));
    buckets[4].sort_by_key(|(_, latest)| Reverse(latest.at()));

    let queue_defs = [
        (
            "new",
            "New",
            state_badge(TicketState::New, None).about,
            "No new tickets.",
            false,
        ),
        (
            "ready",
            "Ready",
            state_badge(TicketState::Ready, None).about,
            "No ready tickets.",
            true,
        ),
        (
            "progress",
            "In progress",
            state_badge(TicketState::Claimed, None).about,
            "Nothing in progress.",
            true,
        ),
        (
            "done",
            "Done",
            state_badge(TicketState::Done, None).about,
            "No done tickets.",
            true,
        ),
        (
            "closed",
            "Closed",
            "Merged, dropped, or completed with nothing to merge",
            "Nothing closed.",
            false,
        ),
    ];
    let queues = queue_defs
        .into_iter()
        .enumerate()
        .map(|(idx, (id, name, about, empty, in_columns))| {
            let rows = nested(&buckets[idx])
                .into_iter()
                .map(|((item, latest), depth)| {
                    let t = &item.ticket;
                    let link = https_url(t.pull.as_deref());
                    let pull_text_val = link.as_deref().map(pull_text);
                    let labels = (!item.labels.is_empty()).then(|| {
                        let mut chips = chips_of(&item.labels[..item.labels.len().min(SHOWN)]);
                        if item.labels.len() > SHOWN {
                            chips.push(Chip {
                                text: format!("+{} more", item.labels.len() - SHOWN),
                                tone: "dim",
                            });
                        }
                        chips
                    });
                    Row {
                        id: t.id,
                        title: scrub(&t.title),
                        badge: state_badge(t.state, t.closed_as),
                        repo: scrub(
                            repo_labels
                                .get(t.place_key.as_str())
                                .copied()
                                .unwrap_or(&t.place_label),
                        ),
                        assignee: t
                            .holder
                            .as_deref()
                            .map(|h| scrub(&holder_text(h, Some(space), flights))),
                        branch: t.branch.as_deref().map(scrub),
                        pull: link,
                        pull_text: pull_text_val,
                        parent: t.parent,
                        parent_text: (depth == 0)
                            .then(|| {
                                t.parent.map(|p| {
                                    format!(
                                        "under #{p} {}",
                                        scrub(titles.get(&p).map(String::as_str).unwrap_or(""))
                                    )
                                })
                            })
                            .flatten(),
                        depth,
                        under_text: item
                            .under
                            .as_ref()
                            .map(|u| format!("{}/{} under it closed", u.closed, u.all)),
                        after_text: (!item.open_waits_for.is_empty())
                            .then(|| waits_for_text(&item.open_waits_for)),
                        labels,
                        position_text: position_texts.get(&t.id).cloned(),
                        ago: ago(latest.at(), now_ms),
                        latest: match latest {
                            LatestItem::Note { author, .. } => {
                                format!("note by {}", scrub(who(author, Some(space))))
                            }
                            LatestItem::Log(l) => {
                                scrub(&log_line(l.kind, &l.author, &l.text, Some(space)))
                            }
                        },
                    }
                })
                .collect();
            Queue {
                id,
                name,
                about,
                empty,
                in_columns,
                count: buckets[idx].len(),
                rows,
            }
        })
        .collect();

    let scope_choices: Vec<Choice> = resolved
        .scopes
        .iter()
        .map(|s| Choice::new(&s.id, scrub(&s.text)))
        .collect();
    let mut assignee_choices = vec![Choice::new("", "anyone"), Choice::new("-", "nobody")];
    assignee_choices.extend(names.into_iter().map(|n| Choice::new(n.clone(), n)));
    let assignee_chosen = assignee.unwrap_or("").to_string();
    let assignee_text = assignee_choices
        .iter()
        .find(|c| c.id == assignee_chosen)
        .map_or_else(|| assignee_chosen.clone(), |c| c.text.clone());

    let mut label_choices = vec![Choice::new("", "any")];
    label_choices.extend(labels_in_scope.into_iter().map(|n| {
        let t = scrub(&n);
        Choice::new(n, t)
    }));
    let label_chosen = label.unwrap_or_default();
    let label_text = label_choices
        .iter()
        .find(|c| c.id == label_chosen)
        .map_or_else(|| scrub(&label_chosen), |c| c.text.clone());

    Board {
        label: scrub(tower_label(tower).unwrap_or(&tower.place_path)),
        watch: "",
        watch_file: "",
        filters: vec![
            Filter::new(
                "scope",
                "Place",
                resolved.chosen.id.clone(),
                scrub(&resolved.chosen.text),
                "tower",
                scope_choices,
            ),
            Filter::new(
                "assignee",
                "Held by",
                assignee_chosen,
                assignee_text,
                "",
                assignee_choices,
            ),
            Filter::new(
                "label",
                "Label",
                label_chosen,
                label_text,
                "",
                label_choices,
            ),
        ],
        queues,
        multi_repo: resolved.repos.len() > 1,
        empty: resolved.repos.is_empty().then_some(NO_TICKETS_ANYWHERE),
    }
}

pub fn run_board_with<T: Transport>(
    http: &HttpClient<T>,
    space: &str,
    query: &BoardQuery,
) -> Result<String, AirportError> {
    let map_err = |e: ClientError| AirportError::new(e.message);
    let map_tower_err = |e: ClientError| {
        if e.status == 404 {
            AirportError::new("this workspace has no tower yet")
        } else {
            AirportError::new(e.message)
        }
    };
    let enc = encode_segment(space);
    let tower: Tower = http
        .request_json("GET", &format!("/api/v1/towers/{enc}"), true)
        .map_err(map_tower_err)?;
    let flights: FlightListResponse = http
        .request_json("GET", &format!("/api/v1/towers/{enc}/flights"), true)
        .map_err(map_tower_err)?;
    let tower_repos = vec![TicketPlace {
        key: tower.place_key.clone(),
        label: tower_label(&tower).unwrap_or(&tower.place_path).to_string(),
    }];
    let places: TicketPlaceListResponse = http
        .request_json("GET", "/api/v1/tickets/places", true)
        .map_err(map_err)?;
    let resolved = resolve_scope(&tower_repos, &places.places, query)?;
    let listed = if resolved.repos.is_empty() {
        Vec::new()
    } else {
        let qs = resolved
            .repos
            .iter()
            .map(|r| format!("place={}", encode_segment(&r.key)))
            .collect::<Vec<_>>()
            .join("&");
        http.request_json::<TicketListResponse>("GET", &format!("/api/v1/tickets?{qs}"), true)
            .map_err(map_err)?
            .tickets
    };
    serde_json::to_string(&format_board(
        &tower,
        &flights.flights,
        &resolved,
        listed,
        SystemClock.epoch_ms(),
        query,
    ))
    .map_err(|e| AirportError::new(e.to_string()))
}

pub fn run_board(args: &[String], env: &dyn Env) -> Result<Vec<String>, AirportError> {
    let space = args
        .first()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AirportError::new("board needs <space id>"))?;
    let query = BoardQuery {
        scope: option_of(args, "--scope", 1)?,
        assignee: option_of(args, "--assignee", 1)?,
        label: option_of(args, "--label", 1)?,
        find: option_of(args, "--find", 1)?,
    };
    let http = ServerConfig::require_from_env(env)?.caller_client(env, space)?;
    run_board_with(&http, space, &query).map(|s| vec![s])
}

#[cfg(test)]
#[path = "board_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "board_contract_tests.rs"]
mod contract_tests;
