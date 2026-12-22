use serde_json::{Value, json};

use crate::plans::contract::{
    CheckerFirstLookReport, CheckerLaterLookReport, PlanItemKind, PlanItemState, PlanStepKind,
    PlanStepState,
};
use crate::plans::seams::StepTypeProvider;
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::step_types::test_support::{
    sample_item, sample_patches, sample_plan, sample_step,
};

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
    "pattern",
    "minItems",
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
        if let Some(pattern) = obj.get("pattern").and_then(Value::as_str) {
            assert_eq!(pattern, "\\S", "the only pattern this evaluator knows");
            if s.trim().is_empty() {
                return Err("blank string".to_string());
            }
        }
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
        if let Some(min) = obj.get("minItems").and_then(Value::as_u64)
            && (arr.len() as u64) < min
        {
            return Err(format!("array len {} < minItems {min}", arr.len()));
        }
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

#[test]
fn fitting_reports_for_every_checked_type_and_look_validate_and_round_trip() {
    let provider = BuiltinStepTypes;

    for (id, kind, spec_line) in [
        ("design", PlanStepKind::Design, None),
        ("spec", PlanStepKind::Spec, None),
        ("build", PlanStepKind::Build, None),
        ("spec-build", PlanStepKind::Build, Some("local://x-spec.md")),
    ] {
        let mut step = sample_step(id, kind);
        step.spec = spec_line.map(str::to_string);
        step.items = vec![sample_item(
            "B1",
            PlanItemKind::Blocking,
            PlanItemState::Fixed,
        )];
        let plan = sample_plan(vec![step.clone(), sample_step("next", PlanStepKind::Build)]);

        let first_schema = provider
            .check_spec(&plan, &step, 1, false, &sample_patches())
            .expect("look 1")
            .output_schema;
        let first_report = if kind == PlanStepKind::Design {
            json!({
                "summary": "Design complete.",
                "items": [{ "kind": "suggestion", "title": "Clarify edge", "evidence": "design.md:10" }],
                "estimates": { "next": 350 }
            })
        } else {
            json!({
                "summary": "Checks ran.",
                "items": [{ "kind": "blocking", "title": "Fix parse", "evidence": "src/a.rs:4" }]
            })
        };
        validate_schema(&first_schema, &first_report).expect("look 1 valid");
        let parsed: CheckerFirstLookReport =
            serde_json::from_value(first_report.clone()).expect("look 1 round-trip");
        assert_eq!(parsed.summary, first_report["summary"]);
        assert_eq!(parsed.items.len(), 1);

        let later_schema = provider
            .check_spec(&plan, &step, 2, false, &sample_patches())
            .expect("look 2")
            .output_schema;
        let later_report = json!({
            "summary": "Verified B1.",
            "statuses": [{ "id": "B1", "status": "resolved", "evidence": "cargo test passed" }],
            "new_blocking": [{ "title": "Regression", "evidence": "src/a.rs:9", "declared_new": true }]
        });
        validate_schema(&later_schema, &later_report).expect("look 2 valid");
        let parsed_later: CheckerLaterLookReport =
            serde_json::from_value(later_report.clone()).expect("look 2 round-trip");
        assert_eq!(parsed_later.summary, "Verified B1.");
        assert_eq!(parsed_later.statuses.len(), 1);
        assert_eq!(parsed_later.new_blocking.len(), 1);
    }
}

#[test]
fn first_look_schema_enforces_suggestion_cap_design_estimates_and_unknown_properties() {
    let provider = BuiltinStepTypes;
    let build = sample_step("build", PlanStepKind::Build);
    let design = sample_step("design", PlanStepKind::Design);
    let plan = sample_plan(vec![design.clone(), build.clone()]);

    let build_schema = provider
        .check_spec(&plan, &build, 1, false, &sample_patches())
        .expect("build schema")
        .output_schema;
    assert_eq!(
        build_schema["$schema"],
        json!("https://json-schema.org/draft/2020-12/schema")
    );

    // 50 blocking + 5 suggestions accepted; 6 suggestions refused.
    let mut fullest: Vec<Value> = (0..50)
        .map(|i| json!({ "kind": "blocking", "title": format!("B{i}"), "evidence": "a.rs:1" }))
        .collect();
    fullest.extend(
        (0..5).map(
            |i| json!({ "kind": "suggestion", "title": format!("S{i}"), "evidence": "a.rs:2" }),
        ),
    );
    assert!(validate_schema(&build_schema, &json!({ "summary": "ok", "items": fullest })).is_ok());

    let six_suggestions: Vec<Value> = (0..6)
        .map(|i| json!({ "kind": "suggestion", "title": format!("S{i}"), "evidence": "a.rs:2" }))
        .collect();
    assert!(
        validate_schema(
            &build_schema,
            &json!({ "summary": "Too many.", "items": six_suggestions })
        )
        .is_err()
    );

    for invalid in [
        json!({ "summary": "ok", "items": [], "extra": true }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x", "evidence": "a:1", "priority": "P1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "P1", "title": "x", "evidence": "a:1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x".repeat(81), "evidence": "a:1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": " ", "evidence": "a:1" }] }),
        json!({ "summary": "ok", "items": [{ "kind": "blocking", "title": "x", "evidence": "x".repeat(4001) }] }),
        json!({ "summary": "x".repeat(4001), "items": [] }),
        json!({ "summary": "ok", "items": vec![json!({ "kind": "blocking", "title": "x", "evidence": "a:1" }); 56] }),
    ] {
        assert!(validate_schema(&build_schema, &invalid).is_err());
    }

    // Design requires `estimates`, allows empty `{}` when no build follows, refuses missing/invalid and
    // every build but a following one.
    let mut dropped = sample_step("dropped", PlanStepKind::Build);
    dropped.state = PlanStepState::Dropped;
    let early = sample_step("early", PlanStepKind::Build);
    let plan = sample_plan(vec![early, design.clone(), build, dropped]);
    let design_schema = provider
        .check_spec(&plan, &design, 1, false, &sample_patches())
        .expect("design schema")
        .output_schema;
    assert!(
        validate_schema(
            &design_schema,
            &json!({ "summary": "ok", "items": [], "estimates": {} })
        )
        .is_ok()
    );
    assert!(
        validate_schema(
            &design_schema,
            &json!({ "summary": "ok", "items": [], "estimates": { "build": 350 } })
        )
        .is_ok()
    );
    for bad_design in [
        json!({ "summary": "ok", "items": [] }),
        json!({ "summary": "ok", "items": [], "estimates": { "build": 0 } }),
        json!({ "summary": "ok", "items": [], "estimates": { "build": "350" } }),
        json!({ "summary": "ok", "items": [], "estimates": { "design": 350 } }),
        json!({ "summary": "ok", "items": [], "estimates": { "gone": 350 } }),
        json!({ "summary": "ok", "items": [], "estimates": { "early": 350 } }),
        json!({ "summary": "ok", "items": [], "estimates": { "dropped": 350 } }),
    ] {
        assert!(validate_schema(&design_schema, &bad_design).is_err());
    }
}

#[test]
fn later_look_schema_allows_fixed_blocking_ids_only_and_refuses_suggestions_and_unknown_fields() {
    let provider = BuiltinStepTypes;
    let mut step = sample_step("build", PlanStepKind::Build);
    step.items = vec![
        sample_item("B0", PlanItemKind::Blocking, PlanItemState::Open),
        sample_item("B1", PlanItemKind::Blocking, PlanItemState::Fixed),
        sample_item("B2", PlanItemKind::Blocking, PlanItemState::StillStanding),
        sample_item("B3", PlanItemKind::Blocking, PlanItemState::Resolved),
        sample_item("B4", PlanItemKind::Blocking, PlanItemState::Declined),
        sample_item("S1", PlanItemKind::Suggestion, PlanItemState::Ignored),
    ];
    let plan = sample_plan(vec![step.clone()]);
    let schema = provider
        .check_spec(&plan, &step, 2, false, &sample_patches())
        .expect("later schema")
        .output_schema;

    assert!(
        validate_schema(
            &schema,
            &json!({
                "summary": "B1 checked.",
                "statuses": [{ "id": "B1", "status": "still_standing", "evidence": "fails" }],
                "new_blocking": []
            })
        )
        .is_ok()
    );

    // Only `Fixed` blocking id (`B1`) is allowed; unknown, Open, StillStanding, closed, and suggestion ids are refused.
    for bad_id in ["B99", "B0", "B2", "B3", "B4", "S1"] {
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

    // Suggestions, unknown properties, declared_new != true and a fixed item with no status are refused.
    let b1 = json!([{ "id": "B1", "status": "resolved", "evidence": "ok" }]);
    for invalid in [
        json!({
            "summary": "Checked.",
            "statuses": b1,
            "new_blocking": [],
            "items": [{ "kind": "suggestion", "title": "Tidy", "evidence": "a.rs:1" }]
        }),
        json!({ "summary": "ok", "statuses": [], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": b1, "new_blocking": [], "extra": true }),
        json!({ "summary": "ok", "statuses": b1, "new_blocking": [{ "title": "Bug", "evidence": "a:1", "declared_new": false }] }),
        json!({ "summary": "ok", "statuses": b1, "new_blocking": [{ "title": "Bug", "evidence": "a:1", "declared_new": true, "kind": "suggestion" }] }),
        json!({ "summary": "x".repeat(4001), "statuses": b1, "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": [{ "id": "B1", "status": "resolved", "evidence": "x".repeat(4001) }], "new_blocking": [] }),
        json!({ "summary": "ok", "statuses": b1, "new_blocking": [{ "title": "Bug", "evidence": "x".repeat(4001), "declared_new": true }] }),
        json!({ "summary": "ok", "statuses": b1, "new_blocking": vec![json!({ "title": "Bug", "evidence": "a:1", "declared_new": true }); 51] }),
    ] {
        assert!(validate_schema(&schema, &invalid).is_err());
    }

    // Zero fixed blocking items -> statuses must be empty.
    let mut no_fixed = sample_step("build", PlanStepKind::Build);
    no_fixed.items = vec![sample_item(
        "B1",
        PlanItemKind::Blocking,
        PlanItemState::Open,
    )];
    let plan2 = sample_plan(vec![no_fixed.clone()]);
    let schema2 = provider
        .check_spec(&plan2, &no_fixed, 2, false, &sample_patches())
        .expect("empty fixed")
        .output_schema;
    assert!(
        validate_schema(
            &schema2,
            &json!({ "summary": "ok", "statuses": [], "new_blocking": [] })
        )
        .is_ok()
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
