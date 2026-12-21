use crate::AirportError;
use airport_machine::text::CONTROLLER_SENDER;
use regex::Regex;
use std::sync::LazyLock;
pub(crate) const FLIGHT_ID_SOURCE: &str = "^[a-z][a-z0-9-]{0,23}$";

pub(crate) static FLIGHT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(FLIGHT_ID_SOURCE).expect("valid FLIGHT_ID_RE"));

/// Whether a delivery sender is neither `controller` nor a valid flight id (`^[a-z][a-z0-9-]{0,23}$`).
pub fn unfit_sender(sender: &str) -> bool {
    sender != CONTROLLER_SENDER && !FLIGHT_ID_RE.is_match(sender)
}

/// Refuses text that holds disallowed control characters/line separators, exceeds `MAX_MESSAGE_LENGTH`
/// code points (when `limited`), is blank (when `blank`), or carries an `<hc>` / `<system-…>` tag.
pub fn check_text(op: &str, text: &str, blank: bool, limited: bool) -> Result<(), AirportError> {
    airport_machine::text::check_text(op, text, blank, limited).map_err(AirportError::new)
}

