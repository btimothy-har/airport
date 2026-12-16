/**
 * The controller's timer: how often it looks at its flights, and the one line it is sent when updates are unread.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_TIMEOUT_MS } from "../../core/host/run.ts";
import { load, paths } from "../../core/store/store.ts";
import { DEFAULT_WATCH_SECONDS } from "../../core/store/tickets/limits.ts";
import type { AirportSession } from "../shared/session.ts";
import { AFTER_TURN_MS, endsTurn } from "../shared/turns.ts";
import { unreadLine, readStatus, unreadIn } from "./updates.ts";

/** How long a look's `airport status` may run before it and the commands it started are ended and it counts as failed: the limit the tick gives its commands. A test shortens it. */
export const LOOK_STATUS_LIMIT = { ms: DEFAULT_TIMEOUT_MS };

/** What the controller's other hooks take from the look: the poll's restart (`flight watch`), and its end at shutdown. */
export interface Look {
	startPoll: (ctx: ExtensionContext, seconds: number) => void;
	stop: (ctx: ExtensionContext) => void;
}

export function registerLook(s: AirportSession): Look {
	const { pi, home, space, store, activate } = s;
	// Whether a look is running: one that begins beside it does nothing.
	let polling = false;
	let timer: Timer | undefined;
	// The one look held for about a second after the last turn ended.
	let afterTurn: Timer | undefined;
	// Whether a look was skipped because a turn was running (or began or ended during it): only then does the end of a turn arm the look that makes it up.
	let missed = false;
	// How many turns have ended: a look that saw one end between its start and its send counted a stale state.
	let turns = 0;

	/**
	 * One look: how many updates from the flights are unread, sent while anything is. A look runs only while the controller is idle
	 * and sends the message as a turn of its own. Busy at its start, it does nothing and runs no command; busy after its count, or a turn having ended meanwhile (its
	 * condition marks were read before a pull of that turn), it sends nothing; neither queues anything, and each sets `missed`, so the end of the turn arms the one look
	 * that makes it up. Nothing is remembered between looks and nothing is marked read: only `flight updates` reads.
	 */
	const round = async (ctx: ExtensionContext): Promise<void> => {
		if (polling) return;
		if (!ctx.isIdle()) {
			missed = true;
			return;
		}
		const turn = turns;
		polling = true;
		try {
			const tower = load(paths(home, space));
			if (!tower) return;
			const read = store().readConditions(space);
			const unread = unreadIn(s, await readStatus(undefined, false, LOOK_STATUS_LIMIT.ms), read);
			const count = unread.news.length + unread.conditions.size + unread.messages.length;
			if (count === 0) return;
			const text = `[tower] ${tower.label}: ${unreadLine(count)}`;
			// The count took time, and a turn may have started or ended meanwhile: the message never goes into a running turn, nor on a count older than a turn, and nothing is queued.
			if (!ctx.isIdle() || turn !== turns) {
				missed = true;
				return;
			}
			await pi.sendUserMessage(text, { attribution: "agent" });
		} catch {
			// Whatever fails in a look (a rejected message, the store) ends only that look; the next one runs as usual.
		} finally {
			polling = false;
		}
	};
	const startPoll = (ctx: ExtensionContext, seconds: number): void => {
		if (timer) ctx.clearTimer(timer);
		if (afterTurn) ctx.clearTimer(afterTurn);
		afterTurn = undefined;
		missed = false;
		timer = seconds > 0 ? ctx.setInterval(() => round(ctx), seconds * 1000) : undefined;
	};
	// omp clears its streaming state after the `agent_end` listeners return, so a look in the handler would see a busy controller. Only a look skipped for a turn is made up for,
	// by one look a moment after the turn ends: a look that ended its own turn arms none (it would loop while updates stay unread), nor does a turn that Esc or an error ended.
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		turns++;
		if (!endsTurn(event)) return;
		if (!missed || !timer) return;
		missed = false;
		if (afterTurn) ctx.clearTimer(afterTurn);
		afterTurn = ctx.setTimeout(() => round(ctx), AFTER_TURN_MS);
	});
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await activate();
		let seconds = DEFAULT_WATCH_SECONDS;
		try {
			// A workspace with no log cursor gets one at the newest log entry; what its flights write during the controller's first turn is then news. The message cursor is never seeded: a message sent before is unread.
			store().news(space, []);
			seconds = store().watch(space);
		} catch (error) {
			// A store that cannot be read now (a locked or newer file) does not end the start: the looks run at the default and try it again. A fault of the code itself is not that.
			if (error instanceof TypeError || error instanceof ReferenceError) throw error;
		}
		startPoll(ctx, seconds);
	});
	const stop = (ctx: ExtensionContext): void => {
		if (timer) ctx.clearTimer(timer);
		timer = undefined;
		if (afterTurn) ctx.clearTimer(afterTurn);
		afterTurn = undefined;
		missed = false;
	};
	return { startPoll, stop };
}
