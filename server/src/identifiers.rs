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

/// Validates a canonical folder `place_key`: rejects control characters, empty input,
/// leading or trailing whitespace, the legacy `folder:` prefix, relative paths, trailing
/// slashes, unnormalised segments (`//`, `.`, `..`), and any `.git` path segment.
pub fn validate_place_key(label: &str, raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err(format!("{label} must not contain control characters"));
    }
    if raw.trim().is_empty() {
        return Err(format!("{label} must be non-empty"));
    }
    if raw.trim() != raw {
        return Err(format!(
            "{label} must not have leading or trailing whitespace"
        ));
    }
    if raw.starts_with("folder:") {
        return Err(format!("{label} must not use the legacy 'folder:' prefix"));
    }
    if !raw.starts_with('/') {
        return Err(format!("{label} must be an absolute path"));
    }
    if raw.ends_with('/') {
        return Err(format!("{label} must not end with '/'"));
    }
    for segment in raw[1..].split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!(
                "{label} must be a normalised path without '//', '.', or '..' segments"
            ));
        }
        if segment == ".git" {
            return Err(format!(
                "{label} must not point inside or end in a git folder"
            ));
        }
    }
    Ok(raw.to_owned())
}

#[cfg(test)]
mod tests {
    use super::validate_place_key;

    #[test]
    fn accepts_valid_normalised_folder_paths() {
        for (raw, expected) in [
            ("/work/repo", "/work/repo"),
            ("/work/monorepo/packages/app", "/work/monorepo/packages/app"),
            ("/work/my.project", "/work/my.project"),
            ("/work/site.git", "/work/site.git"),
        ] {
            assert_eq!(
                validate_place_key("place_key", raw),
                Ok(expected.to_owned()),
                "raw={raw:?}"
            );
        }
    }

    #[test]
    fn rejects_invalid_and_legacy_place_keys() {
        for (case, raw, expected_fragment) in [
            ("empty", "", "place_key must be non-empty"),
            ("whitespace only", "   ", "place_key must be non-empty"),
            (
                "leading space",
                " /work/repo",
                "leading or trailing whitespace",
            ),
            (
                "trailing space",
                "/work/repo ",
                "leading or trailing whitespace",
            ),
            ("newline", "/work/repo\n", "control characters"),
            ("nul byte", "/work/\0repo", "control characters"),
            ("tab", "/work/\trepo", "control characters"),
            ("legacy folder prefix", "folder:/work/notes", "folder:"),
            ("bare name", "repo-a", "absolute path"),
            ("relative path", "work/repo", "absolute path"),
            ("dot relative", "./repo", "absolute path"),
            ("trailing slash", "/work/repo/", "must not end with '/'"),
            ("bare root", "/", "must not end with '/'"),
            ("double slash", "/work//repo", "normalised"),
            ("dot segment", "/work/./repo", "normalised"),
            ("dotdot segment", "/work/../repo", "normalised"),
            ("git dir suffix", "/work/repo/.git", "git folder"),
            (
                "submodule gitdir",
                "/work/repo/.git/modules/sub",
                "git folder",
            ),
        ] {
            let err = validate_place_key("place_key", raw)
                .expect_err(&format!("expected error for {case} ({raw:?})"));
            assert!(
                err.contains(expected_fragment),
                "{case}: expected {expected_fragment:?} in {err:?}"
            );
        }
    }
}
