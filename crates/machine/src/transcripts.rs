use crate::{Env, user_home_dir};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

const FIRST_LINE_BYTES: usize = 8192;

static OMP_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("regex"));
static SESSION_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?P<at>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+Z)_(?P<id>[^\n\r\u{2028}\u{2029}]+)\.jsonl$",
    )
    .expect("regex")
});
static INSTANT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2})-([0-9]{2})-([0-9]{2})-([0-9]{3})Z$")
        .expect("regex")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptError {
    pub message: String,
}

impl TranscriptError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for TranscriptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for TranscriptError {}

fn io_err(e: io::Error) -> TranscriptError {
    TranscriptError::new(e.to_string())
}

fn or_absent<T>(res: io::Result<T>) -> Result<Option<T>, TranscriptError> {
    match res {
        Ok(v) => Ok(Some(v)),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(io_err(e)),
    }
}

fn session_file_parts(name: &str) -> Option<(&str, &str)> {
    let c = SESSION_FILE_RE.captures(name)?;
    Some((c.name("at")?.as_str(), c.name("id")?.as_str()))
}

pub fn omp_sessions_folder(
    env: &dyn Env,
    override_home: Option<&Path>,
) -> Result<PathBuf, TranscriptError> {
    if let Some(a) = env.get("PI_CODING_AGENT_DIR").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(a).join("sessions"));
    }
    if let Some(d) = env.get("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        let omp = Path::new(&d).join("omp");
        if omp.exists() {
            return Ok(omp.join("sessions"));
        }
    }
    let home = match override_home {
        Some(dir) => dir.to_path_buf(),
        None => env
            .get("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(user_home_dir)
            .ok_or_else(|| TranscriptError::new("cannot locate user home directory"))?,
    };
    Ok(home.join(".omp/agent/sessions"))
}

pub fn session_files(root: &Path, ids: &[&str]) -> HashMap<String, PathBuf> {
    let mut found = HashMap::new();
    if ids.is_empty() {
        return found;
    }
    let wanted: HashSet<&str> = ids.iter().copied().collect();
    for child in fs::read_dir(root).into_iter().flatten().flatten() {
        if child
            .file_name()
            .to_string_lossy()
            .chars()
            .any(char::is_control)
        {
            continue;
        }
        let dir = child.path();
        for entry in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = entry.file_name();
            if let Some((_, id)) = name.to_str().and_then(session_file_parts)
                && wanted.contains(id)
                && !found.contains_key(id)
            {
                found.insert(id.to_string(), dir.join(name));
            }
        }
    }
    found
}

fn parse_instant_ms(at: &str) -> Option<i64> {
    let c = INSTANT_RE.captures(at)?;
    let v: Vec<i64> = (1..=7).map(|i| c[i].parse().ok()).collect::<Option<_>>()?;
    let [yr, mo, dy, h, m, s, ms] = v.try_into().ok()?;
    let dim = match mo {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from((yr % 4 == 0 && yr % 100 != 0) || yr % 400 == 0),
        _ => return None,
    };
    if dy < 1 || dy > dim || h > 23 || m > 59 || s > 59 {
        return None;
    }
    let y = if mo <= 2 { yr - 1 } else { yr };
    let (era, yoe) = (y.div_euclid(400), y.rem_euclid(400));
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + dy - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(days * 86_400_000 + ((h * 3600 + m * 60 + s) * 1000 + ms))
}

pub fn times_of(file: &Path) -> Result<Option<(i64, i64)>, TranscriptError> {
    let Some(started) = file
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(session_file_parts)
        .and_then(|(at, _)| parse_instant_ms(at))
    else {
        return Ok(None);
    };
    let Some(meta) = or_absent(fs::metadata(file))? else {
        return Ok(None);
    };
    let written = meta
        .modified()
        .map_err(io_err)?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    Ok(Some((started, written)))
}

pub fn controller_files(folder: &Path) -> Result<Vec<(String, PathBuf)>, TranscriptError> {
    let Some(dir) = or_absent(fs::read_dir(folder))? else {
        return Ok(Vec::new());
    };
    let mut names = Vec::new();
    for entry in dir {
        let entry = entry.map_err(io_err)?;
        if entry.file_type().map_err(io_err)?.is_file()
            && let Ok(name) = entry.file_name().into_string()
        {
            names.push(name);
        }
    }
    names.sort();
    names.reverse();
    Ok(names
        .into_iter()
        .filter_map(|name| {
            let (_, id) = session_file_parts(&name)?;
            OMP_ID_RE
                .is_match(id)
                .then(|| (id.to_string(), folder.join(&name)))
        })
        .collect())
}

pub fn first_line(file: &Path) -> Result<Option<String>, TranscriptError> {
    let Some(mut f) = or_absent(File::open(file))? else {
        return Ok(None);
    };
    let (mut buf, mut total) = ([0u8; FIRST_LINE_BYTES], 0);
    while total < FIRST_LINE_BYTES {
        let n = f.read(&mut buf[total..]).map_err(io_err)?;
        if n == 0 {
            break;
        }
        total += n;
    }
    let text = String::from_utf8_lossy(&buf[..total]);
    Ok(match text.find('\n') {
        Some(end) => Some(text[..end].to_string()),
        None if total < FIRST_LINE_BYTES => Some(text.into_owned()),
        None => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_of;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("airport-sess-{label}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn omp_sessions_folder_follows_env_precedence() {
        let dir = temp_dir("omp");
        let (xdg, home, agent) = (dir.join("xdg"), dir.join("home"), dir.join("agent"));
        fs::create_dir_all(&xdg).unwrap();
        let e1 = env_of(&[("XDG_DATA_HOME", xdg.to_str().unwrap())]);
        let p1 = omp_sessions_folder(&e1, Some(&home)).unwrap();
        assert_eq!(p1, home.join(".omp/agent/sessions"));
        fs::create_dir_all(xdg.join("omp")).unwrap();
        let p2 = omp_sessions_folder(&e1, Some(&home)).unwrap();
        assert_eq!(p2, xdg.join("omp/sessions"));
        let e2 = env_of(&[
            ("PI_CODING_AGENT_DIR", agent.to_str().unwrap()),
            ("XDG_DATA_HOME", xdg.to_str().unwrap()),
        ]);
        let p3 = omp_sessions_folder(&e2, Some(&home)).unwrap();
        assert_eq!(p3, agent.join("sessions"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_files_skips_control_char_folders_and_matches_whole_omp_names() {
        let dir = temp_dir("files");
        let (ok, bad) = (dir.join("--work--"), dir.join("bad\x1bdir"));
        fs::create_dir_all(&ok).unwrap();
        fs::create_dir_all(&bad).unwrap();
        let good = ok.join("2026-11-20T01-02-03-456Z_o1.jsonl");
        fs::write(&good, "{}\n").unwrap();
        fs::write(ok.join("not-a-session_o2.jsonl"), "{}\n").unwrap();
        fs::write(bad.join("2026-11-20T01-02-03-456Z_o3.jsonl"), "{}\n").unwrap();
        let found = session_files(&dir, &["o1", "o2", "o3"]);
        assert_eq!(found.get("o1"), Some(&good));
        assert!(!found.contains_key("o2") && !found.contains_key("o3"));
        let _ = fs::remove_dir_all(&dir);
    }
}
