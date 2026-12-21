use crate::AirportError;
use airport_machine::text::GAP;
use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub const CONTROLLER_SENDER: &str = "controller";
pub const MAX_MESSAGE_LENGTH: usize = 2000;
pub(crate) const FLIGHT_ID_SOURCE: &str = "^[a-z][a-z0-9-]{0,23}$";

pub(crate) static FLIGHT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(FLIGHT_ID_SOURCE).expect("valid FLIGHT_ID_RE"));

static UNFIT_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?iu)<{GAP}(?:/{GAP})?(?:hc|system-)")).expect("valid UNFIT_TAG_RE")
});

/// JavaScript `\s` / `String.prototype.trim` whitespace set (includes U+FEFF, excludes U+0085).
pub(crate) fn is_js_ws(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

pub(crate) fn trim_js(text: &str) -> &str {
    text.trim_matches(is_js_ws)
}

/// Whether a delivery sender is neither `controller` nor a valid flight id (`^[a-z][a-z0-9-]{0,23}$`).
pub fn unfit_sender(sender: &str) -> bool {
    sender != CONTROLLER_SENDER && !FLIGHT_ID_RE.is_match(sender)
}

/// Refuses text that holds disallowed control characters/line separators, exceeds `MAX_MESSAGE_LENGTH`
/// code points (when `limited`), is blank (when `blank`), or carries an `<hc>` / `<system-…>` tag.
pub fn check_text(op: &str, text: &str, blank: bool, limited: bool) -> Result<(), AirportError> {
    let has_control = text.chars().any(|c| {
        (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{2028}' | '\u{2029}')
    });
    if (blank && trim_js(text).is_empty())
        || (limited && text.chars().count() > MAX_MESSAGE_LENGTH)
        || has_control
    {
        let size = if limited {
            if blank {
                format!("of 1 to {MAX_MESSAGE_LENGTH} characters, not all blank, ")
            } else {
                format!("of at most {MAX_MESSAGE_LENGTH} characters, ")
            }
        } else {
            String::new()
        };
        return Err(AirportError::new(format!(
            "{op} needs a text {size}with no control character or line separator but newline and tab"
        )));
    }
    if UNFIT_TAG_RE.is_match(text) || UNFIT_TAG_RE.is_match(&text.nfkc().collect::<String>()) {
        return Err(AirportError::new(format!(
            "{op} needs a text with no <hc> or <system-…> tag"
        )));
    }
    Ok(())
}

/// Pulls apart `{{`, `{%`, and `{#` inside a substituted template value so omp does not parse it
/// as a template tag.
pub(crate) fn escape_braces(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '{' && matches!(chars.peek(), Some('{' | '%' | '#')) {
            out.push(' ');
        }
    }
    out
}

#[rustfmt::skip]
pub(crate) fn char_width(c: char) -> usize {
    match c as u32 {
        0x0300..=0x036F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF
        | 0xFE20..=0xFE2F | 0x200B..=0x200D | 0xFE00..=0xFE0F => 0,
        0x1100..=0x115F | 0x23E9..=0x23FA | 0x2600..=0x27BF | 0x2B50..=0x2B55
        | 0x2E80..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFE10..=0xFE19
        | 0xFE30..=0xFE6F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6 | 0x1F300..=0x1FAFF
        | 0x20000..=0x3FFFD => 2,
        _ => 1,
    }
}

pub(crate) fn display_width(s: &str) -> usize {
    s.chars().map(char_width).sum()
}

pub fn fit(line: &str, width: usize) -> String {
    if display_width(line) <= width {
        return line.to_string();
    }
    let (mut kept, mut used, limit) = (String::new(), 0usize, width.saturating_sub(1));
    for c in line.chars() {
        let size = char_width(c);
        if used + size > limit {
            break;
        }
        kept.push(c);
        used += size;
    }
    kept.push('…');
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_braces_pulls_apart_template_openers() {
        assert_eq!(escape_braces("a{{b}}{%c}{#d}{e}"), "a{ {b}}{ %c}{ #d}{e}");
        assert_eq!(escape_braces("plain"), "plain");
    }
}
