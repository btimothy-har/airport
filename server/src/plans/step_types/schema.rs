use serde_json::{Map, Value, json};

use crate::plans::checks::{MAX_BLOCKING_ITEMS, MAX_FIRST_LOOK_SUGGESTIONS};
use crate::plans::contract::{Plan, PlanItemKind, PlanItemState, PlanStep, PlanStepKind};
use crate::plans::rules::MAX_TEXT;
use crate::plans::step_types::EffectiveStepType;
use crate::plans::step_types::brief::following_steps;

const SCHEMA_DRAFT_2020_12: &str = "https://json-schema.org/draft/2020-12/schema";
const MAX_TITLE_LENGTH: u64 = 80;

fn text_schema() -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": MAX_TEXT })
}

fn title_schema() -> Value {
    json!({ "type": "string", "pattern": "\\S", "maxLength": MAX_TITLE_LENGTH })
}

pub(crate) fn build_output_schema(
    step_type: EffectiveStepType,
    plan: &Plan,
    step: &PlanStep,
    look: i64,
) -> Value {
    if look == 1 {
        first_look_schema(step_type, plan, step)
    } else {
        later_look_schema(step)
    }
}

fn at_most(max: usize, kind: &str) -> Value {
    json!({
        "contains": {
            "type": "object",
            "required": ["kind"],
            "properties": { "kind": { "const": kind } }
        },
        "minContains": 0,
        "maxContains": max
    })
}

fn first_look_schema(step_type: EffectiveStepType, plan: &Plan, step: &PlanStep) -> Value {
    let mut properties = Map::new();
    properties.insert("summary".to_string(), text_schema());
    properties.insert(
        "items".to_string(),
        json!({
            "type": "array",
            "items": {
                "type": "object",
                "required": ["kind", "title", "evidence"],
                "additionalProperties": false,
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["blocking", "suggestion"]
                    },
                    "title": title_schema(),
                    "evidence": text_schema()
                }
            },
            "allOf": [
                at_most(MAX_BLOCKING_ITEMS, "blocking"),
                at_most(MAX_FIRST_LOOK_SUGGESTIONS, "suggestion")
            ]
        }),
    );

    let mut required = vec!["summary", "items"];
    if step_type == EffectiveStepType::Design {
        required.push("estimates");
        let builds: Map<String, Value> = following_steps(plan, step)
            .into_iter()
            .filter(|s| s.kind == PlanStepKind::Build)
            .map(|s| (s.id.clone(), json!({ "type": "integer", "minimum": 1 })))
            .collect();
        properties.insert(
            "estimates".to_string(),
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": builds
            }),
        );
    }

    json!({
        "$schema": SCHEMA_DRAFT_2020_12,
        "type": "object",
        "required": required,
        "additionalProperties": false,
        "properties": Value::Object(properties)
    })
}

fn later_look_schema(step: &PlanStep) -> Value {
    let fixed_ids: Vec<Value> = step
        .items
        .iter()
        .filter(|item| item.kind == PlanItemKind::Blocking && item.state == PlanItemState::Fixed)
        .map(|item| Value::String(item.id.clone()))
        .collect();

    let id_schema = if fixed_ids.is_empty() {
        json!({ "type": "string" })
    } else {
        json!({ "type": "string", "enum": fixed_ids })
    };

    let mut statuses_schema = Map::new();
    statuses_schema.insert("type".to_string(), json!("array"));
    statuses_schema.insert(
        "items".to_string(),
        json!({
            "type": "object",
            "required": ["id", "status", "evidence"],
            "additionalProperties": false,
            "properties": {
                "id": id_schema,
                "status": {
                    "type": "string",
                    "enum": ["resolved", "still_standing"]
                },
                "evidence": text_schema()
            }
        }),
    );
    statuses_schema.insert("minItems".to_string(), json!(fixed_ids.len()));
    statuses_schema.insert("maxItems".to_string(), json!(fixed_ids.len()));

    json!({
        "$schema": SCHEMA_DRAFT_2020_12,
        "type": "object",
        "required": ["summary", "statuses", "new_blocking"],
        "additionalProperties": false,
        "properties": {
            "summary": text_schema(),
            "statuses": Value::Object(statuses_schema),
            "new_blocking": {
                "type": "array",
                "maxItems": MAX_BLOCKING_ITEMS,
                "items": {
                    "type": "object",
                    "required": ["title", "evidence", "declared_new"],
                    "additionalProperties": false,
                    "properties": {
                        "title": title_schema(),
                        "evidence": text_schema(),
                        "declared_new": {
                            "const": true
                        }
                    }
                }
            }
        }
    })
}
