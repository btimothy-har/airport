//! Herdr key-binding setup, matching `program/install/keys.ts`.

use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::ser::PrettyFormatter;

use crate::extras::replace;

const AIRPORT_KEYS: [(&str, &str); 4] = [
    ("cmd-shift-n", "airport.yazi"),
    ("cmd-alt-n", "airport.lazygit"),
    ("cmd-alt-t", "airport.tower"),
    ("cmd-shift-t", "airport.tickets"),
];

const SECTION: &str = "layout:airport";

/// Strict JSON value that preserves object key insertion order without enabling
/// `serde_json`'s workspace-wide `preserve_order` feature.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum OrderedValue {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<OrderedValue>),
    Object(Vec<(String, OrderedValue)>),
}

impl OrderedValue {
    /// Structural JSON equality (object keys compared regardless of order, matching JS `isDeepStrictEqual`).
    pub(crate) fn deep_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Null, Self::Null) => true,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Number(a), Self::Number(b)) => a == b,
            (Self::String(a), Self::String(b)) => a == b,
            (Self::Array(a), Self::Array(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.deep_eq(y))
            }
            (Self::Object(a), Self::Object(b)) => {
                a.len() == b.len()
                    && a.iter()
                        .all(|(k, v)| b.iter().any(|(bk, bv)| bk == k && v.deep_eq(bv)))
            }
            _ => false,
        }
    }
}

impl<'de> Deserialize<'de> for OrderedValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OrderedVisitor;

        impl<'de> Visitor<'de> for OrderedVisitor {
            type Value = OrderedValue;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON value")
            }

            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(OrderedValue::Bool(v))
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(OrderedValue::Number(v.into()))
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(OrderedValue::Number(v.into()))
            }

            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
                serde_json::Number::from_f64(v)
                    .map(OrderedValue::Number)
                    .ok_or_else(|| E::custom("non-finite JSON number"))
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(OrderedValue::String(v.to_string()))
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(OrderedValue::String(v))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(OrderedValue::Null)
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(v) = seq.next_element()? {
                    items.push(v);
                }
                Ok(OrderedValue::Array(items))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries: Vec<(String, OrderedValue)> = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, OrderedValue>()? {
                    if let Some(slot) = entries.iter_mut().find(|(ek, _)| ek == &k) {
                        slot.1 = v;
                    } else {
                        entries.push((k, v));
                    }
                }
                Ok(OrderedValue::Object(entries))
            }
        }

        deserializer.deserialize_any(OrderedVisitor)
    }
}

impl Serialize for OrderedValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            OrderedValue::Null => serializer.serialize_unit(),
            OrderedValue::Bool(b) => serializer.serialize_bool(*b),
            OrderedValue::Number(n) => n.serialize(serializer),
            OrderedValue::String(s) => serializer.serialize_str(s),
            OrderedValue::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            OrderedValue::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (k, v) in entries {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

fn detect_indent(text: &str) -> &str {
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let bytes = line.as_bytes();
        let mut idx = 0;
        while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t') {
            idx += 1;
        }
        if idx > 0
            && line[idx..]
                .chars()
                .next()
                .is_some_and(|c| !c.is_whitespace())
        {
            return &line[..idx];
        }
    }
    "  "
}

fn by_hand(file: &Path, why: &str) -> Vec<String> {
    let pairs = AIRPORT_KEYS
        .iter()
        .map(|(k, a)| format!("\"{k}\": \"{a}\""))
        .collect::<Vec<_>>()
        .join(", ");
    vec![format!(
        "Did not set up the airport's keys: {} {why}. Add them to its \"{SECTION}\" section: {pairs}.",
        file.display()
    )]
}

/// Writes the airport's keys into the `layout:airport` section of `<herdr_home>/keys.json`
/// only when that section is absent, keeping the other sections, their order, the file's
/// indent and final newline. Anything else leaves the file untouched and returns the keys
/// to add by hand. A section that already holds all four bindings returns empty.
pub fn set_up_keys(herdr_home: &Path) -> Vec<String> {
    let file = herdr_home.join("keys.json");
    let text = match fs::read_to_string(&file) {
        Ok(t) => t,
        Err(err) if err.kind() == ErrorKind::NotFound => return by_hand(&file, "does not exist"),
        Err(err) => return by_hand(&file, &format!("could not be read ({err})")),
    };
    let Ok(OrderedValue::Object(mut sections)) = serde_json::from_str::<OrderedValue>(&text) else {
        return by_hand(&file, "is not plain JSON");
    };
    if let Some((_, section)) = sections.iter().find(|(k, _)| k == SECTION) {
        let has = matches!(section, OrderedValue::Object(entries) if AIRPORT_KEYS.iter().all(|(k, a)| {
            entries.iter().any(|(ek, ev)| ek == k && matches!(ev, OrderedValue::String(s) if s == a))
        }));
        return if has {
            Vec::new()
        } else {
            by_hand(&file, &format!("has a \"{SECTION}\" section without them"))
        };
    }

    let airport_section = OrderedValue::Object(
        AIRPORT_KEYS
            .iter()
            .map(|(k, a)| ((*k).to_string(), OrderedValue::String((*a).to_string())))
            .collect(),
    );
    sections.push((SECTION.to_string(), airport_section));

    let indent = detect_indent(&text);
    let mut buf = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(
        &mut buf,
        PrettyFormatter::with_indent(indent.as_bytes()),
    );
    if let Err(err) = OrderedValue::Object(sections).serialize(&mut ser) {
        return by_hand(&file, &format!("could not be written ({err})"));
    }
    if text.ends_with('\n') {
        buf.push(b'\n');
    }
    let write_res = fs::canonicalize(&file).and_then(|real| replace(&real, &buf));
    if let Err(err) = write_res {
        return by_hand(&file, &format!("could not be written ({err})"));
    }

    let bound = AIRPORT_KEYS
        .iter()
        .map(|(k, a)| format!("{k} {a}"))
        .collect::<Vec<_>>()
        .join(", ");
    vec![format!(
        "Bound in {} \"{SECTION}\": {bound}",
        file.display()
    )]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_home(text: Option<&str>) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "airport-keys-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("keys.json");
        if let Some(body) = text {
            fs::write(&file, body).unwrap();
        }
        (dir, file)
    }

    const BY_HAND: &str = r#"Add them to its "layout:airport" section: "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-alt-t": "airport.tower", "cmd-shift-t": "airport.tickets"."#;

    #[test]
    fn writes_absent_section_preserving_section_order_indent_and_trailing_newline() {
        let cases = [
            ("two spaces and final newline", "  ", "\n"),
            ("tabs and no final newline", "\t", ""),
        ];
        for (label, indent, end) in cases {
            // Put `terminal` before `global` so alphabetical sorting would visibly reorder them.
            let input = format!(
                "{{\n{i}\"terminal\": {{\n{i}{i}\"cmd-f\": \"terminal.search\"\n{i}}},\n{i}\"global\": {{\n{i}{i}\"cmd-n\": \"space.new\"\n{i}}}\n}}{end}",
                i = indent
            );
            let (dir, file) = temp_home(Some(&input));
            let expected = format!(
                "{{\n{i}\"terminal\": {{\n{i}{i}\"cmd-f\": \"terminal.search\"\n{i}}},\n{i}\"global\": {{\n{i}{i}\"cmd-n\": \"space.new\"\n{i}}},\n{i}\"layout:airport\": {{\n{i}{i}\"cmd-shift-n\": \"airport.yazi\",\n{i}{i}\"cmd-alt-n\": \"airport.lazygit\",\n{i}{i}\"cmd-alt-t\": \"airport.tower\",\n{i}{i}\"cmd-shift-t\": \"airport.tickets\"\n{i}}}\n}}{end}",
                i = indent
            );

            assert_eq!(
                set_up_keys(&dir),
                vec![format!(
                    "Bound in {} \"layout:airport\": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t airport.tickets",
                    file.display()
                )],
                "{label}"
            );
            assert_eq!(fs::read_to_string(&file).unwrap(), expected, "{label}");
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn leaves_section_with_all_keys_untouched_and_silent() {
        let input = "{\n  \"global\": {\n    \"cmd-n\": \"space.new\"\n  },\n  \"layout:airport\": {\n    \"cmd-shift-n\": \"airport.yazi\",\n    \"cmd-alt-n\": \"airport.lazygit\",\n    \"cmd-alt-t\": \"airport.tower\",\n    \"cmd-shift-t\": \"airport.tickets\",\n    \"cmd-x\": \"mine\"\n  }\n}\n";
        let (dir, file) = temp_home(Some(input));
        let before = fs::read(&file).unwrap();

        assert_eq!(set_up_keys(&dir), Vec::<String>::new());
        assert_eq!(fs::read(&file).unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_missing_non_json_or_incomplete_section_without_modifying_file() {
        let cases = [
            ("missing file", None, "does not exist"),
            (
                "comments",
                Some("{ // mine\n \"global\": {} }"),
                "is not plain JSON",
            ),
            ("json array", Some("[]"), "is not plain JSON"),
            (
                "empty section",
                Some(r#"{"layout:airport": {}}"#),
                r#"has a "layout:airport" section without them"#,
            ),
            (
                "only three keys",
                Some(
                    r#"{"layout:airport": {"cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-shift-t": "airport.tickets"}}"#,
                ),
                r#"has a "layout:airport" section without them"#,
            ),
            (
                "key bound to another action",
                Some(
                    r#"{"layout:airport": {"cmd-shift-n": "airport.yazi", "cmd-alt-n": "mine", "cmd-alt-t": "airport.tower", "cmd-shift-t": "airport.tickets"}}"#,
                ),
                r#"has a "layout:airport" section without them"#,
            ),
            (
                "section is string",
                Some(r#"{"layout:airport": "x"}"#),
                r#"has a "layout:airport" section without them"#,
            ),
            (
                "section is null",
                Some(r#"{"layout:airport": null}"#),
                r#"has a "layout:airport" section without them"#,
            ),
        ];
        for (label, text, why) in cases {
            let (dir, file) = temp_home(text);
            let before = text.map(|_| fs::read(&file).unwrap());
            assert_eq!(
                set_up_keys(&dir),
                vec![format!(
                    "Did not set up the airport's keys: {} {why}. {BY_HAND}",
                    file.display()
                )],
                "{label}"
            );
            let after = file.exists().then(|| fs::read(&file).unwrap());
            assert_eq!(after, before, "{label}");
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn write_failure_returns_by_hand_message_leaves_bytes_and_no_staged_file() {
        let input = "{\"global\": {}}\n";
        let (dir, file) = temp_home(Some(input));
        let before = fs::read(&file).unwrap();
        // Make parent dir read-only so staging `.new-<pid>` beside `keys.json` fails.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();

        let out = set_up_keys(&dir);

        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(out.len(), 1);
        assert!(
            out[0].starts_with(&format!(
                "Did not set up the airport's keys: {} could not be written (",
                file.display()
            )),
            "unexpected output: {}",
            out[0]
        );
        assert!(out[0].ends_with(BY_HAND));
        assert_eq!(fs::read(&file).unwrap(), before);
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["keys.json"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_through_symlink_preserving_link_and_updating_target() {
        let (dir, link) = temp_home(None);
        let (target_dir, target_file) = temp_home(Some("{\n  \"global\": {}\n}\n"));
        std::os::unix::fs::symlink(&target_file, &link).unwrap();

        let out = set_up_keys(&dir);
        assert_eq!(out.len(), 1);
        assert!(out[0].starts_with(&format!("Bound in {} \"layout:airport\":", link.display())));
        assert!(
            fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(
            fs::read_to_string(&target_file)
                .unwrap()
                .contains("\"layout:airport\"")
        );
        let dir_entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(dir_entries, vec!["keys.json"]);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&target_dir);
    }

    #[test]
    fn duplicate_key_keeps_first_position_with_last_value() {
        let input = "{\n  \"global\": {\n    \"cmd-n\": \"old\"\n  },\n  \"terminal\": {},\n  \"global\": {\n    \"cmd-n\": \"new\"\n  }\n}\n";
        let (dir, file) = temp_home(Some(input));
        assert_eq!(set_up_keys(&dir).len(), 1);
        let expected = "{\n  \"global\": {\n    \"cmd-n\": \"new\"\n  },\n  \"terminal\": {},\n  \"layout:airport\": {\n    \"cmd-shift-n\": \"airport.yazi\",\n    \"cmd-alt-n\": \"airport.lazygit\",\n    \"cmd-alt-t\": \"airport.tower\",\n    \"cmd-shift-t\": \"airport.tickets\"\n  }\n}\n";
        assert_eq!(fs::read_to_string(&file).unwrap(), expected);
        let _ = fs::remove_dir_all(&dir);
    }
}
