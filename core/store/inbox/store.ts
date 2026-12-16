/**
 * The tower's inbox: threads of messages between its controller and the user, one SQLite file for every tower
 * (`<home>/threads.db`), open in many processes at once. Every operation first checks, in its own transaction, that the thread or message it
 * names is the tower's (the workspace id), so a tower never meets another's threads, except `moveSpace`, which gives a tower's threads to the id its workspace came back under.
 * Ids count up and write order is the only order. What a reader needs beyond the records (unread, waiting on the user's call,
 * in the inbox) is a query. The one state kept is the answer to an ask, on the message, so that it follows the message when it moves.
 */
import * as path from "node:path";
import { labelNames } from "../tickets/labels.ts";
import { CONTROL, unfitText } from "../../format/text.ts";
import { openStore } from "../sqlite.ts";

/** The store's file name in the airport's state folder. */
const THREADS_FILE = "threads.db";
export const inboxFile = (home: string): string => path.join(home, THREADS_FILE);
/** The name a user's write gives the wake file it touches for the tower's controller (`touchWake`, `deliveries.ts`): no session's name, which starts with the workspace id and a slash. */
export const inboxWake = (space: string): string => `inbox/${space}`;
const SCHEMA_VERSION = 1;
/** The most characters (code points) a message holds, and a subject. */
export const MAX_TEXT = 8000;
export const MAX_SUBJECT = 120;

// A thread holds at least one message. `archivedThrough` is the id of the newest message its archiver had seen (0 if never): the thread is in the inbox while a newer one exists, or one its reader has not seen (for the user also an ask that still waits on their call).
// `author` is who wrote: `controller` or `user`. `ask` is `waits` for a message that waits on the user's call and `answered` once it is; `sentNow` is 1 on a user message sent with "send now".
// `seen` is 1 once the other party has read it. A move changes the message's `thread` and adds a `moves` row, so the thread it left can show where it went and the one it joined where it came from.
const SCHEMA = `
CREATE TABLE threads (id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, subject TEXT NOT NULL, archivedThrough INTEGER NOT NULL DEFAULT 0);
CREATE INDEX threads_space ON threads (space);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, ask TEXT NOT NULL DEFAULT 'none' CHECK (ask IN ('none', 'waits', 'answered')), sentNow INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0);
CREATE INDEX messages_thread ON messages (thread);
CREATE TABLE moves (id INTEGER PRIMARY KEY AUTOINCREMENT, message INTEGER NOT NULL, fromThread INTEGER NOT NULL, toThread INTEGER NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX moves_message ON moves (message);
CREATE INDEX moves_from ON moves (fromThread);
CREATE TABLE tagged (thread INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY (thread, label));
`;

export class InboxError extends Error {}
const refused = (message: string): InboxError => new InboxError(message);
/** The inbox's one label rule, the tickets': a refusal is an `InboxError`. */
export const threadLabels = (names: string[]): string[] => labelNames(names, "thread", refused);

export type Author = "controller" | "user";
type Ask = "none" | "waits" | "answered";

export interface Message {
	id: number;
	author: Author;
	text: string;
	at: number;
	ask: Ask;
	/** Sent by the user with "send now". */
	sentNow: boolean;
	/** Read by the other party: the user for a controller's message, the controller for the user's. */
	seen: boolean;
	/** For a message moved into this thread: where it was and who moved it. */
	movedFrom?: { thread: number; subject: string; by: Author };
}

/** Where a message that stood in a thread went; `to` is where the move took it, not where the message is now. */
export interface Moved {
	message: number;
	to: { thread: number; subject: string };
	by: Author;
	at: number;
}

export interface ThreadView {
	id: number;
	subject: string;
	labels: string[];
	waits: boolean;
	/** Archived for the party that read it: out of its inbox. */
	archived: boolean;
	/** In the order written. */
	messages: Message[];
	/** In the order moved: place each by `message`, which keeps its number. */
	moved: Moved[];
}

export interface ThreadRow {
	id: number;
	subject: string;
	labels: string[];
	count: number;
	/** The newest message, so a list needs no read of each thread. */
	last: Pick<Message, "author" | "text" | "at">;
	/** It holds a message that asks for the user's call. */
	waits: boolean;
	unreadForUser: number;
	unreadForController: number;
	/** Out of the asker's inbox, by the rule `list` states. */
	archived: boolean;
}

/** A message the party it is for has not seen. */
export interface Unseen {
	id: number;
	thread: number;
	at: number;
	sentNow: boolean;
}

export interface WriteInput {
	space: string;
	author: Author;
	text: string;
	/** Appends to this thread; without it `subject` starts one. */
	thread?: number;
	subject?: string;
	/** The controller's message waits on the user's call. */
	ask?: boolean;
	/** The user's message is sent with "send now". */
	sentNow?: boolean;
}

export interface Inbox {
	/**
	 * Adds a message of 1 to `MAX_TEXT` characters after trimming, to `thread` or to a new thread of `subject` (one line of 1 to
	 * `MAX_SUBJECT`), and answers both ids. The controller's text and subject are refused when they hold a control character other
	 * than newline and tab or an `<hc>` or `<system-` tag; the user's are cleaned (carriage returns become newlines, other control characters U+FFFD) and kept.
	 * A user's message answers the asks open in its thread. A message is never stored earlier than the newest one before it in its thread, so the order written is the order in time.
	 */
	write(input: WriteInput, at: number): { thread: number; message: number };
	/** The thread with its messages in order, the markers of messages moved out, its labels and whether it is archived for `as`. It marks nothing. */
	read(space: string, thread: number, as: Author): ThreadView;
	/**
	 * The threads in `as`'s inbox, waiting ones first and then the newest message first: those with a message newer than the one
	 * archived through, and any with a message `as` has not seen (for the user also any that still waits on their call). `show` names the others
	 * (`archived`) or both (`all`). A `word` keeps the threads whose subject or a message holds it, ignoring ASCII case, and a `label` those that carry it.
	 */
	list(space: string, as: Author, filter?: { show?: "inbox" | "archived" | "all"; word?: string; label?: string }): ThreadRow[];
	/** The other party's messages `as` has not seen, oldest first. */
	unread(space: string, as: Author): Unseen[];
	/** Makes a thread of `subject` that holds only this message; refused when it is the last message of its thread. Answers the new thread's id. */
	move(space: string, message: number, subject: string, by: Author, at: number): number;
	/** The controller archives a thread through the newest message it wrote or has read and learns the mark that results (the user's, when it is higher, stands) and whether the thread stays in its inbox for a message of the user's it has not read. Refused when it has written and read nothing in it. */
	archive(space: string, thread: number): { through: number; stays: boolean };
	/** `labels` replace the thread's (as a set, lower case); `archive` is the id of the newest message seen, which raises the mark and never lowers it, and 0 brings the thread back; `answered` marks its open asks answered. */
	set(space: string, thread: number, change: { labels?: string[]; archive?: number; answered?: true }): void;
	/** Marks the given messages seen by `by`, ignoring those `by` wrote. One that is not the tower's refuses the whole call. */
	see(space: string, ids: number[], by: Author): void;
	/** Gives every thread of tower `from` to tower `to`, for a workspace that came back under a new id. */
	moveSpace(from: string, to: string): void;
	dispose(): void;
}

type StoredMessage = Omit<Message, "sentNow" | "seen" | "movedFrom"> & { sentNow: number; seen: number };
type StoredRow = Omit<ThreadRow, "labels" | "waits" | "last" | "archived"> & { newest: number; waits: number; archivedThrough: number };

const CONTROLS = new RegExp(CONTROL, "gu");
// A text is counted in code points, since `length` would count an emoji twice, and is never empty.
const lengthIn = (text: string, most: number): boolean => text !== "" && [...text].length <= most;

function unfit(what: string, text: string): void {
	const why = unfitText(text);
	if (why === "control") throw new InboxError(`${what} holds a control character or a line or paragraph separator`);
	if (why === "tag") throw new InboxError(`${what} holds an <hc> or <system- tag`);
}

function messageText(author: Author, given: string): string {
	const text = (author === "user" ? given.replace(/\r\n?/g, "\n").replace(CONTROLS, "\ufffd") : given).trim();
	if (!lengthIn(text, MAX_TEXT)) throw new InboxError(`a message needs a text of 1 to ${MAX_TEXT} characters`);
	if (author === "controller") unfit("the text", text);
	return text;
}

function subjectOf(author: Author, given: string | undefined): string {
	if (given === undefined) throw new InboxError("a new thread needs a subject");
	// A subject is one line: the user's is joined into one, the controller's is refused when it is not.
	const subject = (author === "user" ? given.replace(/\s+/g, " ").replace(CONTROLS, "\ufffd") : given).trim();
	if (!lengthIn(subject, MAX_SUBJECT) || /[\n\t]/.test(subject)) throw new InboxError(`a subject is one line of 1 to ${MAX_SUBJECT} characters`);
	if (author === "controller") unfit("the subject", subject);
	return subject;
}

// An archive never hides from a party what it has not read; an ask that waits on the user's call stays in their inbox until they answer it, read or not.
const isArchived = (row: StoredRow, as: Author): boolean => row.newest <= row.archivedThrough && (as === "controller" ? row.unreadForController : row.unreadForUser + row.waits) === 0;

export function openInbox(file: string): Inbox {
	const db = openStore(file, {
		name: THREADS_FILE,
		version: SCHEMA_VERSION,
		schema: SCHEMA,
		fail: refused,
	});

	const immediate = <T>(operation: () => T): T => db.transaction(operation).immediate();
	// A read of several statements sees one state, whatever another process writes between them.
	const snapshot = <T>(operation: () => T): T => db.transaction(operation)();
	const requireThread = (space: string, id: number): void => {
		if (!db.query("SELECT 1 FROM threads WHERE space = ? AND id = ?").get(space, id)) throw new InboxError(`no thread ${id}`);
	};
	// One row per thread of the tower, or only `thread`'s: what `list` shows, and what decides whether a thread is archived for a party.
	const rowsOf = (space: string, thread: number | null = null): StoredRow[] =>
		db
			.query<StoredRow, [string, number | null, number | null]>(
				`SELECT threads.id, threads.subject, threads.archivedThrough, COUNT(*) AS count, MAX(messages.id) AS newest,
				COALESCE(MAX(messages.ask = 'waits'), 0) AS waits,
				SUM(messages.author = 'controller' AND messages.seen = 0) AS unreadForUser,
				SUM(messages.author = 'user' AND messages.seen = 0) AS unreadForController
				FROM threads JOIN messages ON messages.thread = threads.id WHERE threads.space = ? AND (? IS NULL OR threads.id = ?) GROUP BY threads.id`,
			)
			.all(space, thread, thread);
	const labelsOf = (space: string): Map<number, string[]> => {
		const labels = new Map<number, string[]>();
		for (const { thread, label } of db.query<{ thread: number; label: string }, [string]>("SELECT thread, label FROM tagged WHERE thread IN (SELECT id FROM threads WHERE space = ?) ORDER BY label").all(space))
			labels.set(thread, [...(labels.get(thread) ?? []), label]);
		return labels;
	};
	const answerAsks = (thread: number): void => {
		db.query("UPDATE messages SET ask = 'answered' WHERE thread = ? AND ask = 'waits'").run(thread);
	};

	return {
		write({ space, author, text, thread, subject, ask, sentNow }, at) {
			if (ask && author !== "controller") throw new InboxError("only the controller asks for the user's call");
			if (sentNow && author !== "user") throw new InboxError("only the user sends now");
			if (thread !== undefined && subject !== undefined) throw new InboxError("a message to a thread takes no subject");
			const body = messageText(author, text);
			const title = thread === undefined ? subjectOf(author, subject) : undefined;
			return immediate(() => {
				if (thread !== undefined) requireThread(space, thread);
				const into =
					thread ?? db.query<{ id: number }, [string, string]>("INSERT INTO threads (space, subject) VALUES (?, ?) RETURNING id").get(space, title!)!.id;
				if (author === "user") answerAsks(into);
				// Another process may have read its clock before this one and written after: the earlier time is raised to the newest in the thread.
				const latestAt = db.query<{ at: number | null }, [number]>("SELECT MAX(at) AS at FROM messages WHERE thread = ?").get(into)!.at;
				const { id } = db
					.query<{ id: number }, [number, Author, string, number, Ask, number]>("INSERT INTO messages (thread, author, text, at, ask, sentNow) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
					.get(into, author, body, Math.max(at, latestAt ?? at), ask ? "waits" : "none", sentNow ? 1 : 0)!;
				return { thread: into, message: id };
			});
		},

		read(space, id, as) {
			return snapshot(() => {
				requireThread(space, id);
				const row = rowsOf(space, id)[0];
				const origins = new Map(
					db
						.query<{ message: number; fromThread: number; subject: string; author: Author }, [number]>(
							`SELECT moves.message, moves.fromThread, threads.subject, moves.author FROM moves JOIN threads ON threads.id = moves.fromThread
							WHERE moves.message IN (SELECT id FROM messages WHERE thread = ?) AND moves.id = (SELECT MAX(id) FROM moves AS later WHERE later.message = moves.message)`,
						)
						.all(id)
						.map((move): [number, NonNullable<Message["movedFrom"]>] => [move.message, { thread: move.fromThread, subject: move.subject, by: move.author }]),
				);
				const messages = db.query<StoredMessage, [number]>("SELECT * FROM messages WHERE thread = ? ORDER BY id").all(id);
				const moved = db
					.query<{ message: number; toThread: number; subject: string; author: Author; at: number }, [number]>(
						"SELECT moves.message, moves.toThread, threads.subject, moves.author, moves.at FROM moves JOIN threads ON threads.id = moves.toThread WHERE moves.fromThread = ? ORDER BY moves.id",
					)
					.all(id);
				return {
					id,
					subject: row.subject,
					labels: db.query<{ label: string }, [number]>("SELECT label FROM tagged WHERE thread = ? ORDER BY label").all(id).map(({ label }) => label),
					waits: row.waits === 1,
					archived: isArchived(row, as),
					messages: messages.map(({ id: messageId, author, text, at, ask, sentNow, seen }) => {
						const movedFrom = origins.get(messageId);
						return { id: messageId, author, text, at, ask, sentNow: sentNow === 1, seen: seen === 1, ...(movedFrom && { movedFrom }) };
					}),
					moved: moved.map(move => ({ message: move.message, to: { thread: move.toThread, subject: move.subject }, by: move.author, at: move.at })),
				};
			});
		},

		list(space, as, { show = "inbox", word, label } = {}) {
			const needle = word?.trim();
			if (needle !== undefined && (!lengthIn(needle, MAX_SUBJECT) || /[\n\t]/.test(needle) || CONTROL.test(needle))) throw new InboxError(`a word is one line of 1 to ${MAX_SUBJECT} characters`);
			const [tag] = label === undefined ? [] : threadLabels([label]);
			return snapshot(() => {
				const labels = labelsOf(space);
				const holding =
					needle === undefined
						? undefined
						: new Set(
								db
									.query<{ id: number }, [string, string, string]>(
										`SELECT id FROM threads WHERE space = ? AND (instr(lower(subject), lower(?)) > 0
										OR EXISTS (SELECT 1 FROM messages WHERE messages.thread = threads.id AND instr(lower(messages.text), lower(?)) > 0))`,
									)
									.all(space, needle, needle)
									.map(row => row.id),
							);
				const lasts = new Map(
					db
						.query<{ id: number } & ThreadRow["last"], [string]>(
							`SELECT messages.id, messages.author, messages.text, messages.at FROM messages JOIN threads ON threads.id = messages.thread
							WHERE threads.space = ? AND messages.id = (SELECT MAX(id) FROM messages AS later WHERE later.thread = threads.id)`,
						)
						.all(space)
						.map(({ id, ...last }): [number, ThreadRow["last"]] => [id, last]),
				);
				return rowsOf(space)
					.filter(row => show === "all" || isArchived(row, as) === (show === "archived"))
					.filter(row => (holding === undefined || holding.has(row.id)) && (tag === undefined || labels.get(row.id)?.includes(tag)))
					.sort((a, b) => b.waits - a.waits || b.newest - a.newest)
					.map(row => ({
						id: row.id,
						subject: row.subject,
						labels: labels.get(row.id) ?? [],
						count: row.count,
						last: lasts.get(row.newest)!,
						waits: row.waits === 1,
						unreadForUser: row.unreadForUser,
						unreadForController: row.unreadForController,
						archived: isArchived(row, as),
					}));
			});
		},

		unread(space, as) {
			return db
				.query<Omit<Unseen, "sentNow"> & { sentNow: number }, [string, Author]>(
					`SELECT messages.id, messages.thread, messages.at, messages.sentNow FROM messages JOIN threads ON threads.id = messages.thread
					WHERE threads.space = ? AND messages.author <> ? AND messages.seen = 0 ORDER BY messages.id`,
				)
				.all(space, as)
				.map(row => ({ ...row, sentNow: row.sentNow === 1 }));
		},

		move(space, message, subject, by, at) {
			const title = subjectOf(by, subject);
			return immediate(() => {
				const found = db
					.query<{ thread: number }, [string, number]>("SELECT messages.thread FROM messages JOIN threads ON threads.id = messages.thread WHERE threads.space = ? AND messages.id = ?")
					.get(space, message);
				if (!found) throw new InboxError(`no message ${message}`);
				const { count } = db.query<{ count: number }, [number]>("SELECT COUNT(*) AS count FROM messages WHERE thread = ?").get(found.thread)!;
				if (count < 2) throw new InboxError("a thread keeps at least one message: archive it instead");
				const { id } = db.query<{ id: number }, [string, string]>("INSERT INTO threads (space, subject) VALUES (?, ?) RETURNING id").get(space, title)!;
				db.query("UPDATE messages SET thread = ? WHERE id = ?").run(id, message);
				db.query("INSERT INTO moves (message, fromThread, toThread, author, at) VALUES (?, ?, ?, ?, ?)").run(message, found.thread, id, by, at);
				return id;
			});
		},

		archive(space, thread) {
			return immediate(() => {
				requireThread(space, thread);
				const { through } = db.query<{ through: number | null }, [number]>("SELECT MAX(id) AS through FROM messages WHERE thread = ? AND (author = 'controller' OR seen = 1)").get(thread)!;
				if (through === null) throw new InboxError("read the thread before you archive it: nothing in it is yours or read yet");
				// Both parties share the mark: one's archive must not bring the thread back into the other's inbox.
				const { archivedThrough } = db.query<{ archivedThrough: number }, [number, number]>("UPDATE threads SET archivedThrough = MAX(archivedThrough, ?) WHERE id = ? RETURNING archivedThrough").get(through, thread)!;
				return { through: archivedThrough, stays: !isArchived(rowsOf(space, thread)[0], "controller") };
			});
		},

		set(space, thread, { labels, archive, answered }) {
			const names = labels && threadLabels(labels);
			immediate(() => {
				requireThread(space, thread);
				if (names) {
					db.query("DELETE FROM tagged WHERE thread = ?").run(thread);
					for (const label of names) db.query("INSERT INTO tagged (thread, label) VALUES (?, ?)").run(thread, label);
				}
				if (archive !== undefined) {
					const { newest } = db.query<{ newest: number }, [number]>("SELECT MAX(id) AS newest FROM messages WHERE thread = ?").get(thread)!;
					if (!Number.isInteger(archive) || archive < 0 || archive > newest) throw new InboxError(`archive takes the id of the newest message seen: 0 to ${newest}`);
					db.query("UPDATE threads SET archivedThrough = IIF(? = 0, 0, MAX(archivedThrough, ?)) WHERE id = ?").run(archive, archive, thread);
				}
				if (answered) answerAsks(thread);
			});
		},

		see(space, ids, by) {
			immediate(() => {
				for (const id of new Set(ids)) {
					const found = db
						.query<{ author: Author }, [string, number]>("SELECT messages.author FROM messages JOIN threads ON threads.id = messages.thread WHERE threads.space = ? AND messages.id = ?")
						.get(space, id);
					if (!found) throw new InboxError(`no message ${id}`);
					if (found.author !== by) db.query("UPDATE messages SET seen = 1 WHERE id = ?").run(id);
				}
			});
		},

		moveSpace(from, to) {
			immediate(() => db.query("UPDATE threads SET space = ? WHERE space = ?").run(to, from));
		},

		dispose() {
			db.close();
		},
	};
}
