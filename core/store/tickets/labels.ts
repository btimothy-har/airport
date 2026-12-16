import { TicketError } from "./types.ts";

/** At most this many labels on a ticket, and each name 1 to `MAX_LABEL_LENGTH` characters. */
export const MAX_LABELS = 8;
export const MAX_LABEL_LENGTH = 24;
const LABEL_ERROR = `a label is 1 to ${MAX_LABEL_LENGTH} characters: letters and digits, words joined by single hyphens`;

/** `names` trimmed, checked, then lower-cased (`Bug` and `bug` are one label), once each and ascending: a label is text an agent wrote, so its length and characters are bounded. The shape is checked before lower-casing, so a non-ASCII letter whose lower case is ASCII (the Kelvin sign) is refused too. A refusal is the error `fail` makes, and says the labels are a `noun`'s. */
export function labelNames(names: string[], noun: string, fail: (message: string) => Error): string[] {
	const trimmed = names.map(name => name.trim());
	for (const name of trimmed) if (name.length > MAX_LABEL_LENGTH || !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(name)) throw fail(LABEL_ERROR);
	const given = [...new Set(trimmed.map(name => name.toLowerCase()))].sort();
	if (given.length > MAX_LABELS) throw fail(`a ${noun} has at most ${MAX_LABELS} labels`);
	return given;
}
export const ticketRefusal = (message: string): TicketError => new TicketError(message);
