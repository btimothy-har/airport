use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Build {
    pub version: String,
    pub commit: String,
}

pub fn read_build(install_dir: &Path) -> Option<Build> {
    let text = fs::read_to_string(install_dir.join("version")).ok()?;
    let mut parts = text.split_whitespace();
    let version = parts.next()?.to_string();
    let commit = parts.next().unwrap_or("unknown").to_string();
    Some(Build { version, commit })
}

pub fn short_commit(commit: &str) -> &str {
    match commit.char_indices().nth(7) {
        Some((idx, _)) => &commit[..idx],
        None => commit,
    }
}

pub fn build_text(build: Option<&Build>) -> String {
    match build {
        Some(b) => format!("{} ({})", b.version, short_commit(&b.commit)),
        None => "none (no version file)".to_string(),
    }
}

/// Resolves the install folder only when the binary sits in `<install>/bin/` and the
/// `<install>/airport` wrapper exists.
pub fn resolve_install_dir(exe: Option<&Path>) -> Option<PathBuf> {
    let parent = exe?.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) != Some("bin") {
        return None;
    }
    let install = parent.parent()?;
    install
        .join("airport")
        .exists()
        .then(|| install.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "airport-cli-version-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_install_dir_only_when_in_bin_with_wrapper_present() {
        let dir = temp_dir("layout");
        let bin_exe = dir.join("bin").join("airport");
        fs::create_dir_all(dir.join("bin")).unwrap();

        assert_eq!(resolve_install_dir(Some(&bin_exe)), None);
        assert_eq!(resolve_install_dir(Some(&dir.join("airport"))), None);
        assert_eq!(resolve_install_dir(None), None);

        fs::write(dir.join("airport"), "#!/bin/sh\n").unwrap();
        assert_eq!(resolve_install_dir(Some(&bin_exe)), Some(dir.clone()));
        assert_eq!(resolve_install_dir(Some(&dir.join("airport"))), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
