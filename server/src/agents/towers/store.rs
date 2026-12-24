use crate::agents::flights::store::list_flights_conn;
use crate::agents::identities::store::ensure_controller_agent_tx;
use crate::agents::towers::contract::{
    FolderClaim, FolderClaimHolder, ScrubContextResponse, Tower, TowerCreatedEventData,
    UpdateTowerRequest,
};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::store::{
    Store, StoreError, TOWER_SELECT, internal, now_ms, row_to_tower, validate_workspace_id,
    workspace_conflict,
};
use crate::tickets::news::open_ticket_titles;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::collections::HashSet;
use tokio::sync::broadcast;

#[path = "store_status.rs"]
mod store_status;

pub use store_status::{ClockConfig, get_controller_inbox, get_tower_status};
pub(crate) use store_status::{clear_terminal_activity_marks, evaluate_flight_conditions};

pub(crate) fn require_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    conn.query_row("SELECT 1 FROM towers WHERE id = ?1", [tower_id], |r| {
        r.get::<_, i64>(0)
    })
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    Ok(())
}

fn tower_ended_at(conn: &Connection, tower_id: &str) -> Result<Option<Option<i64>>, StoreError> {
    conn.query_row(
        "SELECT ended_at FROM tower_state WHERE tower_id = ?1",
        [tower_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn require_active_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    match tower_ended_at(conn, tower_id)? {
        None => Err(StoreError::NotFound(format!(
            "tower '{tower_id}' not found"
        ))),
        Some(Some(_)) => Err(StoreError::Conflict(format!(
            "tower '{tower_id}' has ended"
        ))),
        Some(None) => Ok(()),
    }
}

pub(crate) fn require_tower_not_ended(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    if matches!(tower_ended_at(conn, tower_id)?, Some(Some(_))) {
        return Err(StoreError::Conflict(format!(
            "tower '{tower_id}' has ended"
        )));
    }
    Ok(())
}

fn tower_place_key(conn: &Connection, tower_id: &str) -> Result<String, StoreError> {
    conn.query_row(
        "SELECT place_key FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))
}

pub fn create_tower(
    store: &Store,
    req: crate::agents::towers::CreateTowerRequest,
    events_tx: &broadcast::Sender<ServerEvent>,
) -> Result<Tower, StoreError> {
    let id = crate::store::mint_tower_id()?;
    let place_key = crate::identifiers::validate_place_key("place_key", &req.place_key)
        .map_err(StoreError::BadRequest)?;
    let label = match req.label {
        Some(raw) => {
            let t = raw.trim().to_string();
            if t.is_empty() {
                return Err(StoreError::BadRequest("label must be non-empty".into()));
            }
            t
        }
        None => crate::identifiers::place_label_from_key(&place_key),
    };
    let workspace_id = req
        .workspace_id
        .as_deref()
        .map(validate_workspace_id)
        .transpose()?
        .map(str::to_owned);
    let repo_json = req
        .repo
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(internal)?;
    let reports_enabled = req.reports_enabled.unwrap_or(false);
    let at = now_ms();
    let (ctrl_term, ctrl_tab, ctrl_since, ctrl_launched) = match &req.controller {
        Some(ctrl) => (
            Some(ctrl.terminal.clone()),
            Some(ctrl.tab.clone()),
            ctrl.since,
            Some(ctrl.launched),
        ),
        None => (None, None, at, None),
    };
    let cfg = store.cfg();
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let active_exists: bool = tx
            .query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM towers t
                     JOIN tower_state ts ON ts.tower_id = t.id
                     WHERE t.place_key = ?1 AND ts.ended_at IS NULL
                 )",
                params![&place_key],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if active_exists {
            return Err(StoreError::Conflict(format!(
                "an active tower already exists for place '{place_key}'"
            )));
        }
        let newest = crate::tickets::news::newest_update_id(&tx)?;
        tx.execute(
            "INSERT INTO towers (id, place_key, label, created_log_cursor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![&id, &place_key, &label, newest, at],
        )
        .map_err(internal)?;
        if let Err(err) = tx.execute(
            "INSERT INTO tower_state (tower_id, workspace_id, space_folder, repo_json, reports_enabled, ended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
            params![
                &id,
                &workspace_id,
                &req.space_folder,
                &repo_json,
                i64::from(reports_enabled),
            ],
        ) {
            if let Some(conflict) = workspace_conflict(&err, workspace_id.as_deref()) {
                return Err(conflict);
            }
            return Err(internal(err));
        }
        let ctrl_agent_id = ensure_controller_agent_tx(
            &tx,
            &id,
            ctrl_term.as_deref(),
            ctrl_tab.as_deref(),
            ctrl_since,
        )?;
        if let Some(launched) = ctrl_launched {
            tx.execute(
                "UPDATE agent_state SET launched = ?2 WHERE agent_id = ?1",
                params![ctrl_agent_id.as_str(), launched],
            )
            .map_err(internal)?;
        }
        let tower = tx
            .query_row(&select_sql, params![&id], row_to_tower)
            .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::TowerCreated,
            Some(tower.id.clone()),
            at,
            ServerEventData::TowerCreated(TowerCreatedEventData::from(&tower)),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(tower)
    })
}

pub fn update_tower(
    store: &Store,
    tower_id: &str,
    req: UpdateTowerRequest,
) -> Result<Tower, StoreError> {
    // Tower place_key and label are immutable identity fields on `towers`.
    if req
        .space_folder
        .as_deref()
        .is_some_and(|s| s.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "space_folder must be non-empty".into(),
        ));
    }
    if let Some(repo) = &req.repo {
        if repo.folder == Some(true) {
            return Err(StoreError::BadRequest(
                "tower repo cannot be a folder place".into(),
            ));
        }
        if repo.key.trim().is_empty() || repo.label.trim().is_empty() || repo.main.trim().is_empty()
        {
            return Err(StoreError::BadRequest(
                "repo key, label, and main must be non-empty".into(),
            ));
        }
    }
    if let Some(ctrl) = &req.controller
        && (ctrl.terminal.trim().is_empty() || ctrl.tab.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "controller terminal and tab must be non-empty".into(),
        ));
    }
    let workspace_id = req
        .workspace_id
        .as_ref()
        .map(|value| value.as_deref().map(validate_workspace_id).transpose())
        .transpose()?;
    let repo_json = req
        .repo
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(internal)?;

    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let Some(existing) = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
            )));
        };
        if existing.ended_at.is_some() {
            return Err(StoreError::Conflict(format!(
                "tower '{tower_id}' has ended"
            )));
        }

        if let (Some(prev), Some(next)) = (&existing.repo, &req.repo)
            && prev.key != next.key
        {
            return Err(StoreError::BadRequest(
                "tower repo cannot be changed to a different repository".into(),
            ));
        }

        let next_reports = req.reports_enabled.unwrap_or(existing.reports_enabled);
        let next_workspace = workspace_id.unwrap_or(existing.workspace_id.as_deref());

        tx.execute(
            "UPDATE tower_state
             SET reports_enabled = ?2,
                 space_folder = COALESCE(?3, space_folder),
                 repo_json = COALESCE(?4, repo_json),
                 workspace_id = ?5
             WHERE tower_id = ?1",
            params![
                tower_id,
                i64::from(next_reports),
                req.space_folder,
                repo_json,
                next_workspace,
            ],
        )
        .map_err(|err| workspace_conflict(&err, next_workspace).unwrap_or_else(|| internal(err)))?;
        if let Some(ctrl) = &req.controller {
            let ctrl_agent_id = ensure_controller_agent_tx(
                &tx,
                tower_id,
                Some(&ctrl.terminal),
                Some(&ctrl.tab),
                ctrl.since,
            )?;
            tx.execute(
                "UPDATE agent_state SET launched = ?2 WHERE agent_id = ?1",
                params![ctrl_agent_id.as_str(), ctrl.launched],
            )
            .map_err(internal)?;
        }
        let updated = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}

fn push_unique(out: &mut Vec<String>, seen: &mut HashSet<String>, value: Option<String>) {
    if let Some(v) = value {
        let trimmed = v.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
}

pub fn get_scrub_context(
    store: &Store,
    tower_id: &str,
) -> Result<ScrubContextResponse, StoreError> {
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let Some(tower) = conn
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
            )));
        };

        let mut place_paths = Vec::new();
        let mut seen_paths = HashSet::new();
        push_unique(
            &mut place_paths,
            &mut seen_paths,
            Some(tower.place_key.clone()),
        );
        push_unique(&mut place_paths, &mut seen_paths, tower.space_folder);
        if let Some(repo) = &tower.repo {
            push_unique(&mut place_paths, &mut seen_paths, Some(repo.main.clone()));
        }

        let mut worktrees = Vec::new();
        let mut seen_worktrees = HashSet::new();
        let mut flight_titles = Vec::new();

        for flight in list_flights_conn(conn, tower_id)? {
            flight_titles.push(flight.title);
            push_unique(&mut place_paths, &mut seen_paths, Some(flight.repo.main));
            push_unique(&mut worktrees, &mut seen_worktrees, Some(flight.copy.path));
        }

        let mut stmt = conn
            .prepare(
                "SELECT s.worktree FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 WHERE a.tower_id = ?1 AND s.worktree IS NOT NULL
                 ORDER BY s.started_at DESC, s.rowid DESC",
            )
            .map_err(internal)?;
        let mut rows = stmt.query(params![tower_id]).map_err(internal)?;
        while let Some(row) = rows.next().map_err(internal)? {
            let wt: Option<String> = row.get(0).map_err(internal)?;
            push_unique(&mut worktrees, &mut seen_worktrees, wt);
        }

        let ticket_titles = open_ticket_titles(conn, &tower.place_key)?;

        Ok(ScrubContextResponse {
            reports_enabled: tower.reports_enabled,
            place_paths,
            worktrees,
            flight_titles,
            ticket_titles,
        })
    })
}

#[derive(Debug)]
pub enum ClaimOutcome {
    Claimed(FolderClaim),
    Held(FolderClaimHolder),
    TokenRevoked,
}

fn row_to_claim(r: &rusqlite::Row<'_>) -> rusqlite::Result<FolderClaim> {
    Ok(FolderClaim {
        place_key: r.get(0)?,
        tower_id: r.get(1)?,
        token_id: r.get(2)?,
        claimed_at: r.get(3)?,
    })
}

pub fn list_folder_claims(
    store: &Store,
    place_key: Option<&str>,
) -> Result<Vec<FolderClaim>, StoreError> {
    let validated = match place_key {
        Some(raw) => Some(
            crate::identifiers::validate_place_key("place_key", raw)
                .map_err(StoreError::BadRequest)?,
        ),
        None => None,
    };
    store.with_conn(|conn| match validated {
        Some(key) => {
            let found = conn
                .query_row(
                    "SELECT t.place_key, c.tower_id, c.token_id, c.claimed_at
                     FROM folder_claims c
                     JOIN towers t ON t.id = c.tower_id
                     WHERE t.place_key = ?1",
                    params![key],
                    row_to_claim,
                )
                .optional()
                .map_err(internal)?;
            Ok(found.into_iter().collect())
        }
        None => {
            let mut stmt = conn
                .prepare(
                    "SELECT t.place_key, c.tower_id, c.token_id, c.claimed_at
                     FROM folder_claims c
                     JOIN towers t ON t.id = c.tower_id
                     ORDER BY c.claimed_at ASC, t.place_key ASC",
                )
                .map_err(internal)?;
            stmt.query_map([], row_to_claim)
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)
        }
    })
}

pub fn claim_folder(
    store: &Store,
    tower_id: &str,
    token_id: &str,
) -> Result<ClaimOutcome, StoreError> {
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        // Re-check revocation inside the transaction so a token revoked right after auth cannot insert a phantom claim.
        let active: bool = tx
            .query_row(
                "SELECT 1 FROM tokens WHERE token_id = ?1 AND revoked_at IS NULL",
                params![token_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if !active {
            return Ok(ClaimOutcome::TokenRevoked);
        }
        require_active_tower(&tx, tower_id)?;
        let place_key = tower_place_key(&tx, tower_id)?;
        let existing = tx
            .query_row(
                "SELECT t.place_key, c.tower_id, c.token_id, c.claimed_at, ts.workspace_id
                 FROM folder_claims c
                 JOIN towers t ON t.id = c.tower_id
                 JOIN tower_state ts ON ts.tower_id = c.tower_id
                 WHERE t.place_key = ?1",
                params![place_key],
                |r| Ok((row_to_claim(r)?, r.get(4)?)),
            )
            .optional()
            .map_err(internal)?;
        if let Some((claim, workspace_id)) = existing {
            if claim.tower_id == tower_id && claim.token_id == token_id {
                return Ok(ClaimOutcome::Claimed(claim));
            }
            return Ok(ClaimOutcome::Held(FolderClaimHolder {
                place_key: claim.place_key,
                tower_id: claim.tower_id,
                workspace_id,
            }));
        }
        let claim = FolderClaim {
            place_key,
            tower_id: tower_id.to_string(),
            token_id: token_id.to_string(),
            claimed_at: now_ms(),
        };
        tx.execute(
            "INSERT INTO folder_claims (tower_id, token_id, claimed_at)
             VALUES (?1, ?2, ?3)",
            params![claim.tower_id, claim.token_id, claim.claimed_at],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(ClaimOutcome::Claimed(claim))
    })
}

pub fn release_folder_claim(
    store: &Store,
    tower_id: &str,
    expected_token_id: Option<&str>,
) -> Result<(), StoreError> {
    if let Some(raw) = expected_token_id
        && raw.trim().is_empty()
    {
        return Err(StoreError::BadRequest(
            "expected_token_id must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let removed = tx
            .execute(
                "DELETE FROM folder_claims WHERE tower_id = ?1 AND (?2 IS NULL OR token_id = ?2)",
                params![tower_id, expected_token_id.map(str::trim)],
            )
            .map_err(internal)?;
        if removed > 0 {
            tx.execute(
                "UPDATE tower_state SET workspace_id = NULL WHERE tower_id = ?1",
                params![tower_id],
            )
            .map_err(internal)?;
        }
        tx.commit().map_err(internal)
    })
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod store_tests;
