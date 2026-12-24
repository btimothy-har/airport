/**
 * The controller's moved-branch and failed-fetch checkout notifier:
 * delivers `controller_checkout_updated` SSE events as displayed custom aside messages,
 * deduplicated by event `seq`, once per distinct `(head, target)` move (behind, ahead, or diverged)
 * and once per consecutive run of failures (fixed `error_kind`, no raw git/remote text),
 * never as user text and independent of `flight watch` inbox muting.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData } from "../../client/index.ts";
import { scrub } from "../../core/format/text.ts";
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
	onTurnStart: (ctx: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

const commitCount = (n: number): string => (n === 1 ? "1 commit" : `${n} commits`);

function formatMoved(data: ControllerCheckoutUpdatedData): string {
	const rawBranch = data.branch?.trim() ?? "";
	const branchLabel = rawBranch !== "" ? scrub(rawBranch) : "the default branch";
	const hint = `run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`;
	if (data.behind > 0 && data.ahead > 0) {
		return `Your checkout has diverged from ${branchLabel} (${data.behind} behind, ${data.ahead} ahead); ${hint}`;
	}
	if (data.behind > 0) {
		return `Your checkout is ${commitCount(data.behind)} behind ${branchLabel}; ${hint}`;
	}
	if (data.ahead > 0) {
		return `Your checkout is ${commitCount(data.ahead)} ahead of ${branchLabel} (default branch moved); ${hint}`;
	}
	return `Your checkout differs from ${branchLabel}; ${hint}`;
}

export function registerCheckoutNotice(s: AirportSession): CheckoutNotice {
	const { pi, space } = s;
	let lastSeq: number | undefined;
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

	const clearState = (ctx: ExtensionContext, resetSession: boolean): void => {
		cancelTimer(ctx);
		pending = undefined;
		lastMovedKey = undefined;
		failedNotified = false;
		if (resetSession) {
			lastSeq = undefined;
			postTurn = false;
		}
	};

	const onCheckoutUpdated = (ctx: ExtensionContext, data: ControllerCheckoutUpdatedData): void => {
		if (data.tower_id !== space) return;
		if (lastSeq !== undefined && data.seq <= lastSeq) return;
		lastSeq = data.seq;

		let notice: PendingNotice;
		if (data.error_kind != null) {
			if (failedNotified) return;
			notice = { kind: "failed", content: FAILURE_TEXT[data.error_kind] };
		} else {
			// Every error-free event ends any failure run and drops a deferred failure before move dedup.
			failedNotified = false;
			if (pending?.kind === "failed") {
				pending = undefined;
				cancelTimer(ctx);
			}
			const moved = data.behind > 0 || data.ahead > 0 || (data.head != null && data.target != null && data.head !== data.target);
			if (!moved) {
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
