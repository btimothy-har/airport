/**
 * Controller checkout notifier for `controller_checkout_updated` SSE events:
 * delivers displayed custom aside messages (no remote text), once per distinct move or failure run.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData } from "../../client/index.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, ASIDE_CUSTOM_DELIVERY, endsTurn } from "../shared/turns.ts";

const CHECKOUT_CUSTOM_TYPE = "airport.controller.checkout";

const FAILURE_TEXT: Record<ControllerCheckoutErrorKind, string> = {
	fetch_failed: "Could not fetch updates for your controller checkout.",
	no_default_branch: "Could not determine the default branch for your controller checkout.",
	checkout_unreadable: "Could not read your controller checkout.",
};

type PendingNotice =
	| { kind: "moved"; key: string; content: string }
	| { kind: "failed"; content: string };

export interface CheckoutNotice {
	onCheckoutUpdated: (ctx: ExtensionContext, data: ControllerCheckoutUpdatedData) => void;
	onReset: (ctx: ExtensionContext) => void;
	onSwitch: (ctx: ExtensionContext) => void;
	onTurnStart: (ctx: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

const commitCount = (n: number): string => (n === 1 ? "1 commit" : `${n} commits`);

function formatMoved(data: ControllerCheckoutUpdatedData): string {
	if (data.ahead > 0) {
		const verb = data.ahead === 1 ? "is" : "are";
		const behind = data.behind > 0 ? ` and is ${data.behind} behind it` : "";
		return `Your checkout has ${commitCount(data.ahead)} that ${verb} not on the default branch${behind}. A reset (\`flight { op: "reset" }\`) would permanently discard them along with any uncommitted changes.`;
	}
	return `The default branch has moved: your checkout is ${commitCount(data.behind)} behind it. To update it, run \`flight { op: "reset" }\` once no subagent task is running; a reset permanently discards uncommitted changes and any commits in your checkout.`;
}

export function registerCheckoutNotice(s: AirportSession): CheckoutNotice {
	const { pi, space } = s;
	let lastSeq: number | undefined;
	let lastMovedKey: string | undefined;
	let lastKnown: PendingNotice | undefined;
	let failedNotified = false;
	let pending: PendingNotice | undefined;
	let afterTurn: Timer | undefined;
	let postTurn = false;
	let sendRetries = 0;

	const cancelTimer = (ctx: ExtensionContext): void => {
		if (!afterTurn) return;
		ctx.clearTimer(afterTurn);
		afterTurn = undefined;
	};

	const armAfterTurn = (ctx: ExtensionContext, delayMs = AFTER_TURN_MS): void => {
		cancelTimer(ctx);
		afterTurn = ctx.setTimeout(() => {
			afterTurn = undefined;
			if (!ctx.isIdle()) {
				armAfterTurn(ctx, delayMs);
				return;
			}
			postTurn = false;
			if (!pending) return;
			const next = pending;
			pending = undefined;
			deliver(ctx, next);
		}, delayMs);
	};

	const deliver = (ctx: ExtensionContext, notice: PendingNotice): void => {
		try {
			pi.sendMessage(
				{ customType: CHECKOUT_CUSTOM_TYPE, content: notice.content, display: true, attribution: "agent" },
				ASIDE_CUSTOM_DELIVERY,
			);
			sendRetries = 0;
			if (notice.kind === "moved") lastMovedKey = notice.key;
			else failedNotified = true;
		} catch {
			// Keep the notice pending without tearing down the shared SSE stream; retry once after AFTER_TURN_MS.
			pending = notice;
			if (sendRetries < 1) {
				sendRetries++;
				armAfterTurn(ctx);
			}
		}
	};

	const clearNoticeState = (ctx: ExtensionContext): void => {
		cancelTimer(ctx);
		pending = undefined;
		lastMovedKey = undefined;
		failedNotified = false;
		sendRetries = 0;
	};

	const onCheckoutUpdated = (ctx: ExtensionContext, data: ControllerCheckoutUpdatedData): void => {
		if (data.tower_id !== space) return;
		// Drop only an equal seq; a lower seq means the server restarted and its counter began again.
		if (data.seq === lastSeq) return;
		lastSeq = data.seq;

		let notice: PendingNotice;
		if (data.error_kind != null) {
			notice = { kind: "failed", content: FAILURE_TEXT[data.error_kind] };
			lastKnown = notice;
			if (failedNotified) return;
		} else {
			// Every error-free event ends any failure run and drops a deferred failure before move dedup.
			failedNotified = false;
			if (pending?.kind === "failed") {
				pending = undefined;
				cancelTimer(ctx);
			}
			if (data.behind <= 0 && data.ahead <= 0) {
				lastKnown = undefined;
				clearNoticeState(ctx);
				return;
			}
			const key = `${data.head ?? ""}->${data.target ?? ""}`;
			notice = { kind: "moved", key, content: formatMoved(data) };
			lastKnown = notice;
			if (key === lastMovedKey) return;
		}

		sendRetries = 0;
		if (postTurn && !ctx.isIdle()) {
			pending = notice;
			armAfterTurn(ctx);
			return;
		}
		if (ctx.isIdle()) {
			postTurn = false;
			cancelTimer(ctx);
		}
		pending = undefined;
		deliver(ctx, notice);
	};

	const onReset = (ctx: ExtensionContext): void => {
		lastKnown = undefined;
		clearNoticeState(ctx);
	};

	const onSwitch = (ctx: ExtensionContext): void => {
		clearNoticeState(ctx);
		postTurn = false;
		if (lastKnown) deliver(ctx, lastKnown);
	};

	const onTurnStart = (ctx: ExtensionContext): void => {
		postTurn = false;
		cancelTimer(ctx);
		if (!pending) return;
		const next = pending;
		pending = undefined;
		deliver(ctx, next);
	};

	const stop = (ctx: ExtensionContext): void => {
		lastKnown = undefined;
		lastSeq = undefined;
		postTurn = false;
		clearNoticeState(ctx);
	};

	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		postTurn = true;
		if (pending) armAfterTurn(ctx);
	});

	return { onCheckoutUpdated, onReset, onSwitch, onTurnStart, stop };
}
