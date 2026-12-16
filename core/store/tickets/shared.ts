import { type Label, LABEL_COLOURS, type LogKind, type Ticket, TicketError, type WaitRef } from "./types.ts";

import type { Database } from "bun:sqlite";

export const TICKET_COLUMNS =
	"id, repo, repoLabel, title, body, state, rank, filedBy, holder, claimedAt, branch, pull, closedAs, parent, created, updated";

export type StoredTicket = Omit<Ticket, "parent"> & { parent: number | null };

// A top ticket has no `parent` property, as a session row without an `omp` has none.
export const toTicket = ({ parent, ...rest }: StoredTicket): Ticket => (parent === null ? rest : { ...rest, parent });

/** What every group of operations works with, built once for an open file: the connection, the one way to write, and the lookups they share. */
export function createShared(db: Database, random: () => number) {
	const write = <T>(operation: () => T): T => db.transaction(operation).immediate();

	const ticket = (id: number): Ticket => {
		const row = db.query<StoredTicket, [number]>(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE id = ?`).get(id);
		if (!row) throw new TicketError(`no ticket #${id}`);
		return toTicket(row);
	};

	// The tickets one waits for, once each and ascending; only an id that is not a ticket, or the ticket itself, is refused.
	const waitsFor = (id: number | undefined, after: number[]): number[] => {
		const ids = [...new Set(after)].sort((a, b) => a - b);
		for (const other of ids) {
			ticket(other);
			if (other === id) throw new TicketError(`ticket #${id} cannot wait for itself`);
		}
		return ids;
	};
	const setWaits = (id: number, ids: number[]): void => {
		db.query("DELETE FROM waits WHERE ticket = ?").run(id);
		for (const other of ids) db.query("INSERT INTO waits (ticket, waitsFor) VALUES (?, ?)").run(id, other);
	};
	const waitRefs = (id: number): WaitRef[] =>
		db.query<WaitRef, [number]>("SELECT t.id, t.state, t.title, t.closedAs FROM waits w JOIN tickets t ON t.id = w.waitsFor WHERE w.ticket = ? ORDER BY t.id").all(id);
	const setLabels = (id: number, names: string[]): void => {
		db.query("DELETE FROM tagged WHERE ticket = ?").run(id);
		for (const name of names) {
			// Only a new name draws from `random`, from all six: colours may repeat, and the controller recolours with `colour`.
			if (db.query("SELECT 1 FROM labels WHERE name = ?").get(name) === null)
				db.query("INSERT INTO labels (name, colour) VALUES (?, ?)").run(name, LABEL_COLOURS[Math.min(Math.floor(random() * LABEL_COLOURS.length), LABEL_COLOURS.length - 1)]);
			db.query("INSERT INTO tagged (ticket, label) VALUES (?, ?)").run(id, name);
		}
	};
	const labelsOf = (id: number): Label[] =>
		db.query<Label, [number]>("SELECT l.name, l.colour FROM tagged g JOIN labels l ON l.name = g.label WHERE g.ticket = ? ORDER BY l.name").all(id);

	// The session the ticket's newest log entry gives it to (`given` or `sent back`), newest by write order (the id: a caller's time
	// is read before it waits for the write lock, so times can go backwards); null when that entry is another kind.
	const givenTo = (id: number): string | null => {
		const newest = db.query<{ kind: LogKind; author: string }, [number]>("SELECT kind, author FROM log WHERE ticket = ? ORDER BY id DESC LIMIT 1").get(id);
		return newest && (newest.kind === "given" || newest.kind === "sent back") ? newest.author : null;
	};

	return { db, write, ticket, waitsFor, setWaits, waitRefs, setLabels, labelsOf, givenTo };
}

export type Shared = ReturnType<typeof createShared>;
