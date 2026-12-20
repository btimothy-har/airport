//! Tower tab folder-claim orchestration (`claim_before_open`, `rollback_claim`,
//! `check_folder_available`, and lazy once-only `FolderClaimContext`),
//! matching `program/tower/tower-tab.ts`.

use crate::herdr::{TerminalInfo, app_json};
use crate::http::Transport;
use crate::run::CommandRunner;
use crate::tower::controller_command::SpacePaths;
use crate::tower::folder_claim::{
    FolderClaimError, FolderClaimErrorKind, KnownTowerEntry, ensure_folder_available,
    list_folder_claims, read_live_terminals, release_folder_claim, revoke_controller_token,
};
use crate::tower::take_up::server_place_key;
use crate::tower::tower_store::TowerClient;
use crate::tower::types::AppSpace;
use crate::{AirportError, Clock};
use airport_protocol::Tower;
use serde::Deserialize;
use std::cell::OnceCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::{fs, io};

pub struct TowerTabContext<'a> {
    pub install: &'a Path,
    pub home: &'a Path,
    pub user_home: &'a Path,
    pub runner: &'a dyn CommandRunner,
    pub clock: &'a dyn Clock,
}

pub struct FolderClaimContext<'a> {
    pub spaces: &'a [AppSpace],
    pub known: &'a HashMap<String, KnownTowerEntry>,
    live_cache: OnceCell<Option<HashMap<String, TerminalInfo>>>,
    read_live: &'a dyn Fn() -> Option<HashMap<String, TerminalInfo>>,
}

impl<'a> FolderClaimContext<'a> {
    pub fn new(
        spaces: &'a [AppSpace],
        known: &'a HashMap<String, KnownTowerEntry>,
        read_live: &'a dyn Fn() -> Option<HashMap<String, TerminalInfo>>,
    ) -> Self {
        Self {
            spaces,
            known,
            live_cache: OnceCell::new(),
            read_live,
        }
    }

    pub fn live(&self) -> Option<HashMap<String, TerminalInfo>> {
        self.live_cache.get_or_init(|| (self.read_live)()).clone()
    }
}

#[derive(Debug)]
pub struct ClaimTicket {
    pub token_file: PathBuf,
    pub token_id: Option<String>,
    pub minted_here: bool,
}

fn read_link_target(link: &Path) -> io::Result<Option<PathBuf>> {
    match fs::read_link(link) {
        Ok(target) => Ok(Some(target)),
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::EINVAL) => {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

pub fn rollback_claim<T: Transport + Clone, C: Clock + Clone>(
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    space: &str,
    claimed: &ClaimTicket,
    release_if_reused: bool,
) {
    let token_link = p.dir.join("controller.token");
    if claimed.minted_here {
        if let Some(tid) = &claimed.token_id {
            let _ = revoke_controller_token(store.admin_client(), store.home(), space, tid);
        }
        let _ = fs::remove_file(token_link);
        return;
    }
    if release_if_reused && let Some(tid) = &claimed.token_id {
        let _ = release_folder_claim(store.admin_client(), space, Some(tid));
    }
}

pub fn claim_before_open<T: Transport + Clone, C: Clock + Clone>(
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    base: &Tower,
) -> Result<ClaimTicket, FolderClaimError> {
    let token_link = p.dir.join("controller.token");
    let link_before =
        read_link_target(&token_link).map_err(|e| FolderClaimError::other(e.to_string()))?;
    store.ensure_tower_exists(base)?;
    let token_file = store.ensure_controller_token(&base.id)?;
    let link_after =
        read_link_target(&token_link).map_err(|e| FolderClaimError::other(e.to_string()))?;
    let minted_here = link_after.is_some() && link_after != link_before;
    let token_id = link_after.as_deref().and_then(|target| {
        target
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.strip_suffix(".tok").unwrap_or(n).to_string())
    });
    let claimed = ClaimTicket {
        token_file,
        token_id,
        minted_here,
    };
    if let Err(err) = store.claim_folder(&base.id) {
        if err.kind == FolderClaimErrorKind::FolderClaimed {
            let retry = (|| -> Result<bool, FolderClaimError> {
                let claims =
                    list_folder_claims(store.admin_client(), Some(&server_place_key(base)))?;
                if let Some(cur) = claims.first()
                    && cur.tower_id == base.id
                    && claimed.token_id.as_deref() != Some(cur.token_id.as_str())
                {
                    release_folder_claim(store.admin_client(), &base.id, Some(&cur.token_id))?;
                    store.claim_folder(&base.id)?;
                    return Ok(true);
                }
                Ok(false)
            })();
            match retry {
                Ok(true) => return Ok(claimed),
                Ok(false) => {}
                Err(retry_err) => {
                    rollback_claim(store, p, &base.id, &claimed, false);
                    return Err(retry_err);
                }
            }
        }
        rollback_claim(store, p, &base.id, &claimed, false);
        return Err(err);
    }
    Ok(claimed)
}

#[derive(Deserialize)]
struct SpacesResponse {
    spaces: Vec<AppSpace>,
}

pub fn check_folder_available<T: Transport + Clone, C: Clock + Clone>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    place_key: &str,
    space_id: &str,
    claim_ctx: Option<&FolderClaimContext<'_>>,
    earlier: Option<&str>,
) -> Result<(), FolderClaimError> {
    if let Some(cc) = claim_ctx {
        return ensure_folder_available(
            store.admin_client(),
            place_key,
            Some(space_id),
            cc.spaces,
            cc.known,
            || cc.live(),
            earlier,
            ctx.clock.epoch_ms(),
        );
    }
    let spaces: SpacesResponse = app_json(ctx.runner, &["ls"]).map_err(AirportError::from)?;
    let known: HashMap<String, KnownTowerEntry> = store
        .list_towers()?
        .into_iter()
        .map(|t| {
            (
                t.id.clone(),
                KnownTowerEntry {
                    tower: Some(t),
                    error: None,
                },
            )
        })
        .collect();
    ensure_folder_available(
        store.admin_client(),
        place_key,
        Some(space_id),
        &spaces.spaces,
        &known,
        || read_live_terminals(ctx.runner),
        earlier,
        ctx.clock.epoch_ms(),
    )
}
