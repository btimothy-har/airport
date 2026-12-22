use serde_json::{Map, Value, json};

use crate::plans::contract::{PlanItemKind, PlanItemState, PlanStep};
use crate::plans::step_types::EffectiveStepType;

const SCHEMA_DRAFT_2020_12: &str = "https://json-schema.org/draft/2020-12/schema";
const MAX_SUGGESTIONS: u64 = 5;
const MAX_TITLE_LENGTH: u64 = 80;

pub(crate) fn build_output_schema(
    step_type: EffectiveStepType,
    step: &PlanStep,
    look: i64,
) -> Value {
    if look == 1 {
        first_look_schema(step_type)
    } else {
        later_look_schema(step)
    }
}

fn first_look_schema(step_type: EffectiveStepType) -> Value {
    let mut properties = Map::new();
    properties.insert(
        "summary".to_string(),
        json!({
            "type": "string",
            "minLength": 1
        }),
    );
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
                    "title": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": MAX_TITLE_LENGTH
                    },
                    "evidence": {
                        "type": "string",
                        "minLength": 1
                    }
                }
            },
            "contains": {
                "type": "object",
                "required": ["kind"],
                "properties": {
                    "kind": { "const": "suggestion" }
                }
            },
            "minContains": 0,
            "maxContains": MAX_SUGGESTIONS
        }),
    );

    let mut required = vec!["summary", "items"];
    if step_type == EffectiveStepType::Design {
        required.push("estimates");
        properties.insert(
            "estimates".to_string(),
            json!({
                "type": "object",
                "additionalProperties": {
                    "type": "integer",
                    "minimum": 1
                }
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
        .filter(|item| {
            item.kind == PlanItemKind::Blocking
                && matches!(
                    item.state,
                    PlanItemState::Fixed | PlanItemState::Open | PlanItemState::StillStanding
                )
        })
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
                "evidence": {
                    "type": "string",
                    "minLength": 1
                }
            }
        }),
    );
    if fixed_ids.is_empty() {
        statuses_schema.insert("maxItems".to_string(), json!(0));
    }

    json!({
        "$schema": SCHEMA_DRAFT_2020_12,
        "type": "object",
        "required": ["summary", "statuses", "new_blocking"],
        "additionalProperties": false,
        "properties": {
            "summary": {
                "type": "string",
                "minLength": 1
            },
            "statuses": Value::Object(statuses_schema),
            "new_blocking": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["title", "evidence", "declared_new"],
                    "additionalProperties": false,
                    "properties": {
                        "title": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": MAX_TITLE_LENGTH
                        },
                        "evidence": {
                            "type": "string",
                            "minLength": 1
                        },
                        "declared_new": {
                            "const": true
                        }
                    }
                }
            }
        }
    })
}
