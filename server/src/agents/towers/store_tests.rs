mod tests {
    use super::super::*;
    use crate::agents::towers::CreateTowerRequest;
    use crate::auth::store::{mint_token, revoke_token};
    use crate::auth::{MintTokenRequest, TokenRole};
    use crate::store::StoreConfig;
    use tokio::sync::broadcast;

    #[test]
    fn claim_folder_rejects_revoked_token_inside_transaction() {
        let dir =
            std::env::temp_dir().join(format!("airport-claim-revoked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store =
            Store::open_for_test(&dir.join("server.db"), &dir, StoreConfig::default()).unwrap();
        let (tx, _) = broadcast::channel(8);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/work/repo".into(),
                    label: None,
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &tx,
            )
            .unwrap();
        let minted = mint_token(
            &store,
            MintTokenRequest {
                role: TokenRole::Controller,
                agent_id: None,
                tower_id: Some(tower.id.clone()),
                flight_id: None,
            },
        )
        .unwrap();
        let human = crate::auth::AuthIdentity {
            role: TokenRole::Human,
            agent_id: None,
            tower_id: None,
            flight_id: None,
            flight_callsign: None,
            terminal_key: None,
        };
        revoke_token(&store, &minted.token_id, &human).unwrap();
        let outcome = claim_folder(&store, &tower.id, &minted.token_id).unwrap();
        assert!(matches!(outcome, ClaimOutcome::TokenRevoked));
        assert!(list_folder_claims(&store, None).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
