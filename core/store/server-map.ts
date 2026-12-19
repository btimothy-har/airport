import * as path from "node:path";
import {
	type AirportClient,
	ClientError,
	type FlightRecord,
	type ListedTicket as ServerListedTicket,
	type Plan as ServerPlan,
	type PlanAct as ServerPlanAct,
	type PlanActor,
	type ScratchpadEntry as ServerScratchpadEntry,
	type SessionRecord,
	type Ticket as ServerTicket,
	type TicketState as ServerTicketState,
	type TicketUpdate as ServerTicketUpdate,
	type TicketView as ServerTicketView,
	type Tower as ServerTower,
} from "../../client/index.ts";
import { scrub } from "../format/text.ts";
import type { Act as PlanAct, Plan } from "./plans.ts";
import type { Entry as ScratchpadEntry } from "./scratchpad.ts";
import { AirportError, type Flight, type Tower } from "./store.ts";
import { isControllerName } from "./tickets/names.ts";
import type { ListedTicket, LogEntry, LogKind, Note, SessionRow, Ticket, TicketDetail } from "./tickets/types.ts";
export function asAirportError(error: unknown): never {
	if (error instanceof ClientError) throw new AirportError(error.message, error.code);
	throw error;
}

export function toFlight(rec: FlightRecord): Flight {
	return {
		id: rec.id,
		title: rec.title,
		charter: rec.charter,
		repo: rec.repo.folder ? { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main, folder: true } : { key: rec.repo.key, label: rec.repo.label, main: rec.repo.main },
		...(rec.effort ? { effort: rec.effort } : {}),
		terminal: rec.terminal,
		launched: rec.launched,
		copy: {
			...(rec.copy.kind ? { kind: rec.copy.kind } : {}),
			path: rec.copy.path,
			branch: rec.copy.branch,
			base: rec.copy.base,
			...(rec.copy.subfolder ? { subfolder: rec.copy.subfolder } : {}),
			...(rec.copy.custom ? { custom: rec.copy.custom } : {}),
		},
	};
}

export function fromFlight(flight: Flight): FlightRecord {
	return {
		id: flight.id,
		title: flight.title,
		charter: flight.charter,
		repo: { key: flight.repo.key, label: flight.repo.label, main: flight.repo.main, folder: flight.repo.folder ? true : undefined },
		effort: flight.effort,
		terminal: flight.terminal,
		launched: flight.launched,
		copy: { kind: flight.copy.kind, path: flight.copy.path, branch: flight.copy.branch, base: flight.copy.base, subfolder: flight.copy.subfolder, custom: flight.copy.custom },
	};
}

export function toTower(t: ServerTower, flights: FlightRecord[]): Tower {
	return {
		version: 2,
		space: t.id,
		label: t.label ?? t.repo_label ?? path.basename(t.place_path),
		folder: t.folder ?? t.place_path,
		spaceFolder: t.space_folder ?? t.place_path,
		placeKey: t.place_key,
		...(t.repo ? { repo: t.repo.folder ? { key: t.repo.key, label: t.repo.label, main: t.repo.main, folder: true } : { key: t.repo.key, label: t.repo.label, main: t.repo.main } } : {}),
		...(t.controller ? { controller: { terminal: t.controller.terminal, tab: t.controller.tab, since: t.controller.since, launched: t.controller.launched } } : {}),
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
		claimedAt: t.claimed_at ?? null,
		branch: t.branch ?? null,
		pull: t.pull ?? null,
		closedAs: t.closed_as ?? null,
		...(t.parent !== undefined && t.parent !== null ? { parent: t.parent } : {}),
		created: t.created_at,
		updated: t.updated_at,
	};
}

function isAdminAuthor(author: string): boolean {
	return author === "human" || author.startsWith("controller:");
}

type ClassifiedUpdate = {
	note?: Note;
	log?: LogEntry;
	latest: ListedTicket["latest"];
};

function classifyTicketUpdate(
	u: ServerTicketView["updates"][number],
	previousState: ServerTicketState | null | undefined,
	fallbackClosedAs: string | null | undefined,
	isTakeover: boolean,
): ClassifiedUpdate {
	if (u.state === previousState && !isTakeover) {
		if (u.text.trim() !== "") {
			return {
				note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at },
				latest: { type: "note", author: u.author, at: u.at },
			};
		}
		// Server accepts empty same-state text only for `ready -> ready` re-ranks; legacy empty `done -> done` falls through.
		if (u.state === "ready") {
			return {
				latest: { type: "log", kind: "promoted", author: u.author, text: "", at: u.at },
			};
		}
	}
	if (u.state === "new") {
		return {
			log: { type: "log", ticket: u.ticket_id, kind: "filed", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "filed", author: u.author, text: "", at: u.at },
		};
	}
	if (u.state === "ready") {
		const released = previousState === "claimed" || previousState === "blocked" || previousState === "done";
		const kind = released ? "released" : "promoted";
		return {
			...(!released && u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind, author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind, author: u.author, text: u.text, at: u.at },
		};
	}
	if (u.state === "claimed") {
		return {
			...(u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind: "claimed", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "claimed", author: u.author, text: "", at: u.at },
		};
	}
	if (u.state === "blocked") {
		return {
			log: { type: "log", ticket: u.ticket_id, kind: "blocked", author: u.author, text: u.text, at: u.at },
			latest: { type: "log", kind: "blocked", author: u.author, text: u.text, at: u.at },
		};
	}
	if (u.state === "done") {
		return {
			...(u.text.trim() !== ""
				? { note: { type: "note", id: u.id, ticket: u.ticket_id, author: u.author, body: u.text, at: u.at } }
				: {}),
			log: { type: "log", ticket: u.ticket_id, kind: "done", author: u.author, text: "", at: u.at },
			latest: { type: "log", kind: "done", author: u.author, text: "", at: u.at },
		};
	}
	const reason = u.closed_as ?? fallbackClosedAs ?? "dropped";
	const closeText = u.text.trim() ? `${reason}\n${u.text}` : reason;
	return {
		log: { type: "log", ticket: u.ticket_id, kind: "closed", author: u.author, text: closeText, at: u.at },
		latest: { type: "log", kind: "closed", author: u.author, text: reason, at: u.at },
	};
}

export function toListedTicket(item: ServerListedTicket): ListedTicket {
	const ticket = toTicket(item.ticket);
	const u = item.latest_update;
	const isTakeover =
		u !== null &&
		u !== undefined &&
		u.state === "claimed" &&
		item.previous_state === "claimed" &&
		u.author === ticket.holder &&
		u.at === ticket.claimedAt;
	const latest = u
		? classifyTicketUpdate(u, item.previous_state, ticket.closedAs, isTakeover).latest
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
	let prev: ServerTicketState | undefined;
	let holder: string | undefined;
	for (const u of view.updates) {
		const isTakeover = prev === "claimed" && u.state === "claimed" && holder !== undefined && u.author !== holder && !isAdminAuthor(u.author);
		const classified = classifyTicketUpdate(u, prev, view.ticket.closed_as, isTakeover);
		if (classified.note) notes.push(classified.note);
		if (classified.log) {
			log.push(classified.log);
			if (classified.log.kind === "claimed") holder = u.author;
		}
		prev = u.state;
	}
	return {
		...ticket,
		notes,
		log,
		children: view.children.map(c => ({ id: c.id, state: c.state, title: c.title })),
		...(view.parent_ref ? { above: { id: view.parent_ref.id, state: view.parent_ref.state, title: view.parent_ref.title } } : {}),
		after: view.waits_for.map(w => ({ id: w.id, state: w.state, title: w.title, closedAs: w.closed_as ?? null })),
		labels: view.labels,
	};
}

export function toPlan(p: ServerPlan): Plan {
	return {
		id: p.id,
		session: p.omp_session_id,
		state: p.state,
		objectives: p.objectives,
		tickets: p.tickets,
		base: p.base,
		filed: p.filed,
		holds: p.holds,
		steps: p.steps.map(
			(s): Plan["steps"][number] => ({
				id: s.id,
				kind: s.kind,
				goal: s.goal,
				criteria: s.criteria,
				state: s.state,
				fails: s.fails,
				holdsAt: s.holds_at,
				checks: s.checks.map(c => ({
					n: c.n,
					started: c.started,
					commits: c.commits,
					...(c.at !== undefined && c.at !== null ? { at: c.at } : {}),
					...(c.verdict ? { verdict: c.verdict } : {}),
					...(c.explanation ? { explanation: c.explanation } : {}),
					...(c.checker ? { checker: c.checker } : {}),
					findings: c.findings.map(f => ({
						priority: f.priority,
						title: f.title,
						evidence: f.evidence,
						...(f.answer ? { answer: { disposition: f.answer.disposition, ...(f.answer.reason ? { reason: f.answer.reason } : {}) } } : {}),
					})),
					corrections: c.corrections,
				})),
				...(s.spec ? { spec: s.spec } : {}),
				...(s.started !== undefined && s.started !== null ? { started: s.started } : {}),
				...(s.finished !== undefined && s.finished !== null ? { finished: s.finished } : {}),
				...(s.result ? { result: s.result } : {}),
				...(s.dropped ? { dropped: s.dropped } : {}),
			}),
		),
		...(p.hold ? { hold: { reason: p.hold.reason, text: p.hold.text, since: p.hold.since, ...(p.hold.step ? { step: p.hold.step } : {}), ...(p.hold.value !== undefined && p.hold.value !== null ? { value: p.hold.value } : {}) } } : {}),
		...(p.ended ? { ended: p.ended } : {}),
		...(p.closed !== undefined && p.closed !== null ? { closed: p.closed } : {}),
		log: p.log.map(entry => ({
			seq: entry.seq,
			at: entry.at,
			who: entry.who,
			what: entry.what,
			...(entry.step ? { step: entry.step } : {}),
			text: entry.text,
		})),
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

export function fromPlanAct(act: PlanAct): ServerPlanAct {
	switch (act.do) {
		case "start":
			return { op: "start", id: act.id, spec: act.spec };
		case "end":
			return { op: "end", id: act.id, result: act.result, commits: act.commits, answers: act.answers };
		case "add":
			return { op: "add", step: act.step, after: act.after, reason: act.reason };
		case "move":
			return { op: "move", id: act.id, after: act.after, reason: act.reason };
		case "drop":
			return { op: "drop", id: act.id, reason: act.reason };
		case "criteria":
			return { op: "criteria", id: act.id, criteria: act.criteria, reason: act.reason };
		case "objective":
			return { op: "objective", objectives: act.objectives, reason: act.reason };
		case "verdict":
			return {
				op: "verdict",
				id: act.id,
				n: act.n,
				verdict: act.verdict,
				explanation: act.explanation,
				findings: act.findings,
				corrections: act.corrections,
				checker: act.checker,
			};
		case "answer":
			return { op: "answer", action: act.action, words: act.words, holds: act.holds };
		case "stop":
			return { op: "stop", reason: act.reason };
		case "file":
			throw new AirportError("file is not a plan act");
	}
}

/** Looks up the plan for `ompSessionId` (optionally through a tower-scoped `lookup` client), applies `act` as `by`, and maps 400/409 refusals to a scrubbed `{ why }`. */
export async function actOnServerPlan(
	client: AirportClient,
	ompSessionId: string,
	by: PlanActor,
	act: PlanAct,
	options: { lookup?: AirportClient; onError: (error: unknown) => never },
): Promise<{ plan: Plan } | { why: string }> {
	try {
		const existing = await (options.lookup ?? client).plans.getBySession(ompSessionId);
		if (!existing) return { why: "no open flight plan; file one" };
		const updated = await client.plans.act(existing.id, { by, act: fromPlanAct(act) });
		return { plan: toPlan(updated) };
	} catch (error) {
		if (error instanceof ClientError && (error.status === 400 || error.status === 409)) {
			return { why: scrub(error.message) };
		}
		options.onError(error);
	}
}

/** Maps a server controller-news ticket update to a local `LogEntry` with its id. */
export function toNewsEntry(u: ServerTicketUpdate): LogEntry & { id: number } {
	const kind: LogKind =
		u.state === "done"
			? "done"
			: u.state === "blocked"
				? "blocked"
				: u.state === "ready"
					? isControllerName(u.author) || u.author === "human"
						? "released"
						: "let go"
					: "filed";
	return {
		type: "log",
		id: u.id,
		ticket: u.ticket_id,
		at: u.at,
		author: u.author,
		kind,
		text: u.text,
	};
}
