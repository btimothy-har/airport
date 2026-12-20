//! Herdr layout sync for the airport keeper block, matching `airportLayout` and
//! `syncLayout` in `program/install/install.ts`.

use std::fs;
use std::path::Path;

use crate::AirportError;
use crate::keys::OrderedValue;

const KEEPER_ID: &str = "airport-keeper";
const NO_WORK_COLUMN: &str =
    "layouts/main.json has no \"work\" column: Herdr's main layout changed";

fn keeper_node() -> OrderedValue {
    OrderedValue::Object(vec![
        ("id".into(), OrderedValue::String(KEEPER_ID.into())),
        ("type".into(), OrderedValue::String("block".into())),
        (
            "size".into(),
            OrderedValue::Object(vec![("px".into(), OrderedValue::Number(1.into()))]),
        ),
        (
            "content".into(),
            OrderedValue::Object(vec![("mod".into(), OrderedValue::String("airport".into()))]),
        ),
    ])
}

fn find_column_mut<'a>(node: &'a mut OrderedValue, id: &str) -> Option<&'a mut Vec<OrderedValue>> {
    let OrderedValue::Object(entries) = node else {
        return None;
    };
    let matches_id = entries
        .iter()
        .any(|(k, v)| k == "id" && matches!(v, OrderedValue::String(s) if s == id));
    let children_idx = entries
        .iter()
        .position(|(k, v)| k == "children" && matches!(v, OrderedValue::Array(_)))?;
    if matches_id {
        return match &mut entries[children_idx].1 {
            OrderedValue::Array(items) => Some(items),
            _ => None,
        };
    }
    if let OrderedValue::Array(children) = &mut entries[children_idx].1 {
        for child in children {
            if let Some(found) = find_column_mut(child, id) {
                return Some(found);
            }
        }
    }
    None
}

/// Herdr's main layout plus a one-pixel block that runs the keeper mod, as the last child
/// of the `work` column. Preserves JSON key order and leaves its input untouched.
pub(crate) fn airport_layout(main: &OrderedValue) -> Result<OrderedValue, AirportError> {
    let mut layout = main.clone();
    let Some(children) = find_column_mut(&mut layout, "work") else {
        return Err(AirportError::new(NO_WORK_COLUMN));
    };
    let has_keeper = children.iter().any(|c| {
        matches!(c, OrderedValue::Object(entries) if entries.iter().any(|(k, v)| {
            k == "id" && matches!(v, OrderedValue::String(s) if s == KEEPER_ID)
        }))
    });
    if !has_keeper {
        children.push(keeper_node());
    }
    Ok(layout)
}

/// Brings `layouts/airport.json` back in line with `layouts/main.json`, once Herdr has made it;
/// preserves JSON key insertion order (matching TypeScript `JSON.stringify`) and returns `true`
/// when it wrote.
pub fn sync_layout(herdr_home: &Path) -> Result<bool, AirportError> {
    let layouts = herdr_home.join("layouts");
    let target = layouts.join("airport.json");
    if !target.exists() {
        return Ok(false);
    }
    let current_text = fs::read_to_string(&target).map_err(|e| AirportError::new(e.to_string()))?;
    let current: OrderedValue =
        serde_json::from_str(&current_text).map_err(|e| AirportError::new(e.to_string()))?;
    let main_text = fs::read_to_string(layouts.join("main.json"))
        .map_err(|e| AirportError::new(e.to_string()))?;
    let main: OrderedValue =
        serde_json::from_str(&main_text).map_err(|e| AirportError::new(e.to_string()))?;

    let mut wanted = airport_layout(&main)?;
    if let OrderedValue::Object(cur_entries) = &current
        && let Some((_, cloned_from)) = cur_entries.iter().find(|(k, _)| k == "cloned_from")
        && let OrderedValue::Object(wanted_entries) = &mut wanted
    {
        if let Some(slot) = wanted_entries.iter_mut().find(|(k, _)| k == "cloned_from") {
            slot.1 = cloned_from.clone();
        } else {
            wanted_entries.push(("cloned_from".to_string(), cloned_from.clone()));
        }
    }
    if current.deep_eq(&wanted) {
        return Ok(false);
    }
    let mut text =
        serde_json::to_string_pretty(&wanted).map_err(|e| AirportError::new(e.to_string()))?;
    text.push('\n');
    fs::write(&target, text).map_err(|e| AirportError::new(e.to_string()))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    const MAIN_JSON: &str = r#"{
  "id": "root",
  "type": "row",
  "divider": "line",
  "children": [
    {
      "id": "sidebar",
      "type": "column",
      "children": [{ "id": "spaces", "type": "block", "content": { "mod": "spaces" } }]
    },
    {
      "id": "work",
      "type": "column",
      "children": [
        { "id": "tabs", "type": "block", "size": { "px": 42 }, "content": { "mod": "tabs" } },
        { "id": "status", "type": "block", "size": { "px": 28 }, "content": { "mod": "workspace-status" } }
      ]
    }
  ]
}"#;

    fn parse(json: &str) -> OrderedValue {
        serde_json::from_str(json).unwrap()
    }

    fn count_keepers(node: &OrderedValue) -> usize {
        let OrderedValue::Object(entries) = node else {
            return 0;
        };
        let here = usize::from(
            entries
                .iter()
                .any(|(k, v)| k == "id" && matches!(v, OrderedValue::String(s) if s == KEEPER_ID)),
        );
        let nested: usize = entries
            .iter()
            .find(|(k, _)| k == "children")
            .and_then(|(_, v)| match v {
                OrderedValue::Array(items) => Some(items.iter().map(count_keepers).sum()),
                _ => None,
            })
            .unwrap_or(0);
        here + nested
    }

    fn temp_herdr_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "airport-layout-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(dir.join("layouts")).unwrap();
        fs::write(dir.join("layouts/main.json"), MAIN_JSON).unwrap();
        dir
    }

    #[test]
    fn airport_layout_appends_keeper_idempotently_and_finds_nested_work_column() {
        let main = parse(MAIN_JSON);
        let layout = airport_layout(&main).unwrap();
        assert_eq!(count_keepers(&layout), 1);
        assert_eq!(airport_layout(&layout).unwrap(), layout);

        let nested = parse(
            r#"{"id":"root","type":"row","children":[{"id":"outer","type":"column","children":[{"id":"work","type":"column","children":[]}]}]}"#,
        );
        let nested_out = airport_layout(&nested).unwrap();
        let expected_nested = parse(
            r#"{"id":"root","type":"row","children":[{"id":"outer","type":"column","children":[{"id":"work","type":"column","children":[{"id":"airport-keeper","type":"block","size":{"px":1},"content":{"mod":"airport"}}]}]}]}"#,
        );
        assert_eq!(nested_out, expected_nested);
    }

    #[test]
    fn airport_layout_refuses_missing_or_non_column_work_node() {
        let cases = [
            r#"{"id":"root","type":"row","children":[{"id":"sidebar","type":"column","children":[]}]}"#,
            r#"{"id":"root","type":"row","children":[{"id":"work","type":"block"}]}"#,
        ];
        for bad in cases {
            assert_eq!(
                airport_layout(&parse(bad)).unwrap_err().message,
                NO_WORK_COLUMN
            );
        }
    }

    #[test]
    fn sync_layout_noops_when_airport_json_absent_even_without_main_json() {
        let home = temp_herdr_home();
        assert!(!sync_layout(&home).unwrap());
        fs::remove_file(home.join("layouts/main.json")).unwrap();
        assert!(!sync_layout(&home).unwrap());
        assert_eq!(fs::read_dir(home.join("layouts")).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sync_layout_preserves_key_order_cloned_from_idempotency_and_follows_main() {
        let home = temp_herdr_home();
        let clone = home.join("layouts/airport.json");
        let initial_clone = format!(
            "{},\n  \"cloned_from\": {{\n    \"name\": \"main\",\n    \"version\": \"0.1.16\"\n  }}\n}}\n",
            MAIN_JSON.strip_suffix("\n}").unwrap()
        );
        fs::write(&clone, &initial_clone).unwrap();

        assert!(sync_layout(&home).unwrap());
        let written = fs::read_to_string(&clone).unwrap();
        // Verify exact TypeScript key order: root id, type, divider, children, cloned_from;
        // keeper id, type, size, content; 2-space indent and trailing newline.
        let expected_bytes = r#"{
  "id": "root",
  "type": "row",
  "divider": "line",
  "children": [
    {
      "id": "sidebar",
      "type": "column",
      "children": [
        {
          "id": "spaces",
          "type": "block",
          "content": {
            "mod": "spaces"
          }
        }
      ]
    },
    {
      "id": "work",
      "type": "column",
      "children": [
        {
          "id": "tabs",
          "type": "block",
          "size": {
            "px": 42
          },
          "content": {
            "mod": "tabs"
          }
        },
        {
          "id": "status",
          "type": "block",
          "size": {
            "px": 28
          },
          "content": {
            "mod": "workspace-status"
          }
        },
        {
          "id": "airport-keeper",
          "type": "block",
          "size": {
            "px": 1
          },
          "content": {
            "mod": "airport"
          }
        }
      ]
    }
  ],
  "cloned_from": {
    "name": "main",
    "version": "0.1.16"
  }
}
"#;
        assert_eq!(written, expected_bytes);

        // Set mtime back so an unwanted rewrite would change it.
        let past = SystemTime::now() - Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(&clone)
            .unwrap()
            .set_modified(past)
            .unwrap();
        let before = fs::metadata(&clone).unwrap().modified().unwrap();
        assert!(!sync_layout(&home).unwrap());
        assert_eq!(fs::metadata(&clone).unwrap().modified().unwrap(), before);

        // Different key order with equal structure is a no-op (guards order-independent deep_eq).
        let reordered = r#"{"cloned_from":{"version":"0.1.16","name":"main"},"type":"row","divider":"line","id":"root","children":[{"type":"column","id":"sidebar","children":[{"content":{"mod":"spaces"},"type":"block","id":"spaces"}]},{"type":"column","id":"work","children":[{"content":{"mod":"tabs"},"size":{"px":42},"type":"block","id":"tabs"},{"content":{"mod":"workspace-status"},"size":{"px":28},"type":"block","id":"status"},{"content":{"mod":"airport"},"size":{"px":1},"type":"block","id":"airport-keeper"}]}]}"#;
        fs::write(&clone, reordered).unwrap();
        assert!(!sync_layout(&home).unwrap());
        assert_eq!(fs::read_to_string(&clone).unwrap(), reordered);
        // Follow a change in main.json and drop cloned_from when absent on airport.json.
        let main_with_keeper = airport_layout(&parse(MAIN_JSON)).unwrap();
        fs::write(&clone, serde_json::to_string(&main_with_keeper).unwrap()).unwrap();
        assert!(!sync_layout(&home).unwrap());
        let changed_json = r#"{"id":"root","type":"row","divider":"line","children":[{"id":"sidebar","type":"column","children":[{"id":"spaces","type":"block","content":{"mod":"spaces"}},{"id":"agents","type":"block","content":{"mod":"agents"}}]},{"id":"work","type":"column","children":[{"id":"tabs","type":"block","size":{"px":42},"content":{"mod":"tabs"}},{"id":"status","type":"block","size":{"px":28},"content":{"mod":"workspace-status"}}]}]}"#;
        fs::write(home.join("layouts/main.json"), changed_json).unwrap();
        assert!(sync_layout(&home).unwrap());
        let updated = parse(&fs::read_to_string(&clone).unwrap());
        assert!(updated.deep_eq(&airport_layout(&parse(changed_json)).unwrap()));
        assert_eq!(count_keepers(&updated), 1);
        assert!(
            matches!(&updated, OrderedValue::Object(entries) if !entries.iter().any(|(k, _)| k == "cloned_from"))
        );

        let _ = fs::remove_dir_all(&home);
    }
}
