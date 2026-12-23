/**
 * The controller's pushed-inbox notifier: forwards server-pushed unread counts as a displayed custom message
 * within a 10-second timing window (waking an idle controller and arriving as a mid-turn aside during a turn).
 * Never polls on a timer and never quotes item text.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { InboxUnreadCounts } from "../../client/index.ts";
import { scrub } from "../../core/format/text.ts";
import { AirportError } from "../../core/store/store.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, ASIDE_CUSTOM_DELIVERY, endsTurn } from "../shared/turns.ts";
import { unreadLine } from "./updates.ts";
import { createUnreadWindow } from "./window.ts";

/** Custom message type for the controller's unread-count notices. */
export const UNREAD_CUSTOM_TYPE = "airport.controller.unread";
/** What the controller's other hooks take from the notifier: pushed SSE counts, inbox refresh, mute toggle (`flight watch`), read notification, and shutdown cleanup. */
export interface Look {
	onUnreadCounts: (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts) => void;
	refresh: (ctx: ExtensionContext | undefined, resetNotified?: boolean) => void;
	setMuted: (ctx: ExtensionContext, muted: boolean) => void;
	onRead: (ctx: ExtensionContext | undefined, remaining: InboxUnreadCounts) => void;
	onTurnStart: (ctx: ExtensionContext) => void;
	stop: (ctx: ExtensionContext) => void;
}

export function registerLook(s: AirportSession): Look {
	const { pi, space, store, activate } = s;
	let muted = false;
	let pendingCounts: InboxUnreadCounts | undefined;
	let afterTurn: Timer | undefined;
	let afterTurnCtx: ExtensionContext | undefined;
	let inboxSeq = 0;
	let needsRefreshAfterTurn = false;
	let refreshRetries = 0;
	let sendRetries = 0;
	let postTurn = false;
	const cancelTimer = (ctx?: ExtensionContext): void => {
		if (!afterTurn) return;
		(ctx ?? afterTurnCtx)?.clearTimer(afterTurn);
		afterTurn = undefined;
		afterTurnCtx = undefined;
	};

	const sendCount = (ctx: ExtensionContext, counts: InboxUnreadCounts): boolean => {
		if (muted || counts.total <= 0) return false;
		if (postTurn && !ctx.isIdle()) {
			if (!pendingCounts) pendingCounts = counts;
			armAfterTurn(ctx);
			return false;
		}
		try {
			pi.sendMessage(
				{ customType: UNREAD_CUSTOM_TYPE, content: unreadLine(counts.total), display: true, attribution: "agent" },
				ASIDE_CUSTOM_DELIVERY,
			);
			sendRetries = 0;
			pendingCounts = undefined;
			return true;
		} catch {
			if (!pendingCounts) pendingCounts = counts;
			if (sendRetries < 1) {
				sendRetries++;
				armAfterTurn(ctx);
			}
			return false;
		}
	};

	const window = createUnreadWindow(sendCount);

	const refreshAfterTurn = (ctx: ExtensionContext): void => {
		const reqSeq = inboxSeq;
		const fallback = pendingCounts;
		void store.inbox(space).then(
			res => {
				if (reqSeq !== inboxSeq) return;
				refreshRetries = 0;
				needsRefreshAfterTurn = false;
				pendingCounts = undefined;
				onUnreadCounts(ctx, res.counts);
			},
			() => {
				if (muted || reqSeq !== inboxSeq) return;
				if (fallback && fallback.total > 0) {
					refreshRetries = 0;
					needsRefreshAfterTurn = false;
					if (ctx.isIdle()) {
						if (window.offer(ctx, fallback) === "queued") pendingCounts = fallback;
					} else {
						pendingCounts = fallback;
					}
				} else if (refreshRetries < 1) {
					refreshRetries++;
					armAfterTurn(ctx, AFTER_TURN_MS * 3);
				} else {
					refreshRetries = 0;
					needsRefreshAfterTurn = false;
				}
			},
		);
	};

	const armAfterTurn = (ctx: ExtensionContext, delayMs = AFTER_TURN_MS): void => {
		cancelTimer(ctx);
		afterTurnCtx = ctx;
		afterTurn = ctx.setTimeout(() => {
			afterTurn = undefined;
			afterTurnCtx = undefined;
			if (muted) {
				postTurn = false;
				return;
			}
			if (!ctx.isIdle()) {
				armAfterTurn(ctx, delayMs);
				return;
			}
			postTurn = false;
			if (needsRefreshAfterTurn) {
				refreshAfterTurn(ctx);
			} else if (pendingCounts && pendingCounts.total > 0) {
				const next = pendingCounts;
				pendingCounts = undefined;
				if (window.offer(ctx, next) === "queued") pendingCounts = next;
			}
		}, delayMs);
	};

	const onUnreadCounts = (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts): void => {
		inboxSeq++;
		refreshRetries = 0;
		sendRetries = 0;
		if (muted) return;
		if (counts.total <= 0) {
			pendingCounts = undefined;
			window.onRead(counts);
			if (!needsRefreshAfterTurn) cancelTimer(ctx);
			return;
		}
		if (!ctx) {
			pendingCounts = counts;
			return;
		}
		if (ctx.isIdle()) {
			postTurn = false;
			needsRefreshAfterTurn = false;
			pendingCounts = undefined;
			cancelTimer(ctx);
			if (window.offer(ctx, counts) === "queued") pendingCounts = counts;
		} else if (postTurn) {
			pendingCounts = counts;
			armAfterTurn(ctx);
		} else {
			if (window.offer(ctx, counts) === "queued") pendingCounts = counts;
		}
	};

	const refresh = (ctx: ExtensionContext | undefined, resetNotified = false): void => {
		if (resetNotified) {
			inboxSeq++;
			refreshRetries = 0;
			sendRetries = 0;
			pendingCounts = undefined;
			needsRefreshAfterTurn = false;
			cancelTimer(ctx);
			window.reset(ctx);
		}
		if (muted) return;
		const reqSeq = inboxSeq;
		void store.inbox(space).then(
			res => {
				if (reqSeq !== inboxSeq) return;
				onUnreadCounts(ctx, res.counts);
			},
			() => {
				// Best-effort refresh on resync/switch/unmute/post-read; next server push still delivers.
			},
		);
	};

	const setMuted = (ctx: ExtensionContext, next: boolean): void => {
		const wasMuted = muted;
		muted = next;
		if (muted) {
			inboxSeq++;
			refreshRetries = 0;
			sendRetries = 0;
			pendingCounts = undefined;
			needsRefreshAfterTurn = false;
			postTurn = false;
			cancelTimer(ctx);
			window.reset(ctx);
		} else if (wasMuted) {
			refresh(ctx);
		}
	};

	const onRead = (ctx: ExtensionContext | undefined, remaining: InboxUnreadCounts): void => {
		inboxSeq++;
		refreshRetries = 0;
		window.onRead(remaining);
		if (remaining.total <= 0) {
			pendingCounts = undefined;
			cancelTimer(ctx);
			if (!muted) needsRefreshAfterTurn = true;
			return;
		}
		if (muted) return;
		needsRefreshAfterTurn = true;
		pendingCounts = remaining;
		if (ctx && postTurn) armAfterTurn(ctx);
	};

	const onTurnStart = (ctx: ExtensionContext): void => {
		postTurn = false;
		cancelTimer(ctx);
	};
	// omp clears its streaming state after the `agent_end` listeners return, so a deferred push sends one moment after the turn ends.
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !endsTurn(event)) return;
		postTurn = true;
		if (muted) return;
		if ((pendingCounts && pendingCounts.total > 0) || needsRefreshAfterTurn) armAfterTurn(ctx);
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
		inboxSeq++;
		refreshRetries = 0;
		sendRetries = 0;
		pendingCounts = undefined;
		needsRefreshAfterTurn = false;
		postTurn = false;
		cancelTimer(ctx);
		window.reset(ctx);
	};

	return { onUnreadCounts, refresh, setMuted, onRead, onTurnStart, stop };
}
