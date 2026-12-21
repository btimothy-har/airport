//! `airport new` command.

use crate::AirportError;
use crate::auth::user_home_with_override;
use crate::http::ServerConfig;
use crate::launch::{LaunchContext, LaunchSpec, launch_flight};
use crate::ops::TowerContext;
use crate::places::{repo_path, resolve_place};
use crate::text::{FLIGHT_ID_RE, FLIGHT_ID_SOURCE};
use airport_machine::claims::folder_place_key;
use airport_machine::copies::{
    CopyContext, CopyError, RandomUuid, Repo, ServerCopyOptions, could_not_make, drop_fresh,
    make_copy, real,
};
use airport_machine::flight_state::{
    flight_of_session, flight_session_prefix, tower_session_prefix,
};
use airport_machine::host::user_shell;
use airport_machine::launch::{PRODUCT_WORDS, bird_of, normalize_title, pick_callsign};
use airport_machine::repo::repo_for;
use airport_machine::repo::server_plain_place_text;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::text::encode_segment;
use airport_machine::text::trim_js;
use airport_machine::{Clock, Env};
use airport_protocol::{
    FlightEffort, FlightListResponse, FlightRecord, PlaceRef, TicketListResponse, Tower,
    TowerListResponse,
};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const NEW_USAGE: &str = "new needs JSON on stdin: {id?, title, charter, repo?, effort?}";
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewFlightInput {
    pub id: Option<String>,
    pub title: String,
    pub charter: String,
    pub repo: Option<String>,
    pub effort: Option<String>,
}

/// Parses stdin JSON for `airport new`.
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

fn random_unit() -> f64 {
    let mut buf = [0u8; 8];
    getrandom::getrandom(&mut buf).expect("getrandom");
    // 53-bit uniform float in [0, 1), matching JS Math.random().
    ((u64::from_le_bytes(buf) >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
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
    let space_prefix = tower_session_prefix(&ctx.space);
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
    if trim_js(&input.charter).is_empty() || input.charter.encode_utf16().count() > 8000 {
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
            let list_client = cfg.caller_client(env, &ctx.space)?;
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

    let uhome = user_home_with_override(env, uhome_opt)?;
    let tlabel = crate::flight_state::tower_label(&ctx.tower)
        .unwrap_or(&ctx.tower.place_path)
        .to_string();
    let mut repo = place_of(&ctx.tower, &tlabel);
    let ask = |dir: &Path| {
        repo_for(dir, runner, &uhome).map_err(|e| AirportError::new(format!("flight {id}: {e}")))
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

    let place_client = cfg.caller_client(env, &ctx.space)?;
    let place_settings = resolve_place(&place_client, &ctx.tower.place_key)?;
    let shell = user_shell(env);
    let uuid = RandomUuid;
    let copy_ctx = CopyContext {
        runner,
        env,
        clock,
        uuid: &uuid,
        user_home: uhome.clone(),
        shell,
    };
    let writer = cfg.caller_client(env, &ctx.space)?;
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

    let prefix = flight_session_prefix(&ctx.space, &id);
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
                CopyError::new(e.message),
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
        copy: (&copy).into(),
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
    .map_err(|err| {
        drop_fresh(
            &copy_ctx,
            &copy_repo,
            &copy,
            CopyError::new(err.error.message),
            err.still_running,
        )
    })?;

    Ok(format!("started {id} · {title} as {address}"))
}

#[cfg(test)]
#[path = "new_flight_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "new_flight_gap_tests.rs"]
mod gap_tests;
