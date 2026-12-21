use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

// Explicit JS `\s` (excludes U+0085 NEL, which Rust's `\s` includes) plus format,
// default-ignorable, and nonspacing mark characters, matching `GAP` in `core/format/text.ts`.
pub const GAP: &str = r"[\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Mn}]*";
pub const CONTROLLER_SENDER: &str = "controller";
pub const MAX_MESSAGE_LENGTH: usize = 2000;

static UNFIT_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?iu)<{GAP}(?:/{GAP})?(?:hc|system-)")).expect("valid UNFIT_TAG_RE")
});

static TAG_OPEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?iu)(<)({GAP}(?:/{GAP})?[A-Za-z])")).expect("valid TAG_OPEN_RE")
});

static FOLDED_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?u)<{GAP}(?:/{GAP})?[A-Za-z]")).expect("valid FOLDED_TAG_RE")
});

static CF_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Cf}").expect("valid CF_RE"));

/// One line as a terminal may show it, byte-identical to `scrub` in `core/format/text.ts`.
pub fn scrub(line: &str) -> String {
    line.chars()
        .map(|c| match c {
            '\t' => ' ',
            '\u{0000}'..='\u{001f}'
            | '\u{007f}'..='\u{009f}'
            | '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => '\u{fffd}',
            _ => c,
        })
        .collect()
}

/// One line of untrusted text as a prompt quotes it, byte-identical to `promptLine` in
/// `core/format/text.ts`: replaces any `<` (or NFKC-folded equivalent) that opens a tag
/// with `‹` (U+2039), then scrubs terminal control, bidi, and Unicode format (`Cf`) characters.
pub fn prompt_line(line: &str) -> String {
    let opened = TAG_OPEN_RE.replace_all(line, "‹$2");
    let safe = if FOLDED_TAG_RE.is_match(&opened.nfkc().collect::<String>()) {
        opened.replace(['<', '\u{fe64}', '\u{ff1c}'], "‹")
    } else {
        opened.into_owned()
    };
    CF_RE.replace_all(&scrub(&safe), "\u{fffd}").into_owned()
}

/// JavaScript `\s` / `String.prototype.trim` whitespace set (includes U+FEFF, excludes U+0085).
pub fn is_js_ws(c: char) -> bool {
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

pub fn trim_js(text: &str) -> &str {
    text.trim_matches(is_js_ws)
}

/// Refuses text that holds disallowed control characters/line separators, exceeds `MAX_MESSAGE_LENGTH`
/// code points (when `limited`), is blank (when `blank`), or carries an `<hc>` / `<system-…>` tag.
pub fn check_text(op: &str, text: &str, blank: bool, limited: bool) -> Result<(), String> {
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
        return Err(format!(
            "{op} needs a text {size}with no control character or line separator but newline and tab"
        ));
    }
    if UNFIT_TAG_RE.is_match(text) || UNFIT_TAG_RE.is_match(&text.nfkc().collect::<String>()) {
        return Err(format!("{op} needs a text with no <hc> or <system-…> tag"));
    }
    Ok(())
}

/// Pulls apart `{{`, `{%`, and `{#` inside a substituted template value so omp does not parse it
/// as a template tag.
pub fn escape_braces(value: &str) -> String {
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
pub fn char_width(c: char) -> usize {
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

pub fn display_width(s: &str) -> usize {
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

pub fn encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_segment_escapes_delimiters_and_preserves_unreserved() {
        assert_eq!(encode_segment("sp1/owl-1@t9"), "sp1%2Fowl-1%40t9");
        assert_eq!(encode_segment("a-b_c.d!~*'()"), "a-b_c.d!~*'()");
    }

    #[test]
    fn scrub_strips_control_escape_and_bidi_characters() {
        let cases: &[(&str, &str, &str)] = &[
            (
                "escape sequence",
                "a\u{001b}]0;title\u{0007}b\u{001b}[31mc",
                "a\u{fffd}]0;title\u{fffd}b\u{fffd}[31mc",
            ),
            ("tab becomes space", "a\tb", "a b"),
            (
                "DEL, C1, and right-to-left override",
                "\u{007f}\u{009b}\u{202e}",
                "\u{fffd}\u{fffd}\u{fffd}",
            ),
            (
                "all documented unsafe characters",
                "\u{0000}\u{001f}\u{0080}\u{009f}\u{061c}\u{200e}\u{200f}\u{202a}\u{202d}\u{2066}\u{2069}",
                "\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}\u{fffd}",
            ),
            (
                "safe neighbours outside documented set",
                "\u{00a0}\u{202f}",
                "\u{00a0}\u{202f}",
            ),
            ("ordinary non-ASCII text", "é 漢字 😀", "é 漢字 😀"),
        ];
        for &(label, input, expected) in cases {
            assert_eq!(scrub(input), expected, "scrub case: {label}");
        }
    }

    #[test]
    fn prompt_line_sanitizes_tags_and_control_characters() {
        let cases: &[(&str, &str, &str)] = &[
            ("plain tag", "<system-reminder>", "‹system-reminder>"),
            ("closing tag", "</hc>", "‹/hc>"),
            ("whitespace inside tag", "< / hc>", "‹ / hc>"),
            (
                "invisible format character",
                "<\u{200b}system-x>",
                "‹\u{fffd}system-x>",
            ),
            (
                "combining grapheme joiner",
                "<\u{034f}system-x>",
                "‹\u{034f}system-x>",
            ),
            ("Hangul filler", "<\u{3164}hc>", "‹\u{3164}hc>"),
            (
                "variation selector",
                "<\u{fe0f}system-x>",
                "‹\u{fe0f}system-x>",
            ),
            (
                "fullwidth brackets",
                "\u{ff1c}system-x\u{ff1e}",
                "‹system-x\u{ff1e}",
            ),
            ("fullwidth letter", "<\u{ff53}ystem-x>", "‹\u{ff53}ystem-x>"),
            (
                "fullwidth slash",
                "\u{ff1c}\u{ff0f}hc\u{ff1e}",
                "‹\u{ff0f}hc\u{ff1e}",
            ),
            ("small less-than sign", "\u{fe64}system-x>", "‹system-x>"),
            ("long s", "<\u{017f}ystem-x>", "‹\u{017f}ystem-x>"),
            (
                "long s after combining long solidus",
                "<\u{0338}\u{017f}ystem-x>",
                "‹\u{0338}\u{017f}ystem-x>",
            ),
            (
                "spacing diaeresis",
                "<\u{00a8}system-x>",
                "‹\u{00a8}system-x>",
            ),
            (
                "left-to-right mark before tag",
                "<\u{200e}system-x>",
                "‹\u{fffd}system-x>",
            ),
            (
                "less-than sign that starts no tag",
                "1 < 2 and 3 \u{ff1c} 4",
                "1 < 2 and 3 \u{ff1c} 4",
            ),
            ("U+0085 NEL not in JS \\s", "<\u{0085}hc>", "<\u{fffd}hc>"),
            ("Kelvin sign case fold", "<\u{212a}x>", "‹\u{212a}x>"),
            ("non-ignorable Cf char", "<\u{0600}hc>", "‹\u{fffd}hc>"),
            (
                "safe < before spaced tag",
                "1 < 2 and < hc>",
                "1 < 2 and ‹ hc>",
            ),
            (
                "safe < before Cf-gapped tag",
                "1 < 2 <\u{0600}hc>",
                "1 < 2 ‹\u{fffd}hc>",
            ),
            ("multiple tags", "<a><b>", "‹a>‹b>"),
            (
                "NFKC fold replaces every <",
                "1 < 2 \u{ff1c}system-x>",
                "1 ‹ 2 ‹system-x>",
            ),
        ];
        for &(label, input, expected) in cases {
            assert_eq!(prompt_line(input), expected, "prompt_line case: {label}");
        }
    }

    #[test]
    fn escape_braces_pulls_apart_template_openers() {
        assert_eq!(escape_braces("a{{b}}{%c}{#d}{e}"), "a{ {b}}{ %c}{ #d}{e}");
        assert_eq!(escape_braces("plain"), "plain");
    }

    #[test]
    fn check_text_validates_blank_controls_tags_length_and_multiline() {
        assert!(check_text("send", &"a".repeat(2001), false, false).is_ok());
        assert_eq!(
            check_text("send", "   ", true, true).unwrap_err(),
            "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"
        );
        assert_eq!(
            check_text("send", "a\x1bb", false, false).unwrap_err(),
            "send needs a text with no control character or line separator but newline and tab"
        );
        assert_eq!(
            check_text("send", "a\u{2028}b", false, false).unwrap_err(),
            "send needs a text with no control character or line separator but newline and tab"
        );
        for tagged in [
            "<hc>",
            "</SYSTEM-reminder>",
            "<\u{200B}hc>",
            "\u{FF1C}system-note>",
        ] {
            assert_eq!(
                check_text("send", tagged, false, false).unwrap_err(),
                "send needs a text with no <hc> or <system-…> tag"
            );
        }
        assert!(check_text("assign", &"a".repeat(2000), false, true).is_ok());
        assert_eq!(
            check_text("assign", &"a".repeat(2001), false, true).unwrap_err(),
            "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"
        );
        assert!(check_text("assign", &"😀".repeat(2000), false, true).is_ok());
        assert_eq!(
            check_text("assign", &"😀".repeat(2001), false, true).unwrap_err(),
            "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"
        );
        let sixty_lines = (0..60)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(check_text("send", &sixty_lines, true, true).is_ok());
    }
}
