import { labelNames } from "./labels.ts";
import { MAX_BODY_LENGTH, MAX_TITLE_LENGTH, NOTE_BODY_ERROR, trimmed } from "./limits.ts";
import { flightPart, isControllerName } from "./names.ts";
import { type Shared, type StoredTicket, TICKET_COLUMNS, toTicket } from "./shared.ts";
import { type LogKind, type Note, type Ticket, TicketError, type Tickets } from "./types.ts";

export function lifecycleOps({ db, write, ticket, waitsFor, setWaits, setLabels, givenTo }: Shared): Pick<Tickets, "file" | "ready" | "claim" | "give" | "note" | "done" | "release" | "letGo" | "releaseAll" | "closeTicket"> {
	const addNote = (ticketId: number, author: string, body: string, at: number): Note =>
		db
			.query<Note, [number, string, string, number]>(
				"INSERT INTO notes (ticket, author, body, at) VALUES (?, ?, ?, ?) RETURNING 'note' AS type, id, ticket, author, body, at",
			)
			.get(ticketId, author, body, at)!;

	const addLog = (ticketId: number, kind: LogKind, author: string, text: string, at: number): void => {
		db.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, ?, ?, ?, ?)").run(ticketId, kind, author, text, at);
	};

	// A ticket that never had a rank gets the place after the ready tickets of its repository.
	const putBack = (kind: "released" | "let go", author: string, reason: string, now: number, held: () => Ticket[]): Ticket[] => {
		const text = reason.trim();
		if (text.length < 1) throw new TicketError("a release needs a reason");
		return write(() =>
			held().map(({ id, repo, branch }) => {
				db.query(
					`UPDATE tickets SET state = 'ready', holder = NULL, claimedAt = NULL, updated = ?,
						rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE repo = ? AND state = 'ready'))
					WHERE id = ?`,
				).run(now, repo, id);
				addLog(id, kind, author, text + (branch ? `; branch ${branch}` : ""), now);
				return ticket(id);
			}),
		);
	};

	return {
		file({ repo, repoLabel, title, body, by, parent, after = [], labels = [] }, now) {
			const line = title.trim();
			if (line.length < 1 || line.length > MAX_TITLE_LENGTH || /[\r\n]/.test(line)) {
				throw new TicketError(`a ticket needs a title of one line, 1 to ${MAX_TITLE_LENGTH} characters`);
			}
			const text = trimmed(body, `a ticket needs a text of 1 to ${MAX_BODY_LENGTH} characters`);
			const names = labelNames(labels);
			return write(() => {
				let newParent: number | null = null;
				if (parent !== undefined) {
					const target = ticket(parent);
					if (target.repo !== repo) throw new TicketError(`ticket #${parent} is in another place`);
					// A follow-up of a ticket that is itself under a parent goes beside it, so that parent is the one that must not be closed.
					const placing = target.parent === undefined ? target : ticket(target.parent);
					if (placing.state === "closed") throw new TicketError(`ticket #${placing.id} is closed`);
					newParent = placing.id;
				}
				const waits = waitsFor(undefined, after);
				const { lastInsertRowid } = db
					.query(
						"INSERT INTO tickets (repo, repoLabel, title, body, filedBy, parent, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					)
					.run(repo, repoLabel, line, text, by, newParent, now, now);
				const id = Number(lastInsertRowid);
				setWaits(id, waits);
				setLabels(id, names);
				addLog(id, "filed", by, "", now);
				return ticket(id);
			});
		},

		ready(repo, ids, author, now) {
			if (ids.length === 0) throw new TicketError("ready needs at least one ticket");
			return write(() => {
				const first = [...new Set(ids)];
				const fresh: number[] = [];
				for (const id of first) {
					const { state, repo: owner } = ticket(id);
					if (state !== "new" && state !== "ready") throw new TicketError(`ticket #${id} is ${state}`);
					if (owner !== repo) throw new TicketError(`ticket #${id} is in another place`);
					if (state === "new") fresh.push(id);
				}
				const others = db
					.query<{ id: number }, [string, string]>(
						`SELECT id FROM tickets
						WHERE repo = ? AND state = 'ready' AND id NOT IN (SELECT value FROM json_each(?))
						ORDER BY rank, id`,
					)
					.all(repo, JSON.stringify(first));
				[...first, ...others.map(({ id }) => id)].forEach((id, place) => {
					db.query(
						`UPDATE tickets SET state = 'ready', rank = ?1, updated = ?2
						WHERE id = ?3 AND (state <> 'ready' OR rank IS NOT ?1)`,
					).run(place + 1, now, id);
				});
				for (const id of fresh) addLog(id, "promoted", author, "", now);
				return first.map(ticket);
			});
		},

		claim(id, session, now, takes) {
			return write(() => {
				const found = ticket(id);
				const { state, holder } = found;
				if (state === "closed" || state === "new") throw new TicketError(`ticket #${id} is ${state}`);
				if (state === "claimed" && holder === session) return found;
				// Another session's claimed or done ticket is taken when the caller's rule allows it, or when the controller's newest hand-over names this session.
				if (holder !== null && holder !== session && !takes?.(holder) && givenTo(id) !== session) {
					throw new TicketError(state === "done" ? `ticket #${id} was reported done by ${holder}` : `ticket #${id} is held by ${holder}`);
				}
				db.query("UPDATE tickets SET state = 'claimed', holder = ?, claimedAt = ?, noted = 0, updated = ? WHERE id = ?").run(session, now, now, id);
				addLog(id, "claimed", session, "", now);
				return ticket(id);
			});
		},

		give(id, to, back, text, now, seen, expectedState) {
			return write(() => {
				const found = ticket(id);
				const { state, holder } = found;
				// Checked again here: the delivery before it can take ten seconds, in which the ticket may have been claimed or closed. Only the
				// holder the caller judged before the delivery counts; one that came meanwhile was judged by nobody.
				if (state === "closed" || (expectedState !== undefined && state !== expectedState) || (holder !== null && holder !== seen && !holder.startsWith(flightPart(to)))) return { recorded: false, ticket: found };
				addLog(id, back ? "sent back" : "given", to, text.trim(), now);
				return { recorded: true, ticket: found };
			});
		},

		note(id, author, body, now, branch, named = false) {
			const text = trimmed(body, NOTE_BODY_ERROR);
			const controller = isControllerName(author);
			return write(() => {
				const { state, holder } = ticket(id);
				if (controller) {
					if (state === "closed") throw new TicketError(`ticket #${id} is closed`);
				} else {
					if (state !== "claimed" && state !== "done") throw new TicketError(`ticket #${id} is ${state}`);
					// As `letGo` does: an earlier session of the writer's flight may hold what the flight holds. A name with no terminal stands for itself only.
					if (holder === null || (holder !== author && !(author.includes("@") && holder.startsWith(flightPart(author))))) throw new TicketError(`ticket #${id} is held by ${holder}`);
				}
				const firstNote = !controller && db.query("UPDATE tickets SET noted = 1 WHERE id = ? AND noted = 0").run(id).changes === 1;
				// The first note after a claim records the branch of the session's folder; a branch the pilot named is recorded by any note.
				db.query("UPDATE tickets SET branch = COALESCE(?, branch), updated = ? WHERE id = ?").run(firstNote || named ? branch || null : null, now, id);
				return addNote(id, author, text, now);
			});
		},

		done(ids, holder, body, where, now) {
			if (ids.length === 0) throw new TicketError("done needs at least one ticket");
			const text = trimmed(body, NOTE_BODY_ERROR);
			const pull = where.pull?.trim();
			if (pull && !/^[^\p{Cc}\u2028\u2029]{1,300}$/u.test(pull)) {
				throw new TicketError("the pull request must be one line of at most 300 characters");
			}
			return write(() => {
				const first = [...new Set(ids)];
				for (const id of first) {
					const { state, holder: current } = ticket(id);
					if (state !== "claimed" && state !== "done") throw new TicketError(`ticket #${id} is ${state}`);
					if (current !== holder) throw new TicketError(`ticket #${id} is held by ${current}`);
				}
				return first.map(id => {
					db.query(
						"UPDATE tickets SET state = 'done', noted = 1, pull = COALESCE(?, pull), branch = COALESCE(?, branch), updated = ? WHERE id = ?",
					).run(pull || null, where.branch || null, now, id);
					addNote(id, holder, text, now);
					addLog(id, "done", holder, "", now);
					return ticket(id);
				});
			});
		},

		release(id, holder, author, reason, now) {
			return putBack("released", author, reason, now, () => {
				const row = ticket(id);
				return row.state === "claimed" && row.holder === holder ? [row] : [];
			});
		},

		letGo(id, session, reason, branch, now, named = false) {
			return putBack("let go", session, trimmed(reason, `a release needs a reason of 1 to ${MAX_BODY_LENGTH} characters`), now, () => {
				const { state, holder } = ticket(id);
				if (state !== "claimed" && state !== "done") throw new TicketError(`ticket #${id} is ${state}`);
				// An earlier session of the same flight holds what the flight held: the flight's current pilot lets it go.
				if (holder === null || !holder.startsWith(flightPart(session))) throw new TicketError(`ticket #${id} is held by ${holder}`);
				db.query(named ? "UPDATE tickets SET branch = COALESCE(?, branch) WHERE id = ?" : "UPDATE tickets SET branch = COALESCE(branch, ?) WHERE id = ?").run(branch || null, id);
				return [ticket(id)];
			})[0];
		},

		releaseAll(holder, author, reason, now) {
			return putBack("released", author, reason, now, () =>
				db
					.query<StoredTicket, [string]>(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE holder = ? AND state = 'claimed' ORDER BY id`)
					.all(holder)
					.map(toTicket),
			);
		},

		closeTicket(id, author, as, now) {
			return write(() => {
				if (ticket(id).state === "closed") throw new TicketError(`ticket #${id} is closed`);
				const open = db.query<{ id: number }, [number]>("SELECT id FROM tickets WHERE parent = ? AND state <> 'closed' ORDER BY id").all(id);
				if (open.length > 0) {
					throw new TicketError(`ticket #${id} has open tickets under it: ${open.map(child => `#${child.id}`).join(", ")}`);
				}
				db.query("UPDATE tickets SET state = 'closed', closedAs = ?, updated = ? WHERE id = ?").run(as, now, id);
				addLog(id, "closed", author, as, now);
				return ticket(id);
			});
		},
	};
}
