use crate::auth::airport_home;
use airport_machine::env_of;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn scratch_dir(tag: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("airport-nlw-{tag}-{}-{n}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}
#[test]
fn airport_home_follows_state_home_and_never_falls_back_to_home_when_set() {
    let base = scratch_dir("state-home");
    let (h, xdg, ah) = (
        base.join("home").display().to_string(),
        base.join("xdg").display().to_string(),
        base.join("ah").display().to_string(),
    );

    assert_eq!(
        airport_home(&env_of(&[
            ("AIRPORT_HOME", &ah),
            ("XDG_STATE_HOME", &xdg),
            ("HOME", &h)
        ]))
        .unwrap(),
        PathBuf::from(&ah)
    );
    assert_eq!(
        airport_home(&env_of(&[("XDG_STATE_HOME", &xdg), ("HOME", &h)])).unwrap(),
        PathBuf::from(&xdg).join("airport")
    );
    assert_eq!(
        airport_home(&env_of(&[
            ("AIRPORT_HOME", ""),
            ("XDG_STATE_HOME", &xdg),
            ("HOME", &h)
        ]))
        .unwrap(),
        PathBuf::from(&xdg).join("airport")
    );
    assert_eq!(
        airport_home(&env_of(&[("HOME", &h)])).unwrap(),
        PathBuf::from(&h).join(".local/state/airport")
    );
    let _ = fs::remove_dir_all(&base);
}
