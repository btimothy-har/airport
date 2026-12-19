import { describe, test, afterEach } from "bun:test";
import { timeline } from "../../../store/tickets/entries.ts";
import { openTickets } from "../../../store/tickets/open.ts";
import { CLOSE_REASONS, type Label, LABEL_COLOURS, type LabelColour, type ListedTicket, type LogEntry, type LogKind, type Message, type Note, type SessionRow, type Ticket, TicketError, type Tickets, type TicketState, type WaitRef } from "../../../store/tickets/types.ts";
import { BAD_BODIES, cleanup, ERROR, scratch, STATES, variantsOf } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

// A second reading of the sheet as an in-memory model (no SQL). The store and the model get the same long random
// sequences of operations; after every step the call's outcome and everything a caller can see are compared. A failure
// names the seed and the step: set REPLAY_SEED to that seed to run it alone with every step printed.
// `repos` only reads, and what it reads is compared through `list`; the model leaves it out, as the flight plans, which no ticket operation touches. `moveController` is left out too: only a tower taking up an earlier one's id calls it, and its own test reads the row. So is `startNews`, which only the tick's closing of an earlier tower's flights calls, and whose tests read the row.
type Shelf = Omit<Tickets, "dispose" | "repos" | "plans" | "moveController" | "startNews">;
type Controller = { logCursor: number | null; messageCursor: number | null; watch: number };
type ModelLog = LogEntry & { id: number };
interface ModelState {
	tickets: Ticket[];
	notes: Note[];
	log: ModelLog[];
	messages: (Message & { id: number })[];
	sessions: Map<string, SessionRow>;
	controllers: Map<string, Controller>;
	/** What each ticket waits for, ascending; a ticket that waits for none has no entry. */
	waits: Map<number, number[]>;
	/** What each ticket has as labels, by name ascending; a ticket with none has no entry. */
	tagged: Map<number, string[]>;
	/** The colour of each label ever used; a name is never taken out, and keeps its colour while no ticket has it. */
	labels: Map<string, LabelColour>;
}
interface Operation {
	text: string;
	run(shelf: Shelf): unknown;
}
interface Dice {
	below(limit: number): number;
	chance(odds: number): boolean;
	pick<T>(items: readonly T[]): T;
}
interface Lookups {
	repos: string[];
	states: TicketState[] | undefined;
}

// 200 sequences exceeded the 60 s limit on CI; halve the count for headroom without shortening any sequence.
const SEQUENCES = 100;
const STEPS = 100;
const REPLAY_SEED: number | undefined = undefined;

const REPO_KEYS = ["/r", "/R", "/r/", "/r2", "/r_", "/r*", "/r?", "/r[2_]", "/home/o'neil/r", "/r\\b", ""];
const LABELS = ["r", "R", "other", " r ", "o'r", ""];
const SPACES = ["sp1", "Sp1", "sp1 ", "s_1", "sp?", "s*", "sp2", "controller:sp1", "o'sp", 'o"sp', "a\\b", ""];
const HOT_NAMES = ["sp1/a", "sp1/ab", "sp2/a", "controller:sp1/x", "sp1/*", "sp?/a", "sp1/[a]"];
const NAMES = [
	...HOT_NAMES,
	"SP1/A",
	"sp1/a@t1",
	"sp1/a@t2",
	"sp1/b@t1",
	" sp1/a",
	"controller:sp1",
	"controller:sp2",
	"Controller:sp1",
	" controller:sp1",
	"xcontroller:sp1",
	"controller:sp1/x",
	"Sp1/a",
	"sp1 /a",
	"xsp1/a",
	"sx1/a",
	"s_1/a",
	"S_1/a",
	"o'sp/a",
	'o"sp/a',
	"a\\b/x",
	"/flight",
	"",
];
const CONTROLLER_NAMES = ["controller:sp1", "controller:sp2", "controller:sp1/x", "controller:"];
const TERMINALS = ["t1", "t2", "T1", " t1", "t1 ", "t'1", ""];
const WORKTREES = ["/w/a", "/w/b", " /w/a ", "", "/w/o'neil"];
const OMP_IDS = ["omp-1", "omp-2", "0198-a'b"];
const TIMES = [0, 1, 500, 1_000, 1_000, 2_000, 5_000, 1_700_000_000_000];
const BRANCHES = ["b1", "b2", "feature/x", " b1", "b1 ", "  ", "B1"];
const PULLS = ["https://example.test/pull/7", "https://example.test/pull/8", " ", "pull 7"];
const TITLES = ["x", "y", " z ", "fix the login", "A  B\tC", "  padded\u00a0", "title\n", "\r\ntitle\r", "100%_ ' \" \\", "😀 emoji", "a\u2028b", "\u2028edge\u2028", "cafe\u0301"];
const BAD_TITLES = ["", "   ", "\n", "\u00a0\u00a0", "two\nlines", "carriage\rreturn", "a\r\nb"];
const BODIES = ["a body", "y", " y ", "line one\n\nline two", "crlf\r\ninside", "blanks at line end  \nnext line", "  padded  ", "\n\tindented\r\n", "UPPER  lower", "100%_ ' \" \\ 😀", "\u00a0nbsp\u00a0", "caf\u00e9 is not cafe\u0301"];
// What a message may and may not be, counted in code points after trimming.
const MESSAGES = ["x".repeat(2000), `  ${"x".repeat(2000)}\n`, "\u{1F600}".repeat(2000), "x".repeat(2001), `\n${"\u{1F600}".repeat(2001)}`];
// Names a ticket may have, names it may not, and colours that are not one of the list.
const GOOD_LABELS = ["idea", "bug", "BUG", " Idea", "improvement", "discuss", "needs-design", "a1", "x".repeat(24)];
const BAD_LABELS = ["two words", "-bug", "bug-", "big--bug", "x".repeat(25), "bad_name", "café", "\u212Aelvin", "", "  ", "😀"];
const BAD_COLOURS = ["purple", "RED", " red", "", "red "];
const REASONS = ["the flight was closed", " padded reason ", "two\nlines", "stop", "", "  ", "\n", "r".repeat(8001)];
const WATCH_SECONDS = [0, 1, 30, 120, 3600, 2 ** 31, 2 ** 32, Number.MAX_SAFE_INTEGER, 2 ** 53, 2 ** 60, 1e21, -1, 0.5, 1.5, NaN, Infinity, -Infinity];

// mulberry32: a small seeded generator, so that a failing sequence replays from its seed alone.
function fractions(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

function dice(seed: number): Dice {
	const next = fractions(seed);
	return {
		below: (limit) => Math.floor(next() * limit),
		chance: (odds) => next() < odds,
		pick: (items) => items[Math.floor(next() * items.length)]!,
	};
}

// `random` picks a new label's colour as the store's does: the model keeps its own copy of the store's generator.
function modelOf(random: () => number): { shelf: Shelf; state: ModelState } {
	const state: ModelState = { tickets: [], notes: [], log: [], messages: [], sessions: new Map(), controllers: new Map(), waits: new Map(), tagged: new Map(), labels: new Map() };
	const { tickets, notes, log, messages, sessions, controllers, waits, tagged, labels } = state;
	// The tickets whose first note since the claim is written: the holder or a session of its flight has noted, or the holder reported done (N5, N7). The store hides this mark.
	const noted = new Set<number>();

	const ticket = (id: number): Ticket => {
		const found = tickets[id - 1];
		if (!found) throw new TicketError(`no ticket #${id}`);
		return found;
	};
	const trimmed = (text: string, message: string): string => {
		const value = text.trim();
		if (value === "" || value.length > 8000) throw new TicketError(message);
		return value;
	};
	const reasonOf = (reason: string): string => {
		const value = reason.trim();
		if (value === "") throw new TicketError(ERROR.reason);
		return value;
	};
	const write = (id: number, author: string, body: string, at: number): Note => {
		const note: Note = { type: "note", id: notes.length + 1, ticket: id, author, body, at };
		notes.push(note);
		return note;
	};
	const record = (id: number, kind: LogKind, author: string, text: string, at: number): void => {
		log.push({ type: "log", id: log.length + 1, ticket: id, kind, author, text, at });
	};
	const written = (): { log: number; messages: number } => ({ log: Math.max(0, ...log.map((entry) => entry.id)), messages: messages.length });
	const conditions = new Map<string, Map<string, string>>();
	// A ticket's log in the order written.
	const logOf = (id: number): ModelLog[] => log.filter((entry) => entry.ticket === id);
	const shown = (entry: ModelLog): LogEntry => ({ type: "log", ticket: entry.ticket, kind: entry.kind, author: entry.author, text: entry.text, at: entry.at });
	// The session a ticket was handed to when the last entry written for it, whatever its time, is a hand-over; a claim or any
	// other entry written after it ends the hand-over.
	const givenTo = (id: number): string | null => {
		const written = log.findLast((entry) => entry.ticket === id);
		return written && (written.kind === "given" || written.kind === "sent back") ? written.author : null;
	};
	// The end of the ticket's timeline: its notes and its log, in the order `timeline` gives.
	const latestOf = (id: number): ListedTicket["latest"] => {
		const last = timeline({ notes: notes.filter((n) => n.ticket === id), log: logOf(id).map(shown) }).at(-1)!;
		return last.type === "note" ? { type: "note", author: last.author, at: last.at } : { type: "log", kind: last.kind, author: last.author, text: last.text, at: last.at };
	};
	// A session name is `<space>/<flight>@<terminal>`: the flight is the text between the first `/` and the last `@`. A name with no terminal names no flight.
	const flightOf = (name: string): { space: string; flight: string } | null => {
		const at = name.lastIndexOf("@");
		const slash = name.indexOf("/");
		if (at < 0) return null;
		return slash >= 0 && slash < at ? { space: name.slice(0, slash), flight: name.slice(slash + 1, at) } : { space: name.slice(0, at), flight: "" };
	};
	// A flight's session writes on what any session of its flight holds; a name with no terminal stands only for itself.
	const sameFlight = (holder: string, writer: string): boolean => {
		if (holder === writer) return true;
		const [held, writing] = [flightOf(holder), flightOf(writer)];
		return held !== null && writing !== null && held.space === writing.space && held.flight === writing.flight;
	};
	const byRank = (a: Ticket, b: Ticket): number => a.rank! - b.rank! || a.id - b.id;
	const queue = (repo: string): Ticket[] => tickets.filter((t) => t.repo === repo && t.state === "ready").sort(byRank);
	const controller = (space: string): Controller => {
		let found = controllers.get(space);
		if (!found) {
			found = { logCursor: null, messageCursor: null, watch: 30 };
			controllers.set(space, found);
		}
		return found;
	};
	// A cursor moves forward only; the store does it for `news` and `markRead`.
	const seen = (space: string, cursor: { log: number; messages: number }): void => {
		const row = controller(space);
		row.logCursor = row.logCursor === null ? cursor.log : Math.max(row.logCursor, cursor.log);
		row.messageCursor = row.messageCursor === null ? cursor.messages : Math.max(row.messageCursor, cursor.messages);
	};
	const freed = (claimed: Ticket[], author: string, reason: string, now: number, kind: "released" | "let go" = "released"): Ticket[] =>
		claimed.map((t) => {
			t.rank ??= Math.max(0, ...queue(t.repo).map((queued) => queued.rank!)) + 1;
			Object.assign(t, { state: "ready", holder: null, claimedAt: null, updated: now });
			record(t.id, kind, author, t.branch === null ? reason : `${reason}; branch ${t.branch}`, now);
			return { ...t };
		});
	const waitsFor = (id: number | undefined, after: number[]): number[] => {
		const ids = [...new Set(after)].sort((a, b) => a - b);
		for (const other of ids) {
			ticket(other);
			if (other === id) throw new TicketError(`ticket #${id} cannot wait for itself`);
		}
		return ids;
	};
	const setWaits = (id: number, ids: number[]): void => {
		if (ids.length === 0) waits.delete(id);
		else waits.set(id, ids);
	};
	const refOf = ({ id, state: s, title, closedAs }: Ticket): WaitRef => ({ id, state: s, title, closedAs });
	const labelNames = (names: string[]): string[] => {
		const trimmed = names.map((name) => name.trim());
		if (trimmed.some((name) => name.length > 24 || !/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/.test(name))) throw new TicketError(ERROR.label);
		const given = [...new Set(trimmed.map((name) => name.toLowerCase()))].sort();
		if (given.length > 8) throw new TicketError(ERROR.labelMax);
		return given;
	};
	const setLabels = (id: number, names: string[]): void => {
		for (const name of names) if (!labels.has(name)) labels.set(name, LABEL_COLOURS[Math.min(Math.floor(random() * LABEL_COLOURS.length), LABEL_COLOURS.length - 1)]!);
		if (names.length === 0) tagged.delete(id);
		else tagged.set(id, names);
	};
	const labelsOf = (id: number): Label[] => (tagged.get(id) ?? []).map((name) => ({ name, colour: labels.get(name)! }));

	const shelf: Shelf = {
		file({ repo, repoLabel, title, body, by, parent, after = [], labels: named = [] }, now) {
			const line = title.trim();
			if (line === "" || line.length > 120 || /[\n\r]/.test(line)) throw new TicketError(ERROR.title);
			const text = trimmed(body, ERROR.body);
			const names = labelNames(named);
			let under: number | undefined;
			if (parent !== undefined) {
				const target = ticket(parent);
				if (target.repo !== repo) throw new TicketError(`ticket #${parent} is in another place`);
				const placing = target.parent === undefined ? target : ticket(target.parent);
				if (placing.state === "closed") throw new TicketError(`ticket #${placing.id} is closed`);
				under = placing.id;
			}
			const waited = waitsFor(undefined, after);
			const filed: Ticket = {
				id: tickets.length + 1,
				repo,
				repoLabel,
				title: line,
				body: text,
				state: "new",
				rank: null,
				filedBy: by,
				holder: null,
				claimedAt: null,
				branch: null,
				pull: null,
				closedAs: null,
				created: now,
				updated: now,
				...(under !== undefined && { parent: under }),
			};
			tickets.push(filed);
			setWaits(filed.id, waited);
			setLabels(filed.id, names);
			record(filed.id, "filed", by, "", now);
			return { ...filed };
		},

		ready(repo, ids, author, now) {
			if (ids.length === 0) throw new TicketError(ERROR.readyEmpty);
			const given = [...new Set(ids)].map((id) => {
				const t = ticket(id);
				if (t.state !== "new" && t.state !== "ready") throw new TicketError(`ticket #${id} is ${t.state}`);
				if (t.repo !== repo) throw new TicketError(`ticket #${id} is in another place`);
				return t;
			});
			const fresh = given.filter((t) => t.state === "new");
			[...given, ...queue(repo).filter((t) => !given.includes(t))].forEach((t, place) => {
				if (t.state !== "ready" || t.rank !== place + 1) Object.assign(t, { state: "ready", rank: place + 1, updated: now });
			});
			for (const t of fresh) record(t.id, "promoted", author, "", now);
			return given.map((t) => ({ ...t }));
		},

		claim(id, holder, now, takes) {
			const t = ticket(id);
			if (t.state === "closed" || t.state === "new") throw new TicketError(`ticket #${id} is ${t.state}`);
			if (t.state === "claimed" && t.holder === holder) return { ...t };
			if (t.holder !== null && t.holder !== holder && !takes?.(t.holder) && givenTo(id) !== holder) {
				throw new TicketError(t.state === "done" ? `ticket #${id} was reported done by ${t.holder}` : `ticket #${id} is held by ${t.holder}`);
			}
			Object.assign(t, { state: "claimed", holder, claimedAt: now, updated: now });
			noted.delete(id);
			record(id, "claimed", holder, "", now);
			return { ...t };
		},

		give(id, to, back, text, now, seen) {
			const t = ticket(id);
			// Recorded for a ticket nobody holds, the holder seen before the tell, or a session of `to`'s flight: the holder starts with `to` up to and including its last `@`.
			const mine = t.holder === null || t.holder === seen || t.holder.startsWith(to.slice(0, to.lastIndexOf("@") + 1));
			if (t.state === "closed" || !mine) return { recorded: false, ticket: { ...t } };
			record(id, back ? "sent back" : "given", to, text.trim(), now);
			return { recorded: true, ticket: { ...t } };
		},

		note(id, author, body, now, branch) {
			const text = trimmed(body, ERROR.noteBody);
			const t = ticket(id);
			if (author.startsWith("controller:")) {
				if (t.state === "closed") throw new TicketError(`ticket #${id} is closed`);
			} else {
				if (t.state !== "claimed" && t.state !== "done") throw new TicketError(`ticket #${id} is ${t.state}`);
				// The holder is the author, or a session of the author's flight when the author names a terminal.
				if (t.holder === null || !sameFlight(t.holder, author)) throw new TicketError(`ticket #${t.id} is held by ${t.holder}`);
				if (!noted.has(id) && branch) t.branch = branch;
				noted.add(id);
			}
			t.updated = now;
			return write(id, author, text, now);
		},

		message(author, text, now) {
			const value = text.trim();
			if (value === "" || [...value].length > 2000) throw new TicketError(ERROR.messageBody);
			messages.push({ id: messages.length + 1, author, text: value, at: now });
			return { author, text: value, at: now };
		},

		done(ids, holder, body, where, now) {
			if (ids.length === 0) throw new TicketError(ERROR.doneEmpty);
			const text = trimmed(body, ERROR.noteBody);
			const given = [...new Set(ids)].map((id) => {
				const t = ticket(id);
				if (t.state !== "claimed" && t.state !== "done") throw new TicketError(`ticket #${id} is ${t.state}`);
				if (t.holder !== holder) throw new TicketError(`ticket #${id} is held by ${t.holder}`);
				return t;
			});
			for (const t of given) {
				Object.assign(t, { state: "done", updated: now });
				const pull = where.pull?.trim();
				if (pull) t.pull = pull;
				if (where.branch) t.branch = where.branch;
				noted.add(t.id);
				write(t.id, holder, text, now);
				record(t.id, "done", holder, "", now);
			}
			return given.map((t) => ({ ...t }));
		},

		release(id, holder, author, reason, now) {
			const text = reasonOf(reason);
			const t = ticket(id);
			return freed(t.state === "claimed" && t.holder === holder ? [t] : [], author, text, now);
		},

		letGo(id, session, reason, branch, now) {
			const text = trimmed(reason, ERROR.letGoReason);
			const t = ticket(id);
			if (t.state !== "claimed" && t.state !== "done") throw new TicketError(`ticket #${id} is ${t.state}`);
			if (t.holder === null || !t.holder.startsWith(session.slice(0, session.lastIndexOf("@") + 1))) throw new TicketError(`ticket #${id} is held by ${t.holder}`);
			if (t.branch === null) t.branch = branch || null;
			return freed([t], session, text, now, "let go")[0]!;
		},

		releaseAll(holder, author, reason, now) {
			const text = reasonOf(reason);
			return freed(tickets.filter((t) => t.state === "claimed" && t.holder === holder), author, text, now);
		},

		closeTicket(id, author, as, now) {
			const t = ticket(id);
			if (t.state === "closed") throw new TicketError(`ticket #${id} is closed`);
			const open = tickets.filter((u) => u.parent === id && u.state !== "closed");
			if (open.length > 0) throw new TicketError(`ticket #${id} has open tickets under it: ${open.map((u) => `#${u.id}`).join(", ")}`);
			Object.assign(t, { state: "closed", closedAs: as, updated: now });
			record(id, "closed", author, as, now);
			return { ...t };
		},

		under(ids, parent, now) {
			if (ids.length === 0) throw new TicketError(ERROR.underEmpty);
			const given = [...new Set(ids)].map(ticket);
			if (parent !== null) {
				const target = ticket(parent);
				if (given.includes(target)) throw new TicketError(`ticket #${parent} cannot be under itself`);
				if (target.parent !== undefined) {
					throw new TicketError(`ticket #${parent} is under #${target.parent}: a ticket under a parent has none under itself`);
				}
				const abroad = given.find((t) => t.repo !== target.repo);
				if (abroad) throw new TicketError(`ticket #${abroad.id} is in another place`);
				const holding = given.find((t) => tickets.some((u) => u.parent === t.id));
				if (holding) throw new TicketError(`ticket #${holding.id} has tickets under it`);
				if (target.state === "closed" && given.some((t) => t.state !== "closed")) throw new TicketError(`ticket #${parent} is closed`);
			}
			for (const t of given) {
				if ((t.parent ?? null) === parent) continue;
				if (parent === null) delete t.parent;
				else t.parent = parent;
				t.updated = now;
			}
			return given.map((t) => ({ ...t }));
		},

		after(id, after, now) {
			const t = ticket(id);
			const ids = waitsFor(id, after);
			if ((waits.get(id) ?? []).join() !== ids.join()) {
				setWaits(id, ids);
				t.updated = now;
			}
			return ids.map((other) => refOf(ticket(other)));
		},

		label(id, names, now) {
			const given = labelNames(names);
			const t = ticket(id);
			if ((tagged.get(id) ?? []).join() !== given.join()) {
				setLabels(id, given);
				t.updated = now;
			}
			return labelsOf(id);
		},

		colour(name, colour) {
			const given = labelNames([name])[0]!;
			if (!LABEL_COLOURS.includes(colour)) throw new TicketError(ERROR.colour);
			if (!labels.has(given)) throw new TicketError("no label by that name");
			labels.set(given, colour);
			return { name: given, colour };
		},

		labelsInUse(repos) {
			return [...labels.keys()].sort().flatMap((name) => {
				const open = tickets.filter((t) => t.state !== "closed" && repos.includes(t.repo) && tagged.get(t.id)?.includes(name)).length;
				return open > 0 ? [{ name, colour: labels.get(name)!, open }] : [];
			});
		},

		get(id) {
			const t = ticket(id);
			const above = t.parent === undefined ? undefined : ticket(t.parent);
			return {
				...t,
				notes: notes.filter((n) => n.ticket === id),
				log: logOf(id).map(shown),
				children: tickets.filter((u) => u.parent === id).map(({ id: child, state, title }) => ({ id: child, state, title })),
				...(above && { above: { id: above.id, state: above.state, title: above.title } }),
				after: (waits.get(id) ?? []).map((other) => refOf(ticket(other))),
				labels: labelsOf(id),
			};
		},

		list(repos, states) {
			const listed = tickets.filter((t) => repos.includes(t.repo) && (!states || states.includes(t.state)));
			return [...listed.filter((t) => t.state === "ready").sort(byRank), ...listed.filter((t) => t.state !== "ready")].map((t) => {
				const below = tickets.filter((u) => u.parent === t.id);
				const open = (waits.get(t.id) ?? []).filter((other) => ticket(other).state !== "closed");
				const marked = labelsOf(t.id);
				return {
					...t,
					latest: latestOf(t.id),
					...(below.length > 0 && { under: { all: below.length, closed: below.filter((u) => u.state === "closed").length } }),
					...(open.length > 0 && { openAfter: open }),
					...(marked.length > 0 && { labels: marked }),
				};
			});
		},

		handedTo(id) {
			return givenTo(id);
		},

		assigned(session) {
			return tickets.filter((t) => t.state !== "claimed" && t.state !== "closed" && givenTo(t.id) === session).map((t) => t.id);
		},

		placesFiledBy(author) {
			const places = new Map<string, { key: string; label: string }>();
			for (const t of tickets) {
				if (t.filedBy === author && !places.has(t.repo)) places.set(t.repo, { key: t.repo, label: t.repoLabel });
			}
			return [...places.values()];
		},

		register({ key, terminal }) {
			sessions.delete(key);
			sessions.set(key, { key, terminal, worktree: null });
		},

		place(key, terminal, worktree) {
			const row = sessions.get(key);
			if (row && row.terminal === terminal) row.worktree = worktree;
		},

		identify(key, terminal, omp) {
			const row = sessions.get(key);
			if (row && row.terminal === terminal) row.omp = omp;
		},

		sessionRow(key) {
			const row = sessions.get(key);
			return row && { ...row };
		},

		sessionRows(prefix) {
			return [...sessions.values()].filter((row) => row.key.startsWith(prefix)).reverse().map((row) => ({ ...row }));
		},

		forgetSessions(prefix) {
			for (const key of [...sessions.keys()]) if (key.startsWith(prefix)) sessions.delete(key);
		},

		news(space, repos) {
			const newest = written();
			const { logCursor, messageCursor } = controller(space);
			const own = `${space}/`;
			// A null message cursor counts as 0 and is never started, so a space hears the messages sent before its first ask.
			const sent = messages.filter((m) => m.id > (messageCursor ?? 0) && m.author.startsWith(own));
			// A space's first ask starts its log cursor at the newest entry: it hears none from before.
			if (logCursor === null) seen(space, { log: newest.log, messages: 0 });
			const happened =
				logCursor === null
					? []
					: log
							.filter(
								(entry) =>
									entry.id > logCursor &&
									ticket(entry.ticket).state !== "closed" &&
									((["done", "released", "let go", "filed"].includes(entry.kind) && entry.author.startsWith(own)) ||
										(entry.kind === "filed" && !entry.author.startsWith("controller:") && repos.includes(ticket(entry.ticket).repo))),
							);
			return { entries: happened.map((entry) => ({ ...shown(entry), id: entry.id })), messages: sent, cursor: newest };
		},

		readConditions(space) {
			return new Map(conditions.get(space));
		},

		markRead(space, cursor, read) {
			seen(space, cursor);
			const flights = conditions.get(space) ?? new Map<string, string>();
			for (const [flight, condition] of read) flights.set(flight, condition);
			conditions.set(space, flights);
		},

		forgetConditions(space, cleared) {
			const flights = conditions.get(space);
			for (const [flight, condition] of cleared) if (flights?.get(flight) === condition) flights.delete(flight);
		},

		watch(space) {
			return controllers.get(space)?.watch ?? 30;
		},

		setWatch(space, seconds) {
			if (!Number.isInteger(seconds) || seconds < 0) throw new TicketError(ERROR.watch);
			controller(space).watch = seconds;
		},
	};
	return { shelf, state };
}

// Values shortened for the failure message: a string over the width shows its start and its length.
function printable(value: unknown, width = 40): string {
	if (typeof value === "string") {
		return value.length > width ? `${JSON.stringify(value.slice(0, width))}…(${value.length} characters)` : JSON.stringify(value);
	}
	if (value instanceof Map) return `Map(${printable([...value], width)})`;
	if (Array.isArray(value)) return `[${value.map((item) => printable(item, width)).join(", ")}]`;
	if (value && typeof value === "object") {
		return `{ ${Object.entries(value).map(([key, item]) => `${key}: ${printable(item, width)}`).join(", ")} }`;
	}
	return String(value);
}

// What the five operations typed void return is left open by the sheet, so it is not compared.
function operationOf<Name extends keyof Shelf>(name: Name, ...args: Parameters<Shelf[Name]>): Operation {
	return {
		text: `${name}(${args.map((arg) => printable(arg)).join(", ")})`,
		run: (shelf) => {
			const value = (shelf[name] as unknown as (...given: unknown[]) => unknown).apply(shelf, args);
			return ["register", "place", "setWatch", "forgetSessions", "markRead", "forgetConditions"].includes(name) ? undefined : value;
		},
	};
}

function drawsFor(random: Dice, state: ModelState): { operation(): Operation; lookups(): Lookups } {
	const { chance, pick } = random;
	const { tickets } = state;
	// Each sequence works with a few names, some repositories and some spaces: the same holder then meets the same
	// tickets, queues and controllers again and again.
	const hot = pick(HOT_NAMES);
	const cast = [hot, pick(variantsOf(hot)), pick(NAMES)];
	const name = (): string => (chance(0.8) ? pick(cast) : pick(NAMES));
	const conditionKey = (): string => `${pick(["f1", "f2", "f3"])}@${pick(TERMINALS)}`;
	const conditionsOf = (): Map<string, string> => new Map(Array.from({ length: random.below(4) }, (): [string, string] => [conditionKey(), pick(["ended", "blocked", "error"])]));
	const filer = (): string => (chance(0.5) ? name() : pick(CONTROLLER_NAMES));
	const keys = ["/r", ...Array.from({ length: 1 + random.below(3) }, () => pick(REPO_KEYS))];
	const spaces = chance(0.5) ? SPACES : [pick(cast).split("/")[0]!, pick(SPACES)];
	const repoKey = (): string => (chance(0.4) ? "/r" : pick(keys));
	// A repository key, now and then a near miss of it (case, a blank, a trailing slash, one more character).
	const nearRepo = (repo: string): string =>
		chance(0.2) ? pick([...variantsOf(repo), repo.endsWith("/") ? repo.slice(0, -1) : `${repo}/`]) : repo;
	const repoOfTicket = (): string => (tickets.length > 0 ? pick(tickets).repo : repoKey());
	const time = (): number => pick(TIMES);
	const maybe = (pool: readonly string[]): string | undefined => (chance(0.4) ? undefined : chance(0.15) ? "" : pick(pool));
	const anyId = (): number => random.below(tickets.length + 2);
	// Now and then the ticket of the last call again: histories on one ticket get long.
	let focus = 0;
	const idWhere = (fits: (t: Ticket) => boolean): number => {
		const fit = tickets.filter(fits);
		const near = fit.find((t) => t.id === focus);
		focus = near && chance(0.5) ? near.id : fit.length > 0 && chance(0.75) ? pick(fit).id : anyId();
		return focus;
	};
	const idsWhere = (fits: (t: Ticket) => boolean): number[] =>
		Array.from({ length: chance(0.08) ? 0 : 1 + random.below(4) }, () => idWhere(fits));
	// A name, now and then a near miss of it (case, a blank, one more character) or another name.
	const nameLike = (held: string): string => {
		const roll = random.below(100);
		return roll < 70 ? held : roll < 85 ? pick(variantsOf(held)) : name();
	};
	const holderOf = (id: number): string => tickets[id - 1]?.holder ?? name();
	const holderAny = (): string => {
		const held = tickets.filter((t) => t.holder !== null);
		return held.length > 0 ? pick(held).holder! : name();
	};
	// Values at and next to a limit, counted in UTF-16 units: padding that trims away, and characters of one unit
	// (long in bytes) or of two (short in code points).
	const atLimit = (limit: number): string =>
		pick([
			"x".repeat(limit),
			"x".repeat(limit + 1),
			` ${"x".repeat(limit)}\n`,
			`\u00a0${"x".repeat(limit + 1)} `,
			"😀".repeat(limit / 2),
			"😀".repeat(limit / 2 + 1),
			"é".repeat(limit),
			"é".repeat(limit + 1),
		]);
	const textOf = (good: readonly string[], bad: readonly string[], limit: number): string =>
		chance(0.1) ? atLimit(limit) : chance(0.12) ? pick(bad) : pick(good);
	const reposOf = (): string[] => Array.from({ length: random.below(4) }, () => (chance(0.6) ? nearRepo(repoOfTicket()) : repoKey()));
	const statesOf = (): TicketState[] | undefined => (chance(0.5) ? undefined : Array.from({ length: random.below(4) }, () => pick(STATES)));
	const reported = (): { pull?: string; branch?: string } => (chance(0.2) ? {} : { pull: maybe(PULLS), branch: maybe(BRANCHES) });
	// A few names, so that labels meet the same tickets again; now and then padded, one that is refused, or eight to ten at once.
	const padded = (label: string): string => (chance(0.2) ? ` ${label} ` : label);
	const labelsFor = (): string[] => {
		const names = chance(0.06)
			? Array.from({ length: 8 + random.below(3) }, (_, n) => `l${n}`)
			: Array.from({ length: random.below(4) }, () => pick(GOOD_LABELS));
		if (chance(0.08)) names.push(pick(BAD_LABELS));
		return names.map(padded);
	};
	const queued = (t: Ticket): boolean => t.state === "new" || t.state === "ready";
	const working = (t: Ticket): boolean => t.state === "claimed" || t.state === "done";

	const shares: [number, () => Operation][] = [
		[
			16,
			() => {
				const repo = repoKey();
				const kin = tickets.filter((t) => t.repo === repo);
				// Now and then under a ticket: one of the same repository mostly, and now and then one that is not or does not exist.
				const parent = chance(0.35) ? (kin.length > 0 && chance(0.8) ? pick(kin).id : anyId()) : undefined;
				return operationOf(
					"file",
					{ repo, repoLabel: pick(LABELS), title: textOf(TITLES, BAD_TITLES, 120), body: textOf(BODIES, BAD_BODIES, 8000), by: name(), ...(parent !== undefined && { parent }), ...(chance(0.25) && { after: idsWhere(() => true) }), ...(chance(0.3) && { labels: labelsFor() }) },
					time(),
				);
			},
		],
		[
			10,
			() => {
				// Two ready tickets of one rank (a released ticket keeps its rank) are worth a queue call.
				const tied = tickets.find((t) => t.state === "ready" && tickets.some((u) => u !== t && u.state === "ready" && u.repo === t.repo && u.rank === t.rank));
				const home = tied && chance(0.5) ? tied.repo : chance(0.7) ? repoOfTicket() : repoKey();
				return operationOf("ready", nearRepo(home), idsWhere((t) => queued(t) && t.repo === home), filer(), time());
			},
		],
		[
			10,
			() => {
				const ready = chance(0.4);
				const id = idWhere((t) => (ready ? t.state === "ready" : t.state !== "closed"));
				const handedTo = state.log.findLast((entry) => entry.ticket === id && (entry.kind === "given" || entry.kind === "sent back"))?.author;
				const holder = handedTo !== undefined && chance(0.4) ? handedTo : chance(0.5) ? nameLike(holderAny()) : name();
				return operationOf("claim", id, holder, time(), pick([undefined, () => true, () => false]));
			},
		],
		[
			4,
			() => {
				const id = idWhere(() => true);
				return operationOf("give", id, name(), chance(0.3), pick(["", "  ", " start with the tests ", "two\nlines"]), time(), pick([null, holderOf(id), holderOf(id), name()]));
			},
		],
		[
			5,
			() => {
				const id = idWhere(working);
				const held = holderOf(id);
				// Now and then another session of the holder's flight.
				const session = chance(0.3) && held.includes("@") ? `${held.slice(0, held.lastIndexOf("@") + 1)}${pick(TERMINALS)}` : nameLike(held);
				return operationOf("letGo", id, session, pick(REASONS), maybe(BRANCHES), time());
			},
		],
		[
			16,
			() => {
				const id = idWhere(working);
				const held = holderOf(id);
				// Now and then another session of the holder's flight, as for `letGo`.
				const session = chance(0.3) && held.includes("@") ? `${held.slice(0, held.lastIndexOf("@") + 1)}${pick(TERMINALS)}` : nameLike(held);
				const author = chance(0.3) ? pick(chance(0.5) ? CONTROLLER_NAMES : NAMES) : session;
				return operationOf("note", id, author, textOf(BODIES, BAD_BODIES, 8000), time(), maybe(BRANCHES));
			},
		],
		[
			10,
			() => {
				const holder = holderAny();
				const ids = idsWhere((t) => working(t) && t.holder === holder);
				return operationOf("done", ids, nameLike(holder), textOf(BODIES, BAD_BODIES, 8000), reported(), time());
			},
		],
		[
			6,
			() => {
				const ranked = chance(0.6);
				const id = idWhere((t) => t.state === "claimed" && (!ranked || t.rank !== null));
				return operationOf("release", id, nameLike(holderOf(id)), chance(0.5) ? name() : pick(CONTROLLER_NAMES), pick(REASONS), time());
			},
		],
		[4, () => operationOf("releaseAll", nameLike(holderAny()), chance(0.5) ? name() : pick(CONTROLLER_NAMES), pick(REASONS), time())],
		[2, () => operationOf("closeTicket", idWhere((t) => t.state !== "closed"), filer(), pick(CLOSE_REASONS), time())],
		[
			6,
			() => {
				const parent = chance(0.2) ? null : idWhere((t) => t.parent === undefined);
				const home = parent === null ? undefined : tickets[parent - 1]?.repo;
				return operationOf("under", idsWhere((t) => t.id !== parent && (home === undefined || t.repo === home)), parent, time());
			},
		],
		[
			4,
			() => {
				const id = idWhere(() => true);
				return operationOf("after", id, idsWhere((t) => t.id !== id), time());
			},
		],
		[
			6,
			() => operationOf("label", idWhere(() => true), labelsFor(), time()),
		],
		[
			3,
			() => {
				const known = [...state.labels.keys()];
				const label = known.length > 0 && chance(0.8) ? pick(known) : pick([...GOOD_LABELS, ...BAD_LABELS]);
				return operationOf("colour", padded(label), (chance(0.12) ? pick(BAD_COLOURS) : pick(LABEL_COLOURS)) as LabelColour);
			},
		],
		[4, () => operationOf("register", { key: name(), terminal: pick(TERMINALS) })],
		[
			4,
			() => {
				const rows = [...state.sessions.values()];
				const row = rows.length > 0 && chance(0.6) ? pick(rows) : { key: name(), terminal: pick(TERMINALS) };
				return operationOf("place", row.key, chance(0.8) ? row.terminal : pick(TERMINALS), pick(WORKTREES));
			},
		],
		[
			2,
			() => {
				const rows = [...state.sessions.values()];
				const row = rows.length > 0 && chance(0.6) ? pick(rows) : { key: name(), terminal: pick(TERMINALS) };
				return operationOf("identify", row.key, chance(0.8) ? row.terminal : pick(TERMINALS), pick(OMP_IDS));
			},
		],
		[6, () => operationOf("news", pick(spaces), reposOf())],
		[
			4,
			() => {
				const space = pick(spaces);
				const row = state.controllers.get(space);
				const newestLog = Math.max(0, ...state.log.map((entry) => entry.id));
				// 0, below, at and above what the controller has stored and what the store has written, and now and then far above
				const cursorOf = (stored: number, written: number): number =>
					chance(0.05) ? 2 ** 40 : pick([0, 0, stored, Math.max(0, stored - 1), stored + 1, written, written + 1, random.below(written + 3)]);
				return operationOf("markRead", space, { log: cursorOf(row?.logCursor ?? 0, newestLog), messages: cursorOf(row?.messageCursor ?? 0, state.messages.length) }, conditionsOf());
			},
		],
		[6, () => operationOf("message", name(), pick([...BODIES, ...BAD_BODIES, ...MESSAGES]), time())],
		[3, () => operationOf("setWatch", pick(spaces), pick(WATCH_SECONDS))],
		[1, () => operationOf("readConditions", pick(spaces))],
		[3, () => operationOf("markRead", pick(spaces), { log: random.below(state.log.length + 2), messages: random.below(state.messages.length + 2) }, conditionsOf())],
		[3, () => operationOf("forgetConditions", pick(spaces), conditionsOf())],
		[2, () => operationOf("get", anyId())],
		[2, () => operationOf("list", reposOf(), statesOf())],
		[1, () => operationOf("sessionRow", name())],
		[1, () => operationOf("forgetSessions", chance(0.5) ? name() : `${pick(spaces)}/`)],
		[1, () => operationOf("watch", pick(spaces))],
	];
	// Each sequence leans on some operations more than on others, and files only so many tickets (the first share is
	// `file`): fewer tickets get more operations each, and so reach the rarer histories.
	const capacity = 2 + random.below(9);
	const weights = shares.map(([share]) => share * (1 + random.below(4)));
	const total = weights.reduce((sum, weight) => sum + weight, 0);

	return {
		operation() {
			for (;;) {
				let draw = random.below(total);
				const index = weights.findIndex((weight) => (draw -= weight) < 0);
				if (index > 0 || tickets.length < capacity) return shares[index]![1]();
			}
		},
		lookups: () => ({ repos: reposOf(), states: statesOf() }),
	};
}

function outcomeOf(run: () => unknown): { value: unknown } | { refused: string } {
	try {
		return { value: run() };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { refused: error instanceof TicketError ? message : `not a TicketError: ${message}` };
	}
}

// Everything a caller can see of the store, one entry per call. `count` tickets exist, so ticket count + 1 is refused.
function everythingVisible(shelf: Shelf, count: number, lookups: Lookups): Map<string, unknown> {
	const view = new Map<string, unknown>();
	const look = (label: string, run: () => unknown): void => {
		view.set(label, outcomeOf(run));
	};
	for (let id = 1; id <= count + 1; id++) look(`get(${id})`, () => shelf.get(id));
	look("list over every key", () => shelf.list(REPO_KEYS));
	look(`list(${printable(lookups.repos)}, ${printable(lookups.states)})`, () => shelf.list(lookups.repos, lookups.states));
	for (const key of NAMES) look(`assigned(${printable(key)})`, () => shelf.assigned(key));
	for (let id = 1; id <= count + 1; id++) look(`handedTo(${id})`, () => shelf.handedTo(id));
	for (const key of NAMES) look(`sessionRow(${printable(key)})`, () => shelf.sessionRow(key));
	for (const prefix of [...NAMES, ...SPACES.map((space) => `${space}/`)]) look(`sessionRows(${printable(prefix)})`, () => shelf.sessionRows(prefix));
	for (const author of NAMES) look(`placesFiledBy(${printable(author)})`, () => shelf.placesFiledBy(author));
	for (const space of SPACES) look(`watch(${printable(space)})`, () => shelf.watch(space));
	for (const space of SPACES) look(`readConditions(${printable(space)})`, () => shelf.readConditions(space));
	look("labelsInUse(every key)", () => shelf.labelsInUse(REPO_KEYS));
	look(`labelsInUse(${printable(lookups.repos)})`, () => shelf.labelsInUse(lookups.repos));
	return view;
}

// The first place where the store's value and the model's differ, as a path into the value. Objects are compared by
// their own fields, whatever class they have; a field that holds undefined is not the same as no field.
function firstDifference(store: unknown, model: unknown, path: string): string | undefined {
	const here = (): string => `${path}: the store has ${printable(store, 200)}, the model ${printable(model, 200)}`;
	if (store instanceof Map && model instanceof Map) {
		const byKey = (map: Map<string, unknown>): [string, unknown][] => [...map].sort(([a], [b]) => (a < b ? -1 : 1));
		return firstDifference(byKey(store), byKey(model), path);
	}
	if (!(store && model && typeof store === "object" && typeof model === "object") || Array.isArray(store) !== Array.isArray(model)) {
		return Object.is(store, model) ? undefined : here();
	}
	for (const key of new Set([...Object.keys(store), ...Object.keys(model)])) {
		if (Object.hasOwn(store, key) !== Object.hasOwn(model, key)) return here();
		const found = firstDifference(Reflect.get(store, key), Reflect.get(model, key), `${path}.${key}`);
		if (found !== undefined) return found;
	}
	return undefined;
}

function expectSame(context: string, store: unknown, model: unknown): void {
	const found = firstDifference(store, model, "");
	if (found !== undefined) throw new Error(`${context}\n  differs at ${found}`);
}

// A ticket under a parent has nothing under it, its parent has no parent and is in its repository, and a ticket that is not closed is never under a closed one; read through the store alone.
function relationHolds(store: Shelf, count: number, context: string): void {
	for (let id = 1; id <= count; id++) {
		const ticket = store.get(id);
		if (ticket.parent === undefined) continue;
		const parent = store.get(ticket.parent);
		const broken =
			ticket.children.length > 0 ? "has a parent and tickets under it"
			: parent.parent !== undefined ? "is under a ticket that has a parent"
			: parent.repo !== ticket.repo ? "is under a ticket of another repository"
			: ticket.state !== "closed" && parent.state === "closed" ? "is not closed and is under a closed parent"
			: undefined;
		if (broken) throw new Error(`${context}\n  afterwards ticket #${id} ${broken}`);
	}
}

function runSequence(seed: number, steps: number, trace: boolean): void {
	const random = dice(seed);
	const { shelf: model, state } = modelOf(fractions(seed));
	const draws = drawsFor(random, state);
	const store = openTickets(scratch(), fractions(seed));
	try {
		for (let step = 1; step <= steps; step++) {
			const operation = draws.operation();
			const context = `seed ${seed}, step ${step}, ${operation.text}`;
			const answer = outcomeOf(() => operation.run(store));
			if (trace) console.log(`${context} -> ${printable(answer, 80)}`);
			expectSame(context, answer, outcomeOf(() => operation.run(model)));
			const lookups = draws.lookups();
			const expected = everythingVisible(model, state.tickets.length, lookups);
			for (const [label, view] of everythingVisible(store, state.tickets.length, lookups)) {
				expectSame(`${context}\n  afterwards ${label}`, view, expected.get(label));
			}
			relationHolds(store, state.tickets.length, context);
		}
	} finally {
		store.dispose();
	}
}

describe("a model of the sheet, run beside the store", () => {
	test(`agrees with the store over ${SEQUENCES} random sequences of ${STEPS} steps`, () => {
		if (REPLAY_SEED !== undefined) return runSequence(REPLAY_SEED, STEPS, true);
		for (let seed = 1; seed <= SEQUENCES; seed++) runSequence(seed, STEPS, false);
	}, 60_000);
});
