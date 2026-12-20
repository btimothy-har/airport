/**
 * The controller's pushed-inbox notifier: forwards server-pushed unread counts as a compact count-only line when idle,
 * or once after a running turn ends. Never polls on a timer and never quotes item text.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { InboxUnreadCounts } from "../../client/index.ts";
import { scrub } from "../../core/format/text.ts";
import { AirportError } from "../../core/store/store.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, endsTurn } from "../shared/turns.ts";
import { unreadLine } from "./updates.ts";

/** What the controller's other hooks take from the notifier: pushed SSE counts, inbox refresh, mute toggle (`flight watch`), clear after read, and shutdown cleanup. */
export interface Look {
	onUnreadCounts: (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts) => void;
	refresh: (ctx: ExtensionContext | undefined, resetNotified?: boolean) => void;
	setMuted: (ctx: ExtensionContext, muted: boolean) => void;
	clearPending: (ctx?: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

const countsKey = (counts: InboxUnreadCounts): string => `${counts.updates}:${counts.messages}:${counts.conditions}`;

export function registerLook(s: AirportSession): Look {
	const { pi, space, store, activate } = s;
	let muted = false;
	let pendingCounts: InboxUnreadCounts | undefined;
	let notifiedKey = "";
	let afterTurn: Timer | undefined;
	let afterTurnCtx: ExtensionContext | undefined;

	const cancelTimer = (ctx?: ExtensionContext): void => {
		if (!afterTurn) return;
		(ctx ?? afterTurnCtx)?.clearTimer(afterTurn);
		afterTurn = undefined;
		afterTurnCtx = undefined;
	};

	const deliver = (ctx: ExtensionContext, counts: InboxUnreadCounts): void => {
		const key = countsKey(counts);
		if (muted || counts.total <= 0 || key === notifiedKey || !ctx.isIdle()) return;
		notifiedKey = key;
		try {
			void Promise.resolve(pi.sendUserMessage(unreadLine(counts.total), { attribution: "agent" })).then(
				() => {
					if (pendingCounts && countsKey(pendingCounts) === key) pendingCounts = undefined;
				},
				() => {
					if (notifiedKey === key) notifiedKey = "";
					pendingCounts = counts;
				},
			);
		} catch {
			if (notifiedKey === key) notifiedKey = "";
			pendingCounts = counts;
		}
	};

	const onUnreadCounts = (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts): void => {
		if (muted) return;
		if (counts.total <= 0) {
			pendingCounts = undefined;
			notifiedKey = "";
			cancelTimer(ctx);
			return;
		}
		const key = countsKey(counts);
		if (key !== notifiedKey) notifiedKey = "";
		if (!ctx) {
			pendingCounts = counts;
			return;
		}
		if (ctx.isIdle()) {
			if (key === notifiedKey) return;
			cancelTimer(ctx);
			deliver(ctx, counts);
		} else {
			pendingCounts = counts;
		}
	};

	const refresh = (ctx: ExtensionContext | undefined, resetNotified = false): void => {
		if (resetNotified) {
			notifiedKey = "";
			pendingCounts = undefined;
			cancelTimer(ctx);
		}
		if (muted) return;
		void store.inbox(space).then(
			res => onUnreadCounts(ctx, res.counts),
			() => {
				// Best-effort refresh on resync/switch/unmute; next server push still delivers.
			},
		);
	};

	const setMuted = (ctx: ExtensionContext, next: boolean): void => {
		const wasMuted = muted;
		muted = next;
		if (muted) {
			pendingCounts = undefined;
			notifiedKey = "";
			cancelTimer(ctx);
		} else if (wasMuted) {
			refresh(ctx);
		}
	};

	const clearPending = (ctx?: ExtensionContext): void => {
		pendingCounts = undefined;
		notifiedKey = "";
		cancelTimer(ctx);
	};

	// omp clears its streaming state after the `agent_end` listeners return, so a deferred push sends one moment after the turn ends.
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		if (muted || !pendingCounts || pendingCounts.total <= 0) return;
		cancelTimer(ctx);
		afterTurnCtx = ctx;
		afterTurn = ctx.setTimeout(() => {
			afterTurn = undefined;
			afterTurnCtx = undefined;
			if (muted || !pendingCounts || pendingCounts.total <= 0 || !ctx.isIdle()) return;
			deliver(ctx, pendingCounts);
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
		pendingCounts = undefined;
		cancelTimer(ctx);
	};

	return { onUnreadCounts, refresh, setMuted, clearPending, stop };
}
