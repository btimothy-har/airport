//! `POST /api/v1/machine/towers/{tower_id}/checkout/reset` — controller-only checkout reset.

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::machine::contract::ResetControllerCheckoutResponse;
use crate::machine::controller_checkout::{controller_launch_dir, with_copy_ctx};
use crate::routes::AppState;
use airport_machine::copies::{Repo, ResetCheckoutError, reset_controller_checkout, subfolder_of};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::path::{Path as FsPath, PathBuf};

pub async fn reset_checkout(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if auth.identity.role != TokenRole::Controller
        || auth.identity.tower_id.as_deref() != Some(tower_id.as_str())
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only the tower's own controller may reset its checkout",
        );
    }

    let lock = state.machine.tower_lock(&tower_id);
    let _guard = lock.lock().await;

    let tower = match state.store.get_tower(&tower_id) {
        Ok(Some(t)) if t.ended_at.is_none() => t,
        Ok(_) => return api_error(StatusCode::NOT_FOUND, "not_found", "tower not found"),
        Err(err) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                format!("failed to load tower: {err:?}"),
            );
        }
    };

    let (Some(repo_ref), Some(checkout_str)) = (
        tower.repo.as_ref(),
        tower.controller_checkout_path.as_deref(),
    ) else {
        return api_error(
            StatusCode::CONFLICT,
            "no_checkout",
            "tower has no controller checkout",
        );
    };

    let place = Repo {
        main: PathBuf::from(&repo_ref.main),
        label: repo_ref.label.clone(),
    };
    let checkout_path = PathBuf::from(checkout_str);
    let subfolder = subfolder_of(FsPath::new(&repo_ref.main), FsPath::new(&tower.place_key));
    let user_home = state
        .machine
        .user_home
        .clone()
        .or_else(airport_machine::user_home_dir)
        .unwrap_or_default();

    let joined = tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            reset_controller_checkout(ctx, &place, &checkout_path, subfolder.as_deref())
        })
    })
    .await;

    let outcome = match joined {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(ResetCheckoutError::CheckoutMissing(msg))) => {
            return api_error(StatusCode::CONFLICT, "checkout_missing", msg);
        }
        Ok(Err(ResetCheckoutError::SubfolderMissing(msg))) => {
            return api_error(StatusCode::CONFLICT, "subfolder_missing", msg);
        }
        Ok(Err(ResetCheckoutError::FetchFailed(msg))) => {
            return api_error(StatusCode::BAD_GATEWAY, "fetch_failed", msg);
        }
        Ok(Err(ResetCheckoutError::Internal(msg))) => {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", msg);
        }
        Err(err) => {
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                format!("checkout reset task failed: {err}"),
            );
        }
    };

    let launch_dir = controller_launch_dir(&tower).to_string_lossy().into_owned();
    let short_head = &outcome.head[..outcome.head.len().min(7)];
    let text = format!(
        "reset controller checkout to {} ({}); discarded {} tracked, {} untracked",
        outcome.branch, short_head, outcome.discarded_tracked, outcome.discarded_untracked
    );

    (
        StatusCode::OK,
        Json(ResetControllerCheckoutResponse {
            checkout_path: checkout_str.to_string(),
            launch_dir,
            branch: outcome.branch,
            previous_head: outcome.previous_head,
            head: outcome.head,
            discarded_tracked: outcome.discarded_tracked,
            discarded_untracked: outcome.discarded_untracked,
            text,
        }),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{AuthIdentity, AuthUser};
    use crate::machine::runtime::MachineRuntime;
    use crate::machine::test_support::{build_test_app_state, unique_temp_dir};
    use http_body_util::BodyExt;
    use std::sync::Arc;

    #[tokio::test]
    async fn returns_404_not_found_for_missing_tower() {
        let dir = unique_temp_dir("reset-404");
        let state = build_test_app_state(&dir, Arc::new(MachineRuntime::for_tests()), true);
        let missing_id = "tw_0000000000000099".to_string();
        let auth = AuthUser {
            token_id: "tok_test".into(),
            identity: AuthIdentity {
                role: TokenRole::Controller,
                tower_id: Some(missing_id.clone()),
                flight_id: None,
                flight_callsign: None,
                agent_id: None,
                terminal_key: None,
            },
        };
        let res = reset_checkout(State(state), auth, Path(missing_id)).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = res.into_body().collect().await.expect("body").to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(body["error"], "not_found");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
