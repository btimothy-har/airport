//! `POST /api/v1/machine/towers/{tower_id}/checkout/reset` — controller-only checkout reset.

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::log::classify_store_error;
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

    let tower_guard = state.machine.tower_lock(&tower_id).lock_owned().await;
    let tower = match state.store.get_tower(&tower_id) {
        Ok(Some(t)) if t.ended_at.is_some() => {
            return api_error(StatusCode::CONFLICT, "tower_ended", "the tower has ended");
        }
        Ok(Some(t)) => t,
        Ok(None) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                "the tower was not found",
            );
        }
        Err(err) => {
            state
                .request_log
                .log_job_error("checkout_reset", classify_store_error(&err));
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "the reset failed; the server log has the detail",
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
    let Some(user_home) = state.machine.user_home.clone() else {
        state
            .request_log
            .log_job_error("checkout_reset", "cannot determine user home directory");
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "the reset failed; the server log has the detail",
        );
    };

    let joined = tokio::task::spawn_blocking(move || {
        let _tower_guard = tower_guard;
        with_copy_ctx(user_home, |ctx| {
            reset_controller_checkout(ctx, &place, &checkout_path, subfolder.as_deref())
        })
    })
    .await;

    let outcome = match joined {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(ResetCheckoutError::CheckoutMissing(msg))) => {
            state.request_log.log_job_error("checkout_reset", &msg);
            return api_error(
                StatusCode::CONFLICT,
                "checkout_missing",
                "the controller checkout is missing",
            );
        }
        Ok(Err(ResetCheckoutError::CheckoutInvalid(msg))) => {
            state.request_log.log_job_error("checkout_reset", &msg);
            return api_error(
                StatusCode::CONFLICT,
                "checkout_invalid",
                "the checkout could not be read",
            );
        }
        Ok(Err(ResetCheckoutError::SubfolderMissing(msg))) => {
            state.request_log.log_job_error("checkout_reset", &msg);
            return api_error(
                StatusCode::CONFLICT,
                "subfolder_missing",
                "the tower subfolder does not exist in the target commit",
            );
        }
        Ok(Err(ResetCheckoutError::FetchFailed(msg))) => {
            state.request_log.log_job_error("checkout_reset", &msg);
            return api_error(
                StatusCode::BAD_GATEWAY,
                "fetch_failed",
                "could not fetch the default branch",
            );
        }
        Ok(Err(ResetCheckoutError::Internal(msg))) => {
            state.request_log.log_job_error("checkout_reset", &msg);
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "the reset failed; the server log has the detail",
            );
        }
        Err(err) => {
            state.request_log.log_job_error(
                "checkout_reset",
                &format!("checkout reset task failed: {err}"),
            );
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "the reset failed; the server log has the detail",
            );
        }
    };

    let launch_dir = controller_launch_dir(&tower).to_string_lossy().into_owned();
    let short_head = &outcome.head[..outcome.head.len().min(7)];
    let mut text = format!(
        "reset controller checkout to {short_head}; discarded {} tracked, {} untracked",
        outcome.discarded_tracked, outcome.discarded_untracked
    );
    if outcome.discarded_commits > 0 {
        let noun = if outcome.discarded_commits == 1 {
            "commit"
        } else {
            "commits"
        };
        text.push_str(&format!(
            ", {} detached {} (previous HEAD {})",
            outcome.discarded_commits, noun, outcome.previous_head
        ));
    }
    if outcome.kept_nested_repos > 0 {
        let noun = if outcome.kept_nested_repos == 1 {
            "nested repository"
        } else {
            "nested repositories"
        };
        text.push_str(&format!("; kept {} {}", outcome.kept_nested_repos, noun));
    }
    if outcome.kept_submodules > 0 {
        let noun = if outcome.kept_submodules == 1 {
            "submodule"
        } else {
            "submodules"
        };
        text.push_str(&format!("; kept {} {}", outcome.kept_submodules, noun));
    }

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
            discarded_commits: outcome.discarded_commits,
            text,
        }),
    )
        .into_response()
}
