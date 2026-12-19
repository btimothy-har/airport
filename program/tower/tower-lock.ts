import * as fs from "node:fs";
import * as path from "node:path";
import type { Context } from "../../core/host/run.ts";
import { AirportError, tryLock } from "../../core/store/store.ts";

const TOWER_LOCK_STALE_MS = 60_000;
const TOWER_LOCK_WAIT_MS = 30_000;
const TOWER_LOCK_POLL_MS = 200;

/** The tower lock for `ctx.home`, or undefined while another `open tower` or `choose` holds it. */
export function takeTowerLock(ctx: Context): (() => void) | undefined {
	fs.mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
	return tryLock(path.join(ctx.home, "tower.lock"), TOWER_LOCK_STALE_MS);
}

/** Runs `work` while holding `<home>/tower.lock`, waiting up to 30 s so concurrent `open tower` and `choose` calls serialize. */
export async function withTowerLock<T>(ctx: Context, work: () => Promise<T>): Promise<T> {
	const began = ctx.now();
	for (;;) {
		const release = takeTowerLock(ctx);
		if (release) {
			try {
				return await work();
			} finally {
				release();
			}
		}
		if (ctx.now() - began >= TOWER_LOCK_WAIT_MS) throw new AirportError("another tower open is running: try again in a moment");
		await ctx.sleep(TOWER_LOCK_POLL_MS);
	}
}
