//! Shared ticket wire types, option parsing, text/time/URL formatting, badges, and
//! update mapping matching `core/format/text.ts`, `core/format/links.ts`,
//! `core/store/tickets/entries.ts`, `core/store/server-map.ts`, `program/cli/cli.ts`, and
//! `program/board/board.ts`.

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
    pub branch: Option<String>,
    pub pull: Option<String>,
    pub closed_as: Option<CloseReason>,
    pub parent: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketUpdateKind {
    Filed,
    Note,
    Promote,
    Rerank,
    Claim,
    Takeover,
    Block,
    Done,
    Release,
    ReleaseSessionEnd,
    ReleaseWorkspaceGone,
    Return,
    Close,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ServerTicketUpdate {
    pub state: TicketState,
    pub kind: Option<TicketUpdateKind>,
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

use crate::text::scrub;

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

pub const SERVER_OLDER_MESSAGE: &str = "the airport server is older than the installed airport: run `airport server-agent restart` in a plain terminal";

/// Matches ECMAScript `String.prototype.trim()` (strips U+FEFF, preserves U+0085).
fn js_trim(s: &str) -> &str {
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
    u: &ServerTicketUpdate,
    fallback_closed_as: Option<CloseReason>,
) -> Result<MappedUpdate, AirportError> {
    let kind = u
        .kind
        .ok_or_else(|| AirportError::new(SERVER_OLDER_MESSAGE))?;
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
    let (note, log, latest) = match kind {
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
    Ok(MappedUpdate { note, log, latest })
}

pub fn latest_of(item: &ServerListedTicket) -> Result<LatestItem, AirportError> {
    if let Some(u) = &item.latest_update {
        Ok(map_ticket_update(u, item.ticket.closed_as)?.latest)
    } else {
        Ok(LatestItem::Log(LogItem {
            kind: LogKind::Filed,
            author: item.ticket.filed_by.clone(),
            text: String::new(),
            at: item.ticket.created_at,
        }))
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
            (Some("9007199254740991"), Some(9_007_199_254_740_991)),
            (Some("9007199254740992"), None),
            (Some("0"), None),
            (Some("-1"), None),
            (Some("+1"), None),
            (Some("#+1"), None),
            (Some("##1"), None),
            (Some("1x"), None),
            (None, None),
        ] {
            assert_eq!(parse_ticket_id(raw), want, "raw={raw:?}");
        }
    }

    #[test]
    fn links_names_waits_badges_and_time_format_match_contract() {
        assert_eq!(clean("x\ty\nz\x07"), "x y\nz\u{fffd}");
        for sep in [
            "\r\n", "\n", "\r", "\u{000b}", "\u{000c}", "\u{0085}", "\u{2028}", "\u{2029}",
        ] {
            assert_eq!(first_line(&format!("one{sep}two")), "one", "sep={sep:?}");
        }
        for (raw, want) in [
            (
                "HTTPS://GITHUB.COM/o/r/pull/40",
                Some("https://github.com/o/r/pull/40"),
            ),
            ("https://example.com:443", Some("https://example.com/")),
            (
                "https:example.com/pull/1",
                Some("https://example.com/pull/1"),
            ),
            ("https://ex.com/a b", Some("https://ex.com/a%20b")),
            ("https://ex.com/a\\b", Some("https://ex.com/a/b")),
            (
                "https://bücher.de/pull/1",
                Some("https://xn--bcher-kva.de/pull/1"),
            ),
            ("http://x/pull/1", None),
            ("javascript:alert(1)", None),
            ("file:///etc/passwd", None),
            ("https:", None),
            ("text", None),
        ] {
            assert_eq!(https_url(Some(raw)).as_deref(), want, "raw={raw}");
        }
        assert_eq!(pull_text("https://github.com/o/r/pull/40"), "#40");
        assert_eq!(pull_text("https:example.com/pull/1"), "#1");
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
        assert_eq!(who("sp10/a@t1", Some("sp1")), "sp10/a@t1");
        assert_eq!(who("sp1/a@t1", None), "sp1/a@t1");
        assert_eq!(holder_text("sp1/a@t1", Some("sp1"), &flights), "a · Fix");
        assert_eq!(holder_text("sp1/a@t2", Some("sp1"), &flights), "a");
        assert_eq!(holder_text("sp10/a@t1", Some("sp1"), &flights), "sp10/a@t1");
        assert_eq!(waits_for_text(&[1, 2, 3]), "waits for #1, #2, #3");
        assert_eq!(
            waits_for_text(&[1, 2, 3, 4]),
            "waits for #1, #2, #3 +1 more"
        );
        assert_eq!(ago(1_000, 30_000), "now");
        assert_eq!(ago(0, 60_000), "1m");
        assert_eq!(ago(0, 3_600_000), "1h");
        assert_eq!(ago(0, 86_400_000), "1d");
        assert_eq!(ago(0, 30 * 86_400_000), "30d");

        let mut tw = ServerTower {
            id: "sp1".into(),
            place_key: "/a/b".into(),
            place_path: "/a/b".into(),
            repo_label: Some("repo".into()),
            label: Some("explicit".into()),
        };
        assert_eq!(tower_label(&tw), "explicit");
        tw.label = None;
        assert_eq!(tower_label(&tw), "repo");
        tw.repo_label = None;
        assert_eq!(tower_label(&tw), "b");
        assert_eq!(
            state_badge(TicketState::Closed, None),
            closed_badge(CloseReason::Dropped)
        );
        assert_eq!(
            state_badge(TicketState::Closed, Some(CloseReason::Merged)).text,
            "merged"
        );
        assert_eq!(
            chips_of(&[TicketLabel {
                name: "a\x07b".into(),
                colour: LabelColour::Cyan
            }]),
            vec![Chip {
                text: "a\u{fffd}b".into(),
                tone: "ansi6"
            }]
        );
    }

    #[test]
    fn stamp_and_ago_respect_non_utc_tz() {
        if std::env::var_os("AIRPORT_TEST_TZ_CHILD").is_some() {
            let cross_day_ms = 1_730_673_000_000_i64; // 2024-11-03 22:30 UTC -> 2024-11-04 04:00 IST-5:30
            assert_eq!(stamp(cross_day_ms), "2024-11-04 04:00");
            assert_eq!(ago(cross_day_ms, cross_day_ms + 31 * 86_400_000), "Nov 4");
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "ticket_format::tests::stamp_and_ago_respect_non_utc_tz",
                "--nocapture",
            ])
            .env("TZ", "IST-5:30")
            .env("AIRPORT_TEST_TZ_CHILD", "1")
            .status()
            .unwrap();
        assert!(status.success(), "TZ child test failed");
    }

    #[test]
    fn map_ticket_update_and_latest_of_read_server_kind() {
        use CloseReason::{Completed, Dropped, Merged};
        use TicketState::*;
        use TicketUpdateKind as K;
        let render = |item: &LatestItem| match item {
            LatestItem::Note { author, .. } => format!("note by {}", who(author, Some("sp1"))),
            LatestItem::Log(l) => log_line(l.kind, &l.author, &l.text, Some("sp1")),
        };
        let (a, c) = ("sp1/a@t1", "controller:sp1");
        let check = |kind, state, author: &str, text: &str, ca, fb, wn, wl: Option<&str>, wlat| {
            let u = ServerTicketUpdate {
                state,
                kind: Some(kind),
                author: author.into(),
                text: text.into(),
                closed_as: ca,
                at: 100,
            };
            let m = map_ticket_update(&u, fb).unwrap();
            assert_eq!(
                m.note.as_ref().map(|x| x.body.as_str()),
                wn,
                "{kind:?}/{state:?}"
            );
            assert_eq!(
                m.log
                    .as_ref()
                    .map(|x| log_line(x.kind, &x.author, &x.text, Some("sp1")))
                    .as_deref(),
                wl
            );
            assert_eq!(render(&m.latest), wl.unwrap_or(wlat));
            assert_eq!(m.latest.at(), 100);
            if kind == K::Close && !js_trim(text).is_empty() {
                assert!(m.log.as_ref().unwrap().text.ends_with(&format!("\n{text}")));
            }
        };
        let pr = "promoted into the queue by controller";
        let (fl, dn, cl) = ("filed by controller", "reported done by a", "claimed by a");
        let (rl, bl) = ("released by a: hi", "blocked by a: wait");
        let (cm, cc, cd) = (
            "closed as merged by controller",
            "closed as completed by controller",
            "closed as dropped by controller",
        );
        let ok = Some("hi");
        check(K::Filed, New, c, "hi", None, None, None, Some(fl), "");
        check(K::Note, Claimed, a, "hi", None, None, ok, None, "note by a");
        check(K::Note, Claimed, a, "\u{feff}", None, None, None, None, cl);
        check(
            K::Note,
            Claimed,
            a,
            "\u{0085}",
            None,
            None,
            Some("\u{0085}"),
            None,
            "note by a",
        );
        check(
            K::Note,
            Blocked,
            a,
            "  ",
            None,
            None,
            None,
            None,
            "blocked by a",
        );
        check(K::Note, Ready, c, "", None, None, None, None, pr);
        check(K::Note, New, c, "", None, None, None, None, fl);
        check(K::Note, Done, a, "", None, None, None, None, dn);
        check(K::Promote, Ready, c, "hi", None, None, ok, Some(pr), "");
        check(K::Rerank, Ready, c, "", None, None, None, None, pr);
        check(
            K::Rerank,
            Ready,
            c,
            "hi",
            None,
            None,
            ok,
            None,
            "note by controller",
        );
        check(K::Claim, Claimed, a, "", None, None, None, Some(cl), "");
        check(K::Takeover, Claimed, a, "hi", None, None, ok, Some(cl), "");
        check(K::Block, Blocked, a, "wait", None, None, None, Some(bl), "");
        check(K::Done, Done, a, "hi", None, None, ok, Some(dn), "");
        check(K::Release, Ready, a, "hi", None, None, None, Some(rl), "");
        check(
            K::ReleaseSessionEnd,
            Ready,
            a,
            "hi",
            None,
            None,
            None,
            Some(rl),
            "",
        );
        check(
            K::ReleaseWorkspaceGone,
            Ready,
            a,
            "hi",
            None,
            None,
            None,
            Some(rl),
            "",
        );
        check(
            K::Return,
            Ready,
            a,
            "",
            None,
            None,
            None,
            Some("released by a"),
            "",
        );
        check(
            K::Close,
            Closed,
            c,
            "ok",
            Some(Merged),
            None,
            None,
            Some(cm),
            "",
        );
        check(
            K::Close,
            Closed,
            c,
            "",
            Some(Dropped),
            Some(Merged),
            None,
            Some(cd),
            "",
        );
        check(
            K::Close,
            Closed,
            c,
            "",
            None,
            Some(Completed),
            None,
            Some(cc),
            "",
        );
        check(K::Close, Closed, c, "", None, None, None, Some(cd), "");

        let missing = ServerTicketUpdate {
            state: New,
            kind: None,
            author: c.into(),
            text: String::new(),
            closed_as: None,
            at: 100,
        };
        assert_eq!(
            map_ticket_update(&missing, None).unwrap_err().message,
            SERVER_OLDER_MESSAGE
        );

        let mut item: ServerListedTicket = serde_json::from_str(
            r#"{"ticket":{"id":1,"place_key":"/p","place_label":"p","title":"t","body":"b","state":"closed","filed_by":"controller:sp1","holder":null,"branch":null,"pull":null,"closed_as":"merged","parent":null,"created_at":100},"latest_update":{"state":"closed","kind":"close","author":"controller:sp1","text":"","closed_as":null,"at":200},"under":null,"open_waits_for":[],"labels":[]}"#,
        )
        .unwrap();
        let got = latest_of(&item).unwrap();
        assert_eq!((render(&got), got.at()), (cm.into(), 200));
        item.latest_update = None;
        let fallback = latest_of(&item).unwrap();
        assert_eq!((render(&fallback), fallback.at()), (fl.into(), 100));
    }
}
