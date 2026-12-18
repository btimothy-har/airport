import { type Shared, type StoredTicket, TICKET_COLUMNS, toTicket } from "./shared.ts";
import type { LogEntry, Note, TicketRef, Tickets } from "./types.ts";

export function readingOps({ db, ticket, waitRefs, labelsOf, givenTo }: Shared): Pick<Tickets, "get" | "list" | "handedTo" | "assigned" | "repos" | "placesFiledBy"> {
	return {
		get(id) {
			return db
				.transaction(() => {
					const found = ticket(id);
					const above = found.parent === undefined ? undefined : db.query<TicketRef, [number]>("SELECT id, state, title FROM tickets WHERE id = ?").get(found.parent);
					return {
						...found,
						notes: db.query<Note, [number]>("SELECT 'note' AS type, id, ticket, author, body, at FROM notes WHERE ticket = ? ORDER BY id").all(id),
						log: db.query<LogEntry, [number]>("SELECT 'log' AS type, ticket, kind, author, text, at FROM log WHERE ticket = ? ORDER BY id").all(id),
						children: db.query<TicketRef, [number]>("SELECT id, state, title FROM tickets WHERE parent = ? ORDER BY id").all(id),
						...(above && { above }),
						after: waitRefs(id),
						labels: labelsOf(id),
					};
				})
				.deferred();
		},

		list(repos, states) {
			return db
				.transaction(() =>
					db
						.query<StoredTicket & { underAll: number; underClosed: number }, [string, string | null]>(
							`SELECT ${TICKET_COLUMNS},
								(SELECT COUNT(*) FROM tickets AS kid WHERE kid.parent = tickets.id) AS underAll,
								(SELECT COUNT(*) FROM tickets AS kid WHERE kid.parent = tickets.id AND kid.state = 'closed') AS underClosed
							FROM tickets
							WHERE repo IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR state IN (SELECT value FROM json_each(?2)))
							ORDER BY state <> 'ready', CASE state WHEN 'ready' THEN rank END, id`,
						)
						.all(JSON.stringify(repos), states ? JSON.stringify(states) : null)
						.map(({ underAll, underClosed, ...row }) => {
							// The end of the order `timeline` gives: the newest log entry by write order, unless a note is newer than every log entry. Every ticket has its `filed` entry.
							const note = db.query<Pick<Note, "type" | "author" | "at">, [number]>("SELECT 'note' AS type, author, at FROM notes WHERE ticket = ? ORDER BY at DESC, id DESC LIMIT 1").get(row.id);
							const entry = db.query<Pick<LogEntry, "type" | "kind" | "author" | "text" | "at">, [number]>("SELECT 'log' AS type, kind, author, text, at FROM log WHERE ticket = ? ORDER BY id DESC LIMIT 1").get(row.id)!;
							const { lastAt } = db.query<{ lastAt: number }, [number]>("SELECT MAX(at) AS lastAt FROM log WHERE ticket = ?").get(row.id)!;
							const doneBy = row.state === "done" ? db.query<{ author: string }, [number]>("SELECT author FROM log WHERE ticket = ? AND kind = 'done' ORDER BY id DESC LIMIT 1").get(row.id)?.author : undefined;
							const openAfter = db.query<{ id: number }, [number]>("SELECT w.waitsFor AS id FROM waits w JOIN tickets t ON t.id = w.waitsFor WHERE w.ticket = ? AND t.state <> 'closed' ORDER BY w.waitsFor").all(row.id).map(({ id }) => id);
							const labels = labelsOf(row.id);
							return { ...toTicket(row), latest: note && note.at > lastAt ? note : entry, ...(doneBy && { doneBy }), ...(underAll > 0 && { under: { all: underAll, closed: underClosed } }), ...(openAfter.length > 0 && { openAfter }), ...(labels.length > 0 && { labels }) };
						}),
				)
				.deferred();
		},

		handedTo(id) {
			return givenTo(id);
		},

		assigned(session) {
			return db
				.query<{ id: number }, [string]>(
					`SELECT t.id FROM tickets t WHERE t.state NOT IN ('claimed', 'closed') AND EXISTS (
						SELECT 1 FROM (SELECT kind, author FROM log WHERE ticket = t.id ORDER BY id DESC LIMIT 1) newest
						WHERE newest.kind IN ('given', 'sent back') AND newest.author = ?
					) ORDER BY t.id`,
				)
				.all(session)
				.map(({ id }) => id);
		},

		repos() {
			return db
				.query<{ key: string; label: string }, []>(
					`SELECT repo AS key, repoLabel AS label FROM tickets
					WHERE id IN (SELECT MAX(id) FROM tickets GROUP BY repo)
					ORDER BY label, key`,
				)
				.all();
		},

		placesFiledBy(author) {
			return db
				.query<{ key: string; label: string }, [string]>(
					"SELECT repo AS key, repoLabel AS label FROM tickets WHERE id IN (SELECT MIN(id) FROM tickets WHERE filedBy = ? GROUP BY repo) ORDER BY id",
				)
				.all(author);
		},
	};
}
