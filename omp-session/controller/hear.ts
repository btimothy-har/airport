import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { LINGER_MS, wakeFolder, wakeName } from "../../core/store/deliveries.ts";
import { AFTER_TURN_MS, BUSY_DELIVERY, endsTurn } from "../shared/turns.ts";
import { countLine, sendNowText } from "../../core/format/inbox-show.ts";
import { type Inbox, inboxFile, inboxWake, type Unseen } from "../../core/store/inbox/store.ts";

interface Hearing {
	home: string;
	space: string;
	inbox: () => Inbox;
	now?: () => number;
	nonce?: () => string;
}

/** A look runs this often, whatever the wake files say: an `fs.watch` can fall silent with no error. */
const LOOK_MS = 30_000;
/** How long a send-now row stays send now: an older one waited for a controller that was not there, and counts like any reply. */
const SEND_NOW_MS = 10 * 60_000;
/** The sessions that stay up between turns and can take a message: a print run or a json stream ends with its prompt. The controller always runs in the TUI; `rpc` is there for the real-omp tests, which drive omp in that mode. */
const LIVE_MODES: string[] = ["tui", "rpc"];

/** The text of a user message as omp holds it: a string, or parts of which the text ones count. */
const userText = (message: { role: string; content?: unknown }): string => {
	if (message.role !== "user") return "";
	const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as { type: string; text?: string }[]);
	return parts.filter(part => part.type === "text").map(part => part.text).join("\n");
};

/** What the controller hears of the user's replies. */
export function hear(pi: ExtensionAPI, { home, space, inbox, now = Date.now, nonce = () => randomBytes(6).toString("hex") }: Hearing): void {
	// No file is made for a tower that never used the inbox.
	const unseenReplies = () => (fs.existsSync(inboxFile(home)) ? inbox().unread(space, "controller") : []);
	/** The newest reply the controller was told of, by a count line in a request or by a nudge. Held in memory: a restarted controller is nudged once more for replies it was told of. */
	let announced = 0;

	// Before every model step: the count as of that step, a message of its own that is not stored, so the history never holds a count that went stale. A message handed over that
	// this request carries as its last, as omp puts the message a turn starts with, is taken whether or not omp's `message_start` for it came yet, so the count leaves it out.
	pi.on("context", (event, ctx) => {
		if (ctx.agent.kind !== "main") return undefined;
		const last = event.messages.at(-1);
		if (last) for (const [matches, end] of waiting) if (matches(userText(last))) end(true);
		const rows = unseenReplies();
		if (rows.length === 0) return undefined;
		announced = Math.max(announced, rows.at(-1)!.id);
		const line = countLine(rows);
		// A nudge is the count line itself, sent as the user's message that starts this very turn: the request already carries it.
		if (last && userText(last) === line) return undefined;
		return { messages: [...event.messages, { role: "user" as const, content: [{ type: "text" as const, text: line }], timestamp: now() }] };
	});

	let session: ExtensionContext | undefined;
	let watcher: fs.FSWatcher | undefined;
	let interval: Timer | undefined;
	let afterTurn: Timer | undefined;
	let looking = false;
	let again = false;
	/** Each message handed to an idle omp that omp may still start, by the test of the text omp starts it with, as the function that ends the wait. */
	const waiting = new Map<(text: string) => boolean, (accepted: boolean) => void>();
	/** Tells the user what a step nobody waits for (a watcher's event, a timer, omp's own event) could not do: an error thrown there would end the session's process. */
	const told = (error: unknown): void => session?.ui.notify(`the inbox: ${error instanceof Error ? error.message : String(error)}`, "error");

	/**
	 * An idle omp starts a turn with the message, and a second plain send while `isIdle()` still reads true would race the first and be taken as a steer: the next hand-off waits for
	 * the message omp starts that `matches` (answers `true`, in omp's `message_start` or in a request that carries it), for omp's rejection or throw (`false`), for `LINGER_MS` (`false`) or for the session's shutdown (`false`).
	 * `taken` runs in that very event, before the model's request is built, so the request does not count what the message just told.
	 */
	const handIdle = (ctx: ExtensionContext, matches: (text: string) => boolean, text: string, taken: () => void): Promise<boolean> => {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		// The same window as a delivery's hand-off: omp starts an idle message within it.
		const linger = ctx.setTimeout(() => end(false), LINGER_MS);
		const end = (accepted: boolean): void => {
			if (!waiting.delete(matches)) return;
			ctx.clearTimer(linger);
			try {
				if (accepted) taken();
			} catch (error) {
				told(error);
			}
			resolve(accepted);
		};
		waiting.set(matches, end);
		try {
			pi.sendUserMessage(text, { attribution: "agent" }).catch(() => end(false));
		} catch {
			// As in the airport's own `handIdle`: whatever the call throws, as whatever it rejects with, means omp did not take the message.
			end(false);
		}
		return promise;
	};

	/** The user's unread messages of the row's thread up to it, handed over as one envelope and marked read once omp has taken it: for an aside, once the call was queued. */
	const sendNow = (ctx: ExtensionContext, row: Unseen): Promise<boolean> => {
		const messages = inbox().read(space, row.thread, "controller").messages.filter(message => message.author === "user" && !message.seen && message.id <= row.id);
		const id = nonce();
		const { text, shown } = sendNowText(row.thread, id, messages, now());
		const taken = (): void => void inbox().see(space, shown, "controller");
		const closing = `[end of message ${id}]`;
		if (ctx.isIdle()) return handIdle(ctx, held => held.includes(closing), text, taken);
		return pi.sendUserMessage(text, BUSY_DELIVERY).then(
			() => {
				taken();
				return true;
			},
			() => false,
		);
	};

	const look = async (): Promise<void> => {
		if (!session) return;
		if (looking) {
			again = true;
			return;
		}
		looking = true;
		try {
			if (!watcher) arm();
			for (;;) {
				const ctx = session;
				if (!ctx) return;
				const rows = unseenReplies();
				const fresh = rows.find(row => row.sentNow && now() - row.at <= SEND_NOW_MS);
				// One at a time: the next waits for omp to take this one; one omp refuses stays unread and is handed again at the next look.
				if (fresh) {
					if (!(await sendNow(ctx, fresh))) return;
					continue;
				}
				const newest = rows.at(-1)?.id ?? 0;
				// A busy controller is told by the count in its next request.
				if (newest > announced && ctx.isIdle()) {
					const line = countLine(rows);
					await handIdle(ctx, held => held === line, line, () => void (announced = newest));
				}
				return;
			}
		} catch (error) {
			told(error);
		} finally {
			looking = false;
			if (again) {
				again = false;
				void look();
			}
		}
	};

	const arm = (): void => {
		watcher?.close();
		fs.mkdirSync(wakeFolder(home), { recursive: true, mode: 0o700 });
		const file = wakeName(inboxWake(space));
		watcher = fs.watch(wakeFolder(home), (_event, name) => {
			if (name === null || name === file) void look();
		});
		// A watcher that fails is closed and made again by the next look.
		watcher.on("error", () => {
			watcher?.close();
			watcher = undefined;
		});
	};

	const start = (ctx: ExtensionContext): void => {
		if (ctx.agent.kind !== "main" || !LIVE_MODES.includes(ctx.mode)) return;
		session = ctx;
		arm();
		if (interval) ctx.clearTimer(interval);
		interval = ctx.setInterval(() => void look(), LOOK_MS);
		void look();
	};
	pi.on("session_start", (_event, ctx) => start(ctx));
	pi.on("session_switch", (_event, ctx) => start(ctx));
	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent.kind !== "main" || !session) return;
		if (!endsTurn(event)) return;
		if (afterTurn) ctx.clearTimer(afterTurn);
		afterTurn = ctx.setTimeout(() => void look(), AFTER_TURN_MS);
	});
	pi.on("message_start", (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const text = userText(event.message);
		for (const [matches, end] of waiting) if (matches(text)) end(true);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		session = undefined;
		for (const end of [...waiting.values()]) end(false);
		watcher?.close();
		watcher = undefined;
	});
}
