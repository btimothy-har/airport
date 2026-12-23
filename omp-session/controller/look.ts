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

/** What the controller's other hooks take from the notifier: pushed SSE counts, inbox refresh, mute toggle (`flight watch`), read notification, and shutdown cleanup. */
export interface Look {
	onUnreadCounts: (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts) => void;
	refresh: (ctx: ExtensionContext | undefined, resetNotified?: boolean) => void;
	setMuted: (ctx: ExtensionContext, muted: boolean) => void;
	onRead: (ctx: ExtensionContext | undefined, remaining: InboxUnreadCounts) => void;
	onTurnStart: (ctx: ExtensionContext) => void;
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
	let inboxSeq = 0;
	let needsRefreshAfterTurn = false;
	let refreshRetries = 0;
	let postTurn = false;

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
		pendingCounts = undefined;
		try {
			void Promise.resolve(pi.sendUserMessage(unreadLine(counts.total), { attribution: "agent" })).then(
				() => {},
				() => {
					if (notifiedKey === key) notifiedKey = "";
					if (!pendingCounts) pendingCounts = counts;
				},
			);
		} catch {
			if (notifiedKey === key) notifiedKey = "";
			if (!pendingCounts) pendingCounts = counts;
		}
	};

	const refreshAfterTurn = (ctx: ExtensionContext): void => {
		const reqSeq = inboxSeq;
		const fallback = pendingCounts;
		void store.inbox(space).then(
			res => {
				if (reqSeq !== inboxSeq) return;
				refreshRetries = 0;
				needsRefreshAfterTurn = false;
				notifiedKey = "";
				pendingCounts = undefined;
				onUnreadCounts(ctx, res.counts);
			},
			() => {
				if (muted || reqSeq !== inboxSeq) return;
				if (fallback && fallback.total > 0) {
					refreshRetries = 0;
					needsRefreshAfterTurn = false;
					if (ctx.isIdle()) deliver(ctx, fallback);
					else pendingCounts = fallback;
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
			postTurn = false;
			if (muted || !ctx.isIdle()) return;
			if (needsRefreshAfterTurn) {
				refreshAfterTurn(ctx);
			} else if (pendingCounts && pendingCounts.total > 0) {
				deliver(ctx, pendingCounts);
			}
		}, delayMs);
	};

	const onUnreadCounts = (ctx: ExtensionContext | undefined, counts: InboxUnreadCounts): void => {
		inboxSeq++;
		refreshRetries = 0;
		if (muted) return;
		if (counts.total <= 0) {
			pendingCounts = undefined;
			notifiedKey = "";
			if (!needsRefreshAfterTurn) cancelTimer(ctx);
			return;
		}
		const key = countsKey(counts);
		if (key !== notifiedKey) notifiedKey = "";
		if (!ctx) {
			pendingCounts = counts;
			return;
		}
		if (ctx.isIdle()) {
			postTurn = false;
			if (key === notifiedKey) return;
			needsRefreshAfterTurn = false;
			cancelTimer(ctx);
			deliver(ctx, counts);
		} else {
			pendingCounts = counts;
			if (postTurn) armAfterTurn(ctx);
		}
	};

	const refresh = (ctx: ExtensionContext | undefined, resetNotified = false): void => {
		if (resetNotified) {
			inboxSeq++;
			refreshRetries = 0;
			notifiedKey = "";
			pendingCounts = undefined;
			needsRefreshAfterTurn = false;
			cancelTimer(ctx);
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
			pendingCounts = undefined;
			notifiedKey = "";
			needsRefreshAfterTurn = false;
			postTurn = false;
			cancelTimer(ctx);
		} else if (wasMuted) {
			refresh(ctx);
		}
	};

	const onRead = (ctx: ExtensionContext | undefined, remaining: InboxUnreadCounts): void => {
		inboxSeq++;
		refreshRetries = 0;
		notifiedKey = "";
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
		pendingCounts = undefined;
		needsRefreshAfterTurn = false;
		postTurn = false;
		cancelTimer(ctx);
	};

	return { onUnreadCounts, refresh, setMuted, onRead, onTurnStart, stop };
}
