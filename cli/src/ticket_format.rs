//! Shared ticket wire types, option parsing, text/time/URL formatting, badges, and
//! update classification matching `core/format/text.ts`, `core/format/links.ts`,
//! `core/store/tickets/entries.ts`, `core/store/server-map.ts`, and `program/board/board.ts`.

use crate::AirportError;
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketState {
    New,
    Ready,
    Claimed,
    Blocked,
    Done,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    Merged,
    Dropped,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LabelColour {
    Red,
    Green,
    Yellow,
    Blue,
    Magenta,
    Cyan,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketLabel {
    pub name: String,
    pub colour: LabelColour,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerTicket {
    pub id: i64,
    pub place_key: String,
    pub place_label: String,
    pub title: String,
    pub body: String,
    pub state: TicketState,
    pub filed_by: String,
    pub holder: Option<String>,
    pub claimed_at: Option<i64>,
    pub branch: Option<String>,
    pub pull: Option<String>,
    pub closed_as: Option<CloseReason>,
    pub parent: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerTicketUpdate {
    pub state: TicketState,
    pub author: String,
    pub text: String,
    pub closed_as: Option<CloseReason>,
    pub at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketRef {
    pub id: i64,
    pub title: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketWaitRef {
    pub id: i64,
    pub state: TicketState,
    pub title: String,
    pub closed_as: Option<CloseReason>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketUnderCount {
    pub all: i64,
    pub closed: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerListedTicket {
    pub ticket: ServerTicket,
    pub latest_update: Option<ServerTicketUpdate>,
    pub previous_state: Option<TicketState>,
    pub under: Option<TicketUnderCount>,
    pub open_waits_for: Vec<i64>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerTicketView {
    pub ticket: ServerTicket,
    pub updates: Vec<ServerTicketUpdate>,
    pub children: Vec<TicketRef>,
    pub parent_ref: Option<TicketRef>,
    pub waits_for: Vec<TicketWaitRef>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TicketPlace {
    pub key: String,
    pub label: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerTower {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    pub repo_label: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TitledFlight {
    pub id: String,
    pub terminal: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
pub struct TicketListResponse {
    pub tickets: Vec<ServerListedTicket>,
}

#[derive(Debug, Deserialize)]
pub struct TicketPlaceListResponse {
    pub places: Vec<TicketPlace>,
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
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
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

/// One-function seam for terminal-safe scrubbing; replace with the shared scrub module once on main.
pub fn scrub(line: &str) -> String {
    line.chars()
        .map(|ch| match ch {
            '\t' => ' ',
            '\u{0000}'..='\u{001f}'
            | '\u{007f}'..='\u{009f}'
            | '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => '\u{fffd}',
            _ => ch,
        })
        .collect()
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

/// Normalizes an `https:` URL to WHATWG `href` form (lowercased scheme/ASCII host, default `:443`
/// stripped, empty path normalized to `/`), returning `None` for non-`https:` or malformed values.
pub fn https_url(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim_matches(|c: char| c <= ' ');
    let (scheme, after) = trimmed.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let (authority, tail) = after.split_at(after.find(['/', '?', '#']).unwrap_or(after.len()));
    let (userinfo, hostport) = match authority.rfind('@') {
        Some(at) => (&authority[..=at], &authority[at + 1..]),
        None => ("", authority),
    };
    let (host, port) = if hostport.starts_with('[') {
        let close = hostport.find(']')?;
        let rest = &hostport[close + 1..];
        let p = if rest.is_empty() {
            None
        } else {
            Some(rest.strip_prefix(':')?)
        };
        (&hostport[..=close], p)
    } else if let Some(c) = hostport.rfind(':') {
        (&hostport[..c], Some(&hostport[c + 1..]))
    } else {
        (hostport, None)
    };
    let bad = |b: u8| b <= b' ' || matches!(b, b'<' | b'>' | b'"' | b'\\' | b'^' | b'`' | b'{');
    if host.is_empty() || host.bytes().any(bad) {
        return None;
    }
    let port_str = match port {
        None | Some("") => String::new(),
        Some(p) => match p.parse::<u16>().ok()? {
            443 => String::new(),
            n => format!(":{n}"),
        },
    };
    let slash = if tail.is_empty() || tail.starts_with(['?', '#']) {
        "/"
    } else {
        ""
    };
    Some(format!(
        "https://{userinfo}{}{port_str}{slash}{tail}",
        host.to_ascii_lowercase()
    ))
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

fn flight_of_session(name: &str) -> &str {
    match (name.find('/'), name.rfind('@')) {
        (Some(s), Some(a)) if s < a => &name[s + 1..a],
        _ => name,
    }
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
        format!(
            "{} {}",
            MONTHS.get(tm.tm_mon as usize).copied().unwrap_or("Jan"),
            tm.tm_mday
        )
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
            text: scrub(&l.name),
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

/// Classifies one server `TicketUpdate` into note/log/latest entries; kept in one function so
/// switching to a server-stored event `kind` is a single-site change.
pub fn classify_update(
    u: &ServerTicketUpdate,
    prev: Option<TicketState>,
    fallback_closed_as: Option<CloseReason>,
    is_takeover: bool,
) -> (Option<NoteItem>, Option<LogItem>, LatestItem) {
    let has_text = !u.text.trim().is_empty();
    let note = || NoteItem {
        author: u.author.clone(),
        body: u.text.clone(),
        at: u.at,
    };
    let log = |kind, text: String| LogItem {
        kind,
        author: u.author.clone(),
        text,
        at: u.at,
    };
    if Some(u.state) == prev && !is_takeover {
        if has_text {
            return (
                Some(note()),
                None,
                LatestItem::Note {
                    author: u.author.clone(),
                    at: u.at,
                },
            );
        }
        if u.state == TicketState::Ready {
            return (
                None,
                None,
                LatestItem::Log(log(LogKind::Promoted, String::new())),
            );
        }
    }
    match u.state {
        TicketState::New => (
            None,
            Some(log(LogKind::Filed, u.text.clone())),
            LatestItem::Log(log(LogKind::Filed, String::new())),
        ),
        TicketState::Ready => {
            let released = matches!(
                prev,
                Some(TicketState::Claimed | TicketState::Blocked | TicketState::Done)
            );
            let kind = if released {
                LogKind::Released
            } else {
                LogKind::Promoted
            };
            let item = log(kind, u.text.clone());
            (
                (!released && has_text).then(note),
                Some(item.clone()),
                LatestItem::Log(item),
            )
        }
        TicketState::Claimed => (
            has_text.then(note),
            Some(log(LogKind::Claimed, u.text.clone())),
            LatestItem::Log(log(LogKind::Claimed, String::new())),
        ),
        TicketState::Blocked => {
            let item = log(LogKind::Blocked, u.text.clone());
            (None, Some(item.clone()), LatestItem::Log(item))
        }
        TicketState::Done => {
            let item = log(LogKind::Done, String::new());
            (
                has_text.then(note),
                Some(item.clone()),
                LatestItem::Log(item),
            )
        }
        TicketState::Closed => {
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
    }
}

pub fn latest_of(item: &ServerListedTicket) -> LatestItem {
    if let Some(u) = &item.latest_update {
        let is_takeover = u.state == TicketState::Claimed
            && item.previous_state == Some(TicketState::Claimed)
            && item.ticket.holder.as_deref() == Some(u.author.as_str())
            && item.ticket.claimed_at == Some(u.at);
        classify_update(u, item.previous_state, item.ticket.closed_as, is_takeover).2
    } else {
        LatestItem::Log(LogItem {
            kind: LogKind::Filed,
            author: item.ticket.filed_by.clone(),
            text: String::new(),
            at: item.ticket.created_at,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn option_and_ticket_parsing_cover_valued_options_and_bounds() {
        let v = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        let a = v(&["sp1", "--find", "--assignee"]);
        assert_eq!(option_of(&a, "--find", 1), Ok(Some("--assignee".into())));
        assert_eq!(option_of(&a, "--assignee", 1), Ok(None));
        let b = v(&["sp1", "--limit", "--scope", "all"]);
        assert_eq!(option_of(&b, "--scope", 1), Ok(Some("all".into())));
        let err = option_of(&v(&["sp1", "--scope"]), "--scope", 1).unwrap_err();
        assert_eq!(err.message, "--scope needs a value");
        for (raw, want) in [
            (Some("1"), Some(1)),
            (Some("#42"), Some(42)),
            (Some("0"), None),
            (Some("-1"), None),
            (Some("##1"), None),
            (Some("1x"), None),
            (None, None),
        ] {
            assert_eq!(parse_ticket_id(raw), want, "raw={raw:?}");
        }
    }

    #[test]
    fn scrub_links_names_waits_and_time_format_match_contract() {
        assert_eq!(scrub("a\tb\x1bc\u{202e}d"), "a b\u{fffd}c\u{fffd}d");
        assert_eq!(clean("x\ty\nz\x07"), "x y\nz\u{fffd}");
        assert_eq!(first_line("one\u{2028}two"), "one");
        let pr = "HTTPS://GITHUB.COM/o/r/pull/40";
        assert_eq!(
            https_url(Some(pr)).as_deref(),
            Some("https://github.com/o/r/pull/40")
        );
        let root = "https://example.com:443";
        assert_eq!(
            https_url(Some(root)).as_deref(),
            Some("https://example.com/")
        );
        for bad in [
            "http://x/pull/1",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https:",
            "text",
        ] {
            assert_eq!(https_url(Some(bad)), None, "bad={bad}");
        }
        assert_eq!(pull_text("https://github.com/o/r/pull/40"), "#40");
        assert_eq!(
            pull_text("https://github.com/o/r/pull/40/files"),
            "pull request"
        );
        let flights = [TitledFlight {
            id: "a".into(),
            terminal: "t1".into(),
            title: "Fix".into(),
        }];
        assert_eq!(who("controller:sp1", Some("sp1")), "controller");
        assert_eq!(who("sp1/a@t1", Some("sp1")), "a");
        assert_eq!(who("sp1/a@t1", None), "sp1/a@t1");
        assert_eq!(holder_text("sp1/a@t1", Some("sp1"), &flights), "a · Fix");
        assert_eq!(holder_text("sp1/a@t2", Some("sp1"), &flights), "a");
        assert_eq!(
            waits_for_text(&[1, 2, 3, 4]),
            "waits for #1, #2, #3 +1 more"
        );
        assert_eq!(ago(1_000, 30_000), "now");
        assert_eq!(ago(0, 300_000), "5m");
        assert_eq!(ago(0, 10_800_000), "3h");
        assert_eq!(ago(0, 30 * 86_400_000), "30d");
        assert_eq!(stamp(0).len(), 16);
    }

    #[test]
    fn classify_update_and_log_line_handle_transitions_notes_and_takeovers() {
        use TicketState::*;
        let upd = |state, author: &str, text: &str, closed_as| ServerTicketUpdate {
            state,
            author: author.into(),
            text: text.into(),
            closed_as,
            at: 100,
        };
        let (n, l, lat) = classify_update(
            &upd(Claimed, "sp1/a@t1", "note", None),
            Some(Claimed),
            None,
            false,
        );
        assert!(n.is_some() && l.is_none() && matches!(lat, LatestItem::Note { .. }));
        let (n, l, _) = classify_update(
            &upd(Claimed, "sp1/b@t2", "take", None),
            Some(Claimed),
            None,
            true,
        );
        assert!(n.is_some() && l.unwrap().kind == LogKind::Claimed);
        let (n, l, _) = classify_update(
            &upd(Ready, "sp1/a@t1", "back", None),
            Some(Claimed),
            None,
            false,
        );
        assert!(n.is_none() && l.unwrap().kind == LogKind::Released);
        let u = upd(Closed, "controller:sp1", "done", Some(CloseReason::Merged));
        let (_, l, _) = classify_update(&u, Some(Done), None, false);
        let line = log_line(
            LogKind::Closed,
            "controller:sp1",
            &l.unwrap().text,
            Some("sp1"),
        );
        assert_eq!(line, "closed as merged by controller");
        assert_eq!(state_badge(Blocked, None).tone, "ansi3");
    }
}
