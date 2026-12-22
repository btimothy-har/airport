use std::collections::BTreeMap;

use super::types::{StreamEvent, Terminal, TerminalState};

/// Herdr terminal label key carrying the tower id that owns the terminal.
pub const TOWER_LABEL_KEY: &str = "airport.tower";

/// In-memory view of the terminals reported by Herdr core's live feed.
///
/// Replaced whole on `Connected`, `Reconnected`, and `Missed`, and cleared on `Disconnected` so
/// callers never act on stale terminal status while Herdr core is unreachable.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalTable {
    connected: bool,
    terminals: BTreeMap<String, Terminal>,
}

impl TerminalTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn len(&self) -> usize {
        self.terminals.len()
    }

    pub fn is_empty(&self) -> bool {
        self.terminals.is_empty()
    }
    /// Applies one feed event: snapshots replace the table and mark it connected; `Disconnected`
    /// clears it; started/restarted terminals insert only while connected; ended/lost mark
    /// `Finished` with `end`; removed ones leave it, so their labels match no later terminal;
    /// deltas for unknown addresses are ignored.
    pub fn apply(&mut self, event: StreamEvent) {
        match event {
            StreamEvent::Connected(snap)
            | StreamEvent::Reconnected(snap)
            | StreamEvent::Missed(snap) => {
                self.connected = true;
                self.terminals = snap
                    .terminals
                    .into_iter()
                    .map(|t| (t.address.clone(), t))
                    .collect();
            }
            StreamEvent::Disconnected => {
                self.connected = false;
                self.terminals.clear();
            }
            StreamEvent::TerminalStarted(term) | StreamEvent::TerminalRestarted(term) => {
                if self.connected {
                    self.terminals.insert(term.address.clone(), term);
                }
            }
            StreamEvent::TerminalEnded { terminal, end }
            | StreamEvent::TerminalLost { terminal, end } => {
                if let Some(entry) = self.terminals.get_mut(&terminal) {
                    entry.state = TerminalState::Finished;
                    entry.end = Some(end);
                }
            }
            StreamEvent::TerminalRemoved { terminal } => {
                self.terminals.remove(&terminal);
            }
            StreamEvent::ForegroundChanged {
                terminal,
                foreground,
            } => {
                if let Some(entry) = self.terminals.get_mut(&terminal) {
                    entry.foreground = Some(foreground);
                }
            }
            StreamEvent::StatusChanged {
                terminal,
                status,
                status_ms,
            } => {
                if let Some(entry) = self.terminals.get_mut(&terminal) {
                    entry.status = status;
                    entry.status_present = true;
                    entry.status_ms = status_ms;
                }
            }
            StreamEvent::LabelsChanged { terminal, labels } => {
                if let Some(entry) = self.terminals.get_mut(&terminal) {
                    entry.labels = labels;
                }
            }
        }
    }

    pub fn get(&self, address: &str) -> Option<&Terminal> {
        self.terminals.get(address)
    }

    pub fn terminals(&self) -> impl Iterator<Item = &Terminal> {
        self.terminals.values()
    }

    /// Terminals whose `airport.tower` label equals `tower_id`, in ascending address order.
    pub fn by_tower<'a>(&'a self, tower_id: &'a str) -> impl Iterator<Item = &'a Terminal> {
        self.terminals
            .values()
            .filter(move |t| t.labels.get(TOWER_LABEL_KEY).map(String::as_str) == Some(tower_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::herdr::types::{
        CoreInfo, FinishReason, Foreground, Snapshot, StatusState, TerminalEnd, TerminalStatus,
    };

    fn term(address: &str, labels: &[(&str, &str)]) -> Terminal {
        Terminal {
            address: address.into(),
            name: None,
            state: TerminalState::Live,
            labels: labels
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect(),
            parent: None,
            foreground: None,
            status: None,
            status_present: true,
            status_ms: None,
            pid: Some(100),
            argv: vec![],
            cwd: "/w".into(),
            keep: false,
            end: None,
        }
    }

    fn snap(terminals: Vec<Terminal>) -> Snapshot {
        Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "host".into(),
            },
            seq: 0,
            terminals,
        }
    }

    fn end(reason: FinishReason, exit_code: Option<i32>, ms: u64) -> TerminalEnd {
        TerminalEnd {
            reason: Some(reason),
            exit_code,
            signal: None,
            finished_ms: Some(ms),
        }
    }

    #[test]
    fn starts_disconnected_and_empty() {
        let table = TerminalTable::new();
        assert!(!table.is_connected() && table.is_empty());
        assert_eq!(table.len(), 0);
        assert_eq!(table.get("t1"), None);
        assert_eq!(table.terminals().count(), 0);
        assert_eq!(table.by_tower("tw_1").count(), 0);
    }

    #[test]
    fn snapshots_replace_table_whole_and_disconnected_clears_it() {
        let mut table = TerminalTable::new();
        let t1 = term("t1", &[("airport.tower", "tw_a")]);
        table.apply(StreamEvent::Connected(snap(vec![
            t1.clone(),
            term("t2", &[("airport.tower", "tw_a")]),
        ])));
        assert!(table.is_connected() && table.len() == 2 && table.get("t1") == Some(&t1));

        let mut t2_new = term("t2", &[("airport.tower", "tw_b")]);
        t2_new.status = Some(TerminalStatus {
            app: Some("omp".into()),
            state: StatusState::Working,
        });
        let t3 = term("t3", &[]);
        table.apply(StreamEvent::Reconnected(snap(vec![
            t2_new.clone(),
            t3.clone(),
        ])));
        assert!(table.is_connected() && table.len() == 2);
        assert_eq!(
            (table.get("t1"), table.get("t2"), table.get("t3")),
            (None, Some(&t2_new), Some(&t3))
        );

        table.apply(StreamEvent::Connected(snap(vec![])));
        assert!(table.is_connected() && table.is_empty());
        assert_eq!(table.len(), 0);

        table.apply(StreamEvent::Missed(snap(vec![t1.clone()])));
        assert!(table.is_connected() && table.get("t1") == Some(&t1));

        table.apply(StreamEvent::Disconnected);
        assert!(!table.is_connected() && table.is_empty() && table.get("t1").is_none());
        assert_eq!(table.by_tower("tw_a").count(), 0);

        table.apply(StreamEvent::Reconnected(snap(vec![t3.clone()])));
        assert!(table.is_connected() && table.get("t3") == Some(&t3) && table.get("t1").is_none());
        let t4 = term("t4", &[]);
        table.apply(StreamEvent::TerminalStarted(t4.clone()));
        assert_eq!(table.get("t4"), Some(&t4));
    }

    #[test]
    fn deltas_update_known_terminals_and_ignore_unknown_or_disconnected() {
        let mut table = TerminalTable::new();
        table.apply(StreamEvent::TerminalStarted(term("t0", &[])));
        table.apply(StreamEvent::TerminalRestarted(term("t0", &[])));
        assert!(!table.is_connected() && table.is_empty());

        table.apply(StreamEvent::Connected(snap(vec![term(
            "t1",
            &[("old", "1")],
        )])));

        let t2 = term("t2", &[]);
        table.apply(StreamEvent::TerminalStarted(t2.clone()));
        assert_eq!(table.get("t2"), Some(&t2));
        let mut t2_over = term("t2", &[("k", "v")]);
        t2_over.pid = Some(200);
        table.apply(StreamEvent::TerminalStarted(t2_over.clone()));
        assert_eq!(table.get("t2"), Some(&t2_over));

        let working = TerminalStatus {
            app: Some("omp".into()),
            state: StatusState::Working,
        };
        table.apply(StreamEvent::StatusChanged {
            terminal: "t1".into(),
            status: Some(working.clone()),
            status_ms: Some(1000),
        });
        assert_eq!(
            (
                &table.get("t1").unwrap().status,
                table.get("t1").unwrap().status_ms
            ),
            (&Some(working), Some(1000))
        );
        table.apply(StreamEvent::StatusChanged {
            terminal: "t1".into(),
            status: None,
            status_ms: Some(2000),
        });
        assert_eq!(
            (
                &table.get("t1").unwrap().status,
                table.get("t1").unwrap().status_ms
            ),
            (&None, Some(2000))
        );

        let fg = Foreground {
            pid: Some(55),
            name: "omp".into(),
            argv: vec!["omp".into()],
            cwd: "/w".into(),
        };
        table.apply(StreamEvent::ForegroundChanged {
            terminal: "t1".into(),
            foreground: fg.clone(),
        });
        assert_eq!(table.get("t1").unwrap().foreground, Some(fg));

        let labels = BTreeMap::from([("airport.tower".into(), "tw_a".into())]);
        table.apply(StreamEvent::LabelsChanged {
            terminal: "t1".into(),
            labels: labels.clone(),
        });
        assert_eq!(table.get("t1").unwrap().labels, labels);

        let exited = end(FinishReason::Exited, Some(0), 3000);
        table.apply(StreamEvent::TerminalEnded {
            terminal: "t1".into(),
            end: exited.clone(),
        });
        assert_eq!(
            (
                &table.get("t1").unwrap().state,
                &table.get("t1").unwrap().end
            ),
            (&TerminalState::Finished, &Some(exited))
        );

        let lost = end(FinishReason::HolderLost, None, 3500);
        table.apply(StreamEvent::TerminalLost {
            terminal: "t2".into(),
            end: lost.clone(),
        });
        assert_eq!(
            (
                &table.get("t2").unwrap().state,
                &table.get("t2").unwrap().end
            ),
            (&TerminalState::Finished, &Some(lost))
        );

        let t1_fresh = term("t1", &[("airport.tower", "tw_a")]);
        let t3_fresh = term("t3", &[]);
        table.apply(StreamEvent::TerminalRestarted(t1_fresh.clone()));
        table.apply(StreamEvent::TerminalRestarted(t3_fresh.clone()));
        assert_eq!(
            (table.get("t1"), table.get("t3")),
            (Some(&t1_fresh), Some(&t3_fresh))
        );

        table.apply(StreamEvent::TerminalRemoved {
            terminal: "t3".into(),
        });
        assert_eq!(table.get("t3"), None);

        let count_before = table.len();
        for ev in [
            StreamEvent::TerminalEnded {
                terminal: "t99".into(),
                end: end(FinishReason::Killed, None, 4000),
            },
            StreamEvent::TerminalLost {
                terminal: "t99".into(),
                end: end(FinishReason::HolderLost, None, 4001),
            },
            StreamEvent::ForegroundChanged {
                terminal: "t99".into(),
                foreground: Foreground {
                    pid: None,
                    name: "sh".into(),
                    argv: vec![],
                    cwd: "/".into(),
                },
            },
            StreamEvent::StatusChanged {
                terminal: "t99".into(),
                status: None,
                status_ms: None,
            },
            StreamEvent::LabelsChanged {
                terminal: "t99".into(),
                labels: BTreeMap::new(),
            },
        ] {
            table.apply(ev);
        }
        assert_eq!((table.get("t99"), table.len()), (None, count_before));
    }

    #[test]
    fn by_tower_filters_exact_tower_label_in_address_order() {
        let mut table = TerminalTable::new();
        table.apply(StreamEvent::Connected(snap(vec![
            term("t4", &[("airport.tower", "tw_a")]),
            term("t2", &[("airport.tower", "tw_b")]),
            term("t3", &[]),
            term("t1", &[("airport.tower", "tw_a")]),
        ])));
        let addrs: Vec<&str> = table.by_tower("tw_a").map(|t| t.address.as_str()).collect();
        let all: Vec<&str> = table.terminals().map(|t| t.address.as_str()).collect();
        assert_eq!(
            (addrs, all, table.by_tower("").count()),
            (vec!["t1", "t4"], vec!["t1", "t2", "t3", "t4"], 0)
        );
    }
}
