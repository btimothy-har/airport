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
/// Enforces `validate_agent_identifier`, rejects `'\\'`, and rejects `.`, `..`, and the
/// case-sensitive reserved names `human` and anything beginning with `controller:` after trimming.
/// Ticket authors use `human` and `controller:<tower>` for non-pilot actors.
pub fn validate_tower_identifier(label: &str, raw: &str) -> Result<(), String> {
    validate_agent_identifier(label, raw)?;
    if raw.contains('\\') {
        return Err(format!("{label} must not contain '\\'"));
    }
    let trimmed = raw.trim();
    if trimmed == "." || trimmed == ".." {
        return Err(format!("{label} must not be '.' or '..'"));
    }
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

/// Derives a short display label from a canonical `place_key` (its final path segment, or `"/"`).
pub fn place_label_from_key(place_key: &str) -> String {
    std::path::Path::new(place_key)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
        .to_string()
}

/// Derives a ticket's display place label from stored facts: the newest tower's label at
/// `place_key` (active or ended), else `"~"` for the user's home folder, else the last path segment.
pub fn derive_place_label(place_key: &str, tower_label: Option<&str>) -> String {
    if let Some(label) = tower_label.map(str::trim).filter(|s| !s.is_empty()) {
        return label.to_string();
    }
    if let Some(home) =
        airport_machine::host::user_home_from_env(&airport_machine::host::ProcessEnv)
        && place_key == airport_machine::claims::folder_place_key(&home)
    {
        return "~".to_string();
    }
    place_label_from_key(place_key)
}

/// Mints a globally unique flight identity (`fl_` + 16 lowercase hex digits).
pub fn mint_flight_id() -> Result<airport_protocol::FlightId, crate::store::StoreError> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| crate::store::StoreError::Internal(format!("random flight id: {e}")))?;
    Ok(airport_protocol::FlightId::new(format!(
        "fl_{:016x}",
        u64::from_be_bytes(bytes)
    )))
}

/// True iff `raw` has the shape of a server-minted `FlightId` (`fl_` + 16 lowercase hex chars).
pub fn is_flight_id_shape(raw: &str) -> bool {
    raw.len() == 19
        && raw.starts_with("fl_")
        && raw[3..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn format_flight_label(
    callsign: &airport_protocol::Callsign,
    id: &airport_protocol::FlightId,
) -> String {
    format!("{callsign} ({id})")
}

/// Validates that `raw` is a server-minted `FlightId` (`fl_` + 16 lowercase hex chars),
/// returning `StoreError::BadRequest` otherwise (including when a callsign is supplied).
pub fn parse_flight_id(raw: &str) -> Result<airport_protocol::FlightId, crate::store::StoreError> {
    if is_flight_id_shape(raw) {
        Ok(airport_protocol::FlightId::new(raw))
    } else {
        Err(crate::store::StoreError::BadRequest(format!(
            "'{raw}' is not a flight id (fl_ and 16 hex digits): use the id shown in the status"
        )))
    }
}

/// Mints a globally unique agent identity (`ag_` + 16 lowercase hex digits).
pub fn mint_agent_id() -> Result<airport_protocol::AgentId, crate::store::StoreError> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| crate::store::StoreError::Internal(format!("random agent id: {e}")))?;
    Ok(airport_protocol::AgentId::new(format!(
        "ag_{:016x}",
        u64::from_be_bytes(bytes)
    )))
}

/// True iff `raw` has the shape of a server-minted `AgentId` (`ag_` + 16 lowercase hex chars).
pub fn is_agent_id_shape(raw: &str) -> bool {
    raw.len() == 19
        && raw.starts_with("ag_")
        && raw[3..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates that `raw` is a server-minted `AgentId` (`ag_` + 16 lowercase hex chars),
/// returning `StoreError::BadRequest` otherwise.
pub fn parse_agent_id(raw: &str) -> Result<airport_protocol::AgentId, crate::store::StoreError> {
    if is_agent_id_shape(raw) {
        Ok(airport_protocol::AgentId::new(raw))
    } else {
        Err(crate::store::StoreError::BadRequest(format!(
            "'{raw}' is not an agent id (ag_ and 16 hex digits)"
        )))
    }
}

/// Mints a globally unique session run identity (`run_` + 16 lowercase hex digits).
pub fn mint_session_id() -> Result<airport_protocol::SessionId, crate::store::StoreError> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| crate::store::StoreError::Internal(format!("random session id: {e}")))?;
    Ok(airport_protocol::SessionId::new(format!(
        "run_{:016x}",
        u64::from_be_bytes(bytes)
    )))
}

/// True iff `raw` has the shape of a server-minted `SessionId` (`run_` + 16 lowercase hex chars).
pub fn is_session_id_shape(raw: &str) -> bool {
    raw.len() == 20
        && raw.starts_with("run_")
        && raw[4..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates that `raw` is a server-minted `SessionId` (`run_` + 16 lowercase hex chars),
/// returning `StoreError::BadRequest` otherwise.
pub fn parse_session_id(
    raw: &str,
) -> Result<airport_protocol::SessionId, crate::store::StoreError> {
    if is_session_id_shape(raw) {
        Ok(airport_protocol::SessionId::new(raw))
    } else {
        Err(crate::store::StoreError::BadRequest(format!(
            "'{raw}' is not a session id (run_ and 16 hex digits)"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::{validate_place_key, validate_tower_identifier};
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

    #[test]
    fn validates_tower_identifiers_against_traversal_and_reserved_names() {
        for ok in ["tw_0123456789abcdef", "sp1", "tw.1", "a..b", "..a", "a.."] {
            assert_eq!(
                validate_tower_identifier("tower id", ok),
                Ok(()),
                "ok={ok:?}"
            );
        }
        for (raw, expected) in [
            (".", "tower id must not be '.' or '..'"),
            ("..", "tower id must not be '.' or '..'"),
            (" . ", "tower id must not be '.' or '..'"),
            (" .. ", "tower id must not be '.' or '..'"),
            (r"a\b", r"tower id must not contain '\'"),
            (r"\", r"tower id must not contain '\'"),
            (
                "a/b",
                "tower id must not contain '/', '@', or control characters",
            ),
            (
                "a@b",
                "tower id must not contain '/', '@', or control characters",
            ),
            (
                "a\nb",
                "tower id must not contain '/', '@', or control characters",
            ),
            (
                "human",
                "tower id must not be 'human' or start with 'controller:'",
            ),
            (
                " human ",
                "tower id must not be 'human' or start with 'controller:'",
            ),
            (
                "controller:tw1",
                "tower id must not be 'human' or start with 'controller:'",
            ),
        ] {
            assert_eq!(
                validate_tower_identifier("tower id", raw),
                Err(expected.to_string()),
                "raw={raw:?}"
            );
        }
    }
}
