use super::places::PlaceMap;
use crate::store::StoreError;
use crate::tickets::contract::{CloseReason, TicketState, TicketUpdateKind};
use crate::tickets::news::WORKSPACE_GONE;
use crate::tickets::store::{NewUpdate, insert_update_tx};
use crate::tickets::text::{
    close_to_str, colour_to_str, is_valid_label_raw, state_to_str, str_to_close, str_to_colour,
};
use rusqlite::{Connection, Row, params, types::FromSql};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

struct LegacyTicket {
    id: i64,
    place_key: String,
    place_label: String,
    title: String,
    body: String,
    state: TicketState,
    rank: Option<i64>,
    filed_by: String,
    branch: Option<String>,
    pull: Option<String>,
    closed_as: Option<CloseReason>,
    parent: Option<i64>,
    created_at: i64,
    updated_at: i64,
}

struct LegacyLog {
    id: i64,
    ticket_id: i64,
    kind: String,
    author: String,
    text: String,
    at: i64,
}

struct LegacyNote {
    id: i64,
    ticket_id: i64,
    author: String,
    body: String,
    at: i64,
}

pub(super) fn refuse_claims(src: &Connection) -> Result<(), String> {
    let mut stmt = src
        .prepare("SELECT id, repo, holder FROM tickets WHERE state = 'claimed' ORDER BY id ASC")
        .map_err(|e| format!("read legacy claimed tickets: {e}"))?;
    let claims = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| format!("query legacy claimed tickets: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("decode legacy claimed tickets: {e}"))?;

    if claims.is_empty() {
        return Ok(());
    }

    let mut msg = String::from("claimed tickets must be drained before migration:");
    for (id, place, holder) in claims {
        let place_q = quote_terminal(&place);
        let holder_q = match holder.as_deref() {
            Some(h) => quote_terminal(h),
            None => "null".to_string(),
        };
        let _ = write!(msg, "\n#{id} place={place_q} holder={holder_q}");
    }
    Err(msg)
}

fn quote_terminal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if is_terminal_escape(c) => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(super) fn is_terminal_escape(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
        )
}

pub(super) fn copy(tx: &Connection, src: &Connection, place_map: &PlaceMap) -> Result<(), String> {
    let tickets = load_tickets(src, place_map)?;
    let ticket_index: HashMap<i64, usize> = tickets
        .iter()
        .enumerate()
        .map(|(idx, t)| (t.id, idx))
        .collect();

    validate_parents(&tickets, &ticket_index)?;
    insert_tickets(tx, &tickets)?;
    copy_labels(tx, src, &ticket_index)?;
    copy_waits(tx, src, &ticket_index)?;
    copy_history(tx, src, &tickets, &ticket_index)?;
    Ok(())
}

fn load_tickets(src: &Connection, place_map: &PlaceMap) -> Result<Vec<LegacyTicket>, String> {
    let mut stmt = src
        .prepare(
            "SELECT id, repo, repoLabel, title, body, state, rank, filedBy, holder,
                    branch, pull, closedAs, parent, noted, created, updated
             FROM tickets ORDER BY id ASC",
        )
        .map_err(|e| format!("read legacy tickets: {e}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|e| format!("query legacy tickets: {e}"))?;

    let mut out = Vec::new();
    while let Some(r) = rows
        .next()
        .map_err(|e| format!("read legacy ticket row: {e}"))?
    {
        let id: i64 = r.get(0).map_err(|e| format!("decode ticket id: {e}"))?;
        super::safe_id(id, "ticket")?;
        let raw_place_key: String = column(r, id, "repo")?;
        let place_label: String = column(r, id, "repoLabel")?;
        let title: String = column(r, id, "title")?;
        let body: String = column(r, id, "body")?;
        let raw_state: String = column(r, id, "state")?;
        let rank = column(r, id, "rank")?;
        let filed_by: String = column(r, id, "filedBy")?;
        let holder: Option<String> = column(r, id, "holder")?;
        let branch = column(r, id, "branch")?;
        let pull = column(r, id, "pull")?;
        let raw_closed_as: Option<String> = column(r, id, "closedAs")?;
        let parent = column(r, id, "parent")?;
        let noted: i64 = column(r, id, "noted")?;
        let created_at = column(r, id, "created")?;
        let updated_at = column(r, id, "updated")?;

        let state = match raw_state.as_str() {
            "new" => TicketState::New,
            "ready" => TicketState::Ready,
            "done" => TicketState::Done,
            "closed" => TicketState::Closed,
            _ => return Err(format!("invalid ticket #{id}: unsupported state")),
        };
        let closed_as = match raw_closed_as.as_deref() {
            Some(raw) => Some(
                str_to_close(raw)
                    .map_err(|_| format!("invalid ticket #{id}: unsupported close reason"))?,
            ),
            None => None,
        };
        if state == TicketState::Closed && closed_as.is_none() {
            return Err(format!(
                "invalid ticket #{id}: closed ticket missing close reason"
            ));
        }
        if state != TicketState::Closed && closed_as.is_some() {
            return Err(format!(
                "invalid ticket #{id}: open ticket has close reason"
            ));
        }
        if noted != 0 && noted != 1 {
            return Err(format!("invalid ticket #{id}: invalid noted flag"));
        }
        if raw_place_key.trim().is_empty()
            || place_label.trim().is_empty()
            || title.is_empty()
            || body.is_empty()
            || filed_by.trim().is_empty()
        {
            return Err(format!(
                "invalid ticket #{id}: required text field is empty"
            ));
        }
        let place_key = place_map.ticket_place(&raw_place_key)?.to_owned();
        if holder.as_deref().is_some_and(str::is_empty) {
            return Err(format!("invalid ticket #{id}: empty holder"));
        }
        if matches!(state, TicketState::New | TicketState::Ready) && holder.is_some() {
            return Err(format!(
                "invalid ticket #{id}: {} ticket cannot have a holder",
                state_to_str(state)
            ));
        }
        out.push(LegacyTicket {
            id,
            place_key,
            place_label,
            title,
            body,
            state,
            rank,
            filed_by,
            branch,
            pull,
            closed_as,
            parent,
            created_at,
            updated_at,
        });
    }
    Ok(out)
}

fn column<T: FromSql>(row: &Row<'_>, id: i64, name: &str) -> Result<T, String> {
    row.get(name)
        .map_err(|e| format!("decode ticket #{id} {name}: {e}"))
}

fn validate_parents(
    tickets: &[LegacyTicket],
    ticket_index: &HashMap<i64, usize>,
) -> Result<(), String> {
    for t in tickets {
        let Some(pid) = t.parent else { continue };
        if pid == t.id {
            return Err(format!(
                "invalid ticket #{}: cannot be its own parent",
                t.id
            ));
        }
        let Some(&pidx) = ticket_index.get(&pid) else {
            return Err(format!("invalid ticket #{}: missing parent #{pid}", t.id));
        };
        let parent = &tickets[pidx];
        if parent.place_key != t.place_key {
            return Err(format!(
                "invalid ticket #{}: parent #{pid} is in another place",
                t.id
            ));
        }
        if parent.parent.is_some() {
            return Err(format!(
                "invalid ticket #{}: parent #{pid} is itself under a parent",
                t.id
            ));
        }
        if parent.state == TicketState::Closed && t.state != TicketState::Closed {
            return Err(format!(
                "invalid ticket #{}: open child of closed parent #{pid}",
                t.id
            ));
        }
    }
    Ok(())
}

fn insert_tickets(tx: &Connection, tickets: &[LegacyTicket]) -> Result<(), String> {
    {
        let mut insert = tx
            .prepare(
                "INSERT INTO tickets (
                    id, place_key, place_label, title, body, state, rank, filed_by,
                    holder, holder_flight, assigned_to, claimed_at, branch, pull,
                    closed_as, parent, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11, ?12, ?13, ?14, NULL, ?15, ?16)",
            )
            .map_err(|e| format!("prepare ticket insert: {e}"))?;
        for t in tickets {
            // Done and closed tickets carry no holder; legacy holder names remain in ticket_updates history.
            insert
                .execute(params![
                    t.id,
                    t.place_key,
                    t.place_label,
                    t.title,
                    t.body,
                    state_to_str(t.state),
                    t.rank,
                    t.filed_by,
                    Option::<&str>::None,
                    Option::<&str>::None,
                    Option::<i64>::None,
                    t.branch,
                    t.pull,
                    t.closed_as.map(close_to_str),
                    t.created_at,
                    t.updated_at,
                ])
                .map_err(|e| format!("insert ticket #{}: {e}", t.id))?;
        }
    }

    // Restore parent links after all ticket IDs exist so a child with a lower ID than its parent satisfies the FK.
    let mut set_parent = tx
        .prepare("UPDATE tickets SET parent = ?1 WHERE id = ?2")
        .map_err(|e| format!("prepare ticket parent update: {e}"))?;
    for t in tickets {
        if let Some(pid) = t.parent {
            set_parent
                .execute(params![pid, t.id])
                .map_err(|e| format!("set parent #{pid} on ticket #{}: {e}", t.id))?;
        }
    }
    Ok(())
}

fn copy_labels(
    tx: &Connection,
    src: &Connection,
    ticket_index: &HashMap<i64, usize>,
) -> Result<(), String> {
    let mut palette = HashSet::new();
    {
        let mut stmt = src
            .prepare("SELECT name, colour FROM labels ORDER BY name ASC")
            .map_err(|e| format!("read legacy labels: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("query legacy labels: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("decode legacy labels: {e}"))?;

        let mut insert = tx
            .prepare("INSERT INTO labels (name, colour) VALUES (?1, ?2)")
            .map_err(|e| format!("prepare label insert: {e}"))?;
        for (idx, (name, raw_colour)) in rows.into_iter().enumerate() {
            if !is_valid_label_raw(&name) {
                return Err(format!(
                    "invalid label row #{}: unsupported label name",
                    idx + 1
                ));
            }
            let colour = str_to_colour(&raw_colour)
                .map_err(|_| format!("invalid label row #{}: unsupported colour", idx + 1))?;
            insert
                .execute(params![name, colour_to_str(colour)])
                .map_err(|e| format!("insert label row #{}: {e}", idx + 1))?;
            palette.insert(name);
        }
    }

    let mut stmt = src
        .prepare("SELECT ticket, label FROM tagged ORDER BY ticket ASC, label ASC")
        .map_err(|e| format!("read legacy ticket labels: {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| format!("query legacy ticket labels: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("decode legacy ticket labels: {e}"))?;

    let mut insert = tx
        .prepare("INSERT INTO ticket_labels (ticket_id, label) VALUES (?1, ?2)")
        .map_err(|e| format!("prepare ticket label insert: {e}"))?;
    for (ticket_id, label) in rows {
        if !ticket_index.contains_key(&ticket_id) {
            return Err(format!(
                "invalid ticket label: references missing ticket #{ticket_id}"
            ));
        }
        if !palette.contains(&label) {
            return Err(format!(
                "invalid ticket label on ticket #{ticket_id}: label missing from palette"
            ));
        }
        insert
            .execute(params![ticket_id, label])
            .map_err(|e| format!("insert ticket label on ticket #{ticket_id}: {e}"))?;
    }
    Ok(())
}

fn copy_waits(
    tx: &Connection,
    src: &Connection,
    ticket_index: &HashMap<i64, usize>,
) -> Result<(), String> {
    let mut stmt = src
        .prepare("SELECT ticket, waitsFor FROM waits ORDER BY ticket ASC, waitsFor ASC")
        .map_err(|e| format!("read legacy waits: {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
        .map_err(|e| format!("query legacy waits: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("decode legacy waits: {e}"))?;

    let mut insert = tx
        .prepare("INSERT INTO ticket_waits (ticket_id, waits_for) VALUES (?1, ?2)")
        .map_err(|e| format!("prepare wait insert: {e}"))?;
    for (ticket_id, waits_for) in rows {
        if ticket_id == waits_for {
            return Err(format!(
                "invalid wait: ticket #{ticket_id} waits for itself"
            ));
        }
        if !ticket_index.contains_key(&ticket_id) {
            return Err(format!(
                "invalid wait: references missing ticket #{ticket_id}"
            ));
        }
        if !ticket_index.contains_key(&waits_for) {
            return Err(format!(
                "invalid wait on ticket #{ticket_id}: references missing ticket #{waits_for}"
            ));
        }
        insert
            .execute(params![ticket_id, waits_for])
            .map_err(|e| format!("insert wait #{ticket_id} -> #{waits_for}: {e}"))?;
    }
    Ok(())
}

fn copy_history(
    tx: &Connection,
    src: &Connection,
    tickets: &[LegacyTicket],
    ticket_index: &HashMap<i64, usize>,
) -> Result<(), String> {
    let mut logs_by_ticket: HashMap<i64, Vec<LegacyLog>> = HashMap::new();
    {
        let mut stmt = src
            .prepare(
                "SELECT id, ticket, kind, author, text, at FROM log ORDER BY ticket ASC, id ASC",
            )
            .map_err(|e| format!("read legacy log: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(LegacyLog {
                    id: r.get(0)?,
                    ticket_id: r.get(1)?,
                    kind: r.get(2)?,
                    author: r.get(3)?,
                    text: r.get(4)?,
                    at: r.get(5)?,
                })
            })
            .map_err(|e| format!("query legacy log: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("decode legacy log: {e}"))?;
        for row in rows {
            if !ticket_index.contains_key(&row.ticket_id) {
                return Err(format!(
                    "invalid log #{}: references missing ticket #{}",
                    row.id, row.ticket_id
                ));
            }
            logs_by_ticket.entry(row.ticket_id).or_default().push(row);
        }
    }

    let mut notes_by_ticket: HashMap<i64, Vec<LegacyNote>> = HashMap::new();
    {
        let mut stmt = src
            .prepare("SELECT id, ticket, author, body, at FROM notes ORDER BY ticket ASC, at ASC, id ASC")
            .map_err(|e| format!("read legacy notes: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(LegacyNote {
                    id: r.get(0)?,
                    ticket_id: r.get(1)?,
                    author: r.get(2)?,
                    body: r.get(3)?,
                    at: r.get(4)?,
                })
            })
            .map_err(|e| format!("query legacy notes: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("decode legacy notes: {e}"))?;
        for row in rows {
            if !ticket_index.contains_key(&row.ticket_id) {
                return Err(format!(
                    "invalid note #{}: references missing ticket #{}",
                    row.id, row.ticket_id
                ));
            }
            notes_by_ticket.entry(row.ticket_id).or_default().push(row);
        }
    }

    for ticket in tickets {
        let logs = logs_by_ticket.remove(&ticket.id).unwrap_or_default();
        let notes = notes_by_ticket.remove(&ticket.id).unwrap_or_default();
        if logs.first().map(|l| l.kind.as_str()) != Some("filed")
            || logs[1..].iter().any(|l| l.kind == "filed")
        {
            return Err(format!(
                "invalid ticket #{}: must have one initial filed log entry",
                ticket.id
            ));
        }

        let mut state = TicketState::New;
        let mut holder: Option<String> = None;
        let mut last_closed_as = None;
        let mut next_note = 0;

        for entry in &logs {
            if entry.kind != "filed" {
                while next_note < notes.len() && notes[next_note].at <= entry.at {
                    insert_note_update(tx, ticket.id, state, &notes[next_note])?;
                    next_note += 1;
                }
            }
            let projected = project_log_entry(entry, state, holder.as_deref())?;
            state = projected.state;
            holder = projected.next_holder;
            last_closed_as = projected.closed_as;
            insert_update_tx(
                tx,
                NewUpdate {
                    ticket_id: ticket.id,
                    state,
                    kind: projected.kind,
                    author: &projected.author,
                    text: &projected.caption,
                    branch: None,
                    pull: None,
                    closed_as: projected.closed_as,
                    at: entry.at,
                },
            )
            .map_err(|e| format_store_err("insert log update", ticket.id, e))?;
        }
        if state != ticket.state {
            return Err(format!(
                "invalid ticket #{}: history ends {} but ticket is {}",
                ticket.id,
                state_to_str(state),
                state_to_str(ticket.state)
            ));
        }
        if last_closed_as != ticket.closed_as {
            return Err(format!(
                "invalid ticket #{}: history ends closed ({}) but ticket is closed ({})",
                ticket.id,
                last_closed_as.map_or("none", close_to_str),
                ticket.closed_as.map_or("none", close_to_str)
            ));
        }
        for note in &notes[next_note..] {
            insert_note_update(tx, ticket.id, state, note)?;
        }
    }
    Ok(())
}

fn insert_note_update(
    tx: &Connection,
    ticket_id: i64,
    state: TicketState,
    note: &LegacyNote,
) -> Result<(), String> {
    insert_update_tx(
        tx,
        NewUpdate {
            ticket_id,
            state,
            kind: TicketUpdateKind::Note,
            author: &note.author,
            text: &note.body,
            branch: None,
            pull: None,
            closed_as: None,
            at: note.at,
        },
    )
    .map_err(|e| format_store_err("insert note update", ticket_id, e))?;
    Ok(())
}

struct ProjectedLog {
    state: TicketState,
    kind: TicketUpdateKind,
    next_holder: Option<String>,
    author: String,
    caption: String,
    closed_as: Option<CloseReason>,
}

fn project_log_entry(
    entry: &LegacyLog,
    current_state: TicketState,
    current_holder: Option<&str>,
) -> Result<ProjectedLog, String> {
    let mut closed_as = None;
    let state = match entry.kind.as_str() {
        "filed" => TicketState::New,
        "promoted" | "released" | "let go" => TicketState::Ready,
        "claimed" => TicketState::Claimed,
        "done" => TicketState::Done,
        "given" | "sent back" => current_state,
        "closed" => {
            closed_as = Some(str_to_close(&entry.text).map_err(|_| {
                format!(
                    "invalid log #{} on ticket #{}: unsupported close reason",
                    entry.id, entry.ticket_id
                )
            })?);
            TicketState::Closed
        }
        _ => {
            return Err(format!(
                "invalid log #{} on ticket #{}: unsupported kind",
                entry.id, entry.ticket_id
            ));
        }
    };
    let (author, caption) = match entry.kind.as_str() {
        "filed" | "promoted" | "claimed" | "done" => (entry.author.clone(), entry.text.clone()),
        "closed" => (entry.author.clone(), String::new()),
        "given" | "sent back" => {
            let space = entry
                .author
                .split_once('/')
                .map(|(space, _)| space)
                .filter(|space| !space.trim().is_empty())
                .ok_or_else(|| {
                    format!(
                        "invalid log #{} on ticket #{}: {} recipient missing space prefix",
                        entry.id, entry.ticket_id, entry.kind
                    )
                })?;
            let mut caption = format!("{} to {}", entry.kind, entry.author);
            if !entry.text.is_empty() {
                caption.push_str(": ");
                caption.push_str(&entry.text);
            }
            (format!("controller:{space}"), caption)
        }
        "released" | "let go" => {
            let mut caption = entry.kind.clone();
            if !entry.text.is_empty() {
                caption.push_str(": ");
                caption.push_str(&entry.text);
            }
            (entry.author.clone(), caption)
        }
        _ => unreachable!("validated above"),
    };
    let (kind, next_holder) = match entry.kind.as_str() {
        "filed" => (TicketUpdateKind::Filed, None),
        "promoted" => (TicketUpdateKind::Promote, None),
        "claimed" => {
            let is_takeover = matches!(current_state, TicketState::Claimed | TicketState::Blocked)
                && current_holder != Some(entry.author.as_str());
            (
                if is_takeover {
                    TicketUpdateKind::Takeover
                } else {
                    TicketUpdateKind::Claim
                },
                Some(entry.author.clone()),
            )
        }
        "done" => (TicketUpdateKind::Done, None),
        "given" | "sent back" => (TicketUpdateKind::Note, current_holder.map(str::to_string)),
        "let go" => (TicketUpdateKind::Release, None),
        "released" => {
            let kind = if current_state == TicketState::Done {
                TicketUpdateKind::Return
            } else if entry.author.starts_with("controller:")
                && entry.text.starts_with(WORKSPACE_GONE)
            {
                TicketUpdateKind::ReleaseWorkspaceGone
            } else {
                TicketUpdateKind::ReleaseSessionEnd
            };
            (kind, None)
        }
        "closed" => (TicketUpdateKind::Close, None),
        _ => unreachable!("validated above"),
    };
    Ok(ProjectedLog {
        state,
        kind,
        next_holder,
        author,
        caption,
        closed_as,
    })
}

fn format_store_err(op: &str, ticket_id: i64, err: StoreError) -> String {
    let detail = match err {
        StoreError::BadRequest(m)
        | StoreError::Forbidden(m)
        | StoreError::NotFound(m)
        | StoreError::Conflict(m)
        | StoreError::Internal(m) => m,
    };
    format!("{op} for ticket #{ticket_id}: {detail}")
}

#[cfg(test)]
mod tests;
