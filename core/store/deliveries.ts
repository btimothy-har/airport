/**
 * The mailbox between a sender (the program) and a flight's omp session: one SQLite file for every tower
 * (`<home>/deliveries.db`), open in many processes at once. The sender posts a row and touches the session's wake file; the session
 * claims the row, hands it to omp and settles it. A row is claimed only before its `expires`, so a message the sender
 * withdrew or gave up on never arrives later; a withdrawal and a claim race for the one `pending` row and exactly one wins.
 */
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import * as path from "node:path";
import { openStore } from "./sqlite.ts";

/** The store's file in the airport's state folder; no other code spells it. */
export const DELIVERY_FILE = "deliveries.db";
const SCHEMA_VERSION = 1;
/** A row's life: it is claimed before `at + DELIVERY_MS` or never. */
export const DELIVERY_MS = 5000;
/** The sender's extra wait for a row the session claimed. */
export const GRACE_MS = 5000;
/** How long the drain waits on an idle hand-off before the drain ends; it settles nothing, and the drain claims no row until the hand-off's entry ends (a late `message_start`, a rejection, `LINGER_MS` or shutdown). */
export const ACCEPT_MS = 2000;
/** How long after the call an idle hand-off can still be settled `delivered` by a late `message_start`: past it no sender is still waiting on the row. */
export const LINGER_MS = DELIVERY_MS + GRACE_MS;
/** The pause before the mailbox arms its watcher again after the watcher's error. */
export const WATCH_RETRY_MS = 1000;
/** How long a row and a wake file are kept. */
export const PRUNE_MS = 86_400_000;

const SCHEMA = `
CREATE TABLE deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, sender TEXT NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX deliveries_session ON deliveries (session, state, id);
CREATE TABLE armed (session TEXT PRIMARY KEY, at INTEGER NOT NULL);
`;

export class DeliveryError extends Error {}

export type DeliveryState = "pending" | "claimed" | "delivered" | "failed" | "withdrawn";

export interface Claimed {
	id: number;
	sender: string;
	nonce: string;
	text: string;
}

export interface Deliveries {
	/** Writes (or replaces) the session's `armed` row: it reads this mailbox. */
	arm(session: string, now: number): void;
	isArmed(session: string): boolean;
	/** Deletes the session's `armed` row; an extension that shuts down in place calls it so no stale row outlives it. */
	disarm(session: string): void;
	/** Inserts a `pending` row that expires at `now + DELIVERY_MS` with a fresh nonce, and deletes rows older than `PRUNE_MS`. */
	post(session: string, sender: string, text: string, now: number): { id: number; nonce: string };
	/** The session's oldest `pending` row that has not expired becomes `claimed` and is answered; undefined when there is none. */
	claim(session: string, now: number): Claimed | undefined;
	/** Only a `claimed` row changes; true when it did. */
	settle(id: number, state: "delivered" | "failed"): boolean;
	/** Only a `pending` row changes, to `withdrawn`; true when it did. */
	withdraw(id: number): boolean;
	state(id: number): DeliveryState | undefined;
	dispose(): void;
}

export function openDeliveries(file: string): Deliveries {
	const db = openStore(file, {
		name: DELIVERY_FILE,
		version: SCHEMA_VERSION,
		schema: SCHEMA,
		fail: message => new DeliveryError(message),
	});
	const write = <T>(operation: () => T): T => db.transaction(operation).immediate();

	return {
		arm(session, now) {
			db.query("INSERT OR REPLACE INTO armed (session, at) VALUES (?, ?)").run(session, now);
		},

		isArmed(session) {
			return db.query("SELECT 1 FROM armed WHERE session = ?").get(session) !== null;
		},

		disarm(session) {
			db.query("DELETE FROM armed WHERE session = ?").run(session);
		},

		post(session, sender, text, now) {
			const nonce = Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => byte.toString(16).padStart(2, "0")).join("");
			return write(() => {
				db.query("DELETE FROM deliveries WHERE at < ?").run(now - PRUNE_MS);
				const { id } = db
					.query<{ id: number }, [string, string, string, string, number, number]>(
						"INSERT INTO deliveries (session, sender, nonce, text, state, at, expires) VALUES (?, ?, ?, ?, 'pending', ?, ?) RETURNING id",
					)
					.get(session, sender, nonce, text, now, now + DELIVERY_MS)!;
				return { id, nonce };
			});
		},

		claim(session, now) {
			return write(() => {
				const row = db
					.query<Claimed, [string, number]>("SELECT id, sender, nonce, text FROM deliveries WHERE session = ? AND state = 'pending' AND expires > ? ORDER BY id LIMIT 1")
					.get(session, now);
				if (!row) return undefined;
				db.query("UPDATE deliveries SET state = 'claimed' WHERE id = ?").run(row.id);
				return row;
			});
		},

		settle(id, state) {
			return db.query("UPDATE deliveries SET state = ? WHERE id = ? AND state = 'claimed'").run(state, id).changes === 1;
		},

		withdraw(id) {
			return db.query("UPDATE deliveries SET state = 'withdrawn' WHERE id = ? AND state = 'pending'").run(id).changes === 1;
		},

		state(id) {
			return db.query<{ state: DeliveryState }, [number]>("SELECT state FROM deliveries WHERE id = ?").get(id)?.state;
		},

		dispose() {
			db.close();
		},
	};
}

/** The folder of the session's wake files: a flight's omp watches it, the program touches a file in it after a post. */
export const wakeFolder = (home: string): string => path.join(home, "wake");

/** The name of the session's wake file. */
export const wakeName = (session: string): string => encodeURIComponent(session);

export const wakeFile = (home: string, session: string): string => path.join(wakeFolder(home), wakeName(session));

/** Wakes the session's watcher: appends one byte to its file, and removes the folder's files not touched for `PRUNE_MS`. */
export function touchWake(home: string, session: string, now: number): void {
	const folder = wakeFolder(home);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const fd = openSync(wakeFile(home, session), "a");
	try {
		writeSync(fd, "\n");
	} finally {
		closeSync(fd);
	}
	for (const name of readdirSync(folder)) {
		const file = path.join(folder, name);
		try {
			if (statSync(file).mtimeMs < now - PRUNE_MS) unlinkSync(file);
		} catch (error) {
			// Another process pruned it first.
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}
	}
}
