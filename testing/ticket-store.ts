import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openTickets } from "../core/store/tickets/open.ts";
import { TICKET_FILE } from "../core/store/tickets/schema.ts";
import { type LogEntry, type Message, type NewsCursor, type Note, type Ticket, TicketError, type Tickets, type TicketState } from "../core/store/tickets/types.ts";

type FileInput = Parameters<Tickets["file"]>[0];

export const REPO = "/r";
export const CONTROLLER = "controller:sp1";
export const OTHER = { repo: "/s", repoLabel: "s" };
export const NOW = 1_000;
export const LATER = 5_000;
const HOLD_MS = 300;
export const STATES: TicketState[] = ["new", "ready", "claimed", "done", "closed"];
const RACE_LEAD_MS = 800;

export const ERROR = {
	title: "a ticket needs a title of one line, 1 to 120 characters",
	body: "a ticket needs a text of 1 to 8000 characters",
	noteBody: "a note needs a text of 1 to 8000 characters",
	messageBody: "a message needs a text of 1 to 2000 characters",
	readyEmpty: "ready needs at least one ticket",
	doneEmpty: "done needs at least one ticket",
	underEmpty: "under needs at least one ticket",
	reason: "a release needs a reason",
	letGoReason: "a release needs a reason of 1 to 8000 characters",
	pull: "the pull request must be one line of at most 300 characters",
	watch: "watch needs a whole number of seconds, 0 or more",
	newer: "airport.db has version 4, which this airport does not read (it reads 3): restart this session if a newer airport is installed",
	earlier: "airport.db has version -1, which this airport does not read (it reads 3): give the airport a state folder of its own",
	label: "a label is 1 to 24 characters: letters and digits, words joined by single hyphens",
	labelMax: "a ticket has at most 8 labels",
	colour: "a label's colour is one of red, green, yellow, blue, magenta, cyan",
};

export const MOVE: Record<TicketState, (store: Tickets, id: number) => void> = {
	new: () => {},
	ready: (store, id) => {
		store.ready(REPO, [id], CONTROLLER, NOW);
	},
	blocked: () => {
		throw new Error("local ticket store has no blocked state");
	},
	claimed: (store, id) => {
		store.ready(REPO, [id], CONTROLLER, NOW);
		store.claim(id, "sp1/a", NOW);
	},
	done: (store, id) => {
		store.ready(REPO, [id], CONTROLLER, NOW);
		store.claim(id, "sp1/a", NOW);
		store.done([id], "sp1/a", "finished", {}, NOW);
	},
	closed: (store, id) => {
		store.closeTicket(id, CONTROLLER, "dropped", NOW);
	},
};

// Values that differ from a name only by case, by a blank before it, by a blank after it, or by one more character.
export const variantsOf = (name: string): string[] => [name.toUpperCase(), ` ${name}`, `${name} `, `${name}x`];

// A quote, a double quote and a backslash are characters like any other in a name, and so is nothing at all.
export const ODD_NAMES = ["it's", 'say "hi"', "back\\slash", `a'b"c\\d`, ""];

const dirs: string[] = [];
const stores: Tickets[] = [];

export function cleanup(): void {
	for (const store of stores.splice(0)) store.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

// A database file in a folder of its own, removed after the test.
export function scratch(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tickets-test-"));
	dirs.push(dir);
	return path.join(dir, TICKET_FILE);
}

// The file of each store `open` made, so `snapshot` can read the rows no read of the store shows.
export const files = new WeakMap<Tickets, string>();

// Opens the file and disposes the connection after the test; a test that disposes one itself uses openTickets. `random` picks a new label's colour.
export function open(file: string, random?: () => number): Tickets {
	const store = openTickets(file, random);
	stores.push(store);
	files.set(store, file);
	return store;
}

export function fresh(random?: () => number): Tickets {
	return open(scratch(), random);
}

// Opens the file for a test that disposes the store itself, registered so `snapshot` reads its label tables.
export function openOwn(file: string): Tickets {
	const store = openTickets(file);
	files.set(store, file);
	return store;
}

export function add(store: Tickets, over: Partial<FileInput> = {}, now = NOW): Ticket {
	return store.file({ repo: REPO, repoLabel: "r", title: "a title", body: "a body", by: "controller:sp1", ...over }, now);
}

export function addMany(store: Tickets, count: number, over: Partial<FileInput> = {}): Ticket[] {
	return Array.from({ length: count }, () => add(store, over));
}

// Files tickets in /r and puts them in the queue, so that a session can claim them.
export function addReady(store: Tickets, count: number): Ticket[] {
	const tickets = addMany(store, count);
	store.ready(REPO, tickets.map(({ id }) => id), CONTROLLER, NOW);
	return tickets;
}

// Files a ticket in /r and brings it to the state; a claimed or done one is held by sp1/a.
export function ticketIn(store: Tickets, state: TicketState): number {
	const { id } = add(store);
	MOVE[state](store, id);
	return id;
}

export function last(store: Tickets, id: number): Note {
	return store.get(id).notes.at(-1) as Note;
}

export function lastLog(store: Tickets, id: number): LogEntry {
	return store.get(id).log.at(-1) as LogEntry;
}

// What `news` answers without the row ids of its entries and messages, for a test that compares them with what `get` shows.
export function newsOf(store: Tickets, space: string, repos: string[]): { entries: LogEntry[]; messages: Message[]; cursor: NewsCursor } {
	const { entries, messages, cursor } = store.news(space, repos);
	return { entries: entries.map(({ id, ...entry }) => entry), messages: messages.map(({ id, ...message }) => message), cursor };
}

export function queue(store: Tickets, repos = [REPO]): [number, number | null][] {
	return store
		.list(repos)
		.filter((ticket) => ticket.state === "ready")
		.map((ticket): [number, number | null] => [ticket.id, ticket.rank]);
}

// The `labels` and `tagged` rows show a name stored for a ticket that was refused.
export function snapshot(store: Tickets) {
	const file = files.get(store);
	// A store opened with `openTickets` is not registered: register it (`files.set`) rather than leave its label tables out.
	if (file === undefined) throw new Error("snapshot needs a store that open() made or one registered in files");
	const db = new Database(file, { readonly: true });
	try {
		return {
			tickets: store.list([REPO, OTHER.repo]).map(({ id }) => store.get(id)),
			newest: store.news("snapshot", []).cursor,
			labels: db.query("SELECT name, colour FROM labels ORDER BY name").all(),
			tagged: db.query("SELECT ticket, label FROM tagged ORDER BY ticket, label").all(),
		};
	} finally {
		db.close();
	}
}

export function refused(store: Tickets, message: string, run: () => unknown): void {
	const before = snapshot(store);
	expect(run).toThrow(new TicketError(message));
	expect(run).toThrow(TicketError);
	expect(snapshot(store)).toEqual(before);
}

export function unchanged(store: Tickets, run: () => Ticket[]): void {
	const before = snapshot(store);
	expect(run()).toEqual([]);
	expect(snapshot(store)).toEqual(before);
}

export function expectCurrent(store: Tickets, ...tickets: Ticket[]): void {
	for (const ticket of tickets) expect(store.get(ticket.id)).toMatchObject(ticket);
}

// Runs the body in one bun process per entry of runs, all told to start at the same moment, and returns what each
// printed. The body gets file and args and calls start() to wait for that moment; an error it throws is printed.
export async function race(file: string, body: string, runs: string[][]): Promise<string[]> {
	const script = path.join(path.dirname(file), "race.ts");
	fs.writeFileSync(
		script,
		`import { openTickets } from ${JSON.stringify(path.join(import.meta.dir, "..", "core", "store", "tickets", "open.ts"))};
const [file, startAt, ...args] = process.argv.slice(2);
const start = () => {
	while (Date.now() < Number(startAt));
};
try {${body}
} catch (error) {
	console.log(error instanceof Error ? error.message : String(error));
}
`,
	);
	const startAt = Date.now() + RACE_LEAD_MS;
	const results = await Promise.all(
		runs.map(async (args) => {
			const proc = Bun.spawn([process.execPath, script, file, String(startAt), ...args], { stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return { out: out.trim(), err, code };
		}),
	);
	expect(results.map(({ err, code }) => ({ err, code }))).toEqual(runs.map(() => ({ err: "", code: 0 })));
	return results.map(({ out }) => out);
}

// Runs the call while another process holds the write lock with the change `sql` made and not yet committed. That process
// commits HOLD_MS later, so the call must wait for it and then answer for the committed state. Returns what the call
// returns, or the TicketError it throws.
export async function whileLocked<T>(file: string, sql: string, run: () => T): Promise<T | TicketError> {
	const script = path.join(path.dirname(file), "hold.ts");
	fs.writeFileSync(
		script,
		`import { Database } from "bun:sqlite";
const [file, sql, ms] = process.argv.slice(2);
const db = new Database(file);
db.run("PRAGMA busy_timeout = 5000");
db.run("BEGIN IMMEDIATE");
db.run(sql);
console.log("locked " + Date.now());
Bun.sleepSync(Number(ms));
db.run("COMMIT");
`,
	);
	const proc = Bun.spawn([process.execPath, script, file, sql, String(HOLD_MS)], { stdout: "pipe", stderr: "pipe" });
	const { value } = await proc.stdout.getReader().read();
	const lockedAt = Number(new TextDecoder().decode(value).split(" ")[1]);
	try {
		return run();
	} catch (error) {
		if (error instanceof TicketError) return error;
		throw error;
	} finally {
		expect(Date.now()).toBeGreaterThanOrEqual(lockedAt + HOLD_MS);
		expect(await proc.exited).toBe(0);
	}
}

// Makes the database refuse one write of its own, as a full disk would, after the operation did the ones before it.
export function failOn(file: string, statement: string): void {
	const db = new Database(file);
	db.exec(statement);
	db.close();
}

export const NOTE_FAILS = (ticket: number): string =>
	`CREATE TRIGGER fail BEFORE INSERT ON notes WHEN NEW.ticket = ${ticket} BEGIN SELECT RAISE(ABORT, 'disk full'); END`;

export const LOG_FAILS = (kind: string, ticket: number): string =>
	`CREATE TRIGGER fail BEFORE INSERT ON log WHEN NEW.kind = '${kind}' AND NEW.ticket = ${ticket} BEGIN SELECT RAISE(ABORT, 'disk full'); END`;

// A build may change a ticket's row with an UPDATE or by inserting it again, so both are stopped.
export const TICKET_FAILS = (ticket: number): string =>
	["UPDATE", "INSERT"]
		.map((write) => `CREATE TRIGGER fail_${write} BEFORE ${write} ON tickets WHEN NEW.id = ${ticket} BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
		.join("; ");

export const WAITS_FAILS = (waitsFor: number): string =>
	`CREATE TRIGGER fail BEFORE INSERT ON waits WHEN NEW.waitsFor = ${waitsFor} BEGIN SELECT RAISE(ABORT, 'disk full'); END`;

export const TAGGED_FAILS = (label: string): string =>
	`CREATE TRIGGER fail BEFORE INSERT ON tagged WHEN NEW.label = '${label}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;

export const PULL = "https://example.test/pull/7";

// Clears ranks as a file written before ranks existed would have them, so a ticket put back is placed after the queue.
export function unrank(file: string, ...ids: number[]): void {
	failOn(file, `UPDATE tickets SET rank = NULL WHERE id IN (${ids.join(", ")})`);
}

export const BAD_BODIES = ["", "   ", "\n", "\u00a0"];
