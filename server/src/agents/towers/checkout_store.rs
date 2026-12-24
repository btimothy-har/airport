//! Persistence helper for `tower_state.controller_checkout_path`.

use crate::store::{Store, StoreError, TOWER_SELECT, internal, row_to_tower};
use airport_protocol::Tower;
use rusqlite::params;

pub fn set_controller_checkout_path(
    store: &Store,
    tower_id: &str,
    path: &str,
) -> Result<Tower, StoreError> {
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let updated_rows = tx
            .execute(
                "UPDATE tower_state
                 SET controller_checkout_path = ?2
                 WHERE tower_id = ?1 AND ended_at IS NULL",
                params![tower_id, path],
            )
            .map_err(internal)?;
        if updated_rows == 0 {
            return Err(StoreError::NotFound(format!(
                "active tower '{tower_id}' not found"
            )));
        }
        let updated = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::StoreConfig;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "airport-checkout-store-{name}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn controller_checkout_path_defaults_to_none_and_updates_active_tower_only() {
        let home = temp_dir("active-only");
        let db_path = home.join("airport.db");
        let store =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("open fresh db");
        let (events_tx, _) = tokio::sync::broadcast::channel(16);

        let ended_tower = store
            .create_tower(
                airport_protocol::CreateTowerRequest {
                    place_key: "/work/app".into(),
                    label: Some("app".into()),
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .expect("create ended tower");
        let ended_path = format!("/wt/app/controller-{}", ended_tower.id);
        set_controller_checkout_path(&store, &ended_tower.id, &ended_path)
            .expect("set ended tower checkout path");
        let end_res = crate::agents::towers::store::end_tower(&store, &events_tx, &ended_tower.id)
            .expect("end tower");
        assert!(end_res.response.ended);
        assert_eq!(end_res.response.tower.controller_checkout_path, None);

        let active_tower = store
            .create_tower(
                airport_protocol::CreateTowerRequest {
                    place_key: "/work/app".into(),
                    label: Some("app".into()),
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .expect("create active tower");
        assert_eq!(active_tower.controller_checkout_path, None);

        let active_path = format!("/wt/app/controller-{}", active_tower.id);
        let updated = set_controller_checkout_path(&store, &active_tower.id, &active_path)
            .expect("set controller_checkout_path");
        assert_eq!(
            updated.controller_checkout_path.as_deref(),
            Some(active_path.as_str())
        );
        let fetched = store
            .get_tower(&active_tower.id)
            .expect("re-read active tower")
            .expect("active tower exists");
        assert_eq!(
            fetched.controller_checkout_path.as_deref(),
            Some(active_path.as_str())
        );

        assert!(matches!(
            set_controller_checkout_path(&store, "tw_missing", "/wt/x"),
            Err(StoreError::NotFound(_))
        ));
        assert!(matches!(
            set_controller_checkout_path(&store, &ended_tower.id, "/wt/other"),
            Err(StoreError::NotFound(_))
        ));
        let ended = store
            .get_tower(&ended_tower.id)
            .expect("get ended tower")
            .expect("ended tower exists");
        assert_eq!(ended.controller_checkout_path, None);
        let _ = fs::remove_dir_all(&home);
    }
}
