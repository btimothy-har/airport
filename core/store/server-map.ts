import * as path from "node:path";
import {
	type AirportClient,
	ClientError,
	type EndPlanStepResponse as ServerEndPlanStepResponse,
	type FlightRecord,
	type ListedTicket as ServerListedTicket,
	type Plan as ServerPlan,
	type PlanAct as ServerPlanAct,
	type PlanActor,
	type PlanItem as ServerPlanItem,
	type PlanItemAnswer as ServerPlanItemAnswer,
	type ScratchpadEntry as ServerScratchpadEntry,
	type SessionRecord,
	type Ticket as ServerTicket,
	type TicketUpdate as ServerTicketUpdate,
	type TicketUpdateKind as ServerTicketUpdateKind,
	type TicketView as ServerTicketView,
	type Tower as ServerTower,
} from "../../client/index.ts";
import { SERVER_OLDER_MESSAGE, scrub } from "../format/text.ts";
import type { Act as PlanAct, EndStepResult, Item, ItemAnswer, Plan, StepKind } from "./plans.ts";
import type { Entry as ScratchpadEntry } from "./scratchpad.ts";
import { AirportError, type Flight, type Tower } from "./store.ts";
import type { ListedTicket, LogEntry, LogKind, Note, SessionRow, Ticket, TicketDetail } from "./tickets/types.ts";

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
		},
	};
}

export function toTower(t: ServerTower, flights: FlightRecord[]): Tower {
	return {
		space: t.id,
		label: t.label ?? t.repo_label ?? path.basename(t.place_path),
		folder: t.folder ?? t.place_path,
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

type MappedUpdate = {
	note?: Note;
	log?: LogEntry;
	latest: ListedTicket["latest"];
};

export function requireUpdateKind(u: ServerTicketUpdate): ServerTicketUpdateKind {
	if (!u.kind) throw new AirportError(SERVER_OLDER_MESSAGE, "server_older");
	return u.kind;
}

function mapTicketUpdate(u: ServerTicketUpdate, fallbackClosedAs: string | null | undefined): MappedUpdate {
	const kind = requireUpdateKind(u);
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

export function toPlanItem(item: ServerPlanItem): Item {
	return {
		id: item.id,
		kind: item.kind,
		title: item.title,
		evidence: item.evidence,
		state: item.state,
		history: (item.history ?? []).map(entry => ({
			at: entry.at,
			by: entry.by,
			event: entry.event,
			...(entry.text !== undefined && entry.text !== null ? { text: entry.text } : {}),
			...(entry.look !== undefined && entry.look !== null ? { look: entry.look } : {}),
		})),
		...(item.duplicate_of !== undefined && item.duplicate_of !== null ? { duplicateOf: item.duplicate_of } : {}),
	};
}

export function fromItemAnswer(answer: ItemAnswer): ServerPlanItemAnswer {
	return {
		id: answer.id,
		disposition: answer.disposition,
		...(answer.reason !== undefined ? { reason: answer.reason } : {}),
		...(answer.duplicateOf !== undefined ? { duplicate_of: answer.duplicateOf } : {}),
	};
}

export function toEndStepResult(res: ServerEndPlanStepResponse): EndStepResult {
	return {
		plan: toPlan(res.plan),
		outcome: res.outcome,
		...(res.summary !== undefined && res.summary !== null ? { summary: res.summary } : {}),
		blocking: (res.blocking ?? []).map(item => ({ id: item.id, title: item.title, evidence: item.evidence })),
		suggestions: (res.suggestions ?? []).map(item => ({ id: item.id, title: item.title })),
		...(res.size_notice !== undefined && res.size_notice !== null ? { sizeNotice: res.size_notice } : {}),
	};
}

export function toPlan(p: ServerPlan): Plan {
	return {
		id: p.id,
		session: p.omp_session_id,
		...(p.flight_id !== undefined && p.flight_id !== null ? { flightId: p.flight_id } : {}),
		state: p.state,
		objectives: p.objectives,
		tickets: p.tickets,
		base: p.base,
		filed: p.filed,
		holds: p.holds,
		steps: p.steps.map(
			(s): Plan["steps"][number] => ({
				id: s.id,
				kind: s.kind as StepKind,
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
				items: (s.items ?? []).map(toPlanItem),
				...(s.check_state
					? {
							checkState: {
								look: s.check_state.look,
								attempt: s.check_state.attempt,
								wholeChange: s.check_state.whole_change,
								startedAt: s.check_state.started_at,
								...(s.check_state.terminal !== undefined && s.check_state.terminal !== null ? { terminal: s.check_state.terminal } : {}),
								...(s.check_state.result_file !== undefined && s.check_state.result_file !== null ? { resultFile: s.check_state.result_file } : {}),
								...(s.check_state.patch_id !== undefined && s.check_state.patch_id !== null ? { patchId: s.check_state.patch_id } : {}),
							},
						}
					: {}),
				...(s.patch ? { patch: { patchId: s.patch.patch_id, added: s.patch.added, deleted: s.patch.deleted, file: s.patch.file } } : {}),
				...(s.estimate_lines !== undefined && s.estimate_lines !== null ? { estimateLines: s.estimate_lines } : {}),
				...(s.looks !== undefined && s.looks !== null ? { looks: s.looks } : {}),
				...(s.spec ? { spec: s.spec } : {}),
				...(s.started !== undefined && s.started !== null ? { started: s.started } : {}),
				...(s.finished !== undefined && s.finished !== null ? { finished: s.finished } : {}),
				...(s.result ? { result: s.result } : {}),
				...(s.dropped ? { dropped: s.dropped } : {}),
				...(s.items && s.items.length > 0
					? {
							items: s.items.map(item => ({
								id: item.id,
								kind: item.kind,
								title: item.title,
								evidence: item.evidence,
								state: item.state,
								history: (item.history ?? []).map(h => ({
									at: h.at,
									by: h.by,
									event: h.event,
									...(h.text ? { text: h.text } : {}),
									...(h.look !== undefined && h.look !== null ? { look: h.look } : {}),
								})),
								...(item.duplicate_of ? { duplicateOf: item.duplicate_of } : {}),
							})),
						}
					: {}),
				...(s.looks !== undefined && s.looks !== null ? { looks: s.looks } : {}),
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

/** Looks up the plan for `flightId`, applies `act` as `by`, and maps 400/409 refusals to a scrubbed `{ why }`. */
export async function actOnFlightPlan(
	client: AirportClient,
	flightId: string,
	by: PlanActor,
	act: PlanAct,
	options: { lookup?: AirportClient; onError: (error: unknown) => never },
): Promise<{ plan: Plan } | { why: string }> {
	try {
		const existing = await (options.lookup ?? client).plans.getByFlight(flightId);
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
export function toNewsEntry(u: ServerTicketUpdate): LogEntry<LogKind> & { id: number } {
	const updateKind = requireUpdateKind(u);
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
		kind,
		text: u.text,
	};
}
