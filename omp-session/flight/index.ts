/** The pilot's side of the flight plan engine: wires the tool and the checker hooks to the store, shows the plan in the widget and answers the person's `/flightplan`. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ClientError, createClient, readUrlFile } from "../../client/index.ts";
import { scrub } from "../../core/format/text.ts";
import { ADMIN_TOKEN_FILE_ENV, serverConfigOf } from "../../core/host/server-env.ts";
import { type Act, duration, type FileInput, headline, isOpen, nextText, type Plan, type Result as PlanResult, type StepState, type Who } from "../../core/store/plans.ts";
import { actOnServerPlan, toPlan } from "../../core/store/server-map.ts";
import { fixedServerErrorMessage } from "../shared/server/index.ts";
import { openSessionStore, type SessionStore } from "../shared/store.ts";
import { checkerHooks } from "./checker.ts";
import { KINDS_DIR, type KindDef, type KindName, loadKinds } from "./kinds.ts";
import { showPlan } from "./plan-view.ts";
import { flightplanTool, renderStatus } from "./tool.ts";

/** The async plan store interface shared by the flight plan engine, tool and checker hooks. */
export interface AsyncPlans {
	current(session: string): Promise<Plan | undefined>;
	file(session: string, input: FileInput): Promise<PlanResult>;
	act(session: string, act: Act, who: Who): Promise<PlanResult>;
}

export function sessionPlans(store: SessionStore, space: string): AsyncPlans {
	return {
		current: session => store.planCurrent(space, session),
		file: (session, input) => store.planFile(space, session, input),
		act: (session, act, who) => store.planAct(space, session, act, who),
	};
}

/** What the engine needs of the flight it runs in. */
export interface Flight {
	plans: () => AsyncPlans;
	kinds: ReadonlyMap<KindName, KindDef>;
	now: () => number;
	/** Opens the full-screen plan, which re-reads it through `read`. */
	show: (ctx: ExtensionContext, read: () => Promise<Plan | undefined>) => Promise<void>;
	/** Applies a person's `/flightplan resume` or `/flightplan stop` directly through the server with the person's access token. */
	personAct: (ask: { op: "resume"; session: string; holds: number; words: string } | { op: "stop"; session: string; reason: string }) => Promise<{ next: string } | { why: string }>;
}

const MARKS: Record<StepState, string> = { planned: "·", open: "●", checking: "◐", held: "⏸", completed: "✓", dropped: "⊘" };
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
	checkerHooks(pi, { plans: flight.plans, kinds: flight.kinds, prompt: promptAgent });

	let widgetSeq = 0;
	const onSession = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		// A child session has its own id and no plan of its own.
		if (ctx.agent.kind === "sub") return;
		const seq = ++widgetSeq;
		try {
			const plan = await planOf(ctx);
			if (isOpen(plan)) pi.sendMessage({ customType: "airport.flightplan.status", content: renderStatus(plan, flight.now()), display: true, attribution: "agent" }, { deliverAs: "aside" });
			if (seq === widgetSeq) showWidget(ctx, plan);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(scrub(`flightplan: the plan store could not be used: ${error instanceof Error ? error.message : String(error)}`), "warning");
		}
	};
	pi.on("session_start", onSession);
	pi.on("session_switch", onSession);

	// Any tool result of the main session: a checker's verdict or a controller's answer changes the plan with no `flightplan` call of the pilot's.
	// Do not await: a slow or stalled server must never stall a pilot's tool calls.
	pi.on("tool_result", (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		const seq = ++widgetSeq;
		void planOf(ctx).then(
			plan => {
				if (seq === widgetSeq) showWidget(ctx, plan);
			},
			() => {
				// An unreadable store leaves the widget as it was: the tool says so when the pilot uses it.
			},
		);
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
			const actAsPerson = async (ask: Parameters<Flight["personAct"]>[0]): Promise<{ next: string; plan?: Plan } | { why: string }> => {
				const done = await flight.personAct(ask);
				if ("why" in done) return done;
				let updated: Plan | undefined;
				try {
					updated = await planOf(ctx);
				} catch {
					// Best-effort widget refresh after the server already updated the plan.
				}
				return { next: done.next, plan: updated };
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
					const answered = await actAsPerson({ op: "resume", session, holds: plan.holds, words });
					if ("why" in answered) return ctx.ui.notify(answered.why, "warning");
					const what = action === "continue" ? "continued the plan" : "refused the request";
					promptAgent(`A person at this terminal ${what}${words === "" ? "" : `: "${words}"`}. Next: ${answered.next}.`);
					if (answered.plan !== undefined) {
						widgetSeq++;
						showWidget(ctx, answered.plan);
					}
					return ctx.ui.notify(what, "info");
				}
				case "stop": {
					if (words === "") return ctx.ui.notify("stop needs a reason: /flightplan stop <reason>", "info");
					const stopped = await actAsPerson({ op: "stop", session, reason: words });
					if ("why" in stopped) return ctx.ui.notify(stopped.why, "warning");
					promptAgent(`A person at this terminal ended the plan: "${words}". Stop all work.`);
					if (stopped.plan !== undefined) {
						widgetSeq++;
						showWidget(ctx, stopped.plan);
					}
					return;
				}
				default:
					return ctx.ui.notify(USAGE, "info");
			}
		},
	});
}

/** Resolves the person's access token file: `AIRPORT_ADMIN_TOKEN_FILE`, else `$XDG_CONFIG_HOME/airport/human-token`, else `~/.config/airport/human-token`. */
function personTokenFileOf(env: NodeJS.ProcessEnv): string {
	const explicit = env[ADMIN_TOKEN_FILE_ENV]?.trim();
	if (explicit) return explicit;
	const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(env.HOME?.trim() || os.homedir(), ".config");
	return path.join(configHome, "airport", "human-token");
}

/** Builds the typed `/flightplan resume|stop` handler backed directly by `client.plans` with the person's access token only. */
export function createPersonPlanAct(env: NodeJS.ProcessEnv): Flight["personAct"] {
	const config = serverConfigOf(env);
	const baseUrl = config?.url ?? (config?.urlFile ? readUrlFile(config.urlFile) : undefined);
	return async ask => {
		if (!baseUrl) return { why: "flightplan resume and stop need an airport server: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE" };
		const tokenFile = personTokenFileOf(env);
		if (!fs.existsSync(tokenFile)) return { why: `${ADMIN_TOKEN_FILE_ENV} or ${tokenFile} is required for host operations` };
		const client = createClient({ baseUrl, tokenFile, timeoutMs: 30_000 });
		try {
			if (ask.op === "stop") {
				const done = await actOnServerPlan(client, ask.session, "person", { do: "stop", reason: ask.reason }, {
					onError: error => {
						throw error;
					},
				});
				return "plan" in done ? { next: "ended" } : done;
			}
			const raw = await client.plans.getBySession(ask.session);
			const current = raw ? toPlan(raw) : undefined;
			if (!isOpen(current)) return { why: "no open flight plan" };
			if (current.state !== "held" || !current.hold) return { why: "the flight plan is not held" };
			const action = current.hold.reason === "failed" ? "continue" : "refuse";
			const done = await actOnServerPlan(client, ask.session, "person", { do: "answer", action, words: ask.words, holds: ask.holds }, {
				onError: error => {
					throw error;
				},
			});
			return "plan" in done ? { next: nextText(done.plan) } : done;
		} catch (error) {
			if (error instanceof ClientError) {
				if (error.status === 401 || error.code === "unauthorized" || error.code === "token_unavailable") {
					return { why: `the airport server refused the person token in ${tokenFile}` };
				}
				const msg = error.code !== "http_error" && error.status === 403 && error.message.trim() !== ""
					? scrub(error.message.trim())
					: fixedServerErrorMessage(error);
				return { why: msg };
			}
			throw error;
		}
	};
}

/** Loaded with `--extension` in flights; runs only in a session the airport launched as a flight. */
export default function flightplanEntry(pi: ExtensionAPI): void {
	// Read once, when the extension is loaded, as the airport's own extension does.
	const env = { ...process.env };
	if (env.AIRPORT_PID && env.AIRPORT_PID !== String(process.pid)) return;
	const [role, home, space, ...flightVars] = ["AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "HC_TERMINAL_ID"].map(variable => env[variable] ?? "");
	if (role !== "flight" || [home, space, ...flightVars].some(value => value === "")) return;
	const store = openSessionStore(env);
	flightplanEngine(pi, {
		plans: () => sessionPlans(store, space),
		// A malformed shipped kind fails the load, so omp reports it once instead of every op failing.
		kinds: loadKinds(KINDS_DIR),
		now: Date.now,
		show: showPlan,
		personAct: createPersonPlanAct(env),
	});
}
