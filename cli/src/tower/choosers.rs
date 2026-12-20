//! Folder choosers (`yazi` and `lazygit`), matching `program/tower/choosers.ts`.

use crate::copies::real;
use crate::run::{CommandRunner, RunOptions};
use crate::{AirportError, Env};
use std::fs;
use std::path::{Path, PathBuf};

pub const ALL_CHOOSER_TITLES: [&str; 2] = [ChooserKind::Yazi.title(), ChooserKind::Lazygit.title()];

const YAZI_KEYS: [(&str, &str); 3] = [
    ("<Enter>", "open"),
    ("q", "quit"),
    ("Q", "quit --no-cwd-file"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChooserKind {
    Yazi,
    Lazygit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChooserStart {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

impl ChooserKind {
    pub fn parse(name: Option<&str>) -> Option<Self> {
        match name {
            Some("yazi") => Some(Self::Yazi),
            Some("lazygit") => Some(Self::Lazygit),
            _ => None,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::Yazi => "yazi",
            Self::Lazygit => "lazygit",
        }
    }

    pub const fn title(self) -> &'static str {
        match self {
            Self::Yazi => "enter-picks_shift-q-cancels",
            Self::Lazygit => "ctrl-r-picks-repo_q-opens-it",
        }
    }

    pub fn start(
        self,
        dir: &Path,
        env: &dyn Env,
        user_home: &Path,
    ) -> Result<ChooserStart, AirportError> {
        match self {
            Self::Yazi => Ok(ChooserStart {
                program: "yazi".into(),
                args: vec![
                    "--chooser-file".into(),
                    dir.join("picked").to_string_lossy().into_owned(),
                    "--cwd-file".into(),
                    dir.join("folder").to_string_lossy().into_owned(),
                ],
                env: vec![(
                    "YAZI_CONFIG_HOME".into(),
                    yazi_config(dir, env, user_home)?
                        .to_string_lossy()
                        .into_owned(),
                )],
            }),
            Self::Lazygit => Ok(ChooserStart {
                program: "lazygit".into(),
                args: Vec::new(),
                env: vec![(
                    "LAZYGIT_NEW_DIR_FILE".into(),
                    dir.join("folder").to_string_lossy().into_owned(),
                )],
            }),
        }
    }

    pub fn chosen(self, dir: &Path, cwd: &Path, runner: &dyn CommandRunner) -> String {
        match self {
            Self::Yazi => {
                let picked = answer(&dir.join("picked"));
                if picked.is_empty() {
                    return answer(&dir.join("folder"));
                }
                if fs::metadata(&picked).is_ok_and(|m| m.is_dir()) {
                    return picked;
                }
                match Path::new(&picked).parent() {
                    Some(p) if !p.as_os_str().is_empty() => p.to_string_lossy().into_owned(),
                    Some(_) => ".".into(),
                    None => picked,
                }
            }
            Self::Lazygit => {
                let folder = answer(&dir.join("folder"));
                if folder.is_empty() {
                    return String::new();
                }
                let cwd_str = cwd.to_string_lossy();
                let top = runner.run(
                    "git",
                    &["-C", &cwd_str, "rev-parse", "--show-toplevel"],
                    RunOptions::default(),
                );
                let origin = if top.code == 0 {
                    PathBuf::from(top.stdout.trim())
                } else {
                    cwd.to_path_buf()
                };
                if real(Path::new(&folder)) == real(&origin) {
                    String::new()
                } else {
                    folder
                }
            }
        }
    }
}

fn answer(file: &Path) -> String {
    fs::read_to_string(file)
        .ok()
        .and_then(|s| s.split('\n').next().map(|l| l.trim().to_string()))
        .unwrap_or_default()
}

fn yazi_key_values() -> Vec<toml::Value> {
    YAZI_KEYS
        .iter()
        .map(|(on, run)| {
            let mut row = toml::Table::new();
            row.insert("on".into(), toml::Value::String((*on).into()));
            row.insert("run".into(), toml::Value::String((*run).into()));
            toml::Value::Table(row)
        })
        .collect()
}

fn format_toml_value(value: &toml::Value) -> String {
    match value {
        toml::Value::String(s) => serde_json::to_string(s).expect("string"),
        toml::Value::Integer(n) => n.to_string(),
        toml::Value::Float(f) if f.is_nan() => "nan".into(),
        toml::Value::Float(f) if f.is_infinite() => {
            if f.is_sign_negative() { "-inf" } else { "inf" }.into()
        }
        toml::Value::Float(f) => {
            let s = f.to_string();
            if s.contains(['.', 'e', 'E']) {
                s
            } else {
                format!("{s}.0")
            }
        }
        toml::Value::Boolean(b) => b.to_string(),
        toml::Value::Datetime(d) => d.to_string(),
        toml::Value::Array(items) => {
            format!(
                "[{}]",
                items
                    .iter()
                    .map(format_toml_value)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
        toml::Value::Table(table) => {
            let entries: Vec<String> = table
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{} = {}",
                        serde_json::to_string(k).expect("key"),
                        format_toml_value(v)
                    )
                })
                .collect();
            format!("{{ {} }}", entries.join(", "))
        }
    }
}

fn yazi_config(dir: &Path, env: &dyn Env, user_home: &Path) -> Result<PathBuf, AirportError> {
    let non_empty = |k: &str| env.get(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let theirs = non_empty("YAZI_CONFIG_HOME").unwrap_or_else(|| {
        non_empty("XDG_CONFIG_HOME")
            .unwrap_or_else(|| user_home.join(".config"))
            .join("yazi")
    });
    let config = dir.join("yazi");
    fs::create_dir(&config).map_err(|e| AirportError::new(e.to_string()))?;

    let mut keymap = toml::Table::new();
    if theirs.exists() {
        for entry in fs::read_dir(&theirs).map_err(|e| AirportError::new(e.to_string()))? {
            let name = entry
                .map_err(|e| AirportError::new(e.to_string()))?
                .file_name();
            if !name
                .to_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("keymap.toml"))
            {
                #[cfg(unix)]
                std::os::unix::fs::symlink(theirs.join(&name), config.join(&name))
                    .map_err(|e| AirportError::new(e.to_string()))?;
            }
        }
        if let Ok(text) = fs::read_to_string(theirs.join("keymap.toml"))
            && let Ok(parsed) = toml::from_str::<toml::Table>(&text)
        {
            keymap = parsed;
        }
    }

    let mut mgr = match keymap.remove("mgr") {
        Some(toml::Value::Table(t)) => t,
        _ => toml::Table::new(),
    };
    let mut prepend = yazi_key_values();
    if let Some(toml::Value::Array(own)) = mgr.remove("prepend_keymap") {
        prepend.extend(own);
    }
    mgr.insert("prepend_keymap".into(), toml::Value::Array(prepend));
    keymap.insert("mgr".into(), toml::Value::Table(mgr));

    let rendered: String = keymap
        .iter()
        .map(|(k, v)| {
            format!(
                "{} = {}\n",
                serde_json::to_string(k).expect("key"),
                format_toml_value(v)
            )
        })
        .collect();
    use std::io::Write;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(config.join("keymap.toml"))
        .and_then(|mut f| f.write_all(rendered.as_bytes()))
        .map_err(|e| AirportError::new(e.to_string()))?;
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::CommandOutput;
    use crate::test_env::env_of;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "airport-choosers-{tag}-{}-{ns}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    struct FakeGit(i32, String);
    impl CommandRunner for FakeGit {
        fn run(&self, _: &str, _: &[&str], _: RunOptions<'_>) -> CommandOutput {
            CommandOutput {
                code: self.0,
                stdout: self.1.clone(),
                stderr: String::new(),
            }
        }
    }

    #[test]
    fn yazi_config_patches_keymap_with_fallback_round_trip_and_leaves_user_config_untouched() {
        let root = temp_dir("yazi-cfg");
        let (valid_dir, bad_dir, missing_xdg) =
            (root.join("valid"), root.join("bad"), root.join("none"));
        fs::create_dir_all(&valid_dir).unwrap();
        fs::create_dir_all(&bad_dir).unwrap();
        fs::write(valid_dir.join("theme.toml"), "accent = \"blue\"\n").unwrap();
        let valid_km = "[mgr]\nprepend_keymap = [{ on = \"<Enter>\", run = \"noop\", desc = \"Disabled\" }]\nappend_keymap = [{ on = \"x\", run = \"noop\" }]\n\n[pick]\nkeymap = []\ncount = 3\nratio = 1.0\nenabled = true\n";
        let bad_km = "[mgr\nbroken = ";
        fs::write(valid_dir.join("keymap.toml"), valid_km).unwrap();
        fs::write(bad_dir.join("keymap.toml"), bad_km).unwrap();

        let keys = yazi_key_values();
        let run1 = root.join("run1");
        fs::create_dir(&run1).unwrap();
        let cfg1 = PathBuf::from(
            &ChooserKind::Yazi
                .start(
                    &run1,
                    &env_of(&[("YAZI_CONFIG_HOME", valid_dir.to_str().unwrap())]),
                    &root,
                )
                .unwrap()
                .env[0]
                .1,
        );
        assert_eq!(
            fs::read_link(cfg1.join("theme.toml")).unwrap(),
            valid_dir.join("theme.toml")
        );
        let p1: toml::Table =
            toml::from_str(&fs::read_to_string(cfg1.join("keymap.toml")).unwrap()).unwrap();
        assert_eq!(
            &p1["mgr"]["prepend_keymap"].as_array().unwrap()[..3],
            &keys[..]
        );
        assert_eq!(p1["mgr"]["prepend_keymap"][3]["run"].as_str(), Some("noop"));
        assert_eq!(p1["mgr"]["append_keymap"][0]["on"].as_str(), Some("x"));
        assert_eq!(p1["pick"]["keymap"].as_array().unwrap().len(), 0);
        assert_eq!(p1["pick"]["count"].as_integer(), Some(3));
        assert_eq!(p1["pick"]["ratio"].as_float(), Some(1.0));
        assert_eq!(p1["pick"]["enabled"].as_bool(), Some(true));
        assert_eq!(
            fs::read_to_string(valid_dir.join("keymap.toml")).unwrap(),
            valid_km
        );
        let mut names: Vec<_> = fs::read_dir(&valid_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        names.sort();
        assert_eq!(names, vec!["keymap.toml", "theme.toml"]);

        for (i, env) in [
            env_of(&[("YAZI_CONFIG_HOME", bad_dir.to_str().unwrap())]),
            env_of(&[("XDG_CONFIG_HOME", missing_xdg.to_str().unwrap())]),
        ]
        .into_iter()
        .enumerate()
        {
            let rd = root.join(format!("fb-{i}"));
            fs::create_dir(&rd).unwrap();
            let cfg = PathBuf::from(&ChooserKind::Yazi.start(&rd, &env, &root).unwrap().env[0].1);
            let p: toml::Table =
                toml::from_str(&fs::read_to_string(cfg.join("keymap.toml")).unwrap()).unwrap();
            assert_eq!(p["mgr"]["prepend_keymap"].as_array().unwrap(), &keys);
        }
        assert_eq!(
            fs::read_to_string(bad_dir.join("keymap.toml")).unwrap(),
            bad_km
        );
        assert!(!missing_xdg.exists());

        // Lookup order: XDG_CONFIG_HOME, ~/.config default, and empty YAZI_CONFIG_HOME falling through to XDG.
        let (xdg_yazi, home_yazi) = (root.join("xdg/yazi"), root.join(".config/yazi"));
        fs::create_dir_all(&xdg_yazi).unwrap();
        fs::create_dir_all(&home_yazi).unwrap();
        fs::write(xdg_yazi.join("theme.toml"), "xdg\n").unwrap();
        fs::write(home_yazi.join("theme.toml"), "home\n").unwrap();
        for (tag, env, want_dir) in [
            (
                "xdg",
                env_of(&[("XDG_CONFIG_HOME", root.join("xdg").to_str().unwrap())]),
                &xdg_yazi,
            ),
            (
                "empty-yazi-env",
                env_of(&[
                    ("YAZI_CONFIG_HOME", ""),
                    ("XDG_CONFIG_HOME", root.join("xdg").to_str().unwrap()),
                ]),
                &xdg_yazi,
            ),
            ("default-home", env_of(&[]), &home_yazi),
        ] {
            let rd = root.join(format!("lookup-{tag}"));
            fs::create_dir(&rd).unwrap();
            let cfg = PathBuf::from(&ChooserKind::Yazi.start(&rd, &env, &root).unwrap().env[0].1);
            assert_eq!(
                fs::read_link(cfg.join("theme.toml")).unwrap(),
                want_dir.join("theme.toml"),
                "{tag}"
            );
        }

        // Case-variant Keymap.toml in user dir is never symlinked or overwritten.
        let mixed = root.join("mixed");
        fs::create_dir(&mixed).unwrap();
        fs::write(mixed.join("Keymap.toml"), "[mgr]\n").unwrap();
        let rd_mixed = root.join("rd-mixed");
        fs::create_dir(&rd_mixed).unwrap();
        let _ = ChooserKind::Yazi
            .start(
                &rd_mixed,
                &env_of(&[("YAZI_CONFIG_HOME", mixed.to_str().unwrap())]),
                &root,
            )
            .unwrap();
        assert_eq!(
            fs::read_to_string(mixed.join("Keymap.toml")).unwrap(),
            "[mgr]\n"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn yazi_chosen_handles_picked_dir_picked_file_cwd_file_and_cancel() {
        let root = temp_dir("yazi-chosen");
        let inner = root.join("inner");
        let file = inner.join("notes.txt");
        fs::create_dir(&inner).unwrap();
        fs::write(&file, "x\n").unwrap();
        let runner = FakeGit(1, String::new());
        let (is, fs_, rs) = (
            inner.display().to_string(),
            file.display().to_string(),
            root.display().to_string(),
        );
        for (label, picked, folder, want) in [
            ("picked-dir", Some(&is), Some(&rs), is.as_str()),
            ("picked-file", Some(&fs_), Some(&rs), is.as_str()),
            ("cwd", None, Some(&rs), rs.as_str()),
            ("cancel", None, None, ""),
        ] {
            let d = root.join(label);
            fs::create_dir(&d).unwrap();
            if let Some(p) = picked {
                fs::write(d.join("picked"), format!("{p}\n")).unwrap();
            }
            if let Some(f) = folder {
                fs::write(d.join("folder"), format!("{f}\n")).unwrap();
            }
            assert_eq!(
                ChooserKind::Yazi.chosen(&d, &root, &runner),
                want,
                "{label}"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lazygit_chosen_filters_start_repo_root_symlinks_subfolders_and_non_repo_cwd() {
        let root = temp_dir("lg-chosen");
        let (repo, inner, other, link) = (
            root.join("repo"),
            root.join("repo/inner"),
            root.join("other"),
            root.join("link"),
        );
        fs::create_dir_all(&inner).unwrap();
        fs::create_dir_all(&other).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&repo, &link).unwrap();
        let (in_repo, in_link, no_repo) = (
            FakeGit(0, format!("{}\n", repo.display())),
            FakeGit(0, format!("{}\n", link.display())),
            FakeGit(128, String::new()),
        );
        let os = other.display().to_string();
        for (label, cwd, runner, written, want) in [
            ("symlink-written", &repo, &in_repo, Some(&link), ""),
            ("symlink-origin", &link, &in_link, Some(&repo), ""),
            ("subfolder-root", &inner, &in_repo, Some(&repo), ""),
            ("non-repo-cwd", &other, &no_repo, Some(&other), ""),
            ("empty", &repo, &in_repo, None, ""),
            ("other-folder", &link, &in_repo, Some(&other), os.as_str()),
        ] {
            let d = root.join(label);
            fs::create_dir(&d).unwrap();
            if let Some(p) = written {
                fs::write(d.join("folder"), format!("{}\n", p.display())).unwrap();
            }
            assert_eq!(
                ChooserKind::Lazygit.chosen(&d, cwd, runner),
                want,
                "{label}"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }
}
