import { DEFAULT_WATCH_SECONDS, MAX_MESSAGE_LENGTH, MESSAGE_ERROR } from "./limits.ts";
import { CONTROLLER_PREFIX, controllerName, sessionPrefix, WORKSPACE_GONE } from "./names.ts";
import type { Shared } from "./shared.ts";
import { type LogEntry, type Message, type NewsCursor, TicketError, type Tickets } from "./types.ts";

export function newsOps({ db, write }: Shared): Pick<Tickets, "message" | "news" | "readConditions" | "markRead" | "forgetConditions" | "watch" | "setWatch" | "moveController" | "startNews"> {
	// Moves a controller's cursors forward, never back; only `news`, `markRead` and `startNews` call it.
	const seen = (space: string, cursor: NewsCursor): void => {
		db.query(
			`INSERT INTO controllers (space, logCursor, messageCursor) VALUES (?1, ?2, ?3)
			ON CONFLICT (space) DO UPDATE SET logCursor = MAX(COALESCE(logCursor, 0), ?2), messageCursor = MAX(COALESCE(messageCursor, 0), ?3)`,
		).run(space, cursor.log, cursor.messages);
	};

	return {
		message(author, text, now) {
			const value = text.trim();
			// Counted in code points, as the program counts a peer's text.
			if (value.length < 1 || [...value].length > MAX_MESSAGE_LENGTH) throw new TicketError(MESSAGE_ERROR);
			return db.query<Message, [string, string, number]>("INSERT INTO messages (author, text, at) VALUES (?, ?, ?) RETURNING author, text, at").get(author, value, now)!;
		},

		news(space, repos) {
			return write(() => {
				const newest = db.query<NewsCursor, []>("SELECT (SELECT COALESCE(MAX(id), 0) FROM log) AS log, (SELECT COALESCE(MAX(id), 0) FROM messages) AS messages").get()!;
				const row = db.query<{ logCursor: number | null; messageCursor: number | null }, [string]>("SELECT logCursor, messageCursor FROM controllers WHERE space = ?").get(space);
				// A message is never stale, and a null cursor counts as 0 and is never seeded: a pilot started before its controller keeps what it asked.
				const sent = db
					.query<Message & { id: number }, [number, string]>("SELECT id, author, text, at FROM messages WHERE id > ?1 AND instr(author, ?2) = 1 ORDER BY id")
					.all(row?.messageCursor ?? 0, sessionPrefix(space));
				let log: (LogEntry & { id: number })[] = [];
				if (row?.logCursor == null) {
					// A workspace's first read starts its log cursor at the newest entry: it hears none from before.
					seen(space, { log: newest.log, messages: 0 });
				} else {
					// A controller hears of `done`, `released`, `let go` and `filed` entries by its own workspace's sessions whatever repository
					// they are in, of `filed` entries by sessions of other workspaces only in the given repositories, and of the `released`
					// entries its own controller name wrote for a flight whose tower's workspace is gone (they start with `WORKSPACE_GONE`);
					// a controller's other entries are never news. Nothing on a closed ticket is news; a `done`, `released` or `let go` stays news
					// whatever came after it on its ticket: an update tells what a flight reported, and the status where the ticket stands now.
					log = db
						.query<LogEntry & { id: number }, [number, string, string, string, string, string]>(
							`SELECT 'log' AS type, e.id, e.ticket, e.kind, e.author, e.text, e.at FROM log e JOIN tickets t ON t.id = e.ticket
							WHERE e.id > ?1 AND t.state <> 'closed' AND (
								(e.kind IN ('done', 'released', 'let go', 'filed') AND instr(e.author, ?2) = 1)
								OR (e.kind = 'filed' AND instr(e.author, ?4) <> 1 AND t.repo IN (SELECT value FROM json_each(?3)))
								OR (e.kind = 'released' AND e.author = ?5 AND instr(e.text, ?6) = 1)
							)
							ORDER BY e.id`,
						)
						.all(row.logCursor, sessionPrefix(space), JSON.stringify(repos), CONTROLLER_PREFIX, controllerName(space), WORKSPACE_GONE);
				}
				return { entries: log, messages: sent, cursor: newest };
			});
		},

		readConditions(space) {
			const rows = db.query<{ flight: string; condition: string }, [string]>("SELECT flight, condition FROM conditions WHERE space = ?").all(space);
			return new Map(rows.map(row => [row.flight, row.condition]));
		},

		markRead(space, cursor, conditions) {
			write(() => {
				seen(space, cursor);
				for (const [flight, condition] of conditions) db.query("INSERT OR REPLACE INTO conditions (space, flight, condition) VALUES (?, ?, ?)").run(space, flight, condition);
			});
		},

		forgetConditions(space, cleared) {
			write(() => {
				for (const [flight, condition] of cleared) db.query("DELETE FROM conditions WHERE space = ? AND flight = ? AND condition = ?").run(space, flight, condition);
			});
		},

		watch(space) {
			return db.query<{ watch: number | null }, [string]>("SELECT watch FROM controllers WHERE space = ?").get(space)?.watch ?? DEFAULT_WATCH_SECONDS;
		},

		setWatch(space, seconds) {
			if (!Number.isInteger(seconds) || seconds < 0) {
				throw new TicketError("watch needs a whole number of seconds, 0 or more");
			}
			db.query("INSERT INTO controllers (space, watch) VALUES (?1, ?2) ON CONFLICT (space) DO UPDATE SET watch = ?2").run(space, seconds);
		},

		moveController(from, to) {
			write(() => {
				db.query("INSERT OR REPLACE INTO controllers (space, watch, logCursor, messageCursor) SELECT ?2, watch, logCursor, messageCursor FROM controllers WHERE space = ?1").run(from, to);
				db.query("DELETE FROM controllers WHERE space = ?").run(from);
			});
		},

		startNews(space) {
			write(() => {
				const row = db.query<{ logCursor: number | null }, [string]>("SELECT logCursor FROM controllers WHERE space = ?").get(space);
				if (row?.logCursor != null) return;
				const newest = db.query<{ id: number }, []>("SELECT COALESCE(MAX(id), 0) AS id FROM log").get()!;
				seen(space, { log: newest.id, messages: 0 });
			});
		},
	};
}
