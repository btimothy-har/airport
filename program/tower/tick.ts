import * as fs from "node:fs";
import * as path from "node:path";
import { syncLayout } from "../install/install.ts";
import { type Context, type Live, appJson, folderPlaceKey, liveTerminals } from "../../core/host/run.ts";
import { AirportError, paths } from "../../core/store/store.ts";
import { serverPlaceKey } from "../server-store.ts";
import { type FolderClaim, openProgramStore } from "../store.ts";
import { closeEarlierFlights } from "./earlier-flights.ts";
import { reconcileFolderClaims } from "./folder-claim.ts";
import { earlierTowerOf } from "./take-up.ts";
import { takeTickLock } from "./tick-lock.ts";
import { ensureController } from "./tower-tab.ts";
import type { AppSpace, TickResult } from "./types.ts";

// The keeper stops waiting for a tick after 120 s (herdr-views/keeper/main.js): this plus one command's limit stays under that, and that under the lock's limit.
const TICK_BUDGET_MS = 90_000;

/** One pass over every local workspace; never two at once for one `ctx.home`. */
export async function tick(ctx: Context, boot: boolean): Promise<TickResult> {
	const release = takeTickLock(ctx);
	if (!release) return { skipped: true, created: [], errors: [], active: true };
	try {
		return await tickLocked(ctx, boot);
	} finally {
		release();
	}
}

async function tickLocked(base: Context, boot: boolean): Promise<TickResult> {
	const began = base.now();
	// Every command of the tick goes through here: none starts once the tick's time is up (each one is killed after 20 s, so the lock stays safe).
	const ctx: Context = {
		...base,
		run: async (cmd, options) => {
			if (base.now() - began > TICK_BUDGET_MS) throw new AirportError("tick out of time");
			return base.run(cmd, options);
		},
	};
	const created: string[] = [];
	const errors: string[] = [];
	// A controller that restore could not confirm as running, or a restore step that failed.
	let pending = false;
	const note = (prefix: string, error: unknown): void => {
		errors.push(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
	};
	const list = (): Promise<{ spaces: AppSpace[] }> => appJson(ctx.run, ["ls"]);
	let spaces: AppSpace[];
	try {
		spaces = (await list()).spaces;
	} catch (error) {
		if (!(error instanceof AirportError)) throw error;
		return { failed: true, created, errors: [error.message], active: true };
	}

	if (boot) {
		try {
			syncLayout(path.dirname(ctx.install));
		} catch (error) {
			note("layout", error);
		}
	}

	const store = openProgramStore(ctx);
	try {
		const known = new Map((await store.listTowers()).map(entry => [path.basename(entry.paths.dir), entry]));
		const listed = new Set(spaces.map(candidate => candidate.id));
		// One `hc ls` for the loop: a failed one is not run again, and every later reader of the loop gets its error. The closing of earlier flights (below) reads its own, fresh.
		let reading: Promise<Live> | undefined;
		let liveForClaims: Live | undefined;
		let claims = new Map<string, FolderClaim>();
		if (store.mode === "server") {
			const existingClaims = await store.listFolderClaims();
			if (known.size > 0 || existingClaims.length > 0) {
				reading ??= liveTerminals(ctx.run);
				liveForClaims = await reading.catch(error => {
					if (error instanceof AirportError) return undefined;
					throw error;
				});
			}
			const reconciled = await reconcileFolderClaims(store, spaces, known, liveForClaims, existingClaims);
			claims = reconciled.claims;
			errors.push(...reconciled.errors);
		}
		const claimCtx = { spaces, known, live: liveForClaims };
		for (const space of spaces.filter(candidate => candidate.machine === null)) {
			const entry = known.get(space.id);
			if (entry?.error) {
				errors.push(`${space.id}: ${entry.error}`);
				continue;
			}
			const tower = entry?.tower;
			try {
				// A workspace with no store has a tower only when it was asked for (`choose`, `open tower`), when a take-up of an earlier tower began for it, or when Herdr gave it
				// back with an earlier controller's terminal.
				let earlier: string | undefined;
				if (!tower && !fs.existsSync(path.join(paths(ctx.home, space.id).dir, "taken-from"))) {
					earlier = await earlierTowerOf(ctx, space, known, listed);
					if (earlier === undefined) continue;
				}
				const placeKey = tower ? serverPlaceKey(tower) : folderPlaceKey(space.folder);
				const holder = claims.get(placeKey);
				if (holder && holder.tower_id !== space.id && holder.tower_id !== earlier) continue;
				const terminals = tower?.flights.map(flight => flight.terminal) ?? [];
				let restore = boot;
				if (!restore && terminals.length > 0) {
					const live = await (reading ??= liveTerminals(ctx.run));
					restore = terminals.some(terminal => live.get(terminal)?.state === "live");
				}
				const outcome = await ensureController(ctx, space, restore, listed, earlier, store, claimCtx);
				if (store.mode === "server" && (!holder || holder.tower_id !== space.id)) {
					const fresh = await store.listFolderClaims(placeKey);
					if (fresh[0]) claims.set(placeKey, fresh[0]);
				}
				if (outcome === "created") created.push(space.id);
				if (outcome === "pending") pending = true;
			} catch (error) {
				if (error instanceof AirportError && error.kind === "folder_claimed") continue;
				note(tower?.label ?? space.id, error);
				pending = true;
			}
		}

		errors.push(...(await closeEarlierFlights(ctx, store)));
	} finally {
		store.dispose();
	}
	// A boot tick that could not put every controller back says so: the keeper then runs another boot tick.
	return { created, errors, active: false, ...(boot && pending ? { pending: true } : {}) };
}
