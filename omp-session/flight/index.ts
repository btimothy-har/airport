/** The pilot's side of the flight plan engine: wires the tool and the checker hooks to the store, shows the plan in the widget and answers the person's `/flightplan`. */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { scrub } from "../../core/format/text.ts";
import type { Plans, Result as PlanResult } from "../../core/store/plan-store.ts";
import { type Act, duration, type FileInput, headline, isOpen, nextText, type Plan, type StepState, type Who } from "../../core/store/plans.ts";
import { runAirport } from "../shared/airport-process.ts";
import { openSessionStore, type SessionStore } from "../shared/store.ts";
import { checkerHooks } from "./checker.ts";
import { KINDS_DIR, type KindDef, type KindName, loadKinds } from "./kinds.ts";
import { showPlan } from "./plan-view.ts";
import { flightplanTool, renderStatus } from "./tool.ts";

/** The async plan store interface shared by the flight plan engine, tool and checker hooks. */
export interface AsyncPlans {
	current(session: string): Promise<Plan | undefined>;
	file(session: string, input: FileInput, now: number): Promise<PlanResult>;
	act(session: string, act: Act, who: Who, now: number): Promise<PlanResult>;
}

export function asyncPlans(plans: Plans): AsyncPlans {
	return {
		current: async session => plans.current(session),
		file: async (session, input, now) => plans.file(session, input, now),
		act: async (session, act, who, now) => plans.act(session, act, who, now),
	};
}

export function sessionPlans(store: SessionStore, space: string): AsyncPlans {
	return {
		current: session => store.planCurrent(space, session),
		file: (session, input, now) => store.planFile(space, session, input, now),
		act: (session, act, who, now) => store.planAct(space, session, act, who, now),
	};
}

/** What the engine needs of the flight it runs in. */
export interface Flight {
	plans: () => AsyncPlans;
	kinds: ReadonlyMap<KindName, KindDef>;
	now: () => number;
	/** Opens the full-screen plan, which re-reads it through `read`. */
	show: (ctx: ExtensionContext, read: () => Promise<Plan | undefined>) => Promise<void>;
	/** Performs a person's `/flightplan resume` or `/flightplan stop` when the session token cannot act as `"person"` directly. */
	personAct?: (ask: { op: "resume"; session: string; holds: number; words: string } | { op: "stop"; session: string; reason: string }) => Promise<{ next: string } | { why: string }>;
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
	const planOf = (ctx: ExtensionContext): Promise<Plan | undefined> => flight.plans().current(ctx.sessionManager.getSessionId());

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

	const onSession = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		// A child session has its own id and no plan of its own.
		if (ctx.agent.kind === "sub") return;
		try {
			const plan = await planOf(ctx);
			if (isOpen(plan)) pi.sendMessage({ customType: "airport.flightplan.status", content: renderStatus(plan, flight.now()), display: true, attribution: "agent" }, { deliverAs: "aside" });
			showWidget(ctx, plan);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(scrub(`flightplan: the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`), "warning");
		}
	};
	pi.on("session_start", onSession);
	pi.on("session_switch", onSession);

	// Any tool result of the main session: a checker's verdict or a controller's answer changes the plan with no `flightplan` call of the pilot's.
	pi.on("tool_result", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		try {
			showWidget(ctx, await planOf(ctx));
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
				plan = await planOf(ctx);
			} catch (error) {
				return ctx.ui.notify(scrub(`flightplan: the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`), "warning");
			}
			const session = ctx.sessionManager.getSessionId();
			const actAsPerson = async (
				ask: Parameters<NonNullable<Flight["personAct"]>>[0],
				local: () => Promise<PlanResult>,
			): Promise<{ next: string; plan?: Plan } | { why: string }> => {
				if (flight.personAct !== undefined) {
					const done = await flight.personAct(ask);
					if ("why" in done) return done;
					let updated: Plan | undefined;
					try {
						updated = await planOf(ctx);
					} catch {
						// Best-effort widget refresh after the CLI already updated the plan.
					}
					return { next: done.next, plan: updated };
				}
				const done = await local();
				if ("why" in done) return done;
				return { next: nextText(done.plan), plan: done.plan };
			};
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
					const answered = await actAsPerson(
						{ op: "resume", session, holds: plan.holds, words },
						() => flight.plans().act(session, { do: "answer", action, words: action === "refuse" && words === "" ? "declined" : words, holds: plan.holds }, "person", flight.now()),
					);
					if ("why" in answered) return ctx.ui.notify(answered.why, "warning");
					const what = action === "continue" ? "continued the plan" : "refused the request";
					promptAgent(`A person at this terminal ${what}${words === "" ? "" : `: "${words}"`}. Next: ${answered.next}.`);
					if (answered.plan !== undefined) showWidget(ctx, answered.plan);
					return ctx.ui.notify(what, "info");
				}
				case "stop": {
					if (words === "") return ctx.ui.notify("stop needs a reason: /flightplan stop <reason>", "info");
					const stopped = await actAsPerson(
						{ op: "stop", session, reason: words },
						() => flight.plans().act(session, { do: "stop", reason: words }, "person", flight.now()),
					);
					if ("why" in stopped) return ctx.ui.notify(stopped.why, "warning");
					promptAgent(`A person at this terminal ended the plan: "${words}". Stop all work.`);
					if (stopped.plan !== undefined) showWidget(ctx, stopped.plan);
					return;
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
	const [role, home, space, ...flightVars] = ["AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "HC_TERMINAL_ID"].map(variable => env[variable] ?? "");
	if (role !== "flight" || [home, space, ...flightVars].some(value => value === "")) return;
	const store = openSessionStore(env, home);
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind === "main") store.dispose();
	});
	const personAct: Flight["personAct"] =
		store.mode === "server"
			? async ask => {
					const args =
						ask.op === "resume"
							? ["flightplan", "resume", ask.session, String(ask.holds), ...(ask.words ? [ask.words] : [])]
							: ["flightplan", "stop", ask.session, ask.reason];
					const ran = await runAirport(args, undefined, undefined, 30_000);
					return ran.code === 0 ? { next: ran.text.trim() } : { why: scrub(ran.text.trim() || "the airport program could not update the plan") };
				}
			: undefined;
	flightplanEngine(pi, {
		plans: () => sessionPlans(store, space),
		// A malformed shipped kind fails the load, so omp reports it once instead of every op failing.
		kinds: loadKinds(KINDS_DIR),
		now: Date.now,
		show: showPlan,
		personAct,
	});
}
