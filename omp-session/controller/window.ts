/**
 * 10-second timing window for the controller's unread-count notices:
 * an incoming count lands immediately when no window is open, opens a 10-second window during which nothing is sent,
 * delivers the latest changed count once when the window closes (opening a new window), and closes cleanly when nothing changed.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { InboxUnreadCounts } from "../../client/index.ts";

/** How long a delivered count holds further unread-count notices before sending the latest changed count. */
export const WINDOW_MS = 10_000;

export const countsKey = (counts: InboxUnreadCounts): string => `${counts.updates}:${counts.messages}:${counts.conditions}`;

export type OfferOutcome = "sent" | "queued" | "ignored";

export interface UnreadWindow {
	offer: (ctx: ExtensionContext, counts: InboxUnreadCounts) => OfferOutcome;
	onRead: (remaining: InboxUnreadCounts) => void;
	reset: (ctx?: ExtensionContext) => void;
}

export function createUnreadWindow(send: (ctx: ExtensionContext, counts: InboxUnreadCounts) => boolean): UnreadWindow {
	let timer: Timer | undefined;
	let timerCtx: ExtensionContext | undefined;
	let queued: InboxUnreadCounts | undefined;
	let queuedCtx: ExtensionContext | undefined;
	let lastSentKey = "";

	const cancel = (ctx?: ExtensionContext): void => {
		if (!timer) return;
		(ctx ?? timerCtx)?.clearTimer(timer);
		timer = undefined;
		timerCtx = undefined;
	};

	const openWindow = (ctx: ExtensionContext): void => {
		cancel(ctx);
		timerCtx = ctx;
		timer = ctx.setTimeout(() => {
			timer = undefined;
			timerCtx = undefined;
			const next = queued;
			const nextCtx = queuedCtx ?? ctx;
			queued = undefined;
			queuedCtx = undefined;
			if (!next || next.total <= 0) return;
			const key = countsKey(next);
			if (key === lastSentKey) return;
			if (!send(nextCtx, next)) return;
			lastSentKey = key;
			openWindow(nextCtx);
		}, WINDOW_MS);
	};

	const offer = (ctx: ExtensionContext, counts: InboxUnreadCounts): OfferOutcome => {
		if (counts.total <= 0) {
			queued = undefined;
			queuedCtx = undefined;
			lastSentKey = "";
			return "ignored";
		}
		const key = countsKey(counts);
		if (key === lastSentKey) {
			if (timer) {
				queued = undefined;
				queuedCtx = undefined;
			}
			return "ignored";
		}
		if (timer) {
			queued = counts;
			queuedCtx = ctx;
			return "queued";
		}
		if (!send(ctx, counts)) return "ignored";
		lastSentKey = key;
		openWindow(ctx);
		return "sent";
	};

	const onRead = (_remaining: InboxUnreadCounts): void => {
		queued = undefined;
		queuedCtx = undefined;
		lastSentKey = "";
	};

	const reset = (ctx?: ExtensionContext): void => {
		cancel(ctx);
		queued = undefined;
		queuedCtx = undefined;
		lastSentKey = "";
	};

	return { offer, onRead, reset };
}
