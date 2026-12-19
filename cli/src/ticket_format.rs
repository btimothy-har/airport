//! Shared ticket option parsing, text/time/URL formatting, badges, and update mapping
//! matching `core/format/text.ts`, `core/format/links.ts`, `core/store/tickets/entries.ts`,
//! `core/store/server-map.ts`, `program/cli/cli.ts`, and `program/board/board.ts`.

use crate::AirportError;
use crate::text::scrub;
use airport_protocol::{
    CloseReason, LabelColour, ListedTicket, TicketLabel, TicketState, TicketUpdate,
    TicketUpdateKind,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const SHOWN: usize = 3;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const VALUED_OPTIONS: &[&str] = &[
    "--scope",
    "--assignee",
    "--label",
    "--find",
    "--space",
    "--option",
    "--text",
    "--head",
    "--server",
];

/// Minimal read subset of the server's `Tower` record (avoids pulling controller/working-copy
/// sub-records into `crates/protocol` for read-only views).
#[derive(Debug, Clone, Deserialize)]
pub struct ServerTower {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    pub repo_label: Option<String>,
    pub label: Option<String>,
}

/// Minimal read subset of the server's `FlightRecord` used for holder display.
#[derive(Debug, Clone, Deserialize)]
pub struct TitledFlight {
    pub id: String,
    pub terminal: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct FlightListResponse {
    pub flights: Vec<TitledFlight>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Badge {
    pub text: &'static str,
    pub tone: &'static str,
    pub about: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Chip {
    pub text: String,
    pub tone: &'static str,
}

const fn badge(text: &'static str, tone: &'static str, about: &'static str) -> Badge {
    Badge { text, tone, about }
}

pub const NOTE_BADGE: Badge = badge(
    "note",
    "ansi4",
    "A note: a controller's or a flight's, or the report a flight wrote when it reported done",
);

pub fn parse_ticket_id(text: Option<&str>) -> Option<i64> {
    let raw = text?;
    let digits = raw.strip_prefix('#').unwrap_or(raw);
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits
        .parse::<u64>()
        .ok()
        .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))
        .map(|v| v as i64)
}

pub fn option_of(args: &[String], name: &str, from: usize) -> Result<Option<String>, AirportError> {
    let mut at = from;
    while at < args.len() {
        let cur = args[at].as_str();
        if cur == name {
            return args
                .get(at + 1)
                .cloned()
                .ok_or_else(|| AirportError::new(format!("{name} needs a value")))
                .map(Some);
        }
        at += if VALUED_OPTIONS.contains(&cur) { 2 } else { 1 };
    }
    Ok(None)
}

pub fn clean(text: &str) -> String {
    text.split('\n').map(scrub).collect::<Vec<_>>().join("\n")
}

pub fn first_line(text: &str) -> &str {
    text.find([
        '\r', '\n', '\u{000b}', '\u{000c}', '\u{0085}', '\u{2028}', '\u{2029}',
    ])
    .map_or(text, |i| &text[..i])
}

/// Normalizes an `https:` URL to WHATWG `URL.href` form, or `None` for non-`https:` / invalid values.
pub fn https_url(value: Option<&str>) -> Option<String> {
    let parsed = url::Url::parse(value?).ok()?;
    (parsed.scheme() == "https").then(|| parsed.into())
}

pub fn pull_text(pull: &str) -> String {
    if let Some(href) = https_url(Some(pull))
        && let Some(pos) = href.rfind("/pull/")
    {
        let digits = &href[pos + 6..];
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return format!("#{digits}");
        }
    }
    "pull request".into()
}

pub(crate) fn flight_of_session(name: &str) -> &str {
    match (name.find('/'), name.rfind('@')) {
        (Some(s), Some(a)) if s < a => &name[s + 1..a],
        _ => name,
    }
}

pub fn terminal_of_session(name: &str) -> Option<&str> {
    name.rfind('@').map(|at| &name[at + 1..])
}

pub fn who<'a>(name: &'a str, space: Option<&str>) -> &'a str {
    let Some(sp) = space else { return name };
    if name.strip_prefix("controller:") == Some(sp) {
        return "controller";
    }
    if name.starts_with(sp) && name.as_bytes().get(sp.len()) == Some(&b'/') {
        flight_of_session(name)
    } else {
        name
    }
}

pub fn holder_text(name: &str, space: Option<&str>, flights: &[TitledFlight]) -> String {
    let short = who(name, space);
    if let Some(sp) = space
        && name.starts_with(sp)
        && name.as_bytes().get(sp.len()) == Some(&b'/')
        && let Some(term) = name.rfind('@').map(|a| &name[a + 1..])
        && let Some(f) = flights
            .iter()
            .find(|f| f.id == flight_of_session(name) && f.terminal == term)
    {
        return format!("{short} · {}", f.title);
    }
    short.into()
}

pub fn tower_label(tower: &ServerTower) -> String {
    tower
        .label
        .clone()
        .or_else(|| tower.repo_label.clone())
        .unwrap_or_else(|| {
            Path::new(&tower.place_path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&tower.place_path)
                .into()
        })
}

fn local_tm(at_ms: i64) -> libc::tm {
    let secs = at_ms.div_euclid(1_000) as libc::time_t;
    let mut tm = std::mem::MaybeUninit::<libc::tm>::zeroed();
    // SAFETY: `localtime_r` writes into stack-allocated `tm`; fallback zeroed `tm` is valid.
    unsafe {
        libc::localtime_r(&secs, tm.as_mut_ptr());
        tm.assume_init()
    }
}

pub fn stamp(at_ms: i64) -> String {
    let tm = local_tm(at_ms);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min
    )
}

pub fn ago(at_ms: i64, now_ms: i64) -> String {
    const MIN: i64 = 60_000;
    const HOUR: i64 = 60 * MIN;
    const DAY: i64 = 24 * HOUR;
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let age = now_ms - at_ms;
    if age < MIN {
        "now".into()
    } else if age < HOUR {
        format!("{}m", age / MIN)
    } else if age < DAY {
        format!("{}h", age / HOUR)
    } else if age <= 30 * DAY {
        format!("{}d", age / DAY)
    } else {
        let tm = local_tm(at_ms);
        format!("{} {}", MONTHS[tm.tm_mon as usize], tm.tm_mday)
    }
}

pub fn waits_for_text(ids: &[i64]) -> String {
    let head = ids
        .iter()
        .take(SHOWN)
        .map(|id| format!("#{id}"))
        .collect::<Vec<_>>()
        .join(", ");
    if ids.len() > SHOWN {
        format!("waits for {head} +{} more", ids.len() - SHOWN)
    } else {
        format!("waits for {head}")
    }
}

pub const fn close_reason_str(reason: CloseReason) -> &'static str {
    match reason {
        CloseReason::Merged => "merged",
        CloseReason::Dropped => "dropped",
        CloseReason::Completed => "completed",
    }
}

pub const fn closed_badge(reason: CloseReason) -> Badge {
    match reason {
        CloseReason::Merged => badge("merged", "ansi5", "Closed: its work was merged"),
        CloseReason::Dropped => badge("dropped", "dim", "Closed without a merge"),
        CloseReason::Completed => badge(
            "completed",
            "done",
            "Closed: finished with nothing to merge",
        ),
    }
}

pub const fn state_badge(state: TicketState, closed_as: Option<CloseReason>) -> Badge {
    match state {
        TicketState::New => badge("new", "dim", "Filed, not in the queue yet"),
        TicketState::Ready => badge(
            "ready",
            "accent",
            "In the queue, in the order flights take them",
        ),
        TicketState::Claimed => badge("in progress", "working", "Claimed by a flight"),
        TicketState::Blocked => badge("blocked", "ansi3", "Blocked while held by a flight"),
        TicketState::Done => badge(
            "done",
            "done",
            "Reported done by its flight; the controller closes it or sends it back",
        ),
        TicketState::Closed => closed_badge(match closed_as {
            Some(r) => r,
            None => CloseReason::Dropped,
        }),
    }
}

pub fn chips_of(labels: &[TicketLabel]) -> Vec<Chip> {
    labels
        .iter()
        .map(|l| Chip {
            text: scrub(&l.name.0),
            tone: match l.colour {
                LabelColour::Red => "ansi1",
                LabelColour::Green => "ansi2",
                LabelColour::Yellow => "ansi3",
                LabelColour::Blue => "ansi4",
                LabelColour::Magenta => "ansi5",
                LabelColour::Cyan => "ansi6",
            },
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogKind {
    Filed,
    Promoted,
    Claimed,
    Blocked,
    Released,
    Done,
    Closed,
}

impl LogKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Filed => "filed",
            Self::Promoted => "promoted",
            Self::Claimed => "claimed",
            Self::Blocked => "blocked",
            Self::Released => "released",
            Self::Done => "done",
            Self::Closed => "closed",
        }
    }

    pub const fn tone(self) -> &'static str {
        match self {
            Self::Filed => "dim",
            Self::Promoted => "accent",
            Self::Claimed => "working",
            Self::Blocked | Self::Released => "ansi3",
            Self::Done => "done",
            Self::Closed => "ansi5",
        }
    }
}

pub fn log_line(kind: LogKind, author: &str, text: &str, space: Option<&str>) -> String {
    let (w, line) = (who(author, space), first_line(text));
    match kind {
        LogKind::Filed => format!("filed by {w}"),
        LogKind::Promoted => format!("promoted into the queue by {w}"),
        LogKind::Claimed => format!("claimed by {w}"),
        LogKind::Blocked if line.is_empty() => format!("blocked by {w}"),
        LogKind::Blocked => format!("blocked by {w}: {line}"),
        LogKind::Released if line.is_empty() => format!("released by {w}"),
        LogKind::Released => format!("released by {w}: {line}"),
        LogKind::Done => format!("reported done by {w}"),
        LogKind::Closed => format!("closed as {line} by {w}"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteItem {
    pub author: String,
    pub body: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogItem {
    pub kind: LogKind,
    pub author: String,
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LatestItem {
    Note { author: String, at: i64 },
    Log(LogItem),
}

impl LatestItem {
    pub fn at(&self) -> i64 {
        match self {
            Self::Note { at, .. } => *at,
            Self::Log(item) => item.at,
        }
    }
}

/// Matches ECMAScript `String.prototype.trim()` (strips U+FEFF, preserves U+0085).
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n'
                | '\u{000b}'
                | '\u{000c}'
                | '\r'
                | ' '
                | '\u{00a0}'
                | '\u{1680}'
                | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MappedUpdate {
    pub note: Option<NoteItem>,
    pub log: Option<LogItem>,
    pub latest: LatestItem,
}

/// Maps one server `TicketUpdate` into note/log/latest entries using the server-stored `kind`,
/// matching `mapTicketUpdate` in `core/store/server-map.ts`.
pub fn map_ticket_update(
    u: &TicketUpdate,
    fallback_closed_as: Option<CloseReason>,
) -> MappedUpdate {
    let has_text = !js_trim(&u.text).is_empty();
    let note = has_text.then(|| NoteItem {
        author: u.author.clone(),
        body: u.text.clone(),
        at: u.at,
    });
    let log = |k, text: String| LogItem {
        kind: k,
        author: u.author.clone(),
        text,
        at: u.at,
    };
    let (note, log, latest) = match u.kind {
        TicketUpdateKind::Filed => (
            None,
            Some(log(LogKind::Filed, u.text.clone())),
            LatestItem::Log(log(LogKind::Filed, String::new())),
        ),
        TicketUpdateKind::Note => {
            if let Some(n) = note {
                (
                    Some(n),
                    None,
                    LatestItem::Note {
                        author: u.author.clone(),
                        at: u.at,
                    },
                )
            } else {
                let fallback = match u.state {
                    TicketState::Blocked => LogKind::Blocked,
                    TicketState::Claimed => LogKind::Claimed,
                    TicketState::Ready => LogKind::Promoted,
                    TicketState::New => LogKind::Filed,
                    TicketState::Done | TicketState::Closed => LogKind::Done,
                };
                (None, None, LatestItem::Log(log(fallback, String::new())))
            }
        }
        TicketUpdateKind::Promote => {
            let item = log(LogKind::Promoted, u.text.clone());
            (note, Some(item.clone()), LatestItem::Log(item))
        }
        TicketUpdateKind::Rerank => {
            if let Some(n) = note {
                (
                    Some(n),
                    None,
                    LatestItem::Note {
                        author: u.author.clone(),
                        at: u.at,
                    },
                )
            } else {
                (
                    None,
                    None,
                    LatestItem::Log(log(LogKind::Promoted, String::new())),
                )
            }
        }
        TicketUpdateKind::Claim | TicketUpdateKind::Takeover => (
            note,
            Some(log(LogKind::Claimed, u.text.clone())),
            LatestItem::Log(log(LogKind::Claimed, String::new())),
        ),
        TicketUpdateKind::Block => {
            let item = log(LogKind::Blocked, u.text.clone());
            (None, Some(item.clone()), LatestItem::Log(item))
        }
        TicketUpdateKind::Done => {
            let item = log(LogKind::Done, String::new());
            (note, Some(item.clone()), LatestItem::Log(item))
        }
        TicketUpdateKind::Release
        | TicketUpdateKind::ReleaseSessionEnd
        | TicketUpdateKind::ReleaseWorkspaceGone
        | TicketUpdateKind::Return => {
            let item = log(LogKind::Released, u.text.clone());
            (None, Some(item.clone()), LatestItem::Log(item))
        }
        TicketUpdateKind::Close => {
            let reason = close_reason_str(
                u.closed_as
                    .or(fallback_closed_as)
                    .unwrap_or(CloseReason::Dropped),
            );
            let close_text = if has_text {
                format!("{reason}\n{}", u.text)
            } else {
                reason.into()
            };
            (
                None,
                Some(log(LogKind::Closed, close_text)),
                LatestItem::Log(log(LogKind::Closed, reason.into())),
            )
        }
    };
    MappedUpdate { note, log, latest }
}

pub fn latest_of(item: &ListedTicket) -> LatestItem {
    if let Some(u) = &item.latest_update {
        map_ticket_update(u, item.ticket.closed_as).latest
    } else {
        LatestItem::Log(LogItem {
            kind: LogKind::Filed,
            author: item.ticket.filed_by.clone(),
            text: String::new(),
            at: item.ticket.created_at,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimelineItem {
    Note(NoteItem),
    Log(LogItem),
}

/// Merges server `TicketUpdate` rows into one chronological timeline (notes sorted by timestamp
/// and emitted before log events at the same timestamp, matching `timeline` in `core/store/tickets/entries.ts`).
pub fn build_timeline(
    updates: &[TicketUpdate],
    fallback_closed_as: Option<CloseReason>,
) -> Vec<TimelineItem> {
    let (mut notes, mut logs) = (Vec::new(), Vec::new());
    for u in updates {
        let m = map_ticket_update(u, fallback_closed_as);
        if let Some(n) = m.note {
            notes.push(n);
        }
        if let Some(l) = m.log {
            logs.push(l);
        }
    }
    notes.sort_by_key(|n| n.at);
    let mut merged = Vec::with_capacity(notes.len() + logs.len());
    let mut waiting = notes.into_iter().peekable();
    for l in logs {
        while let Some(n) = waiting.next_if(|n| n.at <= l.at) {
            merged.push(TimelineItem::Note(n));
        }
        merged.push(TimelineItem::Log(l));
    }
    merged.extend(waiting.map(TimelineItem::Note));
    merged
}

#[cfg(test)]
#[path = "ticket_format_tests.rs"]
mod tests;
