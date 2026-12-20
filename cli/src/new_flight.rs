//! `airport new` command, matching `program/flights/new-flight.ts` and `program/cli/cli.ts`.

use crate::auth::user_home;
use crate::copies::{
    CopyContext, RandomUuid, Repo, ServerCopyOptions, could_not_make, drop_fresh, make_copy, real,
};
use crate::http::{HttpClient, ServerConfig, encode_segment};
use crate::launch::{LaunchContext, LaunchSpec, launch_flight};
use crate::ops::TowerContext;
use crate::places::{folder_place_key, map_place_error, repo_path};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::ticket_format::flight_of_session;
use crate::tower::controller_command::repo_for;
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    FlightEffort, FlightListResponse, FlightRecord, PlaceRef, PlaceSettings,
    ResolvePlaceSettingsResponse, TicketListResponse, Tower, TowerListResponse, WorkingCopyRecord,
};
use regex::Regex;
use serde::de::IgnoredAny;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub const NEW_USAGE: &str = "new needs JSON on stdin: {id?, title, charter, repo?, effort?}";
pub const PRODUCT_WORDS: [&str; 5] = ["tower", "airport", "flight", "controller", "ticket"];
pub const BIRDS: [&str; 47] = [
    "kestrel", "heron", "osprey", "falcon", "plover", "wren", "finch", "sparrow", "curlew",
    "pipit", "magpie", "condor", "egret", "ibis", "lark", "oriole", "puffin", "petrel", "avocet",
    "bittern", "dunlin", "merlin", "jackdaw", "linnet", "nuthatch", "pelican", "quail", "raven",
    "shrike", "siskin", "starling", "teal", "thrush", "vireo", "warbler", "whimbrel", "grebe",
    "godwit", "lapwing", "mallard", "nightjar", "skua", "stork", "swallow", "tanager", "toucan",
    "widgeon",
];

const FLIGHT_ID_SOURCE: &str = "^[a-z][a-z0-9-]{0,23}$";
static FLIGHT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(FLIGHT_ID_SOURCE).expect("valid FLIGHT_ID_RE"));

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewFlightInput {
    pub id: Option<String>,
    pub title: String,
    pub charter: String,
    pub repo: Option<String>,
    pub effort: Option<String>,
}

/// Parses stdin JSON for `airport new`, matching `parseNewFlight` / `isNewFlight` in `program/cli/cli.ts`.
pub fn parse_new_flight(text: &str) -> Result<NewFlightInput, AirportError> {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
        return Err(AirportError::new(NEW_USAGE));
    };
    let req_str = |k: &str| map.get(k).and_then(Value::as_str).map(String::from);
    let opt_str = |k: &str| match map.get(k) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(AirportError::new(NEW_USAGE)),
    };
    let (Some(title), Some(charter)) = (req_str("title"), req_str("charter")) else {
        return Err(AirportError::new(NEW_USAGE));
    };
    Ok(NewFlightInput {
        id: opt_str("id")?,
        title,
        charter,
        repo: opt_str("repo")?,
        effort: opt_str("effort")?,
    })
}

pub fn bird_of(id: &str) -> &str {
    if let Some((head, tail)) = id.rsplit_once('-')
        && !tail.is_empty()
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        head
    } else {
        id
    }
}

pub fn pick_callsign(
    taken: &HashSet<String>,
    beside: &HashSet<String>,
    random: f64,
) -> Option<String> {
    let mut free = Vec::with_capacity(BIRDS.len() * 90);
    for bird in BIRDS {
        for n in 10..=99 {
            let cs = format!("{bird}-{n}");
            if !taken.contains(&cs) {
                free.push(cs);
            }
        }
    }
    if free.is_empty() {
        return None;
    }
    let fresh: Vec<String> = free
        .iter()
        .filter(|cs| !beside.contains(bird_of(cs)))
        .cloned()
        .collect();
    let pool = if fresh.is_empty() { &free } else { &fresh };
    let idx =
        ((random.clamp(0.0, 0.999_999_999_999) * pool.len() as f64) as usize).min(pool.len() - 1);
    Some(pool[idx].clone())
}

fn random_unit() -> f64 {
    let mut buf = [0u8; 8];
    getrandom::getrandom(&mut buf).expect("getrandom");
    // 53-bit uniform float in [0, 1), matching JS Math.random().
    ((u64::from_le_bytes(buf) >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
}

fn server_plain_place_text(dir: &Path) -> String {
    format!(
        "{} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one.",
        dir.display()
    )
}

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn normalize_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cleaned
        .split(is_js_space)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn git_in(runner: &dyn CommandRunner, dir: &Path, args: &[&str]) -> CommandOutput {
    let d = dir.to_string_lossy();
    let mut full = Vec::with_capacity(args.len() + 2);
    full.extend(["-C", d.as_ref()]);
    full.extend_from_slice(args);
    runner.run(
        "git",
        &full,
        RunOptions {
            cwd: None,
            env: &[("LC_ALL", "C".into())],
            timeout: None,
        },
    )
}

fn place_of(tower: &Tower, label: &str) -> PlaceRef {
    if let Some(repo) = &tower.repo {
        return repo.clone();
    }
    let folder = tower.folder.as_deref().unwrap_or(&tower.place_path);
    PlaceRef {
        key: format!("folder:{folder}"),
        label: label.to_string(),
        main: folder.to_string(),
        folder: Some(true),
    }
}

fn resolve_place(
    cfg: &ServerConfig,
    env: &dyn Env,
    space: &str,
    folder: &str,
) -> Result<Option<PlaceSettings>, AirportError> {
    let client = if env.get("AIRPORT_ROLE").as_deref() == Some("controller") {
        cfg.controller_client(env, space)?
    } else if cfg.resolve_host_token_file(env).is_some() {
        cfg.admin_client(env)?
    } else {
        cfg.controller_client(env, space)?
    };
    let path = format!("/api/v1/places/resolve?folder={}", encode_segment(folder));
    let res: ResolvePlaceSettingsResponse = client
        .request_json("GET", &path, true)
        .map_err(map_place_error)?;
    Ok(res.place)
}

fn write_client(
    cfg: &ServerConfig,
    env: &dyn Env,
    space: &str,
) -> Result<HttpClient, AirportError> {
    if cfg.resolve_host_token_file(env).is_some() {
        cfg.admin_client(env)
    } else {
        cfg.controller_client(env, space)
    }
}

#[allow(clippy::too_many_arguments)]
pub fn create(
    cfg: &ServerConfig,
    ctx: &TowerContext,
    input: NewFlightInput,
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    install_dir: Option<&Path>,
    uhome_opt: Option<&Path>,
) -> Result<String, AirportError> {
    let who = match &input.id {
        Some(id) => format!("flight {id}"),
        None => "new flight".to_string(),
    };
    let open: TicketListResponse = ctx
        .caller
        .request_json(
            "GET",
            "/api/v1/tickets?state=new&state=ready&state=claimed&state=blocked&state=done",
            true,
        )
        .map_err(|e| AirportError::new(e.message))?;
    let space_prefix = format!("{}/", ctx.space);
    let reserved: HashSet<String> = open
        .tickets
        .iter()
        .filter_map(|item| item.ticket.holder.as_deref().or(item.done_by.as_deref()))
        .filter(|actor| actor.starts_with(&space_prefix))
        .map(|actor| flight_of_session(actor).to_string())
        .collect();

    if let Some(id) = &input.id {
        if !FLIGHT_ID_RE.is_match(id) {
            return Err(AirportError::new(format!(
                "flight id \"{id}\" must match {FLIGHT_ID_SOURCE}"
            )));
        }
        if PRODUCT_WORDS.contains(&id.as_str()) {
            return Err(AirportError::new(format!(
                "flight {id}: {id} is a word of the airport ({}): give another name, or leave the name out for a callsign",
                PRODUCT_WORDS.join(", ")
            )));
        }
        if ctx.flights.iter().any(|f| f.id == *id) {
            return Err(AirportError::new(format!("flight {id} exists already")));
        }
        if reserved.contains(id) {
            return Err(AirportError::new(format!(
                "flight {id}: a closed flight of this tower had that name and still holds open tickets: give another name, or leave the name out for a callsign"
            )));
        }
    }

    let title = normalize_title(&input.title);
    let title_len = title.encode_utf16().count();
    if !(1..=80).contains(&title_len) {
        return Err(AirportError::new(format!(
            "{who}: title must be one line of 1-80 characters"
        )));
    }
    if input.charter.trim_matches(is_js_space).is_empty()
        || input.charter.encode_utf16().count() > 8000
    {
        return Err(AirportError::new(format!(
            "{who}: charter must be 1-8000 characters"
        )));
    }
    let effort = match input.effort.as_deref() {
        None => None,
        Some("lo") => Some(FlightEffort::Lo),
        Some("med") => Some(FlightEffort::Med),
        Some("hi") => Some(FlightEffort::Hi),
        Some(_) => {
            return Err(AirportError::new(format!(
                "{who}: effort must be lo, med or hi"
            )));
        }
    };

    let id = match input.id {
        Some(id) => id,
        None => {
            let list_client = if cfg.resolve_host_token_file(env).is_some() {
                cfg.admin_client(env)?
            } else {
                cfg.caller_client(env, &ctx.space)?
            };
            let towers: TowerListResponse = list_client
                .request_json("GET", "/api/v1/towers", true)
                .map_err(|e| AirportError::new(e.message))?;
            let mut taken = reserved;
            for t in &towers.towers {
                let path = format!("/api/v1/towers/{}/flights", encode_segment(&t.id));
                let listed: FlightListResponse = list_client
                    .request_json("GET", &path, true)
                    .map_err(|e| AirportError::new(e.message))?;
                for f in listed.flights {
                    taken.insert(f.id);
                }
            }
            let beside: HashSet<String> = ctx
                .flights
                .iter()
                .map(|f| bird_of(&f.id).to_string())
                .collect();
            pick_callsign(&taken, &beside, random_unit()).ok_or_else(|| {
                AirportError::new("every callsign is taken: give the flight a name")
            })?
        }
    };

    let uhome = match uhome_opt {
        Some(p) => p.to_path_buf(),
        None => user_home(env)?,
    };
    let tlabel = crate::flight_state::tower_label(&ctx.tower)
        .unwrap_or(&ctx.tower.place_path)
        .to_string();
    let mut repo = place_of(&ctx.tower, &tlabel);
    let ask = |dir: &Path| {
        repo_for(dir, runner, &uhome)
            .map_err(|e| AirportError::new(format!("flight {id}: {}", e.message)))
    };
    if let Some(given) = input.repo.as_deref().filter(|s| !s.is_empty()) {
        let dir = repo_path(given, Some(Path::new(&ctx.tower.place_key)), Some(&uhome))?;
        let found = ask(&dir)?;
        if found.is_none()
            && dir.is_dir()
            && git_in(runner, &dir, &["rev-parse", "--is-inside-work-tree"])
                .stdout
                .trim()
                == "true"
        {
            return Err(AirportError::new(format!(
                "flight {id}: {}",
                server_plain_place_text(&real(&dir))
            )));
        }
        let Some(found) = found else {
            return Err(AirportError::new(format!(
                "flight {id}: {given} names no folder, or a bare repository"
            )));
        };
        if folder_place_key(&dir) != ctx.tower.place_key {
            return Err(AirportError::new(format!(
                "flight {id}: a tower works in its own folder ({}) only, not {}",
                repo.label, found.label
            )));
        }
        repo = found;
    } else if repo.folder == Some(true) {
        let found = ask(Path::new(&repo.main))?;
        let Some(found) = found else {
            return Err(AirportError::new(format!(
                "flight {id}: {} names no folder, or a bare repository",
                repo.main
            )));
        };
        if found.folder != Some(true) {
            return Err(AirportError::new(format!(
                "flight {id}: {} is in a git repository now: name it with repo",
                repo.main
            )));
        }
        repo = found;
    }
    if repo.folder == Some(true) {
        return Err(AirportError::new(format!(
            "flight {id}: {}",
            server_plain_place_text(Path::new(&repo.main))
        )));
    }
    let main_path = PathBuf::from(&repo.main);
    if git_in(runner, &main_path, &["rev-parse", "HEAD"]).code != 0 {
        return Err(AirportError::new(format!(
            "flight {id}: {} has no commit to start from",
            repo.main
        )));
    }
    if real(&main_path) == real(&uhome) {
        return Err(AirportError::new(format!(
            "flight {id}: {} is the home folder, where omp makes no session worktree: a flight cannot work in this repository",
            repo.main
        )));
    }

    let place_settings = resolve_place(cfg, env, &ctx.space, &ctx.tower.place_key)?;
    let shell = env
        .get("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".into());
    let uuid = RandomUuid;
    let copy_ctx = CopyContext {
        runner,
        env,
        clock,
        uuid: &uuid,
        user_home: uhome.clone(),
        shell,
    };
    let writer = write_client(cfg, env, &ctx.space)?;
    let copy_repo = Repo {
        main: main_path.clone(),
        label: repo.label.clone(),
    };
    let copy = make_copy(
        &copy_ctx,
        &copy_repo,
        &id,
        ServerCopyOptions {
            tower_dir: Path::new(&ctx.tower.place_key),
            place: place_settings.as_ref(),
        },
    )
    .map_err(|e| could_not_make(&id, e))?;

    let prefix = format!("{}/{id}@", ctx.space);
    writer
        .request_json::<IgnoredAny>(
            "DELETE",
            &format!(
                "/api/v1/towers/{}/sessions?prefix={}",
                encode_segment(&ctx.space),
                encode_segment(&prefix)
            ),
            true,
        )
        .map_err(|e| {
            drop_fresh(
                &copy_ctx,
                &copy_repo,
                &copy,
                AirportError::new(e.message),
                false,
            )
        })?;

    let draft = FlightRecord {
        id: id.clone(),
        title: title.clone(),
        charter: input.charter,
        repo,
        effort,
        terminal: String::new(),
        launched: 0,
        copy: WorkingCopyRecord {
            kind: copy.kind,
            path: copy.path.to_string_lossy().into_owned(),
            branch: copy.branch.clone(),
            base: copy.base.clone(),
            subfolder: copy.subfolder.clone(),
            custom: None,
        },
    };
    let launch_ctx = LaunchContext {
        runner,
        env,
        clock,
        cfg,
        caller: &ctx.caller,
        install_dir,
        user_home: Some(&uhome),
    };
    let spec = LaunchSpec {
        tower_label: &tlabel,
        main: &main_path,
        worktree: Some(&copy.path),
        restart: None,
    };
    let address = launch_flight(&launch_ctx, &ctx.tower, &draft, &spec, |next| {
        let path = format!(
            "/api/v1/towers/{}/flights/{}?expected_terminal=none",
            encode_segment(&ctx.space),
            encode_segment(&next.id)
        );
        match writer.put_json::<_, FlightRecord>(&path, next, true) {
            Ok(_) => Ok(()),
            Err(err) if err.status == 409 => Err(AirportError::new(format!(
                "flight {} exists already",
                next.id
            ))),
            Err(err) => Err(AirportError::new(err.message)),
        }
    })
    .map_err(|err| drop_fresh(&copy_ctx, &copy_repo, &copy, err.error, err.still_running))?;

    Ok(format!("started {id} · {title} as {address}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stdin_json_matching_typescript_shape() {
        let ok = parse_new_flight(r#"{"title":"T","charter":"C","extra":123}"#).unwrap();
        assert_eq!(
            (ok.id, ok.title.as_str(), ok.charter.as_str()),
            (None, "T", "C")
        );
        for bad in [
            "",
            "null",
            "[]",
            "{}",
            r#"{"title":"T"}"#,
            r#"{"title":"T","charter":"C","id":null}"#,
            r#"{"title":"T","charter":"C","repo":1}"#,
            r#"{"title":"T","charter":"C","effort":false}"#,
        ] {
            assert_eq!(
                parse_new_flight(bad).unwrap_err().message,
                NEW_USAGE,
                "bad={bad}"
            );
        }
    }

    #[test]
    fn picks_callsigns_preferring_fresh_birds_and_detecting_exhaustion() {
        assert_eq!(bird_of("kestrel-10"), "kestrel");
        assert_eq!(bird_of("custom-name"), "custom-name");
        let taken = HashSet::from(["kestrel-10".to_string()]);
        let beside = HashSet::from(["kestrel".to_string()]);
        assert_eq!(
            pick_callsign(&taken, &beside, 0.0).as_deref(),
            Some("heron-10")
        );

        let mut all = HashSet::new();
        for b in BIRDS {
            for n in 10..=99 {
                all.insert(format!("{b}-{n}"));
            }
        }
        assert_eq!(pick_callsign(&all, &beside, 0.5), None);
        all.remove("kestrel-99");
        assert_eq!(
            pick_callsign(&all, &beside, 0.0).as_deref(),
            Some("kestrel-99")
        );
    }

    #[test]
    fn normalizes_title_and_trims_charter_with_js_whitespace() {
        assert_eq!(normalize_title("\u{FEFF}"), "");
        assert_eq!(normalize_title("a\u{FEFF}b\u{0085}c"), "a b c");
        assert!("\u{FEFF}".trim_matches(is_js_space).is_empty());
        assert!(!"\u{0085}".trim_matches(is_js_space).is_empty());
    }

    #[test]
    fn drops_fresh_working_copy_when_session_forget_fails() {
        use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
        use crate::run::SystemRunner;
        use crate::test_env::env_of;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        struct FixedClock;
        impl Clock for FixedClock {
            fn now(&self) -> Instant {
                Instant::now()
            }
            fn sleep(&self, _: Duration) {}
            fn epoch_ms(&self) -> i64 {
                1_000
            }
        }

        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base =
            std::env::temp_dir().join(format!("airport-new-forget-{}-{n}", std::process::id()));
        let (repo, uhome, ahome, wt_dir) = (
            base.join("repo"),
            base.join("u"),
            base.join("a"),
            base.join("wt"),
        );
        for d in [&repo, &uhome, &ahome, &wt_dir] {
            std::fs::create_dir_all(d).unwrap();
        }
        let repo = std::fs::canonicalize(&repo).unwrap();
        let wt_dir = std::fs::canonicalize(&wt_dir).unwrap();
        let runner = SystemRunner;
        for args in [
            &["init", "-b", "main"][..],
            &["config", "user.email", "t@t"],
            &["config", "user.name", "t"],
            &["commit", "--allow-empty", "-m", "init"],
        ] {
            assert_eq!(git_in(&runner, &repo, args).code, 0);
        }
        let tok = base.join("tok");
        std::fs::write(&tok, "admin").unwrap();
        let wt_s = wt_dir.display().to_string();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let bg = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut s, _) = listener.accept().unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let (mut first, mut len) = (String::new(), 0usize);
                r.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                if len > 0 {
                    let _ = r.read_exact(&mut vec![0u8; len]);
                }
                let mut it = first.split_whitespace();
                let (m, p) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
                let (status, body) = match (m, p) {
                    ("GET", p) if p.starts_with("/api/v1/tickets") => {
                        (200, r#"{"tickets":[]}"#.into())
                    }
                    ("GET", p) if p.starts_with("/api/v1/places/resolve") => (
                        200,
                        serde_json::json!({"settings": {"worktree_folder": wt_s}}).to_string(),
                    ),
                    ("DELETE", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (
                        500,
                        r#"{"error":"internal","message":"forget boom"}"#.into(),
                    ),
                    other => panic!("unexpected {other:?}"),
                };
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        let env = env_of(&[
            ("AIRPORT_HOME", ahome.to_str().unwrap()),
            ("AIRPORT_SPACE", "sp1"),
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let key = repo.join(".git").display().to_string();
        let main_s = repo.display().to_string();
        let tower: Tower = serde_json::from_value(serde_json::json!({
            "id": "sp1", "place_key": key, "place_path": main_s, "repo_label": "repo",
            "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
            "created_at": 0, "label": "repo", "folder": main_s, "space_folder": main_s,
            "repo": {"key": key, "label": "repo", "main": main_s}, "controller": null
        }))
        .unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower,
            flights: Vec::new(),
            caller: cfg.admin_client(&env).unwrap(),
        };
        let input = NewFlightInput {
            id: Some("kestrel-10".into()),
            title: "T".into(),
            charter: "C".into(),
            repo: None,
            effort: None,
        };
        let err = create(
            &cfg,
            &ctx,
            input,
            &env,
            &runner,
            &FixedClock,
            None,
            Some(&uhome),
        )
        .unwrap_err();
        assert_eq!(err.message, "forget boom");
        bg.join().unwrap();
        assert_eq!(
            std::fs::read_dir(&wt_dir).unwrap().count(),
            0,
            "fresh worktree must be removed"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
