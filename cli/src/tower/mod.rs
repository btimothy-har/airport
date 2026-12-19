pub mod folder_claim;
pub mod types;

#[cfg(test)]
mod folder_claim_tests;

pub use folder_claim::{SERVER_OLDER_MESSAGE, folder_held_message, run_tower};
