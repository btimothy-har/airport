/**
 * The controller's moved-branch and failed-fetch checkout notifier:
 * delivers `controller_checkout_updated` SSE events as displayed custom aside messages,
 * once per distinct `(head, target)` move and once per consecutive run of failed fetches,
 * never as user text and independent of `flight watch` inbox muting.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ControllerCheckoutUpdatedData } from "../../client/index.ts";
import { scrub } from "../../core/format/text.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, ASIDE_CUSTOM_DELIVERY, endsTurn } from "../shared/turns.ts";

const CHECKOUT_CUSTOM_TYPE = "airport.controller.checkout";

type PendingNotice =
	| { kind: "moved"; key: string; content: string }
	| { kind: "failed"; content: string };

export interface CheckoutNotice {
	onCheckoutUpdated: (ctx: ExtensionContext, data: ControllerCheckoutUpdatedData) => void;
	onReset: (ctx: ExtensionContext) => void;
	onTurnStart: (ctx: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

function formatMoved(data: ControllerCheckoutUpdatedData): string {
	const rawBranch = data.branch?.trim() ?? "";
	const branchLabel = rawBranch !== "" ? scrub(rawBranch) : "the default branch";
	const commits = data.behind === 1 ? "1 commit" : `${data.behind} commits`;
	return `Your checkout is ${commits} behind ${branchLabel}; run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`;
}

function formatFailed(error: string): string {
	const detail = scrub(error.trim());
	return detail !== ""
		? `Could not fetch updates for your checkout: ${detail}.`
		: "Could not fetch updates for your checkout.";
}

export function registerCheckoutNotice(s: AirportSession): CheckoutNotice {
	const { pi, space } = s;
	let lastMovedKey: string | undefined;
	let failedNotified = false;
	let pending: PendingNotice | undefined;
	let afterTurn: Timer | undefined;
	let afterTurnCtx: ExtensionContext | undefined;
	let postTurn = false;

	const cancelTimer = (ctx?: ExtensionContext): void => {
		if (!afterTurn) return;
		(ctx ?? afterTurnCtx)?.clearTimer(afterTurn);
		afterTurn = undefined;
		afterTurnCtx = undefined;
	};

	const armAfterTurn = (ctx: ExtensionContext, delayMs = AFTER_TURN_MS): void => {
		cancelTimer(ctx);
		afterTurnCtx = ctx;
		afterTurn = ctx.setTimeout(() => {
			afterTurn = undefined;
			afterTurnCtx = undefined;
			if (!ctx.isIdle()) {
				armAfterTurn(ctx, delayMs);
				return;
			}
			postTurn = false;
			if (!pending) return;
			const next = pending;
			pending = undefined;
			deliver(next);
		}, delayMs);
	};

	const deliver = (notice: PendingNotice): void => {
		if (notice.kind === "moved" && notice.key === lastMovedKey) return;
		if (notice.kind === "failed" && failedNotified) return;
		try {
			pi.sendMessage(
				{ customType: CHECKOUT_CUSTOM_TYPE, content: notice.content, display: true, attribution: "agent" },
				ASIDE_CUSTOM_DELIVERY,
			);
			if (notice.kind === "moved") lastMovedKey = notice.key;
			else failedNotified = true;
		} catch {
			// Keep the notice pending without tearing down the shared SSE stream; no retry loop.
			pending = notice;
		}
	};

	const clearState = (ctx: ExtensionContext, resetTurn: boolean): void => {
		cancelTimer(ctx);
		pending = undefined;
		lastMovedKey = undefined;
		failedNotified = false;
		if (resetTurn) postTurn = false;
	};

	const onCheckoutUpdated = (ctx: ExtensionContext, data: ControllerCheckoutUpdatedData): void => {
		if (data.tower_id !== space) return;
		let notice: PendingNotice;
		if (typeof data.error === "string") {
			if (failedNotified) return;
			notice = { kind: "failed", content: formatFailed(data.error) };
		} else {
			// Every error-free event ends any failure run and drops a deferred failure before move dedup.
			failedNotified = false;
			if (pending?.kind === "failed") {
				pending = undefined;
				cancelTimer(ctx);
			}
			if (data.behind <= 0) {
				clearState(ctx, false);
				return;
			}
			const key = `${data.head ?? ""}->${data.target ?? ""}`;
			if (key === lastMovedKey) return;
			notice = { kind: "moved", key, content: formatMoved(data) };
		}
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
		deliver(notice);
	};

	const onReset = (ctx: ExtensionContext): void => {
		clearState(ctx, false);
	};

	const onTurnStart = (ctx: ExtensionContext): void => {
		postTurn = false;
		cancelTimer(ctx);
		if (!pending) return;
		const next = pending;
		pending = undefined;
		deliver(next);
	};

	const stop = (ctx: ExtensionContext): void => {
		clearState(ctx, true);
	};

	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		postTurn = true;
		if (pending) armAfterTurn(ctx);
	});

	return { onCheckoutUpdated, onReset, onTurnStart, stop };
}
