import * as path from "node:path";
import type {
	FlightRecord,
	ListedTicket as ServerListedTicket,
	ScratchpadEntry as ServerScratchpadEntry,
	SessionRecord,
	Ticket as ServerTicket,
	TicketUpdate as ServerTicketUpdate,
	TicketView as ServerTicketView,
	Tower as ServerTower,
} from "../../client/index.ts";
import type { Entry as ScratchpadEntry } from "./scratchpad.ts";
import type { Flight, Tower } from "./store.ts";
import type { ListedTicket, LogEntry, LogKind, Note, SessionRow, Ticket, TicketDetail, TicketLink } from "./tickets/types.ts";

export function toFlight(rec: FlightRecord): Flight {
	return {
		id: rec.callsign,
		flightId: rec.id,
		pilotAgentId: rec.pilot_agent_id,
		title: rec.title,
		charter: rec.charter,
		repo: rec.repo.folder ? { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main, folder: true } : { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main },
		...(rec.effort ? { effort: rec.effort } : {}),
		terminal: rec.terminal,
		launched: rec.launched,
		copy: {
			kind: rec.copy.kind,
			path: rec.copy.path,
			branch: rec.copy.branch,
			base: rec.copy.base,
			...(rec.copy.subfolder ? { subfolder: rec.copy.subfolder } : {}),
		},
	};
}

export function toTower(t: ServerTower, flights: FlightRecord[]): Tower {
	return {
		space: t.id,
		label: t.label,
		folder: t.repo?.main ?? t.place_key,
		placeKey: t.place_key,
		...(t.repo ? { repo: t.repo.folder ? { key: t.repo.key, label: t.repo.label, main: t.repo.main, folder: true } : { key: t.repo.key, label: t.repo.label, main: t.repo.main } } : {}),
		...(t.controller ? { controller: { terminal: t.controller.terminal, tab: t.controller.tab, since: t.controller.since, launched: t.controller.launched } } : {}),
		...(t.controller_checkout_path ? { controllerCheckoutPath: t.controller_checkout_path } : {}),
		flights: flights.map(toFlight),
	};
}

export function toSessionRow(rec: SessionRecord): SessionRow {
	return {
		key: rec.key,
		terminal: rec.terminal,
		worktree: rec.worktree ?? null,
		...(rec.omp_session_id ? { omp: rec.omp_session_id } : {}),
	};
}

export function toTicket(t: ServerTicket): Ticket {
	return {
		id: t.id,
		repo: t.place_key,
		repoLabel: t.place_label,
		title: t.title,
		body: t.body,
		state: t.state,
		rank: t.rank ?? null,
		filedBy: t.filed_by,
		holder: t.holder ?? null,
		...(t.holding_flight_id ? { holdingFlightId: t.holding_flight_id } : {}),
		...(t.holding_agent_id ? { holdingAgentId: t.holding_agent_id } : {}),
		claimedAt: t.claimed_at ?? null,
		branch: t.branch ?? null,
		pull: t.pull ?? null,
		closedAs: t.closed_as ?? null,
		...(t.parent !== undefined && t.parent !== null ? { parent: t.parent } : {}),
		created: t.created_at,
		updated: t.updated_at,
	};
}

type MappedUpdate = {
	note?: Note;
	log?: LogEntry;
	latest: ListedTicket["latest"];
};

function mapTicketUpdate(u: ServerTicketUpdate, fallbackClosedAs: string | null | undefined): MappedUpdate {
	const kind = u.kind;
	const hasText = u.text.trim() !== "";
	const note: Note | undefined = hasText
		? { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at }
		: undefined;
	switch (kind) {
		case "filed":
			return {
				log: { type: "log", ticket: u.ticket_id, kind: "filed", author: u.author, text: u.text, at: u.at },
				latest: { type: "log", kind: "filed", author: u.author, text: "", at: u.at },
			};
		case "note":
			return {
				...(note ? { note } : {}),
				latest: { type: "note", author: u.author, at: u.at },
			};
		case "promote":
			return {
				...(note ? { note } : {}),
				log: { type: "log", ticket: u.ticket_id, kind: "promoted", author: u.author, text: u.text, at: u.at },
				latest: { type: "log", kind: "promoted", author: u.author, text: u.text, at: u.at },
			};
		case "rerank":
			if (note) return { note, latest: { type: "note", author: u.author, at: u.at } };
			return { latest: { type: "log", kind: "promoted", author: u.author, text: "", at: u.at } };
		case "claim":
		case "takeover":
			return {
				...(note ? { note } : {}),
				log: { type: "log", ticket: u.ticket_id, kind: "claimed", author: u.author, text: u.text, at: u.at },
				latest: { type: "log", kind: "claimed", author: u.author, text: "", at: u.at },
			};
		case "block":
			return {
				log: { type: "log", ticket: u.ticket_id, kind: "blocked", author: u.author, text: u.text, at: u.at },
				latest: { type: "log", kind: "blocked", author: u.author, text: u.text, at: u.at },
			};
		case "done":
			return {
				...(note ? { note } : {}),
				log: { type: "log", ticket: u.ticket_id, kind: "done", author: u.author, text: "", at: u.at },
				latest: { type: "log", kind: "done", author: u.author, text: "", at: u.at },
			};
		case "release":
		case "release_session_end":
		case "return":
			return {
				log: { type: "log", ticket: u.ticket_id, kind: "released", author: u.author, text: u.text, at: u.at },
				latest: { type: "log", kind: "released", author: u.author, text: u.text, at: u.at },
			};
		case "close": {
			const reason = u.closed_as ?? fallbackClosedAs ?? "dropped";
			const closeText = hasText ? `${reason}\n${u.text}` : reason;
			return {
				log: { type: "log", ticket: u.ticket_id, kind: "closed", author: u.author, text: closeText, at: u.at },
				latest: { type: "log", kind: "closed", author: u.author, text: reason, at: u.at },
			};
		}
	}
}

export function toListedTicket(item: ServerListedTicket): ListedTicket {
	const ticket = toTicket(item.ticket);
	const u = item.latest_update;
	const latest = u
		? mapTicketUpdate(u, ticket.closedAs).latest
		: { type: "log" as const, kind: "filed" as const, author: ticket.filedBy, text: "", at: ticket.created };
	return {
		...ticket,
		latest,
		...(item.done_by ? { doneBy: item.done_by } : {}),
		...(item.under ? { under: item.under } : {}),
		...(item.open_waits_for.length > 0 ? { openAfter: item.open_waits_for } : {}),
		...(item.labels.length > 0 ? { labels: item.labels } : {}),
	};
}

export function toTicketView(view: ServerTicketView): TicketDetail {
	const ticket = toTicket(view.ticket);
	const notes: Note[] = [];
	const log: LogEntry[] = [];
	for (const u of view.updates) {
		const mapped = mapTicketUpdate(u, view.ticket.closed_as);
		if (mapped.note) notes.push(mapped.note);
		if (mapped.log) log.push(mapped.log);
	}
	const links: TicketLink[] = view.links.map(link => ({
		id: link.id,
		ticketId: link.ticket_id,
		kind: link.kind,
		value: link.value,
		author: link.author,
		updateId: link.update_id ?? null,
		at: link.at,
	}));
	return {
		...ticket,
		notes,
		log,
		links,
		children: view.children.map(c => ({ id: c.id, state: c.state, title: c.title })),
		...(view.parent_ref ? { above: { id: view.parent_ref.id, state: view.parent_ref.state, title: view.parent_ref.title } } : {}),
		after: view.waits_for.map(w => ({ id: w.id, state: w.state, title: w.title, closedAs: w.closed_as ?? null })),
		labels: view.labels,
	};
}

export function toScratchpadEntry(entry: ServerScratchpadEntry): ScratchpadEntry {
	return {
		id: entry.id,
		space: entry.tower_id,
		text: entry.text,
		at: entry.at,
		standingRule: entry.standing_rule,
		struck: entry.struck_at ?? null,
		reason: entry.reason ?? null,
		evidence: entry.evidence ?? null,
	};
}

/** Maps a server controller-news ticket update to a local `LogEntry` with its id. */
export function toNewsEntry(u: ServerTicketUpdate): LogEntry<LogKind> & { id: number } {
	const updateKind = u.kind;
	const kind: LogKind =
		updateKind === "done"
			? "done"
			: updateKind === "block"
				? "blocked"
				: updateKind === "release"
					? "let go"
					: updateKind === "release_session_end"
						? "released"
						: "filed";
	return {
		type: "log",
		id: u.id,
		ticket: u.ticket_id,
		at: u.at,
		author: u.author,
		...(u.author_flight_id ? { authorFlightId: u.author_flight_id } : {}),
		...(u.author_callsign ? { authorCallsign: u.author_callsign } : {}),
		...(u.author_tower_id ? { authorTowerId: u.author_tower_id } : {}),
		kind,
		text: u.text,
	};
}
