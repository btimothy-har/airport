/**
 * A flight's mailbox (`deliveries.ts`): the program posts a message for the session, which claims the row, hands it to omp and settles it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ACCEPT_MS, type Claimed, type Deliveries, DELIVERY_FILE, LINGER_MS, openDeliveries, WATCH_RETRY_MS, wakeFolder, wakeName } from "../../core/store/deliveries.ts";
import { envelope, scrub, unfitNonce, unfitSender, unfitText } from "../../core/format/text.ts";
import type { AirportSession } from "../shared/session.ts";
import { BUSY_DELIVERY } from "../shared/turns.ts";

export function createMailbox(s: AirportSession) {
	const { pi, home, self, store } = s;
	if (store.mode === "server") {
		let serverSession: ExtensionContext | undefined;
		return {
			isOpen: () => serverSession !== undefined,
			open: (ctx: ExtensionContext): void => {
				serverSession = ctx;
				ctx.ui.notify("the airport's mailbox: deliveries is not yet available in server mode", "warning");
			},
			switchTo: (ctx: ExtensionContext): void => {
				serverSession = ctx;
			},
			started: (): void => {},
			close: (): void => {
				serverSession = undefined;
			},
		};
	}
	// The mailbox (`deliveries.ts`): the program posts a row for this session and touches its wake file, and the session claims the row, hands it to omp and settles it.
	// Only an interactive main session has one: a subagent, or an `omp -p` run that inherits the flight's environment, never arms, watches or claims.
	const wake = wakeFolder(home);
	/** The session the mailbox serves: set at its start, and again at each `/new`; none while the session has no mailbox. */
	let session: ExtensionContext | undefined;
	let deliveries: Deliveries | undefined;
	let watcher: fs.FSWatcher | undefined;
	/** The pause before the watcher is armed again after its error, while it runs: at most one. */
	let rearm: Timer | undefined;
	let draining = false;
	/**
	 * Each message handed to an idle omp that omp may still start, by its envelope's closing line (`[end of message <nonce>]`), as the function that ends the entry: `delivered` at omp's
	 * `message_start`, `failed` when omp rejects the call, and with no state (the row stays `claimed`) at LINGER_MS after the call or at shutdown. The drain claims no row while one is here.
	 */
	const waiting = new Map<string, (state?: "delivered" | "failed") => void>();
	/** Tells the person what a step nobody waits for (a watcher's event, a timer) could not do: an error thrown there would end the session's process. */
	const told = (error: unknown): void => {
		session?.ui.notify(scrub(`the airport's mailbox: ${error instanceof Error ? error.message : String(error)}`), "error");
	};
	/**
	 * An idle omp starts a turn with the message, and its call settles only at that turn's end: `delivered` is omp's `message_start` for a user message whose text holds the
	 * closing line of this very envelope, never the call. omp may add text of its own to a user message (a keyword notice), so the whole text is not compared; the closing line
	 * carries the row's nonce, which the program wrote and no text knows, so a person's own message does not match. The drain waits for the first of that, omp's rejection of the
	 * call (`failed`), ACCEPT_MS and the shutdown. ACCEPT_MS settles nothing: omp has the text and may still start it, and a sender told `failed` would send it again, so the row stays
	 * `claimed` and the entry stays in `waiting` until a late `message_start` (`delivered`), a rejection (`failed`), LINGER_MS after the call (nothing settled: no sender still waits
	 * on the row past it) or the shutdown (nothing settled: the message may be in omp's hands). While an entry waits the drain claims no row: `isIdle()` reads true until omp
	 * starts the message, so a second plain send would race the first, which omp would take as a steer. When the last entry ends, a drain runs. Every path ends the wait.
	 */
	const handIdle = (box: Deliveries, ctx: ExtensionContext, id: number, nonce: string, message: string): Promise<void> => {
		const closing = `[end of message ${nonce}]`;
		const { promise, resolve } = Promise.withResolvers<void>();
		const accept = ctx.setTimeout(() => resolve(), ACCEPT_MS);
		const linger = ctx.setTimeout(() => end(), LINGER_MS);
		const end = (state?: "delivered" | "failed"): void => {
			if (!waiting.delete(closing)) return;
			ctx.clearTimer(accept);
			ctx.clearTimer(linger);
			try {
				if (state) box.settle(id, state);
			} catch (error) {
				told(error);
			} finally {
				resolve();
			}
			if (waiting.size === 0) queueMicrotask(() => void drain());
		};
		waiting.set(closing, end);
		try {
			pi.sendUserMessage(message, { attribution: "agent" }).catch(() => end("failed"));
		} catch {
			// Whatever the call throws, as whatever it rejects with, means omp did not take the message: the row is settled `failed`.
			end("failed");
		}
		return promise;
	};
	/** A busy omp reads the message after the current batch of tool calls (`BUSY_DELIVERY`), and its call settles once it is queued: that is `delivered`. A call that throws, as one that rejects, is `failed`. */
	const handBusy = async (box: Deliveries, id: number, message: string): Promise<void> => {
		let queued = true;
		try {
			await pi.sendUserMessage(message, BUSY_DELIVERY);
		} catch {
			// As in `handIdle`: a throw is a rejection, and the row is settled `failed`.
			queued = false;
		}
		box.settle(id, queued ? "delivered" : "failed");
	};
	/** Why the session will not hand the row to omp, worded for the person: its text is unfit (judged first), then its sender, then its nonce (`unfitText`, `unfitSender`, `unfitNonce`: the program asks the same before it posts). */
	const refusal = (row: Claimed): string | undefined => {
		const unfit = unfitText(row.text);
		if (unfit) return unfit === "control" ? "control characters" : "a tag";
		if (unfitSender(row.sender)) return "a sender it does not know";
		return unfitNonce(row.nonce) ? "a nonce it does not know" : undefined;
	};
	/**
	 * Claims each row posted for this session, oldest first, and hands it over; a row it refuses (`refusal`) is settled `failed` and told to the person, and the next goes on. One
	 * drain runs at a time: an event during it starts no second, since the running drain claims again after each wait and so takes what the event announced. It claims nothing
	 * while an entry waits (`waiting`) and stops there: the end of the last entry runs a drain.
	 */
	const drain = async (): Promise<void> => {
		if (draining) return;
		draining = true;
		try {
			while (session && deliveries && waiting.size === 0) {
				const [box, ctx] = [deliveries, session];
				const row = box.claim(self, Date.now());
				if (!row) break;
				const refused = refusal(row);
				if (refused) {
					box.settle(row.id, "failed");
					told(`refused a message with ${refused}`);
					continue;
				}
				const message = envelope(row.sender, row.nonce, row.text);
				if (ctx.isIdle()) await handIdle(box, ctx, row.id, row.nonce, message);
				else await handBusy(box, row.id, message);
			}
		} catch (error) {
			told(error);
		} finally {
			draining = false;
		}
	};
	/** Makes the folder, writes the armed row, watches the folder and drains once for what was posted before. A repair does the same again. */
	const arm = (): void => {
		watcher?.close();
		watcher = undefined;
		fs.mkdirSync(wake, { recursive: true, mode: 0o700 });
		deliveries ??= openDeliveries(path.join(home, DELIVERY_FILE));
		deliveries.arm(self, Date.now());
		watcher = fs.watch(wake, (_event, filename) => {
			if (filename === null || filename === wakeName(self)) void drain();
		});
		watcher.on("error", () => {
			// The pause keeps a watcher that fails again at once from turning the re-arm into a loop; the 60 s tick still makes a new one.
			if (rearm || !session) return;
			const timer: Timer = session.setTimeout(() => {
				if (rearm !== timer) return;
				rearm = undefined;
				try {
					arm();
				} catch (error) {
					told(error);
				}
			}, WATCH_RETRY_MS);
			rearm = timer;
		});
		void drain();
	};
	/**
	 * Arms again from scratch at every tick: an `fs.watch` can fall silent with no error, a folder replaced by another leaves the watcher on the old one, and a state folder
	 * that was replaced leaves the handle on the deliveries file on an unlinked one. A re-arm drains only the rows that have not expired, so it cannot deliver late. The handle
	 * is not closed under a drain or while an entry waits, which still settle the row they claimed with it.
	 */
	s.repairMailbox = () => {
		if (!session) return;
		try {
			if (!draining && waiting.size === 0) {
				deliveries?.dispose();
				deliveries = undefined;
			}
			arm();
		} catch (error) {
			told(error);
		}
	};

	return {
		/** Whether a session has opened the mailbox. */
		isOpen: () => session !== undefined,
		/** Serves the session the mailbox is opened for, and drains what was posted before. */
		open: (ctx: ExtensionContext): void => {
			session = ctx;
			arm();
		},
		/** Serves the session `/new` started, and drains. */
		switchTo: (ctx: ExtensionContext): void => {
			session = ctx;
			void drain();
		},
		/** Lets omp's start of a user message end the hand-off whose closing line it holds. */
		started: (text: string): void => {
			for (const [closing, end] of waiting) if (text.includes(closing)) end("delivered");
		},
		close: (ctx: ExtensionContext): void => {
			session = undefined;
			// Each entry ends with its row still `claimed`, its timers cleared and its drain's wait over, so no drain is left running for the next session start.
			for (const end of [...waiting.values()]) end();
			if (rearm) ctx.clearTimer(rearm);
			rearm = undefined;
			watcher?.close();
			watcher = undefined;
			deliveries?.disarm(self);
			deliveries?.dispose();
			deliveries = undefined;
		},
	};
}
