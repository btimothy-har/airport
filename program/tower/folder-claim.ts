import * as path from "node:path";
import type { FolderClaim } from "../../client/index.ts";
import { folderHeldMessage } from "../../core/format/text.ts";
import { type Context, type Live, folderPlaceKey, liveTerminals } from "../../core/host/run.ts";
import { AirportError, type Tower } from "../../core/store/store.ts";
import { refuseAsAgent } from "../flights/guards.ts";
import { serverPlaceKey } from "../server-store.ts";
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
	freshlyClaimed?: Set<string>;
	serverOlder?: boolean;
}

export { folderHeldMessage };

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
 * the holder's controller terminal `live`, or when that terminal still sits in a tab of the holder's listed workspace.
 */
export function isClaimStale(
	claim: FolderClaim,
	known: ReadonlyMap<string, KnownTowerEntry>,
	spaces: readonly AppSpace[],
	live: Live | undefined,
	freshlyClaimed?: ReadonlySet<string>,
): boolean {
	if (freshlyClaimed?.has(claim.tower_id)) return false;
	if (!live) return false;
	const entry = known.get(claim.tower_id);
	if (entry?.error) return false;
	const tower = entry?.tower;
	if (!tower?.controller) return true;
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
	freshlyClaimed?: ReadonlySet<string>,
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
	if (isClaimStale(claim, known, spaces, resolvedLive, freshlyClaimed)) {
		await store.releaseFolderClaim(claim.tower_id, { expectedTokenId: claim.token_id });
		return;
	}
	throw new AirportError(folderHeldMessage(claim), "folder_claimed");
}

export async function reconcileFolderClaims(
	store: ProgramStore,
	spaces: readonly AppSpace[],
	known: ReadonlyMap<string, KnownTowerEntry>,
	live: Live | undefined,
	existingClaims: FolderClaim[],
): Promise<string[]> {
	const claims = new Map<string, FolderClaim>();
	const errors: string[] = [];
	if (store.mode !== "server") return errors;

	for (const claim of existingClaims) {
		if (isClaimStale(claim, known, spaces, live)) {
			await store.releaseFolderClaim(claim.tower_id, { expectedTokenId: claim.token_id });
		} else {
			claims.set(claim.place_key, claim);
		}
	}

	if (!live) return errors;

	const groups = new Map<string, { space: AppSpace; tower: Tower }[]>();
	for (const space of spaces) {
		if (space.machine !== null) continue;
		const tower = known.get(space.id)?.tower;
		if (!tower?.controller) continue;
		const terminal = tower.controller.terminal;
		const inTab = space.tabs.some(tab => tab.terminals.some(entry => entry.terminal === terminal));
		const info = live.get(terminal);
		if (!inTab || info?.state !== "live" || info.status === null) continue;
		const key = serverPlaceKey(tower);
		const list = groups.get(key) ?? [];
		list.push({ space, tower });
		groups.set(key, list);
	}

	for (const [placeKey, group] of groups) {
		group.sort(
			(a, b) =>
				a.tower.controller!.since - b.tower.controller!.since ||
				(a.tower.space < b.tower.space ? -1 : a.tower.space > b.tower.space ? 1 : 0),
		);
		if (!claims.has(placeKey)) {
			for (const { tower } of group) {
				try {
					const claimed = await store.claimFolder(tower.space, { mintIfMissing: false });
					if (claimed) {
						claims.set(placeKey, claimed);
						break;
					}
				} catch (error) {
					if (error instanceof AirportError && error.kind === "folder_claimed") {
						const fresh = await store.listFolderClaims(placeKey);
						if (fresh[0]) claims.set(placeKey, fresh[0]);
						break;
					}
					errors.push(`${tower.label} (${tower.space}): ${error instanceof Error ? error.message : String(error)}`);
					break;
				}
			}
		}
		const holder = claims.get(placeKey);
		if (holder) {
			for (const { tower } of group) {
				if (tower.space !== holder.tower_id) {
					errors.push(
						`${tower.label} (${tower.space}): folder is already held by workspace ${holder.tower_id}; this controller was left running — close this workspace or terminal if you do not need it`,
					);
				}
			}
		}
	}

	return errors;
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
