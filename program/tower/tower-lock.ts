import * as fs from "node:fs";
import * as path from "node:path";
import type { Context } from "../../core/host/run.ts";
import { AirportError, tryLock } from "../../core/store/store.ts";
const TOWER_LOCK_STALE_MS = 60_000;
const TOWER_LOCK_REFRESH_MS = 15_000;
const TOWER_LOCK_WAIT_MS = 30_000;
const TOWER_LOCK_POLL_MS = 200;

/** The tower lock for `ctx.home`, or undefined while another `open tower` or `choose` holds it. */
export function takeTowerLock(ctx: Context, staleMs = TOWER_LOCK_STALE_MS): { dir: string; release: () => void } | undefined {
	fs.mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
	const dir = path.join(ctx.home, "tower.lock");
	const release = tryLock(dir, staleMs);
	return release ? { dir, release } : undefined;
}

/**
 * Runs `work` while holding `<home>/tower.lock`, waiting up to 30 s so concurrent `open tower` and `choose` calls serialize.
 * Refreshes the lock's mtime every 15 s while the holder is alive so a slow `herdr-app`/`hc`/`git` chain cannot lose its lock
 * at the 60 s stale mark; a dead holder stops refreshing and its lock is taken over after 60 s.
 */
export async function withTowerLock<T>(
	ctx: Context,
	work: () => Promise<T>,
	opts: { staleMs?: number; refreshMs?: number } = {},
): Promise<T> {
	const staleMs = opts.staleMs ?? TOWER_LOCK_STALE_MS;
	const refreshMs = opts.refreshMs ?? TOWER_LOCK_REFRESH_MS;
	const began = ctx.now();
	for (;;) {
		const held = takeTowerLock(ctx, staleMs);
		if (held) {
			const timer = setInterval(() => {
				try {
					const now = new Date();
					fs.utimesSync(held.dir, now, now);
				} catch {
					// Best-effort refresh; if the lock dir is gone, finally's release handles cleanup.
				}
			}, refreshMs);
			timer.unref();
			try {
				return await work();
			} finally {
				clearInterval(timer);
				held.release();
			}
		}
		if (ctx.now() - began >= TOWER_LOCK_WAIT_MS) throw new AirportError("another tower open is running: try again in a moment");
		await ctx.sleep(TOWER_LOCK_POLL_MS);
	}
}
