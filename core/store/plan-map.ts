/** Mappers between `client/` flight plan shapes and `core/store/plans.ts` types. */
import {
	type AirportClient,
	ClientError,
	type EndPlanStepResponse as ServerEndPlanStepResponse,
	type Plan as ServerPlan,
	type PlanAct as ServerPlanAct,
	type PlanActor,
	type PlanItem as ServerPlanItem,
	type PlanItemAnswer as ServerPlanItemAnswer,
} from "../../client/index.ts";
import { scrub } from "../format/text.ts";
import type { Act as PlanAct, EndStepResult, Item, ItemAnswer, Plan, StepKind } from "./plans.ts";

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

export function fromPlanAct(act: PlanAct): ServerPlanAct {
	switch (act.do) {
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
		case "answer":
			return { op: "answer", action: act.action, words: act.words, holds: act.holds };
		case "stop":
			return { op: "stop", reason: act.reason };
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
