/**
 * Mutual-exclusion guard between `flight { op: "reset" }` and the controller's running subagent `task` calls.
 * Refuses reset while any async job of `type === "task"` or main-session `task` tool call is active,
 * and blocks new main-session `task` tool calls while a reset is in flight.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AirportError } from "../../core/store/store.ts";
import { endsTurn } from "../shared/turns.ts";

export const RESET_TASK_RUNNING =
	"cannot reset the controller checkout while a subagent task is running; wait for it to finish and try again";
export const RESET_ALREADY_IN_FLIGHT = "a controller checkout reset is already in progress";
export const TASK_BLOCKED_BY_RESET = "cannot start a subagent task while the controller checkout is resetting";

export interface ResetGuard {
	runReset: <T>(ctx: ExtensionContext, run: () => Promise<T>) => Promise<T>;
}

function hasRunningAsyncTask(ctx: ExtensionContext): boolean {
	const snapshot = ctx.getAsyncJobSnapshot?.();
	return Boolean(snapshot?.running.some(job => job.type === "task"));
}

export function registerResetGuard(pi: ExtensionAPI): ResetGuard {
	const inFlightTaskCalls = new Set<string>();
	let resetInFlight = false;

	pi.on("tool_call", (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.toolName !== "task") return undefined;
		if (resetInFlight) {
			return { block: true, reason: TASK_BLOCKED_BY_RESET };
		}
		inFlightTaskCalls.add(event.toolCallId);
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.toolName !== "task") return;
		inFlightTaskCalls.delete(event.toolCallId);
	});

	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		inFlightTaskCalls.clear();
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		inFlightTaskCalls.clear();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		inFlightTaskCalls.clear();
	});

	const runReset = async <T>(ctx: ExtensionContext, run: () => Promise<T>): Promise<T> => {
		if (resetInFlight) throw new AirportError(RESET_ALREADY_IN_FLIGHT);
		if (inFlightTaskCalls.size > 0 || hasRunningAsyncTask(ctx)) {
			throw new AirportError(RESET_TASK_RUNNING);
		}
		resetInFlight = true;
		try {
			return await run();
		} finally {
			resetInFlight = false;
		}
	};

	return { runReset };
}
