//! Typed wrappers for `herdr-app` CLI actions (window, tab, pane, and overlay UI commands).

use std::fmt;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::run::{CommandRunner, RunOptions};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HerdrAppError {
    pub message: String,
    pub kind: Option<String>,
}

impl fmt::Display for HerdrAppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for HerdrAppError {}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppTerminal {
    pub terminal: String,
    pub pane: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppTab {
    pub id: String,
    pub name: String,
    pub terminals: Vec<AppTerminal>,
}

fn present_machine<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppSpace {
    pub id: String,
    pub folder: String,
    /// `Some(None)` = explicit JSON `null` (local); `None` = omitted; `Some(Some(m))` = remote.
    #[serde(default, deserialize_with = "present_machine")]
    pub machine: Option<Option<String>>,
    #[serde(default)]
    pub tabs: Vec<AppTab>,
    #[serde(default)]
    pub active: bool,
}

impl AppSpace {
    /// True only when Herdr explicitly reported `"machine": null`, matching TS `space.machine === null`.
    pub fn is_local_machine(&self) -> bool {
        matches!(self.machine, Some(None))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
struct SpacesResponse {
    spaces: Vec<AppSpace>,
}

/// Runs `herdr-app <args>` with `env` overlaid on the process environment and decodes its JSON
/// stdout into `T`, surfacing non-zero exits, `{"error": "..."}` payloads, and invalid JSON.
pub fn app_json<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    args: &[&str],
) -> Result<T, HerdrAppError> {
    let out = runner.run(
        "herdr-app",
        args,
        RunOptions {
            cwd: None,
            env,
            timeout: None,
        },
    );
    let text = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    let body: Option<Value> = serde_json::from_str(text).ok();
    let name = if args.first() == Some(&"do") {
        args.get(1)
    } else {
        args.first()
    }
    .copied()
    .unwrap_or("");
    let label = format!("herdr-app {name}");
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(Value::as_str);
    if out.code != 0 || err.is_some() || body.is_none() {
        return Err(HerdrAppError {
            message: format!("{label} failed: {}", err.unwrap_or(text)),
            kind: err.map(String::from),
        });
    }
    serde_json::from_value(body.unwrap()).map_err(|e| HerdrAppError {
        message: format!("{label} returned unexpected data: {e}"),
        kind: None,
    })
}

/// Parks a tabbed terminal back under its parent in the sidebar via `herdr-app do terminal.park`.
pub fn park_terminal(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    terminal: &str,
) -> Result<(), HerdrAppError> {
    if terminal.trim().is_empty() {
        return Err(HerdrAppError {
            message: "terminal must not be empty".into(),
            kind: Some("invalid_input".into()),
        });
    }
    let payload = json!({ "terminal": terminal }).to_string();
    let _: Value = app_json(runner, env, &["do", "terminal.park", &payload])?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NewTabResult {
    pub tab: String,
    pub terminal: String,
}

#[derive(Deserialize)]
struct NewSpaceResponse {
    space: String,
}

#[derive(Serialize)]
struct NewTabPayload<'a> {
    space: &'a str,
    name: &'a str,
    folder: &'a str,
    argv: &'a [String],
    focus: bool,
}

/// Lists workspaces and tabs via `herdr-app ls`.
pub fn list_spaces(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
) -> Result<Vec<AppSpace>, HerdrAppError> {
    let resp: SpacesResponse = app_json(runner, env, &["ls"])?;
    Ok(resp.spaces)
}

/// Creates a new Herdr workspace at `folder` via `herdr-app do space.new` and returns its id.
pub fn new_space(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    folder: &str,
) -> Result<String, HerdrAppError> {
    let payload = json!({ "folder": folder }).to_string();
    let resp: NewSpaceResponse = app_json(runner, env, &["do", "space.new", &payload])?;
    Ok(resp.space)
}

/// Opens a tab in `space` via `herdr-app do tab.new`.
pub fn new_tab(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    space: &str,
    name: &str,
    folder: &str,
    argv: &[String],
    focus: bool,
) -> Result<NewTabResult, HerdrAppError> {
    let payload = serde_json::to_string(&NewTabPayload {
        space,
        name,
        folder,
        argv,
        focus,
    })
    .map_err(|e| HerdrAppError {
        message: format!("herdr-app tab.new failed: {e}"),
        kind: None,
    })?;
    app_json(runner, env, &["do", "tab.new", &payload])
}

/// Moves `tab_id` to 1-based `index` via `herdr-app do tab.move`.
pub fn move_tab(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    tab_id: &str,
    index: usize,
) -> Result<(), HerdrAppError> {
    let payload = json!({ "id": tab_id, "index": index }).to_string();
    let _: Value = app_json(runner, env, &["do", "tab.move", &payload])?;
    Ok(())
}

/// Closes `tab_id` via `herdr-app do tab.close` with `confirmed: true`.
pub fn close_tab(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    tab_id: &str,
) -> Result<(), HerdrAppError> {
    let payload = json!({ "id": tab_id, "confirmed": true }).to_string();
    let _: Value = app_json(runner, env, &["do", "tab.close", &payload])?;
    Ok(())
}

/// Splits `pane` in `direction` via `herdr-app do pane.split`.
pub fn split_pane(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    pane: &str,
    direction: &str,
) -> Result<(), HerdrAppError> {
    let payload = json!({ "direction": direction, "pane": pane }).to_string();
    let _: Value = app_json(runner, env, &["do", "pane.split", &payload])?;
    Ok(())
}

/// Focuses `pane` via `herdr-app do pane.focus`.
pub fn focus_pane(
    runner: &dyn CommandRunner,
    env: &[(&str, String)],
    pane: &str,
) -> Result<(), HerdrAppError> {
    let payload = json!({ "pane": pane }).to_string();
    let _: Value = app_json(runner, env, &["do", "pane.focus", &payload])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::CommandOutput;
    use std::sync::Mutex;

    struct SeenCall {
        program: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
    }

    struct ScriptedRunner {
        reply: CommandOutput,
        seen: Mutex<Vec<SeenCall>>,
    }

    impl ScriptedRunner {
        fn new(code: i32, stdout: &str, stderr: &str) -> Self {
            Self {
                reply: CommandOutput {
                    code,
                    stdout: stdout.into(),
                    stderr: stderr.into(),
                },
                seen: Mutex::new(Vec::new()),
            }
        }
    }

    impl CommandRunner for ScriptedRunner {
        fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            self.seen.lock().unwrap().push(SeenCall {
                program: program.to_string(),
                args: args.iter().map(|s| (*s).to_string()).collect(),
                env: options
                    .env
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), v.clone()))
                    .collect(),
            });
            self.reply.clone()
        }
    }

    #[test]
    fn park_terminal_sends_do_terminal_park_with_env_and_validates_input() {
        let runner = ScriptedRunner::new(0, "{}", "");
        let env = [("PATH", "/custom/bin".to_string())];
        park_terminal(&runner, &env, "t7").unwrap();
        let seen = runner.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].program, "herdr-app");
        assert_eq!(
            seen[0].args,
            vec!["do", "terminal.park", r#"{"terminal":"t7"}"#]
        );
        assert_eq!(seen[0].env, vec![("PATH".into(), "/custom/bin".into())]);
        drop(seen);

        for bad in ["", "   "] {
            let err = park_terminal(&runner, &env, bad).unwrap_err();
            assert_eq!(err.kind.as_deref(), Some("invalid_input"));
        }
        assert_eq!(runner.seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn app_json_maps_error_payloads_and_non_json_stdout() {
        let cases = [
            (
                "json error exit 1",
                1,
                r#"{"error":"no such tab"}"#,
                "",
                Some("no such tab"),
                "no such tab",
            ),
            (
                "json error exit 0",
                0,
                r#"{"error":"no Herdr window"}"#,
                "",
                Some("no Herdr window"),
                "no Herdr window",
            ),
            (
                "stderr json error",
                1,
                "",
                r#"{"error":"no such tab"}"#,
                Some("no such tab"),
                "no such tab",
            ),
            ("non-zero valid json", 1, "{}", "", None, "{}"),
            ("non-json stderr", 1, "", "boom", None, "boom"),
            ("non-json exit 0", 0, "not json", "", None, "not json"),
        ];
        for (name, code, stdout, stderr, kind, needle) in cases {
            let runner = ScriptedRunner::new(code, stdout, stderr);
            let err = park_terminal(&runner, &[], "t7").unwrap_err();
            assert_eq!(err.kind.as_deref(), kind, "{name}");
            assert!(err.message.contains(needle), "{name}: {}", err.message);
        }
    }

    #[test]
    fn tower_wrappers_encode_herdr_app_commands_and_decode_responses() {
        let ls_runner = ScriptedRunner::new(
            0,
            r#"{"spaces":[{"id":"sp1","folder":"/repo","machine":null,"tabs":[],"active":true}]}"#,
            "",
        );
        let spaces = list_spaces(&ls_runner, &[]).unwrap();
        assert_eq!(spaces.len(), 1);
        assert_eq!(spaces[0].id, "sp1");
        assert!(spaces[0].is_local_machine());
        assert_eq!(ls_runner.seen.lock().unwrap()[0].args, vec!["ls"]);

        let ns_runner = ScriptedRunner::new(0, r#"{"space":"sp2"}"#, "");
        assert_eq!(new_space(&ns_runner, &[], "/repo").unwrap(), "sp2");
        assert_eq!(
            ns_runner.seen.lock().unwrap()[0].args,
            vec!["do", "space.new", r#"{"folder":"/repo"}"#]
        );

        let tab_runner = ScriptedRunner::new(0, r#"{"tab":"tb1","terminal":"t9"}"#, "");
        let argv = vec!["omp".to_string()];
        let res = new_tab(&tab_runner, &[], "sp1", "tower", "/repo", &argv, false).unwrap();
        assert_eq!(
            res,
            NewTabResult {
                tab: "tb1".into(),
                terminal: "t9".into()
            }
        );

        let ok_runner = ScriptedRunner::new(0, "{}", "");
        move_tab(&ok_runner, &[], "tb1", 1).unwrap();
        split_pane(&ok_runner, &[], "p1", "down").unwrap();
        focus_pane(&ok_runner, &[], "p1").unwrap();
        let args: Vec<Vec<String>> = ok_runner
            .seen
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.args.clone())
            .collect();
        assert_eq!(
            args,
            vec![
                vec!["do", "tab.move", r#"{"id":"tb1","index":1}"#],
                vec!["do", "pane.split", r#"{"direction":"down","pane":"p1"}"#],
                vec!["do", "pane.focus", r#"{"pane":"p1"}"#],
            ]
        );
    }
}
