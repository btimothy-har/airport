mod archive;
mod files;

use crate::scratchpad::store::MAX_IMPORT_ID;

fn safe_id(id: i64, kind: &str) -> Result<(), String> {
    if (1..MAX_IMPORT_ID).contains(&id) {
        Ok(())
    } else {
        Err(format!(
            "invalid {kind} id {id}: no safe id or next-id headroom"
        ))
    }
}
