import * as path from "node:path";
import type { FolderClaim } from "../../client/index.ts";
import { folderHeldMessage } from "../../core/format/text.ts";
import { type Context, type Live, folderPlaceKey, liveTerminals } from "../../core/host/run.ts";
import { AirportError, type Tower } from "../../core/store/store.ts";
import { refuseAsAgent } from "../flights/guards.ts";
import { openProgramStore, type ProgramStore } from "../store.ts";
import type { AppSpace } from "./types.ts";

export interface KnownTowerEntry {
	tower?: Tower;
	error?: string;
}

export interface FolderClaimContext {
	spaces: readonly AppSpace[];
	known: ReadonlyMap<string, KnownTowerEntry>;
	live: Live | undefined | (() => Promise<Live | undefined>);
}

export { folderHeldMessage };

/** How long an unrecorded-controller claim counts as in-flight before it may be freed as stale. */
export const CLAIM_IN_FLIGHT_MS = 30_000;

/** Reads `hc ls --all` for stale-claim checks; returns `undefined` on any `AirportError` so cleanup fails closed. */
export async function readLiveTerminals(ctx: Pick<Context, "run">): Promise<Live | undefined> {
	try {
		return await liveTerminals(ctx.run);
	} catch (error) {
		if (error instanceof AirportError) return undefined;
		throw error;
	}
}

/**
 * Whether `claim` is demonstrably stale: fails closed (`false`) when `hc ls --all` is unavailable or reports
 * the holder's controller terminal `live`, when that terminal still sits in a tab of the holder's listed workspace,
 * or when the holder has no recorded controller yet and its claim is younger than `CLAIM_IN_FLIGHT_MS`.
 */
export function isClaimStale(
	claim: FolderClaim,
	known: ReadonlyMap<string, KnownTowerEntry>,
	spaces: readonly AppSpace[],
	live: Live | undefined,
	now: number = Date.now(),
): boolean {
	if (!live) return false;
	const entry = known.get(claim.tower_id);
	if (entry?.error) return false;
	const tower = entry?.tower;
	if (!tower?.controller) return now - claim.claimed_at >= CLAIM_IN_FLIGHT_MS;
	const terminal = tower.controller.terminal;
	if (live.get(terminal)?.state === "live") return false;
	const space = spaces.find(candidate => candidate.machine === null && candidate.id === claim.tower_id);
	if (!space) return true;
	return !space.tabs.some(tab => tab.terminals.some(each => each.terminal === terminal));
}

export async function ensureFolderAvailable(
	store: ProgramStore,
	placeKey: string,
	spaceId: string | undefined,
	spaces: readonly AppSpace[],
	known: ReadonlyMap<string, KnownTowerEntry>,
	live: Live | undefined | (() => Promise<Live | undefined>),
	earlier?: string,
	now: number = Date.now(),
): Promise<void> {
	if (store.mode !== "server") return;
	const claims = await store.listFolderClaims(placeKey);
	const claim = claims[0];
	if (!claim || (spaceId !== undefined && claim.tower_id === spaceId)) return;
	if (earlier !== undefined && claim.tower_id === earlier) {
		await store.releaseFolderClaim(claim.tower_id, { expectedTokenId: claim.token_id });
		return;
	}
	const resolvedLive = typeof live === "function" ? await live() : live;
	if (isClaimStale(claim, known, spaces, resolvedLive, now)) {
		await store.releaseFolderClaim(claim.tower_id, { expectedTokenId: claim.token_id });
		return;
	}
	throw new AirportError(folderHeldMessage(claim), "folder_claimed");
}

export async function releaseFolderByHand(ctx: Context, cwd: string, folderArg?: string): Promise<string> {
	refuseAsAgent(ctx, "airport tower release runs in a plain terminal, not in a controller's or flight's session");
	const store = openProgramStore(ctx);
	try {
		if (store.mode !== "server") throw new AirportError("folder claims are only used in server mode");
		const placeKey = folderPlaceKey(path.resolve(cwd, folderArg ?? "."));
		const claims = await store.listFolderClaims(placeKey);
		const claim = claims[0];
		if (!claim) {
			const all = await store.listFolderClaims();
			if (all.length === 0) return `no tower holds ${placeKey}`;
			return `no tower holds ${placeKey}\nHeld folders:\n${all.map(entry => `- ${entry.place_key} (workspace ${entry.tower_id})`).join("\n")}`;
		}
		await store.revokeControllerToken(claim.tower_id, claim.token_id);
		return `Released folder ${placeKey} (was held by tower ${claim.tower_id}) and revoked its controller token.`;
	} finally {
		store.dispose();
	}
}
