//! `airport ticket <n> --json [--space <id>]`, matching `pageJson` and `formatPage` in
//! `program/board/board.ts` byte-for-byte in server mode.

use crate::http::{
    BaseUrl, ClientError, HttpClient, SERVER_URL_ENV, SERVER_URL_FILE_ENV, ServerConfig,
    TOKEN_FILE_ENV, Transport, UreqTransport,
};
use crate::text::scrub;
use crate::ticket_format::{
    Badge, Chip, FlightListResponse, NOTE_BADGE, NoteItem, ServerTower, TitledFlight, ago,
    chips_of, clean, close_reason_str, closed_badge, holder_text, https_url, log_line,
    map_ticket_update, option_of, parse_ticket_id, pull_text, stamp, state_badge, who,
};
use crate::{AirportError, Clock, Env, SystemClock};
use airport_protocol::TicketView;
use serde::Serialize;
use std::fmt::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Fact {
    pub label: &'static str,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tone: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ticket: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl Fact {
    fn plain(label: &'static str, value: String) -> Self {
        Self {
            label,
            value,
            tone: None,
            ticket: None,
            url: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnderChild {
    pub id: i64,
    pub title: String,
    pub badge: Badge,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Entry {
    Comment {
        kind: &'static str,
        author: String,
        when: String,
        ago: String,
        style: &'static str,
        badge: Badge,
        body: String,
    },
    Event {
        kind: &'static str,
        author: String,
        when: String,
        ago: String,
        style: &'static str,
        tone: &'static str,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Page {
    pub id: i64,
    pub title: String,
    pub badge: Badge,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull: Option<String>,
    pub facts: Vec<Fact>,
    pub labels: Vec<Chip>,
    pub under: Vec<UnderChild>,
    pub body: String,
    pub timeline: Vec<Entry>,
}

pub fn format_page(
    view: &TicketView,
    children: &[TicketView],
    space: Option<&str>,
    now_ms: i64,
    flights: &[TitledFlight],
) -> Page {
    let mut notes = Vec::new();
    let mut logs = Vec::new();
    for u in &view.updates {
        let mapped = map_ticket_update(u, view.ticket.closed_as);
        if let Some(n) = mapped.note {
            notes.push(n);
        }
        if let Some(l) = mapped.log {
            logs.push(l);
        }
    }
    notes.sort_by_key(|n| n.at);

    let mut timeline = Vec::with_capacity(notes.len() + logs.len());
    let mut last_at = view.ticket.created_at;
    let mut next_note = 0;
    let push_note = |n: &NoteItem, out: &mut Vec<Entry>, last: &mut i64| {
        *last = n.at;
        out.push(Entry::Comment {
            kind: "note",
            author: scrub(who(&n.author, space)),
            when: stamp(n.at),
            ago: ago(n.at, now_ms),
            style: "comment",
            badge: NOTE_BADGE,
            body: clean(&n.body),
        });
    };
    for l in &logs {
        while next_note < notes.len() && notes[next_note].at <= l.at {
            push_note(&notes[next_note], &mut timeline, &mut last_at);
            next_note += 1;
        }
        last_at = l.at;
        timeline.push(Entry::Event {
            kind: l.kind.as_str(),
            author: scrub(who(&l.author, space)),
            when: stamp(l.at),
            ago: ago(l.at, now_ms),
            style: "event",
            tone: l.kind.tone(),
            text: scrub(&log_line(l.kind, &l.author, &l.text, space)),
        });
    }
    while next_note < notes.len() {
        push_note(&notes[next_note], &mut timeline, &mut last_at);
        next_note += 1;
    }

    let t = &view.ticket;
    let branch = t.branch.as_deref().map(scrub);
    let pull = https_url(t.pull.as_deref());
    let mut facts = Vec::new();
    if let Some(h) = &t.holder {
        facts.push(Fact::plain(
            "Held by",
            scrub(&holder_text(h, space, flights)),
        ));
    }
    if let Some(b) = &branch {
        facts.push(Fact::plain("Branch", b.clone()));
    }
    if let Some(raw) = &t.pull {
        facts.push(Fact {
            label: "Pull request",
            value: pull.as_deref().map(pull_text).unwrap_or_else(|| scrub(raw)),
            tone: None,
            ticket: None,
            url: pull.clone(),
        });
    }
    if let Some(above) = &view.parent_ref {
        facts.push(Fact {
            label: "Under",
            value: scrub(&format!("#{} {}", above.id, above.title)),
            tone: None,
            ticket: Some(above.id),
            url: None,
        });
    }
    for w in &view.waits_for {
        facts.push(Fact {
            label: "Waits for",
            value: scrub(&format!(
                "#{} {} ({})",
                w.id,
                w.title,
                state_badge(w.state, w.closed_as).text
            )),
            tone: None,
            ticket: Some(w.id),
            url: None,
        });
    }
    facts.push(Fact::plain("Filed by", scrub(who(&t.filed_by, space))));
    facts.push(Fact::plain("Filed", stamp(t.created_at)));
    facts.push(Fact::plain("Last entry", stamp(last_at)));
    if let Some(c) = t.closed_as {
        facts.push(Fact {
            label: "Closed as",
            value: close_reason_str(c).into(),
            tone: Some(closed_badge(c).tone),
            ticket: None,
            url: None,
        });
    }

    Page {
        id: t.id,
        title: scrub(&t.title),
        badge: state_badge(t.state, t.closed_as),
        repo: scrub(&t.place_label),
        branch,
        pull,
        facts,
        labels: chips_of(&view.labels),
        under: children
            .iter()
            .map(|c| UnderChild {
                id: c.ticket.id,
                title: scrub(&c.ticket.title),
                badge: state_badge(c.ticket.state, c.ticket.closed_as),
            })
            .collect(),
        body: clean(&t.body),
        timeline,
    }
}

fn encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn trimmed_env(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

// Temporary local caller-client helper until the shared client lands in `cli/src/http.rs`.
fn caller_http_client(
    env: &dyn Env,
    space: Option<&str>,
) -> Result<HttpClient<UreqTransport, SystemClock>, AirportError> {
    let config = ServerConfig::from_env(env).ok_or_else(|| {
        AirportError::new(format!(
            "{SERVER_URL_ENV} or {SERVER_URL_FILE_ENV} is required"
        ))
    })?;
    let admin = trimmed_env(env, "AIRPORT_ADMIN_TOKEN_FILE");
    let server_home = trimmed_env(env, "AIRPORT_SERVER_HOME");
    let in_flight = env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty());
    if config.url_file.is_none() && admin.is_none() && server_home.is_none() && !in_flight {
        return Err(AirportError::new(format!(
            "{SERVER_URL_ENV} requires {SERVER_URL_FILE_ENV} or AIRPORT_SERVER_HOME so the host token can be found"
        )));
    }
    let base_url = match config.url {
        Some(url) => BaseUrl::Static(url),
        None => BaseUrl::File(config.url_file.clone().expect("checked above")),
    };
    let host_token = admin
        .map(PathBuf::from)
        .or_else(|| {
            config
                .url_file
                .as_deref()
                .and_then(Path::parent)
                .map(|d| d.join("human-token"))
                .filter(|p| p.exists())
        })
        .or_else(|| {
            server_home
                .map(|h| Path::new(&h).join("human-token"))
                .filter(|p| p.exists())
        });
    let token_file = if in_flight {
        config.token_file.ok_or_else(|| {
            AirportError::new(format!(
                "{TOKEN_FILE_ENV} is required for flight commands in server mode"
            ))
        })?
    } else if let Some(tok) = &config.token_file
        && space.is_some()
        && env.get("AIRPORT_SPACE").as_deref() == space
    {
        tok.clone()
    } else if let Some(host) = host_token {
        host
    } else if let Some(tok) = config.token_file {
        tok
    } else {
        return Err(AirportError::new(format!(
            "{TOKEN_FILE_ENV} or AIRPORT_ADMIN_TOKEN_FILE is required in server mode"
        )));
    };
    Ok(HttpClient::new(base_url, Some(token_file)))
}

fn load_tower_flights<T: Transport, C: Clock>(
    http: &HttpClient<T, C>,
    space: &str,
) -> Vec<TitledFlight> {
    let enc = encode_segment(space);
    if http
        .request_json::<ServerTower>("GET", &format!("/api/v1/towers/{enc}"), true)
        .is_err()
    {
        return Vec::new();
    }
    http.request_json::<FlightListResponse>("GET", &format!("/api/v1/towers/{enc}/flights"), true)
        .map(|r| r.flights)
        .unwrap_or_default()
}

pub fn run_ticket_json_with<T: Transport, C: Clock>(
    http: &HttpClient<T, C>,
    id: i64,
    space: Option<&str>,
    now_ms: i64,
) -> Result<String, AirportError> {
    let map_err = |e: ClientError| AirportError::new(e.message);
    let view: TicketView = http
        .request_json("GET", &format!("/api/v1/tickets/{id}"), true)
        .map_err(map_err)?;
    let mut children = Vec::with_capacity(view.children.len());
    for kid in &view.children {
        let child: TicketView = http
            .request_json("GET", &format!("/api/v1/tickets/{}", kid.id), true)
            .map_err(map_err)?;
        children.push(child);
    }
    let flights = space
        .map(|sp| load_tower_flights(http, sp))
        .unwrap_or_default();
    let page = format_page(&view, &children, space, now_ms, &flights);
    serde_json::to_string(&page).map_err(|e| AirportError::new(e.to_string()))
}

pub fn run_ticket_json(args: &[String], env: &dyn Env) -> Result<Vec<String>, AirportError> {
    let id = parse_ticket_id(args.first().map(String::as_str))
        .ok_or_else(|| AirportError::new("ticket needs a ticket number"))?;
    let space = option_of(args, "--space", 1)?;
    let http = caller_http_client(env, space.as_deref())?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    run_ticket_json_with(&http, id, space.as_deref(), now_ms).map(|s| vec![s])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{RawResponse, RetryPolicy, TransportError};
    use crate::test_env::env_of;
    use std::cell::RefCell;
    use std::time::{Duration, Instant};

    type Handler = Box<dyn Fn(&str) -> Result<RawResponse, TransportError>>;
    struct FakeClock(RefCell<Instant>);
    impl Clock for FakeClock {
        fn now(&self) -> Instant {
            *self.0.borrow()
        }
        fn sleep(&self, d: Duration) {
            *self.0.borrow_mut() += d;
        }
    }
    struct StubTransport(Handler);
    impl Transport for StubTransport {
        fn send(
            &self,
            _m: &str,
            url: &str,
            _b: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            (self.0)(url)
        }
    }

    fn http_with(
        f: impl Fn(&str) -> Result<RawResponse, TransportError> + 'static,
    ) -> HttpClient<StubTransport, FakeClock> {
        HttpClient::with_parts(
            StubTransport(Box::new(f)),
            FakeClock(RefCell::new(Instant::now())),
            BaseUrl::Static("http://127.0.0.1:1".into()),
            None,
            RetryPolicy {
                window: Duration::from_millis(100),
                initial_delay: Duration::from_millis(50),
                max_delay: Duration::from_millis(50),
            },
        )
    }

    #[test]
    fn format_page_merges_timeline_notes_before_same_timestamp_logs_and_sorts_notes() {
        let view: TicketView = serde_json::from_str(
            r#"{"ticket":{"id":1,"place_key":"/p","place_label":"alpha","title":"T","body":"B","state":"done","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":"javascript:alert(1)","closed_as":null,"parent":null,"created_at":100,"updated_at":300},"updates":[{"id":1,"ticket_id":1,"state":"new","kind":"filed","author":"controller:sp1","text":"","branch":null,"pull":null,"closed_as":null,"at":100},{"id":2,"ticket_id":1,"state":"done","kind":"note","author":"sp1/a@t1","text":"later note","branch":null,"pull":null,"closed_as":null,"at":350},{"id":3,"ticket_id":1,"state":"done","kind":"done","author":"sp1/a@t1","text":"done report","branch":null,"pull":null,"closed_as":null,"at":300}],"children":[],"parent_ref":null,"waits_for":[],"labels":[]}"#,
        )
        .unwrap();
        let page = format_page(&view, &[], Some("sp1"), 400, &[]);
        assert_eq!(page.pull, None);
        assert!(page.facts.iter().any(|f| f.label == "Pull request"
            && f.value == "javascript:alert(1)"
            && f.url.is_none()));
        let kinds: Vec<&str> = page
            .timeline
            .iter()
            .map(|e| match e {
                Entry::Comment { body, .. } => body.as_str(),
                Entry::Event { kind, .. } => kind,
            })
            .collect();
        // Done report note at 300 appears BEFORE the `done` log event at 300; trailing note at 350 comes last.
        assert_eq!(kinds, vec!["filed", "done report", "done", "later note"]);
    }

    #[test]
    fn run_ticket_json_surfaces_404_and_transport_faults_and_ignores_tower_lookup_errors() {
        let missing = http_with(|_| {
            Ok(RawResponse {
                status: 404,
                reason: "Not Found".into(),
                body: r#"{"error":"not_found","message":"no ticket #999"}"#.into(),
            })
        });
        assert_eq!(
            run_ticket_json_with(&missing, 999, None, 0)
                .unwrap_err()
                .message,
            "no ticket #999"
        );

        let fatal = http_with(|_| {
            Err(TransportError::Fatal(ClientError::new(
                0,
                "network_error",
                "connection reset",
            )))
        });
        assert_eq!(
            run_ticket_json_with(&fatal, 1, None, 0)
                .unwrap_err()
                .message,
            "connection reset"
        );

        let tower_down = http_with(|url| {
            if url.contains("/api/v1/tickets/1") {
                Ok(RawResponse {
                    status: 200,
                    reason: "OK".into(),
                    body: r#"{"ticket":{"id":1,"place_key":"/p","place_label":"alpha","title":"T","body":"B","state":"new","rank":null,"filed_by":"controller:sp1","holder":null,"assigned_to":null,"claimed_at":null,"branch":null,"pull":null,"closed_as":null,"parent":null,"created_at":100,"updated_at":100},"updates":[{"id":1,"ticket_id":1,"state":"new","kind":"filed","author":"controller:sp1","text":"","branch":null,"pull":null,"closed_as":null,"at":100}],"children":[],"parent_ref":null,"waits_for":[],"labels":[]}"#.into(),
                })
            } else {
                Err(TransportError::Fatal(ClientError::new(
                    0,
                    "network_error",
                    "tower down",
                )))
            }
        });
        let json = run_ticket_json_with(&tower_down, 1, Some("sp1"), 200).unwrap();
        let val: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(val["id"], 1);

        let no_env = run_ticket_json(&["1".into(), "--json".into()], &env_of(&[]));
        assert_eq!(
            no_env.unwrap_err().message,
            "AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE is required"
        );
    }
}
