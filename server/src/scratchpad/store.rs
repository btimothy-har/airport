use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::scratchpad::contract::{
    CreateScratchpadEntryRequest, ScratchpadEntry, ScratchpadEventData, ScratchpadListResponse,
    TakeUpScratchpadResponse,
};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use regex::Regex;
use rusqlite::{ErrorCode, OptionalExtension, params, types::Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use tokio::sync::broadcast;
use unicode_normalization::UnicodeNormalization;

pub const MAX_ENTRY_LENGTH: usize = 1000;
pub const MAX_EVIDENCE_LENGTH: usize = 3000;
pub const MAX_STANDING: i64 = 50;
pub const DEFAULT_LIMIT: i64 = 10;
pub const MAX_LIMIT: i64 = 50;
pub const MAX_GET: usize = 10;
pub const MAX_QUERY: usize = 200;
pub const MAX_REASON: usize = 200;
/// Upper bound for explicit importer IDs: JS `Number.MAX_SAFE_INTEGER` (2^53 - 1), preventing
/// AUTOINCREMENT exhaustion and precision loss in TypeScript clients.
pub const MAX_IMPORT_ID: i64 = (1_i64 << 53) - 1;

pub const SCRATCHPAD_DDL: &str = "
CREATE TABLE IF NOT EXISTS scratchpad_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    standing_rule INTEGER NOT NULL DEFAULT 0,
    struck_at INTEGER,
    reason TEXT,
    evidence TEXT
);
CREATE INDEX IF NOT EXISTS idx_scratchpad_entries_tower ON scratchpad_entries (tower_id);";

const SELECT_COLS: &str = "id, tower_id, text, at, standing_rule, struck_at, reason, evidence";

static NON_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").expect("valid word split regex"));

fn row_to_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<ScratchpadEntry> {
    Ok(ScratchpadEntry {
        id: r.get(0)?,
        tower_id: r.get(1)?,
        text: r.get(2)?,
        at: r.get(3)?,
        standing_rule: r.get::<_, i64>(4)? != 0,
        struck_at: r.get(5)?,
        reason: r.get(6)?,
        evidence: r.get(7)?,
    })
}

/// NFKD decomposition with Unicode combining marks stripped, lower-cased, and split on anything
/// that is not a Unicode letter (`\p{L}`) or Unicode number (`\p{N}`).
fn words_of(text: &str) -> Vec<String> {
    let folded = text
        .nfkd()
        .filter(|&c| !unicode_normalization::char::is_combining_mark(c))
        .collect::<String>()
        .to_lowercase();
    NON_WORD_RE
        .split(&folded)
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

/// Whether `a` and `b` are within `max` insertions, deletions, replacements, or adjacent swaps.
fn near(a: &[char], b: &[char], max: usize) -> bool {
    if a.len().abs_diff(b.len()) > max {
        return false;
    }
    let mut rows = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for i in 0..=a.len() {
        for j in 0..=b.len() {
            if i == 0 || j == 0 {
                rows[i][j] = i + j;
                continue;
            }
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut d = (rows[i - 1][j] + 1)
                .min(rows[i][j - 1] + 1)
                .min(rows[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d = d.min(rows[i - 2][j - 2] + 1);
            }
            rows[i][j] = d;
        }
    }
    rows[a.len()][b.len()] <= max
}

fn word_score(query: &str, word: &str) -> u32 {
    if query == word {
        return 4;
    }
    let a: Vec<char> = query.chars().collect();
    let b: Vec<char> = word.chars().collect();
    if a.len() < 3
        || b.len() < 3
        || a.iter().any(|c| c.is_numeric())
        || b.iter().any(|c| c.is_numeric())
    {
        return 0;
    }
    if word.starts_with(query) {
        return 3;
    }
    if word.contains(query) {
        return 2;
    }
    let shared_prefix = a.len() >= 4 && b.len() >= 4 && a[..4] == b[..4];
    let max_edits = if a.len() >= 8 { 2 } else { 1 };
    if shared_prefix || near(&a, &b, max_edits) {
        1
    } else {
        0
    }
}

pub fn score(query: &str, text: &str) -> u32 {
    let words = words_of(text);
    words_of(query)
        .iter()
        .map(|q| words.iter().map(|w| word_score(q, w)).max().unwrap_or(0))
        .sum()
}

pub struct FindQuery<'a> {
    pub text: Option<&'a str>,
    pub standing_rule: bool,
    pub struck: bool,
    pub limit: i64,
}

pub enum TakeUpOutcome {
    Moved(TakeUpScratchpadResponse),
    Forbidden(String),
}

enum ScratchpadScope {
    Place(String),
    Tower(String),
}

impl ScratchpadScope {
    fn resolve(conn: &rusqlite::Connection, tower_id: &str) -> Result<Self, StoreError> {
        let place: Option<String> = conn
            .query_row(
                "SELECT place_key FROM towers WHERE id = ?1",
                params![tower_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        Ok(match place {
            Some(place_key) => Self::Place(place_key),
            None => Self::Tower(tower_id.to_string()),
        })
    }

    fn where_sql(&self) -> &'static str {
        match self {
            Self::Place(_) => "tower_id IN (SELECT id FROM towers WHERE place_key = ?1)",
            Self::Tower(_) => "tower_id = ?1",
        }
    }

    fn param(&self) -> &str {
        match self {
            Self::Place(p) => p,
            Self::Tower(t) => t,
        }
    }
}

pub fn create_entry(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: CreateScratchpadEntryRequest,
) -> Result<ScratchpadEntry, StoreError> {
    if let Some(id) = req.id
        && !(1..=MAX_IMPORT_ID).contains(&id)
    {
        return Err(StoreError::BadRequest(format!(
            "entry id must be between 1 and {MAX_IMPORT_ID}"
        )));
    }
    let trimmed = req.text.trim().to_string();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_ENTRY_LENGTH {
        return Err(StoreError::BadRequest(format!(
            "an entry needs a text of 1 to {MAX_ENTRY_LENGTH} characters"
        )));
    }
    let proof = match req.evidence {
        Some(raw) => {
            let t = raw.trim().to_string();
            let elen = t.chars().count();
            if elen == 0 || elen > MAX_EVIDENCE_LENGTH {
                return Err(StoreError::BadRequest(format!(
                    "evidence is 1 to {MAX_EVIDENCE_LENGTH} characters"
                )));
            }
            Some(t)
        }
        None => None,
    };

    let at = now_ms();
    let cfg = store.cfg();
    let standing_flag = i64::from(req.standing_rule);

    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let scope = ScratchpadScope::resolve(&tx, tower_id)?;
        let standing: i64 = tx
            .query_row(
                &format!(
                    "SELECT COUNT(*) FROM scratchpad_entries WHERE {} AND struck_at IS NULL",
                    scope.where_sql()
                ),
                params![scope.param()],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if standing >= MAX_STANDING {
            return Err(StoreError::Conflict(format!(
                "{MAX_STANDING} entries stand: strike the ones that are done first"
            )));
        }

        let entry = match tx.query_row(
            &format!(
                "INSERT INTO scratchpad_entries (id, tower_id, text, at, standing_rule, evidence)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 RETURNING {SELECT_COLS}"
            ),
            params![req.id, tower_id, trimmed, at, standing_flag, proof],
            row_to_entry,
        ) {
            Ok(e) => e,
            Err(rusqlite::Error::SqliteFailure(e, _))
                if e.code == ErrorCode::ConstraintViolation =>
            {
                return Err(StoreError::Conflict(format!(
                    "entry S{} already exists",
                    req.id.unwrap_or_default()
                )));
            }
            Err(e) => return Err(internal(e)),
        };

        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::ScratchpadUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::ScratchpadUpdated(ScratchpadEventData {
                tower_id: tower_id.to_string(),
                entry_id: entry.id,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);

        Ok(entry)
    })
}

pub fn find_entries(
    store: &Store,
    tower_id: &str,
    query: FindQuery<'_>,
) -> Result<ScratchpadListResponse, StoreError> {
    if query.limit < 1 || query.limit > MAX_LIMIT {
        return Err(StoreError::BadRequest(format!("limit is 1 to {MAX_LIMIT}")));
    }
    if let Some(t) = query.text
        && t.chars().count() > MAX_QUERY
    {
        return Err(StoreError::BadRequest(format!(
            "a search text is at most {MAX_QUERY} characters"
        )));
    }

    let rows = store.with_conn(|conn| {
        let scope = ScratchpadScope::resolve(conn, tower_id)?;
        let mut sql = format!(
            "SELECT {SELECT_COLS} FROM scratchpad_entries WHERE {}",
            scope.where_sql()
        );
        if !query.struck {
            sql.push_str(" AND struck_at IS NULL");
        }
        if query.standing_rule {
            sql.push_str(" AND standing_rule = 1");
        }
        sql.push_str(" ORDER BY id DESC");
        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let items = stmt
            .query_map(params![scope.param()], row_to_entry)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(items)
    })?;

    let mut matched: Vec<ScratchpadEntry> = match query.text {
        None => rows,
        Some(text) => {
            let mut scored: Vec<(ScratchpadEntry, u32)> = rows
                .into_iter()
                .filter_map(|entry| {
                    let s = score(text, &entry.text);
                    (s > 0).then_some((entry, s))
                })
                .collect();
            // Rows arrive newest first (`id DESC`) and Rust's `sort_by_key` is stable, so ties stay newest first.
            scored.sort_by_key(|a| std::cmp::Reverse(a.1));
            scored.into_iter().map(|(e, _)| e).collect()
        }
    };

    let limit = query.limit as usize;
    let more = matched.len().saturating_sub(limit) as i64;
    matched.truncate(limit);
    for entry in &mut matched {
        entry.evidence = None;
    }

    Ok(ScratchpadListResponse {
        entries: matched,
        more,
    })
}

pub fn get_entries(
    store: &Store,
    tower_id: &str,
    ids: &[i64],
) -> Result<ScratchpadListResponse, StoreError> {
    if ids.is_empty() || ids.len() > MAX_GET {
        return Err(StoreError::BadRequest(format!(
            "get takes 1 to {MAX_GET} entries"
        )));
    }
    let mut seen = HashSet::with_capacity(ids.len());
    let mut unique = Vec::with_capacity(ids.len());
    for &id in ids {
        if id < 1 {
            return Err(StoreError::BadRequest(
                "entry id must be a positive integer".into(),
            ));
        }
        if seen.insert(id) {
            unique.push(id);
        }
    }

    let placeholders: String = (0..unique.len())
        .map(|i| format!("?{}", i + 2))
        .collect::<Vec<_>>()
        .join(", ");

    let mut found: HashMap<i64, ScratchpadEntry> = store.with_conn(|conn| {
        let scope = ScratchpadScope::resolve(conn, tower_id)?;
        let sql = format!(
            "SELECT {SELECT_COLS} FROM scratchpad_entries WHERE {} AND id IN ({placeholders})",
            scope.where_sql()
        );
        let mut bound: Vec<Value> = Vec::with_capacity(unique.len() + 1);
        bound.push(Value::Text(scope.param().to_string()));
        for &id in &unique {
            bound.push(Value::Integer(id));
        }
        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bound), row_to_entry)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows.into_iter().map(|e| (e.id, e)).collect())
    })?;

    let entries = unique
        .into_iter()
        .filter_map(|id| found.remove(&id))
        .collect();
    Ok(ScratchpadListResponse { entries, more: 0 })
}

pub fn all_entries(store: &Store, tower_id: &str) -> Result<ScratchpadListResponse, StoreError> {
    let entries = store.with_conn(|conn| {
        let scope = ScratchpadScope::resolve(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SELECT_COLS} FROM scratchpad_entries WHERE {} ORDER BY id ASC",
                scope.where_sql()
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![scope.param()], row_to_entry)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    })?;
    Ok(ScratchpadListResponse { entries, more: 0 })
}

pub fn strike_entry(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    entry_id: i64,
    reason: &str,
) -> Result<Option<ScratchpadEntry>, StoreError> {
    let why = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = why.chars().count();
    if len == 0 || len > MAX_REASON {
        return Err(StoreError::BadRequest(format!(
            "a strike needs a reason of 1 to {MAX_REASON} characters"
        )));
    }
    let at = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let scope = ScratchpadScope::resolve(&tx, tower_id)?;
        let existing = tx
            .query_row(
                &format!(
                    "SELECT {SELECT_COLS} FROM scratchpad_entries WHERE {} AND id = ?2",
                    scope.where_sql()
                ),
                params![scope.param(), entry_id],
                row_to_entry,
            )
            .optional()
            .map_err(internal)?;
        let Some(mut entry) = existing else {
            return Ok(None);
        };
        if entry.struck_at.is_some() {
            return Err(StoreError::Conflict(format!(
                "S{entry_id} is struck already"
            )));
        }
        tx.execute(
            "UPDATE scratchpad_entries SET struck_at = ?1, reason = ?2 WHERE id = ?3",
            params![at, why, entry_id],
        )
        .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::ScratchpadUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::ScratchpadUpdated(ScratchpadEventData {
                tower_id: tower_id.to_string(),
                entry_id,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);

        entry.struck_at = Some(at);
        entry.reason = Some(why);
        Ok(Some(entry))
    })
}

pub fn take_up(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    to_tower_id: &str,
    from_tower_id: &str,
) -> Result<TakeUpOutcome, StoreError> {
    let from = from_tower_id.trim();
    if from.is_empty() || from == to_tower_id {
        return Err(StoreError::BadRequest(
            "from_tower_id must be a non-empty tower id different from the destination".into(),
        ));
    }
    let at = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let to_tower: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT place_key, taken_from FROM towers WHERE id = ?1",
                params![to_tower_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let from_place: Option<String> = tx
            .query_row(
                "SELECT place_key FROM towers WHERE id = ?1",
                params![from],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        match (to_tower, from_place) {
            (Some((to_place, Some(taken_from))), Some(from_place))
                if to_place == from_place && taken_from == from => {}
            _ => {
                return Ok(TakeUpOutcome::Forbidden(
                    "destination tower is not authorized to take up from that tower".into(),
                ));
            }
        }
        let dest_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM scratchpad_entries WHERE tower_id = ?1",
                params![to_tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if dest_count > 0 {
            return Err(StoreError::Conflict(
                "destination tower already has scratchpad entries".into(),
            ));
        }
        let moved = tx
            .execute(
                "UPDATE scratchpad_entries SET tower_id = ?1 WHERE tower_id = ?2",
                params![to_tower_id, from],
            )
            .map_err(internal)? as i64;
        let event = if moved > 0 {
            let max_id: i64 = tx
                .query_row(
                    "SELECT MAX(id) FROM scratchpad_entries WHERE tower_id = ?1",
                    params![to_tower_id],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            Some(insert_event_tx(
                &tx,
                cfg,
                EventType::ScratchpadUpdated,
                Some(to_tower_id.to_string()),
                at,
                ServerEventData::ScratchpadUpdated(ScratchpadEventData {
                    tower_id: to_tower_id.to_string(),
                    entry_id: max_id,
                }),
            )?)
        } else {
            None
        };
        tx.commit().map_err(internal)?;
        if let Some(ev) = event {
            let _ = events_tx.send(ev);
        }
        Ok(TakeUpOutcome::Moved(TakeUpScratchpadResponse { moved }))
    })
}

#[cfg(test)]
mod tests {
    use super::score;

    #[test]
    fn fuzzy_matcher_parity() {
        let wait = "Waiting for kestrel-42's report on #12 before I propose the landing order for #12 and #14.";
        let merge =
            "Merge a pull request that only changes docs once its checks pass, without asking.";
        let retry = "Raise the retry limit before the release.";
        let sentences = "Show the user the prompt sentences before merging.";

        assert_eq!(score("landing order", wait), 8);
        assert_eq!(score("order", wait), 4);
        assert_eq!(score("land", wait), 3);
        assert_eq!(score("ndin", wait), 2);
        assert_eq!(score("lndin", wait), 0);
        assert_eq!(score("WAITING pull-request", wait), 4);
        assert_eq!(score("réport", wait), 4);
        assert_eq!(score("re\u{0301}port", wait), 4);
        assert_eq!(score("zzz", wait), 0);
        assert_eq!(score("", wait), 0);
        assert_eq!(score("on", wait), 4);
        assert_eq!(score("or", wait), 0);

        // NFKD parity beyond Latin é: non-decomposable stroke, Greek, Cyrillic, Vietnamese, compatibility forms.
        assert_eq!(score("ost", "øst"), 1);
        assert_eq!(score("αθηνα", "Αθήνα"), 4);
        assert_eq!(score("иод", "йод"), 4);
        assert_eq!(score("pho", "phở"), 4);
        assert_eq!(score("report", "ｒｅｐｏｒｔ"), 4);
        assert_eq!(score("fix", "ﬁx"), 4);

        // Shared 4-letter prefix ("merg") and adjacent swap / typo rules.
        assert_eq!(score("mrege", merge), 1);
        assert_eq!(score("limt", retry), 1);
        assert_eq!(score("merging", sentences), 4);
        assert_eq!(score("merging", merge), 1);
        assert_eq!(score("sentances", sentences), 1);

        // Numbers and words containing digits match only identically.
        assert_eq!(score("s12", "replaced by S12"), 4);
        assert_eq!(score("s12", "replaced by S13"), 0);
        assert_eq!(score("abcd1", "abcd2 and abcd10"), 0);
        assert_eq!(score("12", wait), 4);
        assert_eq!(score("12", "Waiting for the report on #120."), 0);

        // 8+ char query word allows 2 typos without sharing a 4-letter prefix; shorter allows 1.
        assert_eq!(score("alephnats", "elephants"), 1);
        assert_eq!(score("alephnat", "elephant"), 1);
        assert_eq!(score("alephat", "elephant"), 0);
        assert_eq!(score("elephnat", "elephant"), 1);
    }
}
