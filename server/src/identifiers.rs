/// Validates a raw tower or flight identifier before trimming or lookup.
/// Rejects `/`, `@`, and Unicode control characters U+0000–U+001F and U+007F–U+009F.
/// These delimiters separate tower and flight IDs in stored holder and session keys.
pub fn validate_agent_identifier(label: &str, raw: &str) -> Result<(), String> {
    if raw
        .chars()
        .any(|c| matches!(c, '/' | '@') || c.is_control())
    {
        return Err(format!(
            "{label} must not contain '/', '@', or control characters"
        ));
    }
    Ok(())
}
