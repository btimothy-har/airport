/**
 * The controller's pushed-inbox notifier: forwards server-pushed unread counts as a compact count-only line when idle,
 * or once after a running turn ends. Never polls on a timer and never quotes item text.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { scrub } from "../../core/format/text.ts";
import { AirportError } from "../../core/store/store.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, endsTurn } from "../shared/turns.ts";
import { unreadLine } from "./updates.ts";
/** What the controller's other hooks take from the notifier: pushed SSE counts, mute toggle (`flight watch`), clear after read, and shutdown cleanup. */
export interface Look {
	onUnreadCount: (ctx: ExtensionContext | undefined, total: number) => void;
	setMuted: (ctx: ExtensionContext, muted: boolean) => void;
	clearPending: (ctx?: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

export function registerLook(s: AirportSession): Look {
	const { pi, space, store, activate } = s;
	let muted = false;
	let pendingCount = 0;
	let notifiedCount = 0;
	let afterTurn: Timer | undefined;
	let afterTurnCtx: ExtensionContext | undefined;

	const cancelTimer = (ctx?: ExtensionContext): void => {
		if (!afterTurn) return;
		(ctx ?? afterTurnCtx)?.clearTimer(afterTurn);
		afterTurn = undefined;
		afterTurnCtx = undefined;
	};

	const deliver = (ctx: ExtensionContext, count: number): void => {
		if (muted || count <= 0 || count === notifiedCount || !ctx.isIdle()) return;
		notifiedCount = count;
		try {
			void Promise.resolve(pi.sendUserMessage(unreadLine(count), { attribution: "agent" })).then(
				() => {
					if (pendingCount === count) pendingCount = 0;
				},
				() => {
					if (notifiedCount === count) notifiedCount = 0;
					pendingCount = Math.max(pendingCount, count);
				},
			);
		} catch {
			if (notifiedCount === count) notifiedCount = 0;
			pendingCount = Math.max(pendingCount, count);
		}
	};

	const onUnreadCount = (ctx: ExtensionContext | undefined, total: number): void => {
		if (muted) return;
		if (total <= 0) {
			pendingCount = 0;
			notifiedCount = 0;
			cancelTimer(ctx);
			return;
		}
		if (total !== notifiedCount) notifiedCount = 0;
		if (!ctx) {
			pendingCount = total;
			return;
		}
		if (ctx.isIdle()) {
			if (total === notifiedCount) return;
			cancelTimer(ctx);
			deliver(ctx, total);
		} else {
			pendingCount = total;
		}
	};

	const setMuted = (ctx: ExtensionContext, next: boolean): void => {
		const wasMuted = muted;
		muted = next;
		if (muted) {
			pendingCount = 0;
			notifiedCount = 0;
			cancelTimer(ctx);
		} else if (wasMuted) {
			void store.inbox(space).then(
				res => onUnreadCount(ctx, res.counts.total),
				() => {
					// Best-effort refresh on unmute; next server push still delivers.
				},
			);
		}
	};

	const clearPending = (ctx?: ExtensionContext): void => {
		pendingCount = 0;
		notifiedCount = 0;
		cancelTimer(ctx);
	};

	// omp clears its streaming state after the `agent_end` listeners return, so a deferred push sends one moment after the turn ends.
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		if (muted || pendingCount <= 0) return;
		cancelTimer(ctx);
		afterTurnCtx = ctx;
		afterTurn = ctx.setTimeout(() => {
			afterTurn = undefined;
			afterTurnCtx = undefined;
			if (muted || pendingCount <= 0 || !ctx.isIdle()) return;
			deliver(ctx, pendingCount);
		}, AFTER_TURN_MS);
	});

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await activate();
		try {
			muted = (await store.watch(space)) === 0;
		} catch (error) {
			if (error instanceof AirportError && error.kind === "not_found") {
				muted = false;
				return;
			}
			if (ctx.hasUI) ctx.ui.notify(scrub(`airport: ${error instanceof Error ? error.message : String(error)}`), "warning");
		}
	});

	const stop = (ctx: ExtensionContext): void => {
		pendingCount = 0;
		cancelTimer(ctx);
	};

	return { onUnreadCount, setMuted, clearPending, stop };
}
