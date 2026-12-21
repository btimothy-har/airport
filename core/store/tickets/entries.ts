import type { LogEntry, LogKind, Note } from "./types.ts";

/** An agent's text split into lines at every line break a reader may draw: `\r\n`, `\n`, `\r`, `\v`, `\f`, U+0085, U+2028 and U+2029. Whatever quotes such text for a model, or shows its first line, splits it here. */
export const linesOf = (text: string): string[] => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/);

const LOG_LINES: Partial<Record<LogKind, (who: string, text: string) => string>> = {
	filed: who => `filed by ${who}`,
	promoted: who => `promoted into the queue by ${who}`,
	given: (who, text) => `given to ${who}${text === "" ? "" : `: ${text}`}`,
	claimed: who => `claimed by ${who}`,
	blocked: (who, text) => `blocked by ${who}${text === "" ? "" : `: ${text}`}`,
	"sent back": (who, text) => `sent back to ${who}${text === "" ? "" : `: ${text}`}`,
	released: (who, text) => `released by ${who}${text === "" ? "" : `: ${text}`}`,
	done: who => `reported done by ${who}`,
	closed: (who, text) => `closed as ${text} by ${who}`,
};
/** Every kind of log entry, for what has to name them all. */
export const LOG_KINDS = Object.keys(LOG_LINES) as LogKind[];
/** How a log entry reads, the one wording of each kind, its author shown by `name`. Only the first line of its text is in it: `ticket read` shows any further line below it. */
export function logLine({ kind, author, text }: Pick<LogEntry, "kind" | "author" | "text">, name: (author: string) => string): string {
	const first = linesOf(text)[0];
	const who = name(author);
	const format = LOG_LINES[kind];
	return format ? format(who, first) : `${kind} by ${who}${first === "" ? "" : `: ${first}`}`;
}

/** A ticket's notes and log in one order: the log entries in the order given (write order), and each note, ascending by time, before the first log entry stamped no earlier than it, or last when none is. A log entry never moves past another, and a note comes before a log entry of the same time, so a done report comes before its `done`. */
export function timeline<N extends Note, L extends LogEntry>({ notes, log }: { notes: N[]; log: L[] }): (N | L)[] {
	// Array.prototype.sort is stable: notes of one time keep the order given.
	const waiting = [...notes].sort((a, b) => a.at - b.at);
	const merged: (N | L)[] = [];
	let next = 0;
	for (const entry of log) {
		while (next < waiting.length && waiting[next].at <= entry.at) merged.push(waiting[next++]);
		merged.push(entry);
	}
	return [...merged, ...waiting.slice(next)];
}
