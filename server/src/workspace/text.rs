use crate::contract::WorkspaceAuthor;
use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub const MAX_TEXT: usize = 8_000;
pub const MAX_SUBJECT: usize = 120;
pub const MAX_LABELS: usize = 8;
pub const MAX_LABEL_LENGTH: usize = 24;

static TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?iu)<[\s\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}]*(?:/[\s\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}]*)?(?:hc|system-)",
    )
    .expect("valid tag regex")
});

static LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$").expect("valid label regex"));

fn is_ws(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

fn is_control(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t') || c == '\u{2028}' || c == '\u{2029}'
}

fn is_unsafe_output(c: char) -> bool {
    is_control(c)
        || matches!(
            c,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

pub fn scrub_output(text: &str) -> String {
    text.chars()
        .map(|c| if is_unsafe_output(c) { '\u{FFFD}' } else { c })
        .collect()
}

fn length_in(text: &str, most: usize) -> bool {
    !text.is_empty() && text.chars().count() <= most
}

fn check_controller_text(what: &str, text: &str) -> Result<(), String> {
    if text.chars().any(is_control) {
        return Err(format!(
            "{what} holds a control character or a line or paragraph separator"
        ));
    }
    if TAG_RE.is_match(text) || TAG_RE.is_match(&text.nfkc().collect::<String>()) {
        return Err(format!("{what} holds an <hc> or <system- tag"));
    }
    Ok(())
}

pub fn clean_message_text(author: WorkspaceAuthor, given: &str) -> Result<String, String> {
    let text = match author {
        WorkspaceAuthor::Human => {
            let normalized = given.replace("\r\n", "\n").replace('\r', "\n");
            normalized
                .chars()
                .map(|c| if is_control(c) { '\u{FFFD}' } else { c })
                .collect::<String>()
                .trim_matches(is_ws)
                .to_string()
        }
        WorkspaceAuthor::Controller => given.trim_matches(is_ws).to_string(),
    };
    if !length_in(&text, MAX_TEXT) {
        return Err(format!(
            "a message needs a text of 1 to {MAX_TEXT} characters"
        ));
    }
    if author == WorkspaceAuthor::Controller {
        check_controller_text("the text", &text)?;
    }
    Ok(text)
}

pub fn clean_subject(author: WorkspaceAuthor, given: &str) -> Result<String, String> {
    let subject = match author {
        WorkspaceAuthor::Human => {
            let mut collapsed = String::with_capacity(given.len());
            let mut in_ws = false;
            for c in given.chars() {
                if is_ws(c) {
                    if !in_ws {
                        collapsed.push(' ');
                        in_ws = true;
                    }
                } else {
                    in_ws = false;
                    collapsed.push(if is_control(c) { '\u{FFFD}' } else { c });
                }
            }
            collapsed.trim_matches(is_ws).to_string()
        }
        WorkspaceAuthor::Controller => given.trim_matches(is_ws).to_string(),
    };
    if !length_in(&subject, MAX_SUBJECT) || subject.contains('\n') || subject.contains('\t') {
        return Err(format!(
            "a subject is one line of 1 to {MAX_SUBJECT} characters"
        ));
    }
    if author == WorkspaceAuthor::Controller {
        check_controller_text("the subject", &subject)?;
    }
    Ok(subject)
}

pub fn validate_word(given: &str) -> Result<String, String> {
    let needle = given.trim_matches(is_ws);
    if !length_in(needle, MAX_SUBJECT)
        || needle.contains('\n')
        || needle.contains('\t')
        || needle.chars().any(is_control)
    {
        return Err(format!(
            "a word is one line of 1 to {MAX_SUBJECT} characters"
        ));
    }
    Ok(needle.to_string())
}

pub fn validate_labels(names: &[String]) -> Result<Vec<String>, String> {
    let mut set = BTreeSet::new();
    for raw in names {
        let trimmed = raw.trim();
        if trimmed.len() > MAX_LABEL_LENGTH || !LABEL_RE.is_match(trimmed) {
            return Err(format!(
                "a label is 1 to {MAX_LABEL_LENGTH} characters: letters and digits, words joined by single hyphens"
            ));
        }
        set.insert(trimmed.to_ascii_lowercase());
    }
    if set.len() > MAX_LABELS {
        return Err(format!("a channel has at most {MAX_LABELS} labels"));
    }
    Ok(set.into_iter().collect())
}
