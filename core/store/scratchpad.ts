/**
 * The controller's scratchpad: an append-only log of what a controller needs to remember, one SQLite file for every tower
 * (`<home>/scratchpad.db`), open in many processes at once. Every statement is filtered by the tower, the workspace id, so a
 * tower never meets another's entries, except `move`, which gives a tower's entries to the id its workspace came back under. An entry's text, evidence and time never change and nothing is deleted: `strike` sets `struck` once.
 */
import { openStore } from "./sqlite.ts";

/** The store's file in the airport's state folder; no other code spells it. */
export const SCRATCHPAD_FILE = "scratchpad.db";
const SCHEMA_VERSION = 1;
/** The most characters (code points) an entry's text holds. */
export const MAX_ENTRY_LENGTH = 1000;
/** The most characters (code points) an entry's evidence holds. */
export const MAX_EVIDENCE_LENGTH = 3000;
/** The most entries that stand (are not struck) in one tower. */
export const MAX_STANDING = 50;
/** What `find` shows unless given a limit, and at most; `get` shows at most `MAX_GET`, a search text is at most `MAX_QUERY` characters and a strike's reason at most `MAX_REASON`. */
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;
export const MAX_GET = 10;
const MAX_QUERY = 200;
export const MAX_REASON = 200;

// `id` is the file's one counter, for every tower (AUTOINCREMENT, so a number never comes back): a tower's numbers have gaps where another wrote.
// `struck` is the time of the strike and `reason` the words given with it, both null while the entry stands. `evidence` is null when the entry has none.
const SCHEMA = `
CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, standingRule INTEGER NOT NULL DEFAULT 0, struck INTEGER, reason TEXT, evidence TEXT);
CREATE INDEX entries_space ON entries (space);
`;

export class ScratchpadError extends Error {}

export interface Entry {
	id: number;
	space: string;
	text: string;
	at: number;
	standingRule: boolean;
	/** When it was struck, and why; null while it stands. */
	struck: number | null;
	reason: string | null;
	/** What supports the entry (what was said, and by whom), written with it; null when it has none. */
	evidence: string | null;
}
type StoredEntry = Omit<Entry, "standingRule"> & { standingRule: number };
const toEntry = (row: StoredEntry): Entry => ({ ...row, standingRule: row.standingRule === 1 });

export interface Found {
	entries: Entry[];
	/** How many more matched than `entries` shows. */
	more: number;
}

export interface Scratchpad {
	/** Adds an entry of 1 to `MAX_ENTRY_LENGTH` characters after trimming, with `evidence` of 1 to `MAX_EVIDENCE_LENGTH` when given, refused while `MAX_STANDING` entries of the tower stand. */
	write(space: string, text: string, standingRule: boolean, now: number, evidence?: string): Entry;
	/**
	 * The entries of a tower that match `text` (fuzzily, by `score`), closest first and newest first among equals, or, without
	 * `text`, the newest first; the struck ones only with `struck`, standing rules only with `standingRule`; at most `limit`.
	 */
	find(space: string, query: { text?: string; standingRule?: boolean; struck?: boolean; limit?: number }): Found;
	/** The named entries of the tower in the order named; one that is not the tower's, or does not exist, is left out. */
	get(space: string, ids: number[]): Entry[];
	/** Marks an entry as struck, once, with the reason: 1 to `MAX_REASON` characters, one line (runs of whitespace become a space). */
	strike(space: string, id: number, reason: string, now: number): Entry;
	/** Every entry of the tower, struck ones included, in the order written. */
	all(space: string): Entry[];
	/** Gives every entry of tower `from` to tower `to`, struck ones included, with their numbers; the count moved. For a workspace that came back under a new id: `to` must have none yet. */
	move(from: string, to: string): number;
	dispose(): void;
}

const MARKS = /\p{M}/gu;
/** Lower case, accents removed, split on anything that is not a letter or a digit: `pull-request` is two words, `#12` the word `12`. */
const wordsOf = (text: string): string[] => text.normalize("NFKD").replace(MARKS, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word !== "");

/** Whether `a` and `b` are within `max` insertions, deletions, replacements or swaps of neighbours of each other. */
function near(a: string[], b: string[], max: number): boolean {
	if (Math.abs(a.length - b.length) > max) return false;
	const rows: number[][] = [];
	for (let i = 0; i <= a.length; i++) {
		rows.push([]);
		for (let j = 0; j <= b.length; j++) {
			if (i === 0 || j === 0) {
				rows[i][j] = i + j;
				continue;
			}
			rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
		}
	}
	return rows[a.length][b.length] <= max;
}

/**
 * How well a word of the entry matches a word of the query: 4 the same word; 3 it starts with it; 2 it appears inside it; 1 the two
 * share their first 4 letters or are one typo apart (two for a query word of 8 or more letters); else 0. A word with a digit in it
 * (a number, `S12`) and a word under 3 characters match only the same word, so `12` finds `#12` and not `#120`, and no typo turns one number into another.
 */
function wordScore(query: string, word: string): number {
	if (query === word) return 4;
	if (query.length < 3 || word.length < 3 || /\p{N}/u.test(query) || /\p{N}/u.test(word)) return 0;
	if (word.startsWith(query)) return 3;
	if (word.includes(query)) return 2;
	const [a, b] = [[...query], [...word]];
	return (query.length >= 4 && word.length >= 4 && query.slice(0, 4) === word.slice(0, 4)) || near(a, b, a.length >= 8 ? 2 : 1) ? 1 : 0;
}

/** How well `text` matches `query`, 0 for no match: the sum, over the query's words, of the best match among the text's words. A query of several words so matches a text that has any of them, and ranks one with more or closer ones first. */
export function score(query: string, text: string): number {
	const words = wordsOf(text);
	return wordsOf(query).reduce((sum, word) => sum + Math.max(0, ...words.map(found => wordScore(word, found))), 0);
}

export function openScratchpad(file: string): Scratchpad {
	const db = openStore(file, {
		name: SCRATCHPAD_FILE,
		version: SCHEMA_VERSION,
		schema: SCHEMA,
		fail: message => new ScratchpadError(message),
	});

	const write = <T>(operation: () => T): T => db.transaction(operation).immediate();
	const rows = (space: string, struck: boolean): Entry[] =>
		db.query<StoredEntry, [string]>(`SELECT * FROM entries WHERE space = ?${struck ? "" : " AND struck IS NULL"} ORDER BY id DESC`).all(space).map(toEntry);

	return {
		write(space, text, standingRule, now, evidence) {
			const trimmed = text.trim();
			const length = [...trimmed].length;
			if (length < 1 || length > MAX_ENTRY_LENGTH) throw new ScratchpadError(`an entry needs a text of 1 to ${MAX_ENTRY_LENGTH} characters`);
			const proof = evidence?.trim();
			if (proof !== undefined && ([...proof].length < 1 || [...proof].length > MAX_EVIDENCE_LENGTH)) throw new ScratchpadError(`evidence is 1 to ${MAX_EVIDENCE_LENGTH} characters`);
			return write(() => {
				const { standing } = db.query<{ standing: number }, [string]>("SELECT COUNT(*) AS standing FROM entries WHERE space = ? AND struck IS NULL").get(space)!;
				if (standing >= MAX_STANDING) throw new ScratchpadError(`${MAX_STANDING} entries stand: strike the ones that are done first`);
				return toEntry(
					db
						.query<StoredEntry, [string, string, number, number, string | null]>("INSERT INTO entries (space, text, at, standingRule, evidence) VALUES (?, ?, ?, ?, ?) RETURNING *")
						.get(space, trimmed, now, standingRule ? 1 : 0, proof ?? null)!,
				);
			});
		},

		find(space, { text, standingRule, struck, limit = DEFAULT_LIMIT }) {
			if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new ScratchpadError(`limit is 1 to ${MAX_LIMIT}`);
			if (text !== undefined && [...text].length > MAX_QUERY) throw new ScratchpadError(`a search text is at most ${MAX_QUERY} characters`);
			const kept = rows(space, struck === true).filter(entry => standingRule !== true || entry.standingRule);
			// Rows come newest first and the sort is stable, so equal scores stay newest first.
			const matched = text === undefined ? kept : kept.map(entry => ({ entry, match: score(text, entry.text) })).filter(({ match }) => match > 0).sort((a, b) => b.match - a.match).map(({ entry }) => entry);
			return { entries: matched.slice(0, limit), more: Math.max(0, matched.length - limit) };
		},

		get(space, ids) {
			if (ids.length < 1 || ids.length > MAX_GET) throw new ScratchpadError(`get takes 1 to ${MAX_GET} entries`);
			const found = new Map(rows(space, true).map(entry => [entry.id, entry]));
			return [...new Set(ids)].flatMap(id => found.get(id) ?? []);
		},

		strike(space, id, reason, now) {
			const why = reason.trim().replace(/\s+/g, " ");
			const length = [...why].length;
			if (length < 1 || length > MAX_REASON) throw new ScratchpadError(`a strike needs a reason of 1 to ${MAX_REASON} characters`);
			return write(() => {
				const found = db.query<StoredEntry, [string, number]>("SELECT * FROM entries WHERE space = ? AND id = ?").get(space, id);
				if (!found) throw new ScratchpadError(`no entry S${id}`);
				if (found.struck !== null) throw new ScratchpadError(`S${id} is struck already`);
				db.query("UPDATE entries SET struck = ?, reason = ? WHERE space = ? AND id = ?").run(now, why, space, id);
				return toEntry({ ...found, struck: now, reason: why });
			});
		},

		all(space) {
			return rows(space, true).reverse();
		},

		move(from, to) {
			return write(() => db.query("UPDATE entries SET space = ? WHERE space = ?").run(to, from).changes);
		},

		dispose() {
			db.close();
		},
	};
}
