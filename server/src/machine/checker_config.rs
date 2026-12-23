//! Checker settings overlay resolution, validation, and shell launch script.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::machine::checker::{CheckRequest, CheckerError};
use crate::machine::plan_checks::{
    CHECKER_TOOLS, CheckKey, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
};
use crate::plans::seams::StepCheckSpec;

pub(crate) const CHECKER_CONFIG_REL: &str = "omp-session/checker/checker.yml";

// A checker has no airport identity and never talks to Herdr or airport-server, so unset every
// variable whose name starts with AIRPORT_, HC_, or HERDR_ (plus PI_AUTO_QA, which outranks
// `dev.autoqa: false` in checker.yml) before starting omp.
pub(crate) const CHECKER_SHELL_SCRIPT: &str = r#"schema="$1"; prompt="$2"; out="$3"; explicit_model="$4"; tools="$5"; server_path="$6"; config="$7"
if [ -n "$server_path" ]; then export PATH="$server_path${PATH:+:$PATH}"; fi
eval "$(env | awk -F= '/^(AIRPORT_|HC_|HERDR_)[A-Za-z0-9_]*=/{print "unset " $1}')"
unset PI_AUTO_QA
set -- -p --no-extensions --no-skills --no-rules --no-context-files --no-title --no-session --no-tools
if [ -n "$config" ]; then set -- "$@" "--config=$config"; fi
if [ -n "$tools" ]; then set -- "$@" "--tools=$tools"; fi
if [ -n "$explicit_model" ]; then
  set -- "$@" "--model=$explicit_model"
else
  case "$(omp config get modelRoles --json 2>/dev/null)" in
    *'"checker":'*) set -- "$@" --model=@checker ;;
    *'"validator":'*) set -- "$@" --model=@validator ;;
    *'"default":'*) set -- "$@" --model=@default ;;
  esac
fi
exec omp "$@" --output-schema "$schema" --output-schema-mode=strict -- "@$prompt" > "$out""#;

pub(crate) fn checker_config_path(install_dir: &Path) -> PathBuf {
    install_dir.join(CHECKER_CONFIG_REL)
}

pub(crate) fn validate_config(config: Option<&Path>) -> Result<Option<PathBuf>, CheckerError> {
    let Some(path) = config else {
        return Ok(None);
    };
    let canon = fs::canonicalize(path).map_err(|e| {
        CheckerError::InvalidInput(format!(
            "checker config {} is unreadable: {e}",
            path.display()
        ))
    })?;
    if !canon.is_file() {
        return Err(CheckerError::InvalidInput(format!(
            "checker config {} is not a file",
            canon.display()
        )));
    }
    Ok(Some(canon))
}

pub(crate) fn plan_check_request(
    install_dir: &Path,
    checkout_dir: PathBuf,
    run_dir: &Path,
    check_id: String,
    spec: StepCheckSpec,
    key: &CheckKey,
) -> CheckRequest {
    let labels = BTreeMap::from([
        (LABEL_PLAN_ID.into(), key.plan_id.to_string()),
        (LABEL_PLAN_STEP.into(), key.step_id.clone()),
        (LABEL_PLAN_LOOK.into(), key.look.to_string()),
        (LABEL_PLAN_ATTEMPT.into(), key.attempt.to_string()),
    ]);
    CheckRequest {
        worktree: checkout_dir,
        run_dir: run_dir.to_path_buf(),
        check_id: Some(check_id),
        instructions: spec.instructions,
        schema: spec.output_schema,
        model: None,
        tools: CHECKER_TOOLS.iter().map(|s| (*s).to_string()).collect(),
        config: Some(checker_config_path(install_dir)),
        labels,
        env: BTreeMap::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine::test_support::unique_temp_dir;

    #[test]
    fn validate_config_accepts_none_and_file_and_rejects_missing_or_dir() {
        let dir = unique_temp_dir("checker-cfg");
        let file = dir.join("checker.yml");
        fs::write(&file, "bash:\n  enabled: true\n").unwrap();

        assert!(validate_config(None).unwrap().is_none());
        assert_eq!(
            validate_config(Some(&file)).unwrap().unwrap(),
            fs::canonicalize(&file).unwrap()
        );
        assert!(matches!(
            validate_config(Some(&dir.join("missing.yml"))),
            Err(CheckerError::InvalidInput(_))
        ));
        assert!(matches!(
            validate_config(Some(&dir)),
            Err(CheckerError::InvalidInput(_))
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checker_shell_script_passes_config_when_given_and_omits_when_empty() {
        let dir = unique_temp_dir("checker-cfg-script");
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let omp = bin.join("omp");
        fs::write(&omp, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&omp, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (schema, prompt, out, cfg) = (
            dir.join("s.json"),
            dir.join("p.txt"),
            dir.join("r.json"),
            dir.join("c.yml"),
        );
        fs::write(&schema, "{}").unwrap();
        fs::write(&prompt, "check").unwrap();
        fs::write(&cfg, "bash:\n  enabled: true\n").unwrap();
        for (cfg_arg, expected) in [
            (
                cfg.to_str().unwrap(),
                Some(format!("--config={}", cfg.display())),
            ),
            ("", None),
        ] {
            let _ = fs::remove_file(&out);
            let status = std::process::Command::new("sh")
                .args([
                    "-c",
                    CHECKER_SHELL_SCRIPT,
                    "checker",
                    schema.to_str().unwrap(),
                    prompt.to_str().unwrap(),
                    out.to_str().unwrap(),
                    "",
                    "read",
                    bin.to_str().unwrap(),
                    cfg_arg,
                ])
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .status()
                .unwrap();
            assert!(status.success());
            let args: Vec<String> = fs::read_to_string(&out)
                .unwrap()
                .lines()
                .map(String::from)
                .collect();
            assert_eq!(
                args.iter().find(|a| a.starts_with("--config=")).cloned(),
                expected
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
