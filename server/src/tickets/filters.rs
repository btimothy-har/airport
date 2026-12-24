use crate::store::StoreError;
use airport_protocol::{AgentId, FlightId};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HolderFilter {
    Flight(FlightId),
    Agent(AgentId),
    Human,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FiledByFilter {
    Agent(AgentId),
    Flight(FlightId),
    Human,
    Program,
}

pub fn parse_holder_filter(raw: &str) -> Result<HolderFilter, StoreError> {
    let trimmed = raw.trim();
    if crate::identifiers::is_flight_id_shape(trimmed) {
        Ok(HolderFilter::Flight(FlightId::new(trimmed)))
    } else if crate::identifiers::is_agent_id_shape(trimmed) {
        Ok(HolderFilter::Agent(AgentId::new(trimmed)))
    } else if trimmed == "human" {
        Ok(HolderFilter::Human)
    } else {
        Err(StoreError::BadRequest(format!(
            "holder '{trimmed}' must be a flight id (fl_<16 hex>), agent id (ag_<16 hex>), or 'human'"
        )))
    }
}

pub fn parse_filed_by_filter(raw: &str) -> Result<FiledByFilter, StoreError> {
    let trimmed = raw.trim();
    if crate::identifiers::is_agent_id_shape(trimmed) {
        Ok(FiledByFilter::Agent(AgentId::new(trimmed)))
    } else if crate::identifiers::is_flight_id_shape(trimmed) {
        Ok(FiledByFilter::Flight(FlightId::new(trimmed)))
    } else if trimmed == "human" {
        Ok(FiledByFilter::Human)
    } else if trimmed == "program" {
        Ok(FiledByFilter::Program)
    } else {
        Err(StoreError::BadRequest(format!(
            "filed_by '{trimmed}' must be an agent id (ag_<16 hex>), flight id (fl_<16 hex>), 'human', or 'program'"
        )))
    }
}
