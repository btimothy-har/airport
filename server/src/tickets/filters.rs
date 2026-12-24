use crate::store::StoreError;
use airport_protocol::{AgentId, FlightId};

pub(crate) const HOLDER_FILTER_SQL: &str = "(
    ?2 = 'none'
    OR (?2 = 'flight' AND t.holder_kind = 'flight' AND ha.flight_id = ?3)
    OR (?2 = 'agent' AND t.holding_agent_id = ?3)
    OR (?2 = 'human' AND t.holder_kind = 'human')
)";

pub(crate) const FILED_BY_FILTER_SQL: &str = "(
    (?1 = 'agent' AND t2.filed_by_agent_id = ?2)
    OR (?1 = 'flight' AND fa.flight_id = ?2)
    OR (?1 = 'human' AND t2.filed_by_kind = 'human')
    OR (?1 = 'program' AND t2.filed_by_kind = 'program')
)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HolderFilter {
    Flight(FlightId),
    Agent(AgentId),
    Human,
}
impl HolderFilter {
    pub fn sql_params(filter: Option<&Self>) -> (&'static str, Option<&str>) {
        match filter {
            None => ("none", None),
            Some(Self::Flight(fid)) => ("flight", Some(fid.as_str())),
            Some(Self::Agent(aid)) => ("agent", Some(aid.as_str())),
            Some(Self::Human) => ("human", None),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FiledByFilter {
    Agent(AgentId),
    Flight(FlightId),
    Human,
    Program,
}

impl FiledByFilter {
    pub fn sql_params(&self) -> (&'static str, Option<&str>) {
        match self {
            Self::Agent(aid) => ("agent", Some(aid.as_str())),
            Self::Flight(fid) => ("flight", Some(fid.as_str())),
            Self::Human => ("human", None),
            Self::Program => ("program", None),
        }
    }
}

pub fn parse_holder_filter(raw: &str) -> Result<Option<HolderFilter>, StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if crate::identifiers::is_flight_id_shape(trimmed) {
        Ok(Some(HolderFilter::Flight(FlightId::new(trimmed))))
    } else if crate::identifiers::is_agent_id_shape(trimmed) {
        Ok(Some(HolderFilter::Agent(AgentId::new(trimmed))))
    } else if trimmed == "human" {
        Ok(Some(HolderFilter::Human))
    } else {
        Err(StoreError::BadRequest(format!(
            "holder '{trimmed}' must be a flight id (fl_<16 hex>), agent id (ag_<16 hex>), or 'human'"
        )))
    }
}

pub fn parse_filed_by_filter(raw: &str) -> Result<Option<FiledByFilter>, StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if crate::identifiers::is_agent_id_shape(trimmed) {
        Ok(Some(FiledByFilter::Agent(AgentId::new(trimmed))))
    } else if crate::identifiers::is_flight_id_shape(trimmed) {
        Ok(Some(FiledByFilter::Flight(FlightId::new(trimmed))))
    } else if trimmed == "human" {
        Ok(Some(FiledByFilter::Human))
    } else if trimmed == "program" {
        Ok(Some(FiledByFilter::Program))
    } else {
        Err(StoreError::BadRequest(format!(
            "filed_by '{trimmed}' must be an agent id (ag_<16 hex>), flight id (fl_<16 hex>), 'human', or 'program'"
        )))
    }
}
