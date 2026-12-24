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

pub fn clear_controller_checkout_path(store: &Store, tower_id: &str) -> Result<Tower, StoreError> {
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let updated_rows = tx
            .execute(
                "UPDATE tower_state
                 SET controller_checkout_path = NULL
                 WHERE tower_id = ?1",
                params![tower_id],
            )
            .map_err(internal)?;
        if updated_rows == 0 {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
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
    use crate::agents::towers::end_store::end_tower;
    use crate::store::{StoreConfig, now_ms};
    use airport_protocol::CreateTowerRequest;

    #[test]
    fn records_the_checkout_only_for_an_active_tower() {
        let home = std::env::temp_dir().join(format!(
            "airport-checkout-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir(&home).unwrap();
        let store =
            Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
        let (events, _) = tokio::sync::broadcast::channel(16);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/work/app".into(),
                    label: None,
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events,
            )
            .unwrap();
        assert_eq!(tower.controller_checkout_path, None);
        let path = "/wt/app/controller-test";
        set_controller_checkout_path(&store, &tower.id, path).unwrap();
        let loaded = store.get_tower(&tower.id).unwrap().unwrap();
        assert_eq!(loaded.controller_checkout_path.as_deref(), Some(path));
        end_tower(&store, &events, &tower.id).unwrap();
        assert!(matches!(
            set_controller_checkout_path(&store, &tower.id, "/wt/elsewhere"),
            Err(StoreError::NotFound(_))
        ));
        drop(store);
        std::fs::remove_dir_all(home).unwrap();
    }
}
