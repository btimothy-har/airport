use regex::Regex;
use std::sync::LazyLock;
pub(crate) const FLIGHT_ID_SOURCE: &str = "^[a-z][a-z0-9-]{0,23}$";

pub(crate) static FLIGHT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(FLIGHT_ID_SOURCE).expect("valid FLIGHT_ID_RE"));
