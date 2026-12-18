/** Server implementation of the `plans` domain. */
import { type AirportClient, ClientError, type PlanAct } from "../../../client/index.ts";
import { scrub } from "../../../core/format/text.ts";
import { PlanError } from "../../../core/store/plan-store.ts";
import type { Act } from "../../../core/store/plans.ts";
import { toPlan } from "../../../core/store/server-map.ts";
import type { SessionStore } from "../store.ts";
import { fixedServerErrorMessage } from "./index.ts";

type PlansDomain = Pick<SessionStore, "planCurrent" | "planFile" | "planAct">;

function toServerPlanAct(act: Act): PlanAct {
	switch (act.do) {
		case "start":
			return { op: "start", id: act.id, ...(act.spec !== undefined ? { spec: act.spec } : {}) };
		case "end":
			return { op: "end", id: act.id, result: act.result, commits: act.commits };
		case "add":
			return { op: "add", step: act.step, ...(act.after !== undefined ? { after: act.after } : {}), reason: act.reason };
		case "move":
			return { op: "move", id: act.id, ...(act.after !== undefined ? { after: act.after } : {}), reason: act.reason };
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
			throw new PlanError("file is not a plan act");
	}
}

function planFailure(error: unknown): { why: string } {
	if (error instanceof ClientError) {
		// Exception to fixed-word mapping (Part 2): a plan's 400/409 refusal (`why`) is the server's own rule text, passed through scrubbed.
		if (error.status === 400 || error.status === 409) return { why: scrub(error.message) };
		throw new PlanError(fixedServerErrorMessage(error));
	}
	throw error;
}

export function serverPlans(client: AirportClient): PlansDomain {
	return {
		async planCurrent(_space, ompSessionId) {
			try {
				const plan = await client.plans.getBySession(ompSessionId);
				return plan ? toPlan(plan) : undefined;
			} catch (error) {
				if (error instanceof ClientError) throw new PlanError(fixedServerErrorMessage(error));
				throw error;
			}
		},
		async planFile(_space, ompSessionId, input, _now) {
			try {
				const created = await client.plans.create({
					omp_session_id: ompSessionId,
					objectives: input.objectives,
					tickets: input.tickets,
					base: input.base,
					steps: input.steps,
				});
				return { plan: toPlan(created) };
			} catch (error) {
				return planFailure(error);
			}
		},
		async planAct(_space, ompSessionId, act, who, _now) {
			try {
				const existing = await client.plans.getBySession(ompSessionId);
				if (!existing) return { why: "no open flight plan; file one" };
				const updated = await client.plans.act(existing.id, {
					by: who,
					act: toServerPlanAct(act),
				});
				return { plan: toPlan(updated) };
			} catch (error) {
				return planFailure(error);
			}
		},
	};
}
