fn is_identifier_delimiter(c: char) -> bool {
    matches!(c, '/' | '@')
}

/// Checks characters only. Use `validate_tower_identifier` for a tower ID.
/// Rejects `/`, `@`, and Unicode control characters U+0000–U+001F and U+007F–U+009F.
/// These delimiters separate tower and flight IDs in stored holder and session keys.
pub fn validate_agent_identifier(label: &str, raw: &str) -> Result<(), String> {
    if raw
        .chars()
        .any(|c| is_identifier_delimiter(c) || c.is_control())
    {
        return Err(format!(
            "{label} must not contain '/', '@', or control characters"
        ));
    }
    Ok(())
}

/// Validates a raw tower identifier before trimming or lookup.
/// Enforces `validate_agent_identifier` and rejects the case-sensitive reserved names
/// `human` and anything beginning with `controller:` after trimming.
/// Ticket authors use `human` and `controller:<tower>` for non-pilot actors.
pub fn validate_tower_identifier(label: &str, raw: &str) -> Result<(), String> {
    validate_agent_identifier(label, raw)?;
    let trimmed = raw.trim();
    if trimmed == "human" || trimmed.starts_with("controller:") {
        return Err(format!(
            "{label} must not be 'human' or start with 'controller:'"
        ));
    }
    Ok(())
}

/// Validates a raw token terminal key before trimming or issuance.
/// Rejects the delimiters of `<tower>/<flight>@<terminal>`, not control characters.
pub fn validate_terminal_key(label: &str, raw: &str) -> Result<(), String> {
    if raw.chars().any(is_identifier_delimiter) {
        return Err(format!("{label} must not contain '/' or '@'"));
    }
    Ok(())
}
