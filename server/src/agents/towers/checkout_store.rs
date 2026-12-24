//! Persistence helper for `tower_state.controller_checkout_path`.

use crate::store::{Store, StoreError, TOWER_SELECT, internal, row_to_tower};
use airport_protocol::Tower;
use rusqlite::params;

pub fn set_controller_checkout_path(
    store: &Store,
    tower_id: &str,
    path: Option<&str>,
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
        store
            .with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO towers (id, place_key, label, created_at)
                 VALUES ('tw_ended', '/work/project', 'project', 1000),
                        ('tw_active', '/work/project', 'project', 2000);
                 INSERT INTO tower_state (tower_id, controller_checkout_path, ended_at)
                 VALUES ('tw_ended', '/wt/project/controller-tw_ended', 1500),
                        ('tw_active', NULL, NULL);",
                )
                .map_err(internal)
            })
            .expect("seed towers");

        let initial = store
            .get_tower("tw_active")
            .expect("get active tower")
            .expect("active tower exists");
        assert_eq!(initial.controller_checkout_path, None);

        let updated = set_controller_checkout_path(
            &store,
            "tw_active",
            Some("/wt/project/controller-tw_active"),
        )
        .expect("set controller_checkout_path");
        assert_eq!(
            updated.controller_checkout_path.as_deref(),
            Some("/wt/project/controller-tw_active")
        );
        let fetched = store
            .get_tower("tw_active")
            .expect("re-read active tower")
            .expect("active tower exists");
        assert_eq!(
            fetched.controller_checkout_path.as_deref(),
            Some("/wt/project/controller-tw_active")
        );

        let cleared = set_controller_checkout_path(&store, "tw_active", None)
            .expect("clear controller_checkout_path");
        assert_eq!(cleared.controller_checkout_path, None);

        assert!(matches!(
            set_controller_checkout_path(&store, "tw_missing", Some("/wt/x")),
            Err(StoreError::NotFound(_))
        ));
        assert!(matches!(
            set_controller_checkout_path(&store, "tw_ended", Some("/wt/other")),
            Err(StoreError::NotFound(_))
        ));
        let ended = store
            .get_tower("tw_ended")
            .expect("get ended tower")
            .expect("ended tower exists");
        assert_eq!(
            ended.controller_checkout_path.as_deref(),
            Some("/wt/project/controller-tw_ended")
        );
        let _ = fs::remove_dir_all(&home);
    }
}
