/** The most characters (code points) an entry's text holds. */
export const MAX_ENTRY_LENGTH = 1000;
/** The most characters (code points) an entry's evidence holds. */
export const MAX_EVIDENCE_LENGTH = 3000;
/** The most entries that stand (are not struck) in one tower. */
export const MAX_STANDING = 50;
/** What `find` shows by default and at most, how many entries `get` takes, and the maximum length of a strike reason. */
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;
export const MAX_GET = 10;
export const MAX_REASON = 200;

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

export interface Found {
	entries: Entry[];
	/** How many more matched than `entries` shows. */
	more: number;
}
