import * as fs from "node:fs";
import * as path from "node:path";
import type { Context } from "../../core/host/run.ts";
import { AirportError, tryLock } from "../../core/store/store.ts";

const TICK_LOCK_STALE_MS = 180_000;
// `open tower`, `open inbox` and `choose` wait this long, in steps, for a tick that holds the lock.
const TICK_LOCK_WAIT_MS = 60_000;
const TICK_LOCK_POLL_MS = 500;

/** The tick lock, or undefined while another holds it: the one place that names the lock and when it goes stale. */
export function takeTickLock(ctx: Context): (() => void) | undefined {
	fs.mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
	return tryLock(path.join(ctx.home, "tick.lock"), TICK_LOCK_STALE_MS);
}

/** Runs `work` while holding the tick lock, waiting for a tick that holds it: a tower given on request and a tick never run together. */
export async function withTickLock<T>(ctx: Context, work: () => Promise<T>): Promise<T> {
	const began = ctx.now();
	for (;;) {
		const release = takeTickLock(ctx);
		if (release) {
			try {
				return await work();
			} finally {
				release();
			}
		}
		if (ctx.now() - began >= TICK_LOCK_WAIT_MS) throw new AirportError("a tick is running: try again in a moment");
		await ctx.sleep(TICK_LOCK_POLL_MS);
	}
}
