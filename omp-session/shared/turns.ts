import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
/**
 * How a message reaches a session around its turns: the controller's look times its turn ends with `AFTER_TURN_MS` and `endsTurn`; a flight's mailbox sends mid-turn with `BUSY_DELIVERY`.
 */

/** How a message reaches a session that is mid-turn: omp reads an aside after the current batch of tool calls, cuts no running tool, and puts no interjection notice above the text. */
export const BUSY_DELIVERY = { deliverAs: "aside", attribution: "agent" } as const;
/** How long after a turn ends the controller's poll (`round`) looks once more: omp clears its streaming state only after the `agent_end` listeners return. */
export const AFTER_TURN_MS = 1000;
/** Whether an `agent_end` is a turn's end: a stop the run goes on from is not, unless only outside work (a background job) resumes it. */
export const endsTurn = (event: { willContinue?: boolean; awaitingAsyncWork?: boolean }): boolean => event.willContinue !== true || event.awaitingAsyncWork === true;
/** Activity to report at terminal `agent_end`: `"error"` when the last assistant message stopped with `"error"`, otherwise `"idle"`. */
export const turnEndActivity = (
	event: { messages?: ReadonlyArray<{ role?: unknown; stopReason?: unknown }> } | undefined,
): "idle" | "error" => {
	const messages = event?.messages;
	if (!Array.isArray(messages)) return "idle";
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") return message.stopReason === "error" ? "error" : "idle";
	}
	return "idle";
};
/**
 * Tracks open approval and plan-review dialogs for a main session, reporting `"blocked"` when the first opens
 * and `"working"` when the last closes. Never awaits inside `*_requested` handlers (omp waits on handlers before opening the dialog).
 */
export function trackDialogActivity(
	pi: ExtensionAPI,
	report: (activity: "blocked" | "working") => Promise<void>,
): { clear(): void } {
	const open = new Set<string>();
	const opened = (key: string): void => {
		const wasEmpty = open.size === 0;
		open.add(key);
		if (wasEmpty) void report("blocked");
	};
	const closed = (key: string): void => {
		if (!open.delete(key) || open.size > 0) return;
		void report("working");
	};
	pi.on("tool_approval_requested", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		opened(`approval:${event.approvalId}`);
	});
	pi.on("tool_approval_resolved", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		closed(`approval:${event.approvalId}`);
	});
	pi.on("plan_review_requested", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		opened(`plan:${event.reviewId}`);
	});
	pi.on("plan_review_resolved", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		closed(`plan:${event.reviewId}`);
	});
	return { clear: () => open.clear() };
}
