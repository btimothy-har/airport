//! Delivery and controller-notice helpers for flight-keyed plan checks.

use crate::contract::ServerEvent;
use crate::deliveries::store::{self as deliveries_store, CreateDeliveryInput};
use crate::message_board::contract::{CreateMessageBoardTopicRequest, MessageBoardAuthorKind};
use crate::message_board::store::{self as board_store, PostActor};
use crate::plans::contract::{
    EndPlanStepResponse, EndStepOutcome, Plan, PlanBlockingItemView, PlanItemKind,
    PlanSuggestionItemView,
};
use crate::plans::items::is_item_open;
use crate::plans::seams::SizeNotice;
use crate::store::{Store, StoreError, now_ms};
use airport_protocol::DeliveryKind;
use serde::Serialize;
use tokio::sync::broadcast;

pub const PLAN_CHECK_SENDER: &str = "airport";
pub const PLAN_CHECK_TTL_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Serialize)]
pub struct PlanCheckDeliveryPayload {
    pub step_id: String,
    #[serde(flatten)]
    pub response: EndPlanStepResponse,
}

pub fn format_size_notice(notice: &SizeNotice) -> String {
    format!(
        "step {} changed {} lines (design estimate: {} lines)",
        notice.step_id, notice.actual_lines, notice.estimate_lines
    )
}

pub fn build_end_response(
    mut plan: Plan,
    step_id: &str,
    outcome: EndStepOutcome,
    summary: Option<String>,
    size_notice: Option<&SizeNotice>,
) -> EndPlanStepResponse {
    let mut blocking = Vec::new();
    let mut suggestions = Vec::new();
    if let Some(step) = plan.steps.iter_mut().find(|s| s.id == step_id) {
        for item in &mut step.items {
            if item.kind == PlanItemKind::Suggestion {
                item.evidence.clear();
            }
            if !is_item_open(item) {
                continue;
            }
            match item.kind {
                PlanItemKind::Blocking => blocking.push(PlanBlockingItemView {
                    id: item.id.clone(),
                    title: item.title.clone(),
                    evidence: item.evidence.clone(),
                }),
                PlanItemKind::Suggestion => suggestions.push(PlanSuggestionItemView {
                    id: item.id.clone(),
                    title: item.title.clone(),
                }),
            }
        }
    }
    EndPlanStepResponse {
        plan,
        outcome,
        summary,
        blocking,
        suggestions,
        size_notice: size_notice.map(format_size_notice),
    }
}

/// Enqueues a server-only `DeliveryKind::PlanCheck` delivery for a pilot whose waiting `end`
/// response was lost (detached waiter, disconnect, or server restart).
pub fn enqueue_plan_check_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    terminal_key: &str,
    step_id: &str,
    response: &EndPlanStepResponse,
) -> Result<(), StoreError> {
    let payload = serde_json::to_value(PlanCheckDeliveryPayload {
        step_id: step_id.to_string(),
        response: response.clone(),
    })
    .map_err(|e| StoreError::Internal(format!("serialize plan_check payload: {e}")))?;
    let now = now_ms();
    deliveries_store::create_delivery(
        store,
        events_tx,
        CreateDeliveryInput {
            tower_id: tower_id.to_string(),
            terminal_key: terminal_key.to_string(),
            kind: DeliveryKind::PlanCheck,
            sender: PLAN_CHECK_SENDER.to_string(),
            sender_token_id: None,
            payload,
            expect_report: false,
            now,
            expires_at: now + PLAN_CHECK_TTL_MS,
        },
    )?;
    Ok(())
}

/// Posts a non-blocking size notice to the tower's message board under the program's name
/// (`"airport"`, never the flight's name). Must be called outside any `Store::with_conn` lock.
pub fn post_size_notice(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    notice: &SizeNotice,
) -> Result<(), StoreError> {
    let actor = PostActor {
        kind: MessageBoardAuthorKind::Pilot,
        author: PLAN_CHECK_SENDER.to_string(),
        token_id: "system",
    };
    let title = format!("size notice: {flight_id} {}", notice.step_id);
    let text = format!(
        "[airport] flight {flight_id}, step {}: measured patch is {} lines (design estimate: {} lines). Notice only; the plan is not held.",
        notice.step_id, notice.actual_lines, notice.estimate_lines
    );
    board_store::create_topic(
        store,
        events_tx,
        tower_id,
        actor,
        CreateMessageBoardTopicRequest {
            title,
            text,
            ticket_id: None,
            mentions: None,
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::towers::contract::CreateTowerRequest;
    use crate::deliveries::store::list_deliveries;
    use crate::message_board::store::list_topics;
    use crate::plans::checks::{apply_check_failure, apply_check_report, record_check_started};
    use crate::plans::contract::{PlanItemKind, PlanState};
    use crate::plans::seams::CheckFailureKind;
    use crate::plans::test_helpers::{first_look, item, single_build_plan, start_check};
    use crate::store::StoreConfig;
    use std::collections::BTreeMap;

    fn test_store(tag: &str) -> (std::path::PathBuf, Store, broadcast::Sender<ServerEvent>) {
        let home = std::env::temp_dir().join(format!(
            "airport-plan-notices-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&home).unwrap();
        let store =
            Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
        let (tx, _) = broadcast::channel(16);
        (home, store, tx)
    }

    #[test]
    fn build_end_response_includes_blocking_evidence_and_omits_suggestion_evidence() {
        let plan = start_check(&single_build_plan(None), "build", 120);
        let out = apply_check_report(
            &plan,
            "build",
            1,
            first_look(
                "Review complete",
                vec![
                    item(
                        PlanItemKind::Blocking,
                        "Fix panic",
                        "full blocking evidence",
                    ),
                    item(
                        PlanItemKind::Suggestion,
                        "Rename var",
                        "hidden suggestion evidence",
                    ),
                ],
                BTreeMap::new(),
            ),
            130,
        )
        .unwrap();
        let resp = build_end_response(
            out.plan,
            "build",
            EndStepOutcome::HeldForPilot,
            Some("Review complete".into()),
            None,
        );
        assert_eq!(resp.blocking.len(), 1);
        assert_eq!(resp.blocking[0].evidence, "full blocking evidence");
        assert_eq!(resp.suggestions.len(), 1);
        assert_eq!(resp.suggestions[0].id, "S1");
        assert_eq!(resp.suggestions[0].title, "Rename var");
        let json = serde_json::to_string(&resp).unwrap();
        assert!(!json.contains("hidden suggestion evidence"));
    }

    #[test]
    fn enqueue_plan_check_delivery_and_post_size_notice_use_program_author() {
        let (home, store, tx) = test_store("deliv-and-size");
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    place_path: "/tmp/repo".into(),
                    repo_label: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                },
                &tx,
            )
            .unwrap();
        let tid = tower.id.as_str();

        let plan = single_build_plan(Some(100));
        let resp = build_end_response(plan, "build", EndStepOutcome::Completed, None, None);
        enqueue_plan_check_delivery(&store, &tx, tid, "term-1", "build", &resp).unwrap();
        let rows = list_deliveries(&store, "term-1", Some(tid), None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, DeliveryKind::PlanCheck);
        assert_eq!(rows[0].sender, PLAN_CHECK_SENDER);
        assert_eq!(rows[0].payload["step_id"], "build");
        assert_eq!(rows[0].payload["outcome"], "completed");

        let notice = SizeNotice {
            step_id: "build".into(),
            estimate_lines: 100,
            actual_lines: 250,
        };
        post_size_notice(&store, &tx, tid, "bird-1", &notice).unwrap();
        let topics = list_topics(&store, tid, None).unwrap();
        assert_eq!(topics.len(), 1);
        let view = board_store::get_topic(&store, topics[0].id, Some(tid)).unwrap();
        assert_eq!(view.posts[0].author, PLAN_CHECK_SENDER);
        assert_ne!(view.posts[0].author, "bird-1");
        assert!(view.posts[0].text.contains("250 lines"));
        assert!(view.posts[0].text.contains("100 lines"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn retry_clears_previous_tree_so_attempt_two_snapshots_fresh_tree() {
        let plan = start_check(&single_build_plan(None), "build", 120);
        let plan = record_check_started(
            &plan,
            "build",
            "t1".into(),
            "/tmp/res.json".into(),
            "p1".into(),
            "tree-attempt-1".into(),
            125,
        )
        .unwrap();
        let retry = apply_check_failure(
            &plan,
            "build",
            1,
            CheckFailureKind::PatchChanged,
            "edited".into(),
            130,
        )
        .unwrap();
        assert_eq!(retry.plan.state, PlanState::Active);
        assert_eq!(retry.plan.steps[0].check_state.as_ref().unwrap().attempt, 2);
        assert!(
            retry.plan.steps[0]
                .check_state
                .as_ref()
                .unwrap()
                .tree
                .is_none()
        );
    }
}
