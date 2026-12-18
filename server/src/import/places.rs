use super::archive::LegacyTower;
use crate::identifiers::validate_place_key;
use rusqlite::Connection;
use std::collections::{BTreeMap, HashMap, HashSet};

pub(super) struct PlaceMap {
    tower_places: HashMap<String, String>,
    ticket_places: HashMap<String, String>,
}

impl PlaceMap {
    pub(super) fn build(towers: &[LegacyTower], legacy: &Connection) -> Result<Self, String> {
        let mut refusals: BTreeMap<&'static str, usize> = BTreeMap::new();
        let mut repo_map: HashMap<String, String> = HashMap::new();
        let mut conflicted_repo_keys: HashSet<String> = HashSet::new();
        let mut tower_places: HashMap<String, String> = HashMap::with_capacity(towers.len());

        for t in towers {
            if let Some(repo) = t.repo() {
                match validate_place_key("place_key", &repo.main) {
                    Ok(clean_main) => {
                        if let Some(existing) = repo_map.get(&repo.key) {
                            if existing != &clean_main
                                && conflicted_repo_keys.insert(repo.key.clone())
                            {
                                *refusals.entry("conflicting_tower_snapshot").or_default() += 1;
                            }
                        } else {
                            repo_map.insert(repo.key.clone(), clean_main.clone());
                        }
                        tower_places.insert(t.id().to_owned(), clean_main);
                    }
                    Err(_) => {
                        *refusals.entry("invalid_tower_place").or_default() += 1;
                    }
                }
            } else {
                match validate_place_key("place_key", t.folder()) {
                    Ok(clean_folder) => {
                        tower_places.insert(t.id().to_owned(), clean_folder);
                    }
                    Err(_) => {
                        *refusals.entry("invalid_tower_place").or_default() += 1;
                    }
                }
            }
        }

        let mut stmt = legacy
            .prepare("SELECT repo, count(*) FROM tickets GROUP BY repo")
            .map_err(|e| format!("read legacy ticket places: {e}"))?;
        let mut rows = stmt
            .query([])
            .map_err(|e| format!("query legacy ticket places: {e}"))?;

        let mut ticket_places: HashMap<String, String> = HashMap::new();
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("read legacy ticket place row: {e}"))?
        {
            let old_key: String = row
                .get(0)
                .map_err(|e| format!("decode legacy ticket place: {e}"))?;
            let count: usize = row
                .get(1)
                .map_err(|e| format!("decode legacy ticket place count: {e}"))?;
            if conflicted_repo_keys.contains(&old_key) {
                continue;
            }
            if let Some(mapped) = repo_map.get(&old_key) {
                ticket_places.insert(old_key, mapped.clone());
            } else if let Some(rest) = old_key.strip_prefix("folder:") {
                match validate_place_key("place_key", rest) {
                    Ok(clean) => {
                        ticket_places.insert(old_key, clean);
                    }
                    Err(_) => {
                        *refusals.entry("invalid_folder_key").or_default() += count;
                    }
                }
            } else if let Some(rest) = old_key.strip_suffix("/.git") {
                match validate_place_key("place_key", rest) {
                    Ok(clean) => {
                        ticket_places.insert(old_key, clean);
                    }
                    Err(_) => {
                        *refusals.entry("invalid_git_dir_key").or_default() += count;
                    }
                }
            } else {
                *refusals.entry("unmapped_key").or_default() += count;
            }
        }

        let mut sources_per_target: HashMap<&str, usize> = HashMap::new();
        for target in ticket_places.values() {
            *sources_per_target.entry(target.as_str()).or_default() += 1;
        }
        let merged = sources_per_target.values().filter(|&&n| n > 1).count();
        if merged > 0 {
            *refusals.entry("merged_places").or_default() += merged;
        }

        if !refusals.is_empty() {
            let summary: Vec<String> = refusals
                .into_iter()
                .map(|(kind, count)| format!("{kind}={count}"))
                .collect();
            return Err(format!(
                "cannot rewrite legacy place identifiers: {}",
                summary.join(", ")
            ));
        }

        Ok(Self {
            tower_places,
            ticket_places,
        })
    }

    pub(super) fn tower_place(&self, tower_id: &str) -> Result<&str, String> {
        self.tower_places
            .get(tower_id)
            .map(String::as_str)
            .ok_or_else(|| format!("missing rewritten place for tower {tower_id}"))
    }

    pub(super) fn ticket_place(&self, old_key: &str) -> Result<&str, String> {
        self.ticket_places
            .get(old_key)
            .map(String::as_str)
            .ok_or_else(|| "missing rewritten place for legacy ticket".to_owned())
    }
}

#[cfg(test)]
impl PlaceMap {
    pub(super) fn identity_for_legacy(legacy: &Connection) -> Self {
        let mut ticket_places = HashMap::new();
        if let Ok(mut stmt) = legacy.prepare("SELECT DISTINCT repo FROM tickets")
            && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
        {
            for repo in rows.flatten() {
                ticket_places.insert(repo.clone(), repo);
            }
        }
        Self {
            tower_places: HashMap::new(),
            ticket_places,
        }
    }

    pub(super) fn for_towers(towers: &[LegacyTower]) -> Self {
        let mut tower_places = HashMap::with_capacity(towers.len());
        for t in towers {
            let place = match t.repo() {
                Some(r) => r.main.clone(),
                None => t.folder().to_owned(),
            };
            tower_places.insert(t.id().to_owned(), place);
        }
        Self {
            tower_places,
            ticket_places: HashMap::new(),
        }
    }
}
