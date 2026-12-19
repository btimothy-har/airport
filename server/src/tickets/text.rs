use crate::store::StoreError;
use crate::tickets::contract::{
    CloseReason, LabelColour, LabelName, TicketState, TicketUpdateKind,
};
use std::collections::BTreeSet;

pub const MAX_TITLE_LEN: usize = 120;
pub const MAX_BODY_LEN: usize = 8000;
pub const MAX_PULL_LEN: usize = 300;
pub const MAX_BRANCH_LEN: usize = 300;
pub const MAX_ASSIGN_TEXT_LEN: usize = 2000;
pub const MAX_LABELS: usize = 8;
pub const MAX_LABEL_LEN: usize = 24;

/// Shared legacy literal matching `WORKSPACE_GONE` in `core/store/tickets/names.ts`:
/// written on `release_workspace_gone` updates when closing flights of an earlier tower whose workspace is gone.
pub(crate) const WORKSPACE_GONE: &str = "its tower's workspace is gone";

/// Classifies an automatic `release-all` or legacy `released` update as workspace-gone vs session-end.
pub(crate) fn release_kind_for(author: &str, text: &str) -> TicketUpdateKind {
    if author.starts_with("controller:") && text.starts_with(WORKSPACE_GONE) {
        TicketUpdateKind::ReleaseWorkspaceGone
    } else {
        TicketUpdateKind::ReleaseSessionEnd
    }
}

pub const ALL_COLOURS: [LabelColour; 6] = [
    LabelColour::Red,
    LabelColour::Green,
    LabelColour::Yellow,
    LabelColour::Blue,
    LabelColour::Magenta,
    LabelColour::Cyan,
];

pub fn state_to_str(s: TicketState) -> &'static str {
    match s {
        TicketState::New => "new",
        TicketState::Ready => "ready",
        TicketState::Claimed => "claimed",
        TicketState::Blocked => "blocked",
        TicketState::Done => "done",
        TicketState::Closed => "closed",
    }
}

pub fn str_to_state(s: &str) -> rusqlite::Result<TicketState> {
    match s {
        "new" => Ok(TicketState::New),
        "ready" => Ok(TicketState::Ready),
        "claimed" => Ok(TicketState::Claimed),
        "blocked" => Ok(TicketState::Blocked),
        "done" => Ok(TicketState::Done),
        "closed" => Ok(TicketState::Closed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "state".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub fn kind_to_str(k: TicketUpdateKind) -> &'static str {
    match k {
        TicketUpdateKind::Filed => "filed",
        TicketUpdateKind::Note => "note",
        TicketUpdateKind::Promote => "promote",
        TicketUpdateKind::Rerank => "rerank",
        TicketUpdateKind::Claim => "claim",
        TicketUpdateKind::Takeover => "takeover",
        TicketUpdateKind::Block => "block",
        TicketUpdateKind::Done => "done",
        TicketUpdateKind::Release => "release",
        TicketUpdateKind::ReleaseSessionEnd => "release_session_end",
        TicketUpdateKind::ReleaseWorkspaceGone => "release_workspace_gone",
        TicketUpdateKind::Return => "return",
        TicketUpdateKind::Close => "close",
    }
}

pub fn str_to_kind(s: &str) -> rusqlite::Result<TicketUpdateKind> {
    match s {
        "filed" => Ok(TicketUpdateKind::Filed),
        "note" => Ok(TicketUpdateKind::Note),
        "promote" => Ok(TicketUpdateKind::Promote),
        "rerank" => Ok(TicketUpdateKind::Rerank),
        "claim" => Ok(TicketUpdateKind::Claim),
        "takeover" => Ok(TicketUpdateKind::Takeover),
        "block" => Ok(TicketUpdateKind::Block),
        "done" => Ok(TicketUpdateKind::Done),
        "release" => Ok(TicketUpdateKind::Release),
        "release_session_end" => Ok(TicketUpdateKind::ReleaseSessionEnd),
        "release_workspace_gone" => Ok(TicketUpdateKind::ReleaseWorkspaceGone),
        "return" => Ok(TicketUpdateKind::Return),
        "close" => Ok(TicketUpdateKind::Close),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub fn close_to_str(c: CloseReason) -> &'static str {
    match c {
        CloseReason::Merged => "merged",
        CloseReason::Dropped => "dropped",
        CloseReason::Completed => "completed",
    }
}

pub fn str_to_close(s: &str) -> rusqlite::Result<CloseReason> {
    match s {
        "merged" => Ok(CloseReason::Merged),
        "dropped" => Ok(CloseReason::Dropped),
        "completed" => Ok(CloseReason::Completed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "closed_as".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub fn colour_to_str(c: LabelColour) -> &'static str {
    match c {
        LabelColour::Red => "red",
        LabelColour::Green => "green",
        LabelColour::Yellow => "yellow",
        LabelColour::Blue => "blue",
        LabelColour::Magenta => "magenta",
        LabelColour::Cyan => "cyan",
    }
}

pub fn str_to_colour(s: &str) -> rusqlite::Result<LabelColour> {
    match s {
        "red" => Ok(LabelColour::Red),
        "green" => Ok(LabelColour::Green),
        "yellow" => Ok(LabelColour::Yellow),
        "blue" => Ok(LabelColour::Blue),
        "magenta" => Ok(LabelColour::Magenta),
        "cyan" => Ok(LabelColour::Cyan),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "colour".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn has_line_break_or_ctrl(s: &str) -> bool {
    s.chars()
        .any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
}

pub fn validate_non_empty(raw: &str, field: &str) -> Result<String, StoreError> {
    let s = raw.trim().to_string();
    if s.is_empty() {
        return Err(StoreError::BadRequest(format!("{field} must be non-empty")));
    }
    Ok(s)
}

pub fn validate_title(raw: &str) -> Result<String, StoreError> {
    let s = raw.trim().to_string();
    let len = s.chars().count();
    if len == 0 || len > MAX_TITLE_LEN || has_line_break_or_ctrl(&s) {
        return Err(StoreError::BadRequest(format!(
            "a ticket needs a title of one line, 1 to {MAX_TITLE_LEN} characters"
        )));
    }
    Ok(s)
}

pub fn validate_body(raw: &str, msg: &str) -> Result<String, StoreError> {
    let s = raw.trim().to_string();
    let len = s.chars().count();
    if len == 0 || len > MAX_BODY_LEN {
        return Err(StoreError::BadRequest(msg.to_string()));
    }
    Ok(s)
}

pub fn validate_optional_single_line(
    raw: Option<&str>,
    max_len: usize,
    msg: &str,
) -> Result<Option<String>, StoreError> {
    let Some(v) = raw else { return Ok(None) };
    let s = v.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if s.chars().count() > max_len || has_line_break_or_ctrl(s) {
        return Err(StoreError::BadRequest(msg.to_string()));
    }
    Ok(Some(s.to_string()))
}

pub fn is_valid_label_raw(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_LABEL_LEN {
        return false;
    }
    let bytes = s.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    let mut prev_hyphen = false;
    for &b in bytes {
        if b == b'-' {
            if prev_hyphen {
                return false;
            }
            prev_hyphen = true;
        } else if b.is_ascii_alphanumeric() {
            prev_hyphen = false;
        } else {
            return false;
        }
    }
    true
}

pub fn normalize_label_single(raw: &str) -> Result<String, StoreError> {
    let trimmed = raw.trim();
    // Validate before lowercasing so non-ASCII letters like Kelvin sign are rejected.
    if !is_valid_label_raw(trimmed) {
        return Err(StoreError::BadRequest(format!(
            "a label is 1 to {MAX_LABEL_LEN} characters: letters and digits, words joined by single hyphens"
        )));
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn normalize_labels(names: &[LabelName]) -> Result<Vec<String>, StoreError> {
    let mut unique = BTreeSet::new();
    for raw in names {
        unique.insert(normalize_label_single(&raw.0)?);
    }
    if unique.len() > MAX_LABELS {
        return Err(StoreError::BadRequest(format!(
            "a ticket has at most {MAX_LABELS} labels"
        )));
    }
    Ok(unique.into_iter().collect())
}
