import { PLANS_SCHEMA } from "../plan-store.ts";

/** The store's file in the airport's state folder; no other code spells it. */
export const TICKET_FILE = "airport.db";
export const SCHEMA_VERSION = 3;

// `noted` is not part of `Ticket`: 1 once the holder or a session of its flight has written a note, or the holder reported done, since the claim; the note that sets
// it records the branch. A controller's `logCursor` is null until it asks for news, has news marked read or has its news started (`startNews`, by the tick's closing of an earlier tower's flights), and its `messageCursor`
// until it has news marked read; null counts as 0 for a message, and only a log cursor is seeded.
// `created`, `updated` and `claimedAt` are kept as a record for someone reading the file; no code reads them.
// `log` and `messages` ids never come back (AUTOINCREMENT): nothing deletes a row today; the key guards against a future delete handing an id a cursor has passed out again.
// A `messages` row is a flight session's message to its workspace's controller, in no ticket's name: `author` is the session's name, so its workspace is the prefix.
// A `conditions` row is a flight's condition its workspace's controller has read.
// A `waits` row says `ticket` waits for `waitsFor`, in any place; only `file` and `after` write it, and it is read only to show it, never to refuse anything.
// A `labels` row is a label's colour, written when a ticket first gets it and kept when no ticket has it any more, so a name used again keeps its colour;
// a `tagged` row says `ticket` has the label `label`. Only `file`, `label` and `colour` write them, and nothing reads them to refuse anything.
export const SCHEMA = `
CREATE TABLE tickets (
	id INTEGER PRIMARY KEY,
	repo TEXT NOT NULL,
	repoLabel TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'new',
	rank INTEGER,
	filedBy TEXT NOT NULL,
	holder TEXT,
	claimedAt INTEGER,
	branch TEXT,
	pull TEXT,
	closedAs TEXT,
	parent INTEGER,
	noted INTEGER NOT NULL DEFAULT 0,
	created INTEGER NOT NULL,
	updated INTEGER NOT NULL
);
CREATE TABLE notes (
	id INTEGER PRIMARY KEY,
	ticket INTEGER NOT NULL,
	author TEXT NOT NULL,
	body TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX notes_ticket ON notes (ticket);
CREATE INDEX tickets_parent ON tickets (parent);
CREATE TABLE sessions (key TEXT PRIMARY KEY, terminal TEXT NOT NULL, worktree TEXT, omp TEXT);
CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER, logCursor INTEGER, messageCursor INTEGER);
CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE conditions (space TEXT NOT NULL, flight TEXT NOT NULL, condition TEXT NOT NULL, PRIMARY KEY (space, flight));
CREATE INDEX log_ticket ON log (ticket);
CREATE TABLE waits (ticket INTEGER NOT NULL, waitsFor INTEGER NOT NULL, PRIMARY KEY (ticket, waitsFor));
CREATE TABLE labels (name TEXT PRIMARY KEY, colour TEXT NOT NULL);
CREATE TABLE tagged (ticket INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY (ticket, label));
${PLANS_SCHEMA}
`;
