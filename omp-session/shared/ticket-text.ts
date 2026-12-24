/**
 * The words of the `ticket` tool's `list` and `read`: how a ticket, its holder and its labels are shown below the marking line.
 */
import { type TitledFlight, flightOfHolder, labelsText, moreText, waitsForText } from "../../core/format/text.ts";
import { linesOf, logLine, timeline } from "../../core/store/tickets/entries.ts";
import { AGENT_TEXT_MARK, type Label, type LabelInUse, type ListedTicket, type LogEntry, type Note, type Ticket, type TicketLink, type TicketLinkKind, type TicketRef, type WaitRef } from "../../core/store/tickets/types.ts";

/** How many labels in use the `list` line names. */
export const LABELS_SHOWN = 20;

/** The line of the labels in use: the most used when there are more than `LABELS_SHOWN` (ties by name), shown by name, then how many more. */
export function labelsInUseText(labels: LabelInUse[]): string {
	const byName = (a: LabelInUse, b: LabelInUse): number => (a.name < b.name ? -1 : 1);
	const shown = labels.toSorted((a, b) => b.open - a.open || byName(a, b)).slice(0, LABELS_SHOWN).sort(byName);
	return [`Labels in use: ${shown.map(({ name, colour, open }) => `${name} (${colour}, ${open} open)`).join(", ")}`, moreText(labels.length - shown.length)].filter(Boolean).join(" ");
}

export type TicketHolder = Pick<Ticket, "holder" | "holdingFlightId" | "holdingAgentId">;
export type SelfIdentity = { flightId?: string; agentId?: string };

/** Whether `ticket` is held by `self`, matched by server flight id or agent id without parsing `ticket.holder`. */
export const isSelfHolder = (ticket: TicketHolder, self: SelfIdentity): boolean =>
	(self.flightId !== undefined && ticket.holdingFlightId === self.flightId) ||
	(self.agentId !== undefined && ticket.holdingAgentId === self.agentId);

/** A holder as the tool shows it: a listed flight of this tower as `<callsign> · <title>`, any other name whole, with `(you)` on the session's own claim before any title, so agent text never follows the marker. */
export function holderLabel(ticket: TicketHolder, self: SelfIdentity, flights: readonly TitledFlight[]): string {
	const flight = flightOfHolder(ticket.holdingFlightId, flights);
	const you = isSelfHolder(ticket, self) ? " (you)" : "";
	return flight ? `${flight.id}${you} · ${flight.title}` : `${ticket.holder}${you}`;
}

/** `holder` words a holder: see `holderLabel`. */
function ticketLine(ticket: ListedTicket, indent: string, parentNotListed: boolean, holder: (ticket: TicketHolder) => string): string {
	const facts = [parentNotListed && `under #${ticket.parent}`, ticket.labels && labelsText(ticket.labels), ticket.openAfter && waitsForText(ticket.openAfter), ticket.holder && `held by ${holder(ticket)}`, ticket.branch && `branch ${ticket.branch}`, ticket.pull, ticket.latest.type === "note" ? "last: note" : ticket.latest.kind !== "filed" && `last: ${ticket.latest.kind}`];
	const counts = ticket.under ? ` (${ticket.under.closed} of ${ticket.under.all} under it closed)` : "";
	return `${indent}#${ticket.id} [${ticket.state}] ${ticket.title}${facts.filter(Boolean).map(fact => ` · ${fact}`).join("")}${counts}`;
}

/** The lines of one listing: a ticket under a parent that is listed too is shown below it, indented. */
export function listingLines(shown: ListedTicket[], holder: (ticket: TicketHolder) => string): string[] {
	const listed = new Set(shown.map(item => item.id));
	const line = (item: ListedTicket, indent: string): string => ticketLine(item, indent, item.parent !== undefined && !listed.has(item.parent), holder);
	return shown
		.filter(item => item.parent === undefined || !listed.has(item.parent))
		.flatMap(item => [line(item, ""), ...shown.filter(child => child.parent === item.id).map(child => line(child, "  "))]);
}

function uniqueLinks(links: readonly TicketLink[], kind: TicketLinkKind): string[] {
	const seen = new Set<string>();
	for (const link of links) {
		if (link.kind !== kind) continue;
		seen.delete(link.value);
		seen.add(link.value);
	}
	return [...seen];
}

/** The first line names a holder by its session name, as the program wrote it; a flight's title is agent text, so `holder`'s `<callsign> · <title>` goes in its own line below the marking line, only when it differs. */
export function ticketText(ticket: Ticket & { notes: Note[]; log: LogEntry[]; links: TicketLink[]; children: TicketRef[]; above?: TicketRef; after: WaitRef[]; labels: Label[] }, self: SelfIdentity, holder: (ticket: TicketHolder) => string): string {
	const quoted = (text: string): string[] => linesOf(text).map(line => `| ${line}`);
	const named = ticket.holder && `${ticket.holder}${isSelfHolder(ticket, self) ? " (you)" : ""}`;
	const facts = [named && `held by ${named}`, ticket.closedAs && `closed as ${ticket.closedAs}`];
	const titled = ticket.holder && holder(ticket);
	return [
		`Ticket #${ticket.id} [${ticket.state}] in ${ticket.repoLabel}, filed by ${ticket.filedBy}${facts.filter(Boolean).map(fact => ` · ${fact}`).join("")}`,
		AGENT_TEXT_MARK,
		...(titled && titled !== named ? [`Held by: ${titled}`] : []),
		`Title: ${ticket.title}`,
		...(ticket.above ? [`under #${ticket.above.id}: ${ticket.above.title}`] : []),
		...(ticket.labels.length > 0 ? [`labels ${ticket.labels.map(label => label.name).join(", ")}`] : []),
		...(ticket.after.length > 0 ? [`waits for ${ticket.after.map(ref => `#${ref.id} [${ref.closedAs ?? ref.state}]`).join(", ")}`] : []),
		...uniqueLinks(ticket.links, "branch").map(branch => `Branch: ${branch}`),
		...uniqueLinks(ticket.links, "pull").map(pull => `Pull request: ${pull}`),
		...quoted(ticket.body),
		...(ticket.children.length > 0 ? ["Under it:", ...ticket.children.map(child => `#${child.id} [${child.state}] ${child.title}`)] : []),
		// A note's text is quoted below its line; a log entry is one line, and any further line of its text (a reason built from an error) is quoted below it.
		...timeline(ticket).flatMap(entry =>
			entry.type === "note"
				? [`note by ${entry.author}:`, ...quoted(entry.body)]
				: [logLine(entry, author => author), ...linesOf(entry.text).slice(1).flatMap(quoted)],
		),
	].join("\n");
}
