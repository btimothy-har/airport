use crate::cli::{CliIo, CliOutput, run_cli_with_io};
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, ServerConfig, TOKEN_FILE_ENV,
};
use crate::launch::{mint_flight_token, revoke_flight_token};
use crate::new_flight::{NewFlightInput, create};
use crate::test_support::{FakeClock, RecordingHttp, init_git_repo, run_git_isolated};
use crate::{board, ops, scratchpad, ticket_views};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::text::encode_segment;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const CTRL: Option<&str> = Some("Bearer ctrl-secret");
const PILOT: Option<&str> = Some("Bearer pilot-secret");
const HUMAN: Option<&str> = Some("Bearer human-secret");
const F0: &str = r#"{"flights":[]}"#;
const T0: &str = r#"{"tickets":[]}"#;
const S0: &str = r#"{"sessions":[]}"#;
const TW0: &str = r#"{"towers":[]}"#;
const PN: &str = r#"{"matched":null,"place":null}"#;
const P0: &str = r#"{"places":[]}"#;
const OPEN: &str = "state=new&state=ready&state=claimed&state=blocked&state=done";
const DELIV: &str = r#"{"delivery":{"id":1,"tower_id":"sp1","terminal_key":"t-1","kind":"direct","sender":"controller","nonce":"0123456789ab","payload":"hi","state":"delivered","ack_mode":"idle_started","expect_report":false,"created_at":1,"expires_at":5001},"outcome":"idle_started"}"#;
static SEQ: AtomicU64 = AtomicU64::new(1);

fn auth_for(mode: &str) -> Option<&'static str> {
    match mode {
        "ctrl" => CTRL,
        "pilot" | "bypass" => PILOT,
        "plain" => HUMAN,
        _ => panic!("unknown mode {mode}"),
    }
}

fn resps(items: &[&str]) -> Vec<(u16, String)> {
    items
        .iter()
        .map(|&s| {
            if let Some(body) = s.strip_prefix("201:") {
                (201, body.into())
            } else if let Some(body) = s.strip_prefix("403:") {
                (403, body.into())
            } else if s.is_empty() {
                (204, String::new())
            } else {
                (200, s.into())
            }
        })
        .collect()
}

fn sess(key: &str, term: &str, wt: Option<&Path>, omp: &str) -> String {
    let w = serde_json::to_string(&wt.map(|p| p.display().to_string())).unwrap();
    format!(
        r#"{{"sessions":[{{"key":"{key}","terminal":"{term}","worktree":{w},"omp_session_id":"{omp}"}}]}}"#
    )
}

fn plan(held: bool) -> String {
    const HOLD: &str =
        r#"{"reason":"failed","step":"build","text":"failed","value":null,"since":1}"#;
    let (st, h) = if held {
        ("held", HOLD)
    } else {
        ("active", "null")
    };
    format!(
        r#"{{"id":1,"omp_session_id":"omp-1","state":"{st}","base":"main","filed":1,"closed":null,"ended":null,"hold":{h},"holds":1,"objectives":["ship"],"tickets":[99999],"steps":[],"log":[]}}"#
    )
}

fn assert_reqs(rec: RecordingHttp, spec: &str, default_auth: Option<&str>) {
    let got: Vec<_> = rec
        .finish_with_auth()
        .into_iter()
        .map(|r| (r.method, r.path, r.auth))
        .collect();
    let want: Vec<_> = spec
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|e| {
            let mut it = e.split_whitespace();
            let (m, p) = (it.next().unwrap().into(), it.next().unwrap().into());
            let a = match it.next() {
                None => default_auth.map(str::to_string),
                Some("NONE") => None,
                Some("HUMAN") => HUMAN.map(str::to_string),
                Some(x) => panic!("unknown auth tag {x}"),
            };
            (m, p, a)
        })
        .collect();
    assert_eq!(got, want);
}

struct Runner(String, bool, String);

impl CommandRunner for Runner {
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        if prog == "git" {
            return run_git_isolated(args, opts);
        }
        let s = match (prog, args) {
            ("hc", ["get", _, "--json"]) if self.1 => {
                r#"{"state":"live","status":"idle","labels":{"herdr.space":"sp1","herdr.tab":"tab-1"}}"#
            }
            ("hc", ["get", _, "--json"]) => {
                r#"{"state":"live","status":"idle","labels":{"herdr.space":"sp1"}}"#
            }
            ("hc", ["ls", "--all", "--json"]) => &self.0,
            ("hc", ["run", ..]) => r#"{"address":"t-new"}"#,
            ("hc", ["wait", ..]) => r#"{"reason":"status"}"#,
            ("hc", ["kill" | "rm", ..]) | ("herdr-app", ["do", "terminal.park", _]) => "{}",
            ("herdr-app", ["ls"]) => &self.2,
            other => panic!("unexpected command {other:?}"),
        };
        CommandOutput {
            code: 0,
            stdout: s.into(),
            stderr: String::new(),
        }
    }
}

struct Fx(PathBuf, Runner);

impl Fx {
    fn new(tag: &str, terms: &str, tab: bool) -> Self {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = format!("airport-caller-tok-{tag}-{}-{n}", std::process::id());
        let base = std::env::temp_dir().join(dir);
        let _ = fs::remove_dir_all(&base);
        let dirs = "repo ahome/spaces/sp1 uhome install/prompts/templates install/omp-session xdg/airport srv-home";
        for d in dirs.split(' ') {
            fs::create_dir_all(base.join(d)).unwrap();
        }
        let base = fs::canonicalize(&base).unwrap();
        init_git_repo(&base.join("repo"), true);
        let tmpl = "install/prompts/templates/FLIGHT_TEMPLATE.md";
        let ctrl_tmpl = "install/prompts/templates/CONTROLLER_TEMPLATE.md";
        for (rel, body) in [
            (tmpl, "flight {{flight}} {{tower}} {{where}}\n"),
            (ctrl_tmpl, "controller {{tower}}\n"),
            ("install/omp-session/controller.ts", "// controller\n"),
            ("ctrl.token", "ctrl-secret\n"),
            ("pilot.token", "pilot-secret\n"),
            ("admin.token", "human-secret\n"),
            ("minted.token", "minted-secret\n"),
            ("xdg/airport/human-token", "human-secret\n"),
            ("srv-home/human-token", "decoy-server-secret\n"),
        ] {
            fs::write(base.join(rel), body).unwrap();
        }
        let ls_json = format!(
            r#"{{"spaces":[{{"id":"sp1","folder":{:?},"machine":null,"active":true,"tabs":[]}}]}}"#,
            base.join("repo").display().to_string()
        );
        Self(
            base,
            Runner(format!(r#"{{"terminals":[{terms}]}}"#), tab, ls_json),
        )
    }

    fn p(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
    fn s(&self, rel: &str) -> String {
        self.p(rel).display().to_string()
    }
    fn key(&self) -> String {
        format!("{}/.git", self.s("repo"))
    }
    fn enc(&self) -> String {
        encode_segment(&self.key())
    }
    fn open_q(&self) -> String {
        format!("/api/v1/tickets?place={}&{OPEN}", self.enc())
    }

    fn mint(&self, id: &str, term: &str) -> String {
        format!(
            r#"201:{{"token_id":"{id}","token_file":{:?},"role":"pilot","terminal_key":"{term}"}}"#,
            self.s("minted.token")
        )
    }

    fn tower(&self) -> String {
        let (r, k) = (format!("{:?}", self.s("repo")), format!("{:?}", self.key()));
        format!(
            r#"{{"id":"sp1","place_key":{k},"place_path":{r},"repo_label":"repo","controller_terminal_key":"t-ctrl","workspace_id":"sp1","ended_at":null,"reports_enabled":false,"created_at":1,"label":"repo","folder":{r},"space_folder":{r},"repo":{{"key":{k},"label":"repo","main":{r}}},"controller":null}}"#
        )
    }

    fn flight(&self, id: &str, term: &str, wt: &Path) -> String {
        let (r, k) = (format!("{:?}", self.s("repo")), format!("{:?}", self.key()));
        let w = format!("{:?}", wt.display().to_string());
        format!(
            r#"{{"id":"{id}","title":"task","charter":"charter","repo":{{"key":{k},"label":"repo","main":{r}}},"effort":null,"terminal":"{term}","launched":1000,"copy":{{"kind":"full","path":{w},"branch":"wt/{id}","base":"main","subfolder":null,"custom":null}}}}"#
        )
    }

    fn flights(&self, items: &[(&str, &str, &Path)]) -> String {
        let inner: Vec<_> = items
            .iter()
            .map(|&(i, t, w)| self.flight(i, t, w))
            .collect();
        format!(r#"{{"flights":[{}]}}"#, inner.join(","))
    }

    fn ticket(&self) -> String {
        format!(
            r#"{{"id":99999,"place_key":{:?},"place_label":"repo","title":"task","body":"body","state":"ready","rank":1,"filed_by":"controller","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":null,"closed_as":null,"parent":null,"created_at":1,"updated_at":1}}"#,
            self.key()
        )
    }

    fn env(&self, url: &str, mode: &str) -> HashMap<String, String> {
        let (xdg, ah, adm) = (self.s("xdg"), self.s("ahome"), self.s("admin.token"));
        let mut m = env_of(&[("XDG_CONFIG_HOME", &xdg), ("AIRPORT_HOME", &ah)]);
        if mode == "plain" {
            let uf = self.s("srv-home/server.url");
            fs::write(&uf, format!("{url}\n")).unwrap();
            m.insert(SERVER_URL_FILE_ENV.into(), uf);
            return m;
        }
        let idx = usize::from(mode == "ctrl");
        m.insert(SERVER_URL_ENV.into(), url.into());
        m.insert(
            TOKEN_FILE_ENV.into(),
            self.s(["pilot.token", "ctrl.token"][idx]),
        );
        m.insert(ADMIN_TOKEN_FILE_ENV.into(), adm);
        if mode != "bypass" {
            let (role, term) = [("flight", "t-pilot"), ("controller", "t-ctrl")][idx];
            m.insert("AIRPORT_ROLE".into(), role.into());
            m.insert("AIRPORT_SPACE".into(), "sp1".into());
            m.insert("HC_TERMINAL_ID".into(), term.into());
            if mode == "pilot" {
                m.insert("AIRPORT_FLIGHT".into(), "owl-1".into());
            }
        }
        m
    }

    fn cli(&self, mode: &str, cmd: &str, items: &[&str], spec: &str) -> CliOutput {
        let rec = RecordingHttp::with_responses(resps(items));
        let (env, inst) = (self.env(&rec.url, mode), self.p("install"));
        let repo = self.p("repo");
        let mut args = vec!["airport".to_string()];
        args.extend(cmd.split_whitespace().map(str::to_string));
        let io = CliIo {
            cwd: Some(&repo),
            user_home: Some(&self.0),
            columns: None,
        };
        let clk = FakeClock::new(10_000);
        let res = run_cli_with_io(&args, &env, Some(&inst), &self.1, &clk, io);
        assert_reqs(rec, spec, auth_for(mode));
        res
    }

    fn ok(&self, mode: &str, cmd: &str, items: &[&str], spec: &str) {
        let res = self.cli(mode, cmd, items, spec);
        assert_eq!(res.code, 0, "{cmd} failed: {:?}", res.stderr);
    }

    fn call<T, F>(&self, mode: &str, items: &[&str], spec: &str, cb: F)
    where
        F: FnOnce(&HashMap<String, String>) -> Result<T, crate::AirportError>,
    {
        let rec = RecordingHttp::with_responses(resps(items));
        cb(&self.env(&rec.url, mode)).unwrap();
        assert_reqs(rec, spec, auth_for(mode));
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn controller_lifecycle_commands_carry_controller_token() {
    let f = Fx::new("ctrl-life", "", false);
    let (tj, repo) = (f.tower(), f.p("repo"));
    let res_q = format!("/api/v1/places/resolve?folder={}", f.enc());

    // new (auto callsign)
    let (m1, fn1) = (f.mint("tok-1", "t-new"), f.flight("auto-1", "t-new", &repo));
    let rec = RecordingHttp::with_responses(resps(&[&tj, F0, T0, TW0, PN, "{}", &m1, &fn1]));
    let (env, inst, uhome) = (f.env(&rec.url, "ctrl"), f.p("install"), f.p("uhome"));
    let input = NewFlightInput {
        id: None,
        title: "T".into(),
        charter: "C".into(),
        repo: None,
        effort: None,
    };
    let clk = FakeClock::new(10_000);
    let out = ops::run_flight_op(&f.1, &env, |cfg, ctx| {
        create(cfg, ctx, input, &env, &f.1, &clk, Some(&inst), Some(&uhome))
    })
    .unwrap();
    let id = out.split_whitespace().nth(1).unwrap();
    let s_new = format!(
        "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/tickets?{OPEN}; GET /api/v1/towers; GET {res_q}; DELETE /api/v1/towers/sp1/sessions?prefix=sp1%2F{id}%40; POST /api/v1/tokens; PUT /api/v1/towers/sp1/flights/{id}?expected_terminal=none"
    );
    assert_reqs(rec, &s_new, CTRL);

    // start (revokes old token and mints new token)
    let wt = f.p("wt-start");
    fs::create_dir_all(&wt).unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git\n").unwrap();
    fs::write(f.p("ahome/spaces/sp1/flight-owl-1.token-id"), "tok-old\n").unwrap();
    let f_old = f.flights(&[("owl-1", "t-old", &wt)]);
    let s_old = sess("sp1/owl-1@t-old", "t-old", Some(&wt), "omp-old");
    let (m2, f_re) = (f.mint("tok-2", "t-new"), f.flight("owl-1", "t-new", &wt));
    let r_st = [&tj, &f_old, &s_old, TW0, T0, T0, "", &m2, S0, &f_re];
    let s_st = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-old; GET /api/v1/towers; POST /api/v1/tickets/release-all; GET /api/v1/tickets?assigned_to=t-old&open=true; DELETE /api/v1/tokens/tok-old; POST /api/v1/tokens; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-new; PUT /api/v1/towers/sp1/flights/owl-1?expected_terminal=t-old";
    f.ok("ctrl", "start owl-1", &r_st, s_st);

    // close
    fs::write(f.p("ahome/spaces/sp1/flight-owl-1.token-id"), "tok-2\n").unwrap();
    let f1 = f.flights(&[("owl-1", "t-1", &repo)]);
    let r_cl = [&tj, &f1, "", S0, S0, T0, "", T0];
    let s_cl = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; DELETE /api/v1/tokens/tok-2; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40; POST /api/v1/tickets/release-all; DELETE /api/v1/towers/sp1/flights/owl-1?expected_terminal=t-1; GET /api/v1/tickets?assigned_to=t-1&open=true";
    f.ok("ctrl", "close owl-1", &r_cl, s_cl);
}

#[test]
fn controller_ops_and_views_carry_controller_token_and_park_refuses() {
    let f = Fx::new(
        "ctrl-ops",
        r#"{"address":"t-1","state":"live","status":"idle"}"#,
        false,
    );
    let (tj, repo, enc, oq) = (f.tower(), f.p("repo"), f.enc(), f.open_q());
    let f1 = f.flights(&[("owl-1", "t-1", &repo)]);
    let s1 = sess("sp1/owl-1@t-1", "t-1", None, "omp-1");
    let sw = sess("sp1/owl-1@t-1", "t-1", Some(&f.p("wt-1")), "omp-1");
    let t = f.ticket();
    let tv = format!(
        r#"{{"ticket":{t},"updates":[],"labels":[],"waits_for":[],"waited_on_by":[],"sessions":[],"children":[]}}"#
    );
    let aj = format!(
        r#"{{"recorded":true,"sent_back":false,"ticket":{t},"delivery_id":1,"delivery_outcome":"idle_started"}}"#
    );
    let (pa, ph, tw1) = (plan(false), plan(true), format!(r#"{{"towers":[{tj}]}}"#));
    let rq = format!("/api/v1/places/resolve?folder={enc}");
    let st_json = format!(
        r#"{{"tower_id":"sp1","label":"alpha","place_key":"{pk}","place_path":"{repo}","server_commit":"abc1234","controller_presence":"live","flights":[],"queue":{{"ready":[],"fresh":[],"done":[]}}}}"#,
        pk = f.s("place_key"),
        repo = f.s("repo"),
    );

    let r_as = [&tj, &f1, &sw, TW0, &sw, &tv, &aj];
    let r_sn = [&tj, &f1, &s1, DELIV];
    let r_st = [st_json.as_str()];
    let r_ss = [&tj, F0, &tw1, F0, S0];
    let r_fs = [tj.as_str(), &f1, &s1, &pa];
    let r_fc = [tj.as_str(), &f1, &s1, &ph, &ph, &pa, DELIV];
    let s_as = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; GET /api/v1/towers; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; GET /api/v1/tickets/99999; PUT /api/v1/tickets/99999/assignment?wait=true";
    let s_sn = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; POST /api/v1/deliveries?wait=true";
    let s_st = "GET /api/v1/towers/sp1/status";
    let s_ss = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2F";
    let s_fs = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; GET /api/v1/plans/by-session/omp-1";
    let s_fc = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t-1; GET /api/v1/plans/by-session/omp-1; GET /api/v1/plans/by-session/omp-1; POST /api/v1/plans/1/act; POST /api/v1/deliveries?wait=true";
    let s_ps = format!("GET /api/v1/towers/sp1; GET {rq}");
    f.ok("ctrl", "assign owl-1 99999", &r_as, s_as);
    f.ok("ctrl", "send owl-1 hello", &r_sn, s_sn);
    f.ok("ctrl", "status", &r_st, s_st);
    f.ok("ctrl", "sessions", &r_ss, s_ss);
    f.ok("ctrl", "flightplan show owl-1", &r_fs, s_fs);
    f.ok("ctrl", "flightplan continue owl-1 1 go", &r_fc, s_fc);
    f.ok("ctrl", "place show", &[&tj, PN], &s_ps);

    // board, tickets, ticket, scratchpad
    let s_b = format!(
        "GET /api/v1/towers?workspace_id=sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/tickets/places; GET /api/v1/tickets?place={enc}"
    );
    let s_ts = format!("GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET {oq}");
    let s_t = "GET /api/v1/towers/sp1/flights; GET /api/v1/tickets/99999";
    let s_p = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/scratchpad?all=true";
    f.call("ctrl", &[&tw1, F0, P0, T0], &s_b, |e| {
        board::run_board(&["sp1".into()], e)
    });
    f.call("ctrl", &[&tj, F0, T0], &s_ts, |e| {
        ticket_views::run_tickets(&[], e, &f.1, None)
    });
    f.call("ctrl", &[F0, &tv], s_t, |e| {
        ticket_views::run_ticket(&["99999".into()], e, &f.1, None)
    });
    f.call("ctrl", &[&tj, r#"{"entries":[],"more":0}"#], s_p, |e| {
        scratchpad::run_scratchpad(&[], e, &f.1, None)
    });

    // park in controller session: refused with 0 HTTP requests
    let res = f.cli("ctrl", "park", &[], "");
    assert_eq!(res.code, 1);
    let msg = "park is a flight's command: a tower's terminal is a tab";
    assert_eq!(res.stderr, vec![msg]);
}

#[test]
fn pilot_session_bypass_and_plain_terminal_carry_expected_tokens() {
    let terms = r#"{"address":"t-pilot","state":"live","status":"idle"},{"address":"t-2","state":"live","status":"idle"}"#;
    let f = Fx::new("pilot-plain", terms, true);
    let (tj, repo, ah) = (f.tower(), f.p("repo"), f.p("ahome"));
    let f2 = f.flights(&[("owl-1", "t-pilot", &repo), ("owl-2", "t-2", &repo)]);
    let s2 = sess("sp1/owl-2@t-2", "t-2", None, "omp-2");
    let (pa, ph) = (plan(false), plan(true));
    let st_json = format!(
        r#"{{"tower_id":"sp1","label":"alpha","place_key":"{pk}","place_path":"{repo}","server_commit":"abc1234","controller_presence":"live","flights":[],"queue":{{"ready":[],"fresh":[],"done":[]}}}}"#,
        pk = f.s("place_key"),
        repo = f.s("repo"),
    );

    let r_sc = [&tj, &f2, r#"201:{"id":1}"#];
    let r_so = [&tj, &f2, &s2, DELIV];
    let r_st = [st_json.as_str()];
    let r_rs = [ph.as_str(), &ph, &pa];
    let r_sp = [ph.as_str(), &pa];
    let s_sc = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; POST /api/v1/towers/sp1/message-board/topics";
    let s_so = "GET /api/v1/towers/sp1; GET /api/v1/towers/sp1/flights; GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-2%40t-2; POST /api/v1/deliveries?wait=true";
    let s_st = "GET /api/v1/towers/sp1/status";
    let s_rs = "GET /api/v1/plans/by-session/omp-1; GET /api/v1/plans/by-session/omp-1; POST /api/v1/plans/1/act HUMAN";
    let s_sp = "GET /api/v1/plans/by-session/omp-1; POST /api/v1/plans/1/act HUMAN";
    f.ok("pilot", "send controller hi", &r_sc, s_sc);
    f.ok("pilot", "send owl-2 hi", &r_so, s_so);
    f.ok("pilot", "status", &r_st, s_st);
    f.ok("pilot", "park", &[], "");
    f.ok("pilot", "flightplan resume omp-1 1 go", &r_rs, s_rs);
    f.ok("pilot", "flightplan stop omp-1 done", &r_sp, s_sp);

    // pilot bypassing env guards: mint (403), revoke, place list, tower release, open tower
    let c0 = r#"{"claims":[]}"#;
    let mint_403 = r#"403:{"error":"forbidden","message":"pilots cannot mint tokens"}"#;
    let enc_repo = encode_segment(&f.s("repo"));
    let s_rel =
        format!("GET /api/v1/folder-claims?place_key={enc_repo}; GET /api/v1/folder-claims");
    let rec = RecordingHttp::with_responses(resps(&[mint_403]));
    let env_b = f.env(&rec.url, "bypass");
    let cfg_b = ServerConfig::require_from_env(&env_b).unwrap();
    let mint_err = mint_flight_token(&cfg_b, &env_b, &ah, "sp1", "owl-9", "t-9").unwrap_err();
    assert_eq!(mint_err.message, "pilots cannot mint tokens");
    assert_reqs(rec, "POST /api/v1/tokens", auth_for("bypass"));

    let id_file = ah.join("spaces/sp1/flight-owl-9.token-id");
    fs::create_dir_all(id_file.parent().unwrap()).unwrap();
    fs::write(&id_file, "tok-x\n").unwrap();
    f.call("bypass", &[""], "DELETE /api/v1/tokens/tok-x", |e| {
        let cfg = ServerConfig::require_from_env(e)?;
        revoke_flight_token(&cfg, e, &ah, "sp1", "owl-9")
    });
    f.ok("bypass", "place list", &[P0], "GET /api/v1/places");
    f.ok("bypass", "tower release", &[c0, c0], &s_rel);
    let hl_v = format!(
        r#"{{"status":"ok","api_version":{}}}"#,
        airport_protocol::API_VERSION
    );
    let towers_403 = r#"403:{"error":"forbidden","message":"only human tokens can list towers"}"#;
    let s_open_bypass = format!("GET /api/v1/health NONE; GET /api/v1/towers?place_key={enc_repo}");
    let open_bypass = f.cli("bypass", "open tower", &[&hl_v, towers_403], &s_open_bypass);
    assert_eq!(open_bypass.code, 1);
    assert!(
        open_bypass
            .stderr
            .iter()
            .any(|l| l.contains("only human tokens can list towers"))
    );

    // plain terminal: place list and open tower read XDG_CONFIG_HOME/airport/human-token (ignoring decoy server-home/human-token)
    f.ok("plain", "place list", &[P0], "GET /api/v1/places");
    let open_plain = f.cli("plain", "open tower", &[&hl_v, towers_403], &s_open_bypass);
    assert_eq!(open_plain.code, 1);
}

#[test]
fn controller_session_without_token_file_fails_closed_with_zero_requests() {
    let f = Fx::new("ctrl-no-tok", "", false);
    fs::write(f.p("ahome/spaces/sp1/controller.token"), "ctrl-secret\n").unwrap();
    let expected = "AIRPORT_TOKEN_FILE is required inside an airport session";
    let (repo, inst, clk) = (f.p("repo"), f.p("install"), FakeClock::new(10_000));

    for tok_val in [None, Some(""), Some("   ")] {
        let make_env = |url: &str| {
            let mut env = f.env(url, "ctrl");
            match tok_val {
                None => {
                    env.remove(TOKEN_FILE_ENV);
                }
                Some(v) => {
                    env.insert(TOKEN_FILE_ENV.into(), v.into());
                }
            }
            env
        };

        for cmd in ["place show", "status"] {
            let rec = RecordingHttp::with_responses(Vec::new());
            let env = make_env(&rec.url);
            let mut args = vec!["airport".to_string()];
            args.extend(cmd.split_whitespace().map(str::to_string));
            let io = CliIo {
                cwd: Some(&repo),
                user_home: Some(&f.0),
                columns: None,
            };
            let res = run_cli_with_io(&args, &env, Some(&inst), &f.1, &clk, io);
            assert_eq!(res.code, 1, "{cmd} ({tok_val:?}) should fail");
            assert!(
                res.stderr.iter().any(|l| l.contains(expected)),
                "{cmd} ({tok_val:?}) stderr: {:?}",
                res.stderr
            );
            assert_reqs(rec, "", None);
        }

        let rec = RecordingHttp::with_responses(Vec::new());
        let env = make_env(&rec.url);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        for res in [
            cfg.caller_client(&env, "sp1"),
            cfg.admin_client(&env),
            cfg.controller_client(&env, "sp1"),
        ] {
            assert_eq!(res.err().unwrap().message, expected);
        }
        assert_reqs(rec, "", None);
    }
}
