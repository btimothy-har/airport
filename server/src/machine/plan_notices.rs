//! Response shaping, PlanCheck delivery payloads, and program-authored size notices.

use serde_json::{Map, Value};
use tokio::sync::broadcast;

use crate::agents::identities::store::controller_agent_id_conn;
use crate::contract::ServerEvent;
use crate::messages::MessageSenderKind;
use crate::messages::store::insert_message;
use crate::plans::checks::hide_check_paths;
use crate::plans::contract::{
    EndPlanStepResponse, EndStepOutcome, Plan, PlanBlockingItemView, PlanItemKind, PlanItemState,
    PlanSuggestionItemView,
};
use crate::plans::flight_store::PendingPlanDelivery;
use crate::plans::seams::SizeNotice;
use crate::plans::store::PlanOwner;
use crate::store::Store;

const PLAN_CHECK_DELIVERY_TTL_MS: i64 = 86_400_000;

/// Single formatter for build size notices shared by the pilot response and controller notice.
pub fn format_size_notice(notice: &SizeNotice) -> String {
    format!(
        "Build step '{}' measured {} lines against its {}-line estimate (informational; does not block).",
        notice.step_id, notice.actual_lines, notice.estimate_lines
    )
}

/// Builds the wire `EndPlanStepResponse`, which the pilot reads: without the check files' paths, and
/// without suggestion evidence in the item views and the embedded `plan` snapshot (full evidence
/// stays in SQLite for `GET /items/{item_id}`).
pub fn build_end_response(
    mut plan: Plan,
    step_id: &str,
    outcome: EndStepOutcome,
    summary: Option<String>,
    size_notice: Option<&SizeNotice>,
) -> EndPlanStepResponse {
    hide_check_paths(&mut plan);
    let mut blocking = Vec::new();
    let mut suggestions = Vec::new();
    if let Some(step) = plan.steps.iter_mut().find(|s| s.id == step_id) {
        for item in &mut step.items {
            match item.kind {
                PlanItemKind::Blocking
                    if matches!(
                        item.state,
                        PlanItemState::Open | PlanItemState::StillStanding
                    ) =>
                {
                    blocking.push(PlanBlockingItemView {
                        id: item.id.clone(),
                        title: item.title.clone(),
                        evidence: item.evidence.clone(),
                    });
                }
                PlanItemKind::Suggestion => {
                    if item.state == PlanItemState::Open {
                        suggestions.push(PlanSuggestionItemView {
                            id: item.id.clone(),
                            title: item.title.clone(),
                        });
                    }
                    item.evidence.clear();
                }
                PlanItemKind::Blocking => {}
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

/// The `DeliveryKind::PlanCheck` message carrying `resp` (`step_id` + flattened response).
pub fn plan_check_delivery(step_id: &str, resp: &EndPlanStepResponse) -> PendingPlanDelivery {
    let mut map = match serde_json::to_value(resp) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    map.insert("step_id".into(), Value::String(step_id.to_string()));
    PendingPlanDelivery {
        payload: Value::Object(map),
        ttl_ms: PLAN_CHECK_DELIVERY_TTL_MS,
    }
}

/// Records a non-blocking build size notice to the tower's messages table under program sender kind.
pub fn post_size_notice(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    owner: &PlanOwner,
    notice: &SizeNotice,
) {
    let (Some(tower_id), Some(flight_label)) = (
        owner.tower_id.as_deref(),
        owner
            .callsign
            .as_deref()
            .or_else(|| owner.flight_id.as_ref().map(|f| f.as_str())),
    ) else {
        return;
    };
    let Ok(Some(ctrl_agent)) = store.with_conn(|conn| controller_agent_id_conn(conn, tower_id))
    else {
        return;
    };
    let text = format!("Flight {flight_label}: {}", format_size_notice(notice));
    let _ = insert_message(
        store,
        events_tx,
        tower_id,
        MessageSenderKind::Program,
        None,
        &ctrl_agent,
        &text,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::towers::contract::CreateTowerRequest;
    use crate::messages::store::unread_controller_messages;
    use crate::plans::checks::{apply_check_failure, record_check_tree};
    use crate::plans::contract::{PlanItem, PlanItemHistoryEntry};
    use crate::plans::rules::{end_flight_step, start_flight_step};
    use crate::plans::seams::{CheckFailureKind, CheckNextAction, EndStepDecision};
    use crate::plans::test_helpers::single_build_plan;
    use crate::store::{StoreConfig, now_ms};
    use std::fs;

    #[test]
    fn build_end_response_includes_blocking_evidence_and_omits_suggestion_evidence() {
        let mut plan = single_build_plan(None);
        plan.steps[0].items = vec![
            PlanItem {
                id: "B1".into(),
                kind: PlanItemKind::Blocking,
                title: "Null deref".into(),
                evidence: "secret blocking evidence".into(),
                state: PlanItemState::Open,
                duplicate_of: None,
                history: vec![PlanItemHistoryEntry {
                    look: Some(1),
                    event: airport_protocol::PlanItemEvent::Raised,
                    at: 1,
                    by: airport_protocol::PlanActor::Checker,
                    places: Vec::new(),
                    text: None,
                }],
            },
            PlanItem {
                id: "S1".into(),
                kind: PlanItemKind::Suggestion,
                title: "Extract helper".into(),
                evidence: "secret suggestion evidence".into(),
                state: PlanItemState::Open,
                duplicate_of: None,
                history: vec![],
            },
        ];
        let notice = SizeNotice {
            step_id: "build".into(),
            estimate_lines: 100,
            actual_lines: 240,
        };
        let resp = build_end_response(
            plan,
            "build",
            EndStepOutcome::HeldForPilot,
            Some("Check done".into()),
            Some(&notice),
        );
        assert_eq!(resp.blocking.len(), 1);
        assert_eq!(resp.blocking[0].evidence, "secret blocking evidence");
        assert_eq!(resp.suggestions.len(), 1);
        assert_eq!(resp.suggestions[0].id, "S1");
        assert!(
            !serde_json::to_string(&resp)
                .unwrap()
                .contains("secret suggestion evidence")
        );
        assert_eq!(
            resp.size_notice.as_deref(),
            Some(format_size_notice(&notice).as_str())
        );
    }

    #[test]
    fn post_size_notice_uses_program_author_kind() {
        let home = std::env::temp_dir().join(format!(
            "airport-plan-notices-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&home).unwrap();
        let store =
            Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
        let (events_tx, _) = broadcast::channel(16);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    folder: Some("/tmp/repo".into()),
                    label: None,
                    reports_enabled: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .unwrap();
        let owner = PlanOwner {
            tower_id: Some(tower.id.clone()),
            flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000001")),
            callsign: Some("bird-1".into()),
        };
        let notice = SizeNotice {
            step_id: "build".into(),
            estimate_lines: 100,
            actual_lines: 220,
        };
        post_size_notice(&store, &events_tx, &owner, &notice);
        let ctrl_agent = store
            .with_conn(|conn| controller_agent_id_conn(conn, &tower.id))
            .unwrap()
            .expect("controller agent");
        let messages = store
            .with_conn(|conn| unread_controller_messages(conn, &tower.id, &ctrl_agent, 0))
            .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].sender_kind, MessageSenderKind::Program);
        assert_eq!(messages[0].sender_agent_id, None);
        assert_eq!(messages[0].sender, None);
        assert_eq!(messages[0].recipient_agent_id, ctrl_agent);
        assert!(messages[0].text.contains(&format_size_notice(&notice)));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn retry_clears_previous_tree_so_attempt_two_snapshots_fresh_tree() {
        let p = start_flight_step(&single_build_plan(None), "build", None, 10)
            .unwrap()
            .plan;
        let EndStepDecision::StartCheck { plan: p, .. } =
            end_flight_step(&p, "build", "done".into(), 20).unwrap()
        else {
            panic!("expected StartCheck");
        };
        let p = record_check_tree(&p, "build", "pid1".into(), "tree1".into()).unwrap();
        let out = apply_check_failure(
            &p,
            "build",
            1,
            CheckFailureKind::PatchChanged,
            String::new(),
            30,
        )
        .unwrap();
        assert_eq!(out.next_action, CheckNextAction::RetryCheck { attempt: 2 });
        assert!(
            out.plan.steps[0]
                .check_state
                .as_ref()
                .unwrap()
                .tree
                .is_none()
        );
    }
}
