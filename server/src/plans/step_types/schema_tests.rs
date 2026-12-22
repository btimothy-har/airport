use serde_json::{Value, json};

use crate::plans::contract::{
    CheckerFirstLookReport, CheckerLaterLookReport, PlanItemKind, PlanItemState, PlanStepKind,
};
use crate::plans::seams::StepTypeProvider;
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::step_types::test_support::{sample_item, sample_plan, sample_step};

const ALLOWED_KEYWORDS: &[&str] = &[
    "$schema",
    "type",
    "required",
    "additionalProperties",
    "properties",
    "items",
    "enum",
    "const",
    "minLength",
    "maxLength",
    "minimum",
    "maxItems",
    "contains",
    "minContains",
    "maxContains",
];

/// Evaluates JSON instances against the Draft 2020-12 keywords emitted by `schema.rs`.
fn validate_schema(schema: &Value, instance: &Value) -> Result<(), String> {
    let obj = schema.as_object().ok_or("schema must be object")?;
    for key in obj.keys() {
        if !ALLOWED_KEYWORDS.contains(&key.as_str()) {
            return Err(format!("unsupported keyword {key}"));
        }
    }

    if let Some(const_val) = obj.get("const")
        && instance != const_val
    {
        return Err(format!("expected const {const_val}, got {instance}"));
    }

    if let Some(enum_vals) = obj.get("enum").and_then(Value::as_array)
        && !enum_vals.iter().any(|v| v == instance)
    {
        return Err(format!("value {instance} not in enum {enum_vals:?}"));
    }

    if let Some(ty_val) = obj.get("type") {
        let ty = ty_val.as_str().ok_or("type must be string")?;
        let ok = match ty {
            "object" => instance.is_object(),
            "array" => instance.is_array(),
            "string" => instance.is_string(),
            "integer" => instance.as_i64().is_some() || instance.as_u64().is_some(),
            _ => return Err(format!("unsupported type {ty}")),
        };
        if !ok {
            return Err(format!("expected type {ty}, got {instance}"));
        }
    }

    if let Some(s) = instance.as_str() {
        let len = s.chars().count();
        if let Some(min) = obj.get("minLength").and_then(Value::as_u64)
            && (len as u64) < min
        {
            return Err(format!("string length {len} < minLength {min}"));
        }
        if let Some(max) = obj.get("maxLength").and_then(Value::as_u64)
            && (len as u64) > max
        {
            return Err(format!("string length {len} > maxLength {max}"));
        }
    }

    if let Some(n) = instance.as_i64()
        && let Some(min) = obj.get("minimum").and_then(Value::as_i64)
        && n < min
    {
        return Err(format!("integer {n} < minimum {min}"));
    }

    if let Some(map) = instance.as_object() {
        if let Some(req) = obj.get("required").and_then(Value::as_array) {
            for key in req.iter().filter_map(Value::as_str) {
                if !map.contains_key(key) {
                    return Err(format!("missing required property {key}"));
                }
            }
        }
        let props = obj.get("properties").and_then(Value::as_object);
        let addl = obj.get("additionalProperties");
        for (k, v) in map {
            if let Some(prop_schema) = props.and_then(|p| p.get(k)) {
                validate_schema(prop_schema, v).map_err(|e| format!("{k}: {e}"))?;
            } else if let Some(addl_val) = addl {
                match addl_val {
                    Value::Bool(false) => return Err(format!("additional property {k} forbidden")),
                    Value::Object(_) => {
                        validate_schema(addl_val, v).map_err(|e| format!("{k}: {e}"))?;
                    }
                    _ => return Err("unsupported additionalProperties".to_string()),
                }
            }
        }
    }

    if let Some(arr) = instance.as_array() {
        if let Some(max) = obj.get("maxItems").and_then(Value::as_u64)
            && (arr.len() as u64) > max
        {
            return Err(format!("array len {} > maxItems {max}", arr.len()));
        }
        if let Some(item_schema) = obj.get("items") {
            for (idx, elem) in arr.iter().enumerate() {
                validate_schema(item_schema, elem).map_err(|e| format!("[{idx}]: {e}"))?;
            }
        }
        if let Some(contains_schema) = obj.get("contains") {
            let count = arr
                .iter()
                .filter(|elem| validate_schema(contains_schema, elem).is_ok())
                .count() as u64;
            let min_c = obj.get("minContains").and_then(Value::as_u64).unwrap_or(1);
            if count < min_c {
                return Err(format!("contains count {count} < minContains {min_c}"));
            }
            if let Some(max_c) = obj.get("maxContains").and_then(Value::as_u64)
                && count > max_c
            {
                return Err(format!("contains count {count} > maxContains {max_c}"));
            }
        }
    }

    Ok(())
}

fn assert_first_look_accepts(schema: &Value, instance: Value) {
    validate_schema(schema, &instance).expect("schema should accept first-look report");
    serde_json::from_value::<CheckerFirstLookReport>(instance)
        .expect("accepted first-look report should deserialize into CheckerFirstLookReport");
}

fn assert_later_look_accepts(schema: &Value, instance: Value) {
    validate_schema(schema, &instance).expect("schema should accept later-look report");
    serde_json::from_value::<CheckerLaterLookReport>(instance)
        .expect("accepted later-look report should deserialize into CheckerLaterLookReport");
}

#[test]
fn first_look_schema_accepts_fitting_reports_and_refuses_six_suggestions_and_bad_fields() {
    let provider = BuiltinStepTypes;
    let build = sample_step("build", PlanStepKind::Build);
    let design = sample_step("design", PlanStepKind::Design);
    let plan = sample_plan(vec![design.clone(), build.clone()]);

    let schema = provider
        .check_spec(&plan, &build, 1, false)
        .expect("build schema")
        .output_schema;
    assert_eq!(
        schema["$schema"],
        json!("https://json-schema.org/draft/2020-12/schema")
    );
    assert_eq!(schema["additionalProperties"], json!(false));
    assert_eq!(schema["properties"]["items"]["minContains"], json!(0));
    assert_eq!(schema["properties"]["items"]["maxContains"], json!(5));

    assert_first_look_accepts(&schema, json!({ "summary": "All green.", "items": [] }));

    let exact_title = "x".repeat(80);
    let mut mixed = Vec::new();
    for i in 0..6 {
        mixed.push(json!({ "kind": "blocking", "title": if i == 0 { exact_title.clone() } else { format!("B{i}") }, "evidence": "a.rs:1" }));
    }
    for i in 0..5 {
        mixed.push(json!({ "kind": "suggestion", "title": format!("S{i}"), "evidence": "a.rs:2" }));
    }
    assert_first_look_accepts(&schema, json!({ "summary": "Mixed.", "items": mixed }));

    let six_suggestions: Vec<Value> = (0..6)
        .map(|i| json!({ "kind": "suggestion", "title": format!("S{i}"), "evidence": "a.rs:2" }))
        .collect();
    assert!(
        validate_schema(
            &schema,
            &json!({ "summary": "Too many.", "items": six_suggestions })
        )
        .is_err()
    );

    let long_title = "x".repeat(81);
    for invalid in [
        json!({ "summary": "", "items": [] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "", "evidence": "a:1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": long_title, "evidence": "a:1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x", "evidence": "" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x", "evidence": "a:1", "priority": "P1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "P1", "title": "x", "evidence": "a:1" }] }),
        json!({ "items": [] }),
        json!({ "summary": "ok" }),
        json!({ "summary": "ok", "items": [], "extra": true }),
    ] {
        assert!(
            validate_schema(&schema, &invalid).is_err(),
            "expected refusal for {invalid}"
        );
    }

    let design_schema = provider
        .check_spec(&plan, &design, 1, false)
        .expect("design schema")
        .output_schema;
    assert_first_look_accepts(
        &design_schema,
        json!({ "summary": "ok", "items": [], "estimates": { "build": 350 } }),
    );
    for bad_est in [
        json!({ "summary": "ok", "items": [], "estimates": { "build": 0 } }),
        json!({ "summary": "ok", "items": [], "estimates": { "build": "350" } }),
    ] {
        assert!(validate_schema(&design_schema, &bad_est).is_err());
    }
}

#[test]
fn later_look_schema_accepts_fitting_reports_and_refuses_suggestions_and_unknown_ids() {
    let provider = BuiltinStepTypes;
    let mut step = sample_step("build", PlanStepKind::Build);
    step.items = vec![
        sample_item("B0", PlanItemKind::Blocking, PlanItemState::Open),
        sample_item("B1", PlanItemKind::Blocking, PlanItemState::Fixed),
        sample_item("B2", PlanItemKind::Blocking, PlanItemState::StillStanding),
        sample_item("B3", PlanItemKind::Blocking, PlanItemState::Resolved),
        sample_item("B4", PlanItemKind::Blocking, PlanItemState::Declined),
        sample_item("B5", PlanItemKind::Blocking, PlanItemState::Accepted),
        sample_item("B6", PlanItemKind::Blocking, PlanItemState::Duplicate),
        sample_item("S1", PlanItemKind::Suggestion, PlanItemState::Ignored),
    ];
    let plan = sample_plan(vec![step.clone()]);
    let schema = provider
        .check_spec(&plan, &step, 2, false)
        .expect("later schema")
        .output_schema;

    assert_eq!(
        schema["$schema"],
        json!("https://json-schema.org/draft/2020-12/schema")
    );
    assert_eq!(schema["type"], json!("object"));
    assert_eq!(schema["additionalProperties"], json!(false));
    assert!(schema["properties"].get("items").is_none());
    assert_eq!(
        schema["properties"]["statuses"]["items"]["properties"]["id"]["enum"],
        json!(["B0", "B1", "B2"])
    );
    assert_eq!(
        schema["properties"]["new_blocking"]["items"]["properties"]["declared_new"]["const"],
        json!(true)
    );

    assert_later_look_accepts(
        &schema,
        json!({
            "summary": "Checked B0, B1, B2.",
            "statuses": [
                { "id": "B0", "status": "resolved", "evidence": "ok" },
                { "id": "B1", "status": "resolved", "evidence": "cargo test passed" },
                { "id": "B2", "status": "still_standing", "evidence": "still fails" }
            ],
            "new_blocking": [{ "title": "Panic on empty input", "evidence": "src/a.rs:12", "declared_new": true }]
        }),
    );

    for bad_id in ["B99", "B3", "B4", "B5", "B6", "S1"] {
        assert!(
            validate_schema(
                &schema,
                &json!({
                    "summary": "Checked.",
                    "statuses": [{ "id": bad_id, "status": "resolved", "evidence": "ok" }],
                    "new_blocking": []
                })
            )
            .is_err(),
            "status id {bad_id} must be refused"
        );
    }

    let long_title = "x".repeat(81);
    for invalid in [
        json!({
            "summary": "Checked.",
            "statuses": [],
            "new_blocking": [],
            "items": [{ "kind": "suggestion", "title": "Tidy", "evidence": "a.rs:1" }]
        }),
        json!({ "summary": "", "statuses": [], "new_blocking": [] }),
        json!({ "statuses": [], "new_blocking": [] }),
        json!({ "summary": "Checked.", "new_blocking": [] }),
        json!({ "summary": "Checked.", "statuses": [] }),
        json!({ "summary": "ok", "statuses": [{ "id": "B1", "status": "fixed", "evidence": "ok" }], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": [{ "id": "B1", "status": "resolved" }], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": [{ "id": "B1", "status": "resolved", "evidence": "" }], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": [{ "id": "B1", "status": "resolved", "evidence": "ok", "extra": 1 }], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": "", "evidence": "a:1", "declared_new": true }] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": long_title, "evidence": "a:1", "declared_new": true }] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": "Bug", "evidence": "", "declared_new": true }] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": "Bug", "evidence": "a:1", "declared_new": false }] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": "Bug", "evidence": "a:1" }] }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [{ "title": "Bug", "evidence": "a:1", "declared_new": true, "kind": "suggestion" }] }),
    ] {
        assert!(
            validate_schema(&schema, &invalid).is_err(),
            "expected refusal for {invalid}"
        );
    }

    let mut no_checkable = sample_step("build", PlanStepKind::Build);
    no_checkable.items = vec![
        sample_item("B1", PlanItemKind::Blocking, PlanItemState::Resolved),
        sample_item("S1", PlanItemKind::Suggestion, PlanItemState::Actioned),
    ];
    let plan2 = sample_plan(vec![no_checkable.clone()]);
    let schema2 = provider
        .check_spec(&plan2, &no_checkable, 2, false)
        .expect("empty checkable")
        .output_schema;
    assert_eq!(schema2["properties"]["statuses"]["maxItems"], json!(0));
    assert_later_look_accepts(
        &schema2,
        json!({ "summary": "ok", "statuses": [], "new_blocking": [] }),
    );
    assert!(
        validate_schema(
            &schema2,
            &json!({
                "summary": "ok",
                "statuses": [{ "id": "B1", "status": "resolved", "evidence": "ok" }],
                "new_blocking": []
            })
        )
        .is_err()
    );
}
