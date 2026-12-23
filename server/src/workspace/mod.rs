pub mod contract;
pub mod routes;
pub mod store;

pub use contract::*;

#[cfg(test)]
mod tests {
    use crate::agents::towers::CreateTowerRequest;
    use crate::store::{Store, StoreConfig};
    use crate::workspace::WorkspaceAuthor;
    use tokio::sync::broadcast;

    #[test]
    fn monotonic_timestamps_never_go_backwards_when_clock_steps_back() {
        let dir = std::env::temp_dir().join(format!("airport-ws-clock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store =
            Store::open_for_test(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap();
        let (tx, _) = broadcast::channel(16);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    folder: Some("/tmp/repo".into()),
                    label: None,
                    reports_enabled: None,
                    controller_terminal_key: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &tx,
            )
            .unwrap();
        let m1 = store
            .workspace_write_at(
                &tower.id,
                None,
                Some("Clock".into()),
                None,
                WorkspaceAuthor::Controller,
                "first".into(),
                2_000,
                &tx,
            )
            .unwrap();
        let m2 = store
            .workspace_write_at(
                &tower.id,
                Some(m1.channel_id),
                None,
                None,
                WorkspaceAuthor::Human,
                "second".into(),
                1_500,
                &tx,
            )
            .unwrap();
        assert_eq!((m1.at, m2.at), (2_000, 2_000));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
