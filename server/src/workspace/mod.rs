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
        store
            .create_tower(
                CreateTowerRequest {
                    id: Some("t1".into()),
                    place_key: "/tmp/repo".into(),
                    place_path: "/tmp/repo".into(),
                    repo_label: None,
                    controller_terminal_key: Some("controller:t1".into()),
                    workspace_id: None,
                },
                &tx,
            )
            .unwrap();
        let m1 = store
            .workspace_write_at(
                "t1",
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
                "t1",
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
