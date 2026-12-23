use crate::store::{StoreError, internal};
use rusqlite::{Connection, params};

/// Inserts a flight, its `flight_state`, its pilot `agents` row, and `agent_state` with opaque IDs.
pub(crate) fn seed_flight_with_agent(
    conn: &Connection,
    tower_id: &str,
    callsign: &str,
    terminal: &str,
    open: bool,
) -> Result<(String, String), StoreError> {
    let mut seq: i64 = 1;
    loop {
        let candidate = format!("fl_{seq:016x}");
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM flights WHERE id = ?1)",
                params![candidate],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if !exists {
            break;
        }
        seq += 1;
    }
    let fid = format!("fl_{seq:016x}");
    let aid = format!("ag_p{seq:015x}");
    let status = if open { "open" } else { "closed" };
    let closed_at: Option<i64> = (!open).then_some(1500);
    conn.execute(
        "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
         VALUES (?1, ?2, ?3, ?3, 'c', '{\"key\":\"/k\",\"label\":\"p\",\"main\":\"/m\"}', 'med', 1000)",
        params![fid, tower_id, callsign],
    )
    .map_err(internal)?;
    conn.execute(
        "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
         VALUES (?1, ?2, '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"main\"}', 1000, ?3)",
        params![fid, status, closed_at],
    )
    .map_err(internal)?;
    conn.execute(
        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
         VALUES (?1, ?2, ?3, 'pilot', 1000)",
        params![aid, tower_id, fid],
    )
    .map_err(internal)?;
    conn.execute(
        "INSERT INTO agent_state (agent_id, present, since, terminal)
         VALUES (?1, ?2, 1000, ?3)",
        params![aid, i64::from(open), terminal],
    )
    .map_err(internal)?;
    Ok((fid, aid))
}

pub(crate) fn seed_test_world(
    conn: &Connection,
    place_a: &str,
    place_b: &str,
) -> Result<(), StoreError> {
    for (i, (id, place)) in [("t1", place_a), ("t2", place_b)].into_iter().enumerate() {
        let ag = format!("ag_c{:015x}", i + 1);
        conn.execute(
            "INSERT INTO towers (id, place_key, folder, label, created_at) VALUES (?1, ?2, ?2, '', 1000)",
            params![id, place],
        )
        .map_err(internal)?;
        conn.execute(
            "INSERT INTO tower_state (tower_id, ended_at) VALUES (?1, NULL)",
            params![id],
        )
        .map_err(internal)?;
        conn.execute(
            "INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES (?1, ?2, NULL, 'controller', 1000)",
            params![ag, id],
        )
        .map_err(internal)?;
        conn.execute(
            "INSERT INTO agent_state (agent_id, present, since, terminal) VALUES (?1, 1, 1000, ?2)",
            params![ag, format!("ctrl-{}", i + 1)],
        )
        .map_err(internal)?;
    }
    for (tw, cs, term) in [
        ("t1", "f1", "p1"),
        ("t1", "f2", "p2"),
        ("t2", "f1", "p3"),
        ("t2", "f2", "p4"),
    ] {
        seed_flight_with_agent(conn, tw, cs, term, true)?;
    }
    Ok(())
}
