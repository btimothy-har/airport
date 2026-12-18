/** The pilot's side of the flight plan engine: wires the tool and the checker hooks to the store, shows the plan in the widget and answers the person's `/flightplan`. */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { scrub } from "../../core/format/text.ts";
import { serverConfigOf } from "../../core/host/server-env.ts";
import { PlanError, type Plans } from "../../core/store/plan-store.ts";
import { duration, headline, isOpen, nextText, type Plan, type StepState } from "../../core/store/plans.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import type { Tickets } from "../../core/store/tickets/types.ts";
import { checkerHooks } from "./checker.ts";
import { KINDS_DIR, type KindDef, type KindName, loadKinds } from "./kinds.ts";
import { showPlan } from "./plan-view.ts";
import { flightplanTool, renderStatus } from "./tool.ts";

/** What the engine needs of the flight it runs in. */
export interface Flight {
	plans: () => Plans;
	kinds: ReadonlyMap<KindName, KindDef>;
	now: () => number;
	/** Opens the full-screen plan, which re-reads it through `read`. */
	show: (ctx: ExtensionContext, read: () => Plan | undefined) => Promise<void>;
}

const MARKS: Record<StepState, string> = { planned: "·", open: "●", checking: "◐", completed: "✓", dropped: "⊘" };
const USAGE = "usage: /flightplan | /flightplan resume [words] | /flightplan stop <reason> | /flightplan status";

function widgetLines(plan: Plan, now: number): string[] {
	// Cut by code points, so a character is never split.
	const objective = [...headline(plan.objectives[0])];
	const shown = objective.length > 72 ? `${objective.slice(0, 71).join("")}…` : objective.join("");
	const lines = [`flight plan ${plan.id} · ${shown} · ${duration((plan.closed ?? now) - plan.filed)}`, plan.steps.map(step => `${step.id} ${MARKS[step.state]}`).join(" › ")];
	if (plan.hold !== undefined) lines.push(`⏸ held: ${plan.hold.reason}${plan.hold.step === undefined ? "" : ` ${plan.hold.step}`}`);
	if (plan.ended !== undefined) lines.push(`ended by ${plan.ended.by}: ${plan.ended.reason}`);
	// Objectives, hold texts and reasons are agent text: no control character may reach the terminal.
	return lines.map(scrub);
}

export function flightplanEngine(pi: ExtensionAPI, flight: Flight): void {
	const planOf = (ctx: ExtensionContext): Plan | undefined => flight.plans().current(ctx.sessionManager.getSessionId());

	/** A custom message: delivered at the next step boundary, and it starts a turn when the pilot is idle. */
	const promptAgent = (text: string): void => {
		pi.sendMessage({ customType: "airport.flightplan.prompt", content: text, display: true, attribution: "agent" }, { deliverAs: "aside" });
	};

	const showWidget = (ctx: ExtensionContext, plan: Plan | undefined): void => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget("flightplan", plan === undefined ? undefined : widgetLines(plan, flight.now()), { placement: "aboveEditor" });
	};

	flightplanTool(pi, {
		plans: flight.plans,
		kinds: flight.kinds,
		now: flight.now,
		send: text => {
			// A user message, so every step opens on a user turn.
			pi.sendUserMessage(text, { attribution: "agent" }).catch((error: unknown) =>
				promptAgent(`The instructions of the step were not delivered (${error instanceof Error ? error.message : String(error)}): call flightplan start again with the same id to have them sent.`),
			);
		},
	});
	checkerHooks(pi, { plans: flight.plans, kinds: flight.kinds, now: flight.now, prompt: promptAgent });

	const onSession = (_event: unknown, ctx: ExtensionContext): void => {
		// A child session has its own id and no plan of its own.
		if (ctx.agent.kind === "sub") return;
		try {
			const plan = planOf(ctx);
			if (isOpen(plan)) pi.sendMessage({ customType: "airport.flightplan.status", content: renderStatus(plan, flight.now()), display: true, attribution: "agent" }, { deliverAs: "aside" });
			showWidget(ctx, plan);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(scrub(`flightplan: the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`), "warning");
		}
	};
	pi.on("session_start", onSession);
	pi.on("session_switch", onSession);

	// Any tool result of the main session: a checker's verdict or a controller's answer changes the plan with no `flightplan` call of the pilot's.
	pi.on("tool_result", (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		try {
			showWidget(ctx, planOf(ctx));
		} catch {
			// An unreadable store leaves the widget as it was: the tool says so when the pilot uses it.
		}
	});

	pi.registerCommand("flightplan", {
		description: "Print the flight plan, lift a held flight plan, or end it: /flightplan | /flightplan resume [words] | /flightplan stop <reason> | /flightplan status",
		handler: async (args, ctx) => {
			const [word = ""] = args.trim().split(/\s+/);
			const words = args.trim().slice(word.length).trim();
			let plan: Plan | undefined;
			try {
				plan = planOf(ctx);
			} catch (error) {
				return ctx.ui.notify(scrub(`flightplan: the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`), "warning");
			}
			const session = ctx.sessionManager.getSessionId();
			switch (word) {
				case "":
					if (plan !== undefined) return flight.show(ctx, () => planOf(ctx));
				// falls through: with no plan there is nothing to open
				case "status":
					return ctx.ui.notify(plan === undefined ? "no flight plan" : renderStatus(plan, flight.now()), "info");
				case "resume": {
					if (!isOpen(plan)) return ctx.ui.notify("no open flight plan", "info");
					if (plan.state !== "held") return ctx.ui.notify("the flight plan is not held", "info");
					// A person who resumes does not approve a change: an ask is refused, so a failed check is the only hold they lift.
					const action = plan.hold!.reason === "failed" ? "continue" : "refuse";
					const answered = flight.plans().act(session, { do: "answer", action, words, holds: plan.holds }, "person", flight.now());
					if ("why" in answered) return ctx.ui.notify(answered.why, "warning");
					const what = action === "continue" ? "continued the plan" : "refused the request";
					promptAgent(`A person at this terminal ${what}${words === "" ? "" : `: "${words}"`}. Next: ${nextText(answered.plan)}.`);
					showWidget(ctx, answered.plan);
					return ctx.ui.notify(what, "info");
				}
				case "stop": {
					if (words === "") return ctx.ui.notify("stop needs a reason: /flightplan stop <reason>", "info");
					const stopped = flight.plans().act(session, { do: "stop", reason: words }, "person", flight.now());
					if ("why" in stopped) return ctx.ui.notify(stopped.why, "warning");
					promptAgent(`A person at this terminal ended the plan: "${words}". Stop all work.`);
					return showWidget(ctx, stopped.plan);
				}
				default:
					return ctx.ui.notify(USAGE, "info");
			}
		},
	});
}

/** Loaded with `--extension` in flights; runs only in a session the airport launched as a flight. */
export default function flightplanEntry(pi: ExtensionAPI): void {
	// Read once, when the extension is loaded, as the airport's own extension does.
	const env = { ...process.env };
	if (env.AIRPORT_PID && env.AIRPORT_PID !== String(process.pid)) return;
	const [role, home, ...flightVars] = ["AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "HC_TERMINAL_ID"].map(variable => env[variable] ?? "");
	if (role !== "flight" || [home, ...flightVars].some(value => value === "")) return;
	if (serverConfigOf(env)) {
		const refuse = (): never => {
			throw new PlanError("plans is not yet available in server mode");
		};
		const unported: Plans = { current: refuse, file: refuse, act: refuse };
		flightplanEngine(pi, { plans: () => unported, kinds: loadKinds(KINDS_DIR), now: Date.now, show: showPlan });
		return;
	}
	let store: Tickets | undefined;
	const tickets = (): Tickets => (store ??= openTickets(path.join(home, TICKET_FILE)));
	flightplanEngine(pi, {
		plans: () => tickets().plans,
		// A malformed shipped kind fails the load, so omp reports it once instead of every op failing.
		kinds: loadKinds(KINDS_DIR),
		now: Date.now,
		show: showPlan,
	});
}
