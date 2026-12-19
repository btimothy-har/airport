import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, appJson, folderPlaceKey, hcJson, real } from "../../core/host/run.ts";
import { AirportError, type Controller, type Paths, type Tower, paths } from "../../core/store/store.ts";
import { serverPlaceKey } from "../server-store.ts";
import { openProgramStore, type ProgramStore } from "../store.ts";
import { controllerArgv, controllerFolder, shellLine, writeRole } from "./controller-command.ts";
import { ensureFolderAvailable, type FolderClaimContext, readLiveTerminals } from "./folder-claim.ts";
import { takeUpEarlier } from "./take-up.ts";
import type { AppSpace } from "./types.ts";

// omp takes a while to start after the launch line is typed; a shell seen sooner is not a lost controller.
const RELAUNCH_AFTER_MS = 60_000;
const SHELLS = /^-?(zsh|bash|fish|sh|dash|ksh)$/;

interface ClaimTicket {
	tokenFile: string | undefined;
	tokenId: string | undefined;
	mintedHere: boolean;
}

function readLinkTarget(linkPath: string): string | undefined {
	try {
		return fs.readlinkSync(linkPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EINVAL") return undefined;
		throw error;
	}
}

async function rollbackClaim(store: ProgramStore, p: Paths, space: string, claimed: ClaimTicket, releaseIfReused: boolean): Promise<void> {
	const tokenLink = path.join(p.dir, "controller.token");
	if (claimed.mintedHere) {
		try {
			if (claimed.tokenId) await store.revokeControllerToken(space, claimed.tokenId);
		} catch {
			// Best-effort revoke; still remove the local symlink below.
		}
		fs.rmSync(tokenLink, { force: true });
		return;
	}
	if (releaseIfReused && claimed.tokenId) {
		try {
			await store.releaseFolderClaim(space, { expectedTokenId: claimed.tokenId });
		} catch {
			// Best-effort release on launch failure.
		}
	}
}

async function claimBeforeOpen(store: ProgramStore, p: Paths, base: Tower, claimCtx?: FolderClaimContext): Promise<ClaimTicket> {
	if (store.mode !== "server") return { tokenFile: undefined, tokenId: undefined, mintedHere: false };
	if (claimCtx?.serverOlder) {
		const tokenFile = await store.ensureControllerToken(base.space);
		return { tokenFile, tokenId: undefined, mintedHere: false };
	}
	const tokenLink = path.join(p.dir, "controller.token");
	const linkBefore = readLinkTarget(tokenLink);
	await store.ensureTowerExists(base);
	const tokenFile = await store.ensureControllerToken(base.space);
	const linkAfter = readLinkTarget(tokenLink);
	const mintedHere = linkAfter !== undefined && linkAfter !== linkBefore;
	const tokenId = linkAfter ? path.basename(linkAfter, ".tok") : undefined;
	const claimed: ClaimTicket = { tokenFile, tokenId, mintedHere };
	try {
		await store.claimFolder(base.space);
		claimCtx?.freshlyClaimed?.add(base.space);
	} catch (error) {
		if (error instanceof AirportError && error.kind === "folder_claimed") {
			try {
				const current = (await store.listFolderClaims(serverPlaceKey(base)))[0];
				if (current && current.tower_id === base.space && current.token_id !== tokenId) {
					await store.releaseFolderClaim(base.space, { expectedTokenId: current.token_id });
					await store.claimFolder(base.space);
					claimCtx?.freshlyClaimed?.add(base.space);
					return claimed;
				}
			} catch (retryError) {
				await rollbackClaim(store, p, base.space, claimed, false);
				throw retryError;
			}
		}
		await rollbackClaim(store, p, base.space, claimed, false);
		throw error;
	}
	return claimed;
}

async function openController(ctx: Context, store: ProgramStore, p: Paths, base: Tower, takenFrom: string | undefined, claimed: ClaimTicket): Promise<void> {
	writeRole(ctx, p, base);
	const serverEnv = claimed.tokenFile ? store.serverEnvForLaunch(claimed.tokenFile) : undefined;
	const argv = controllerArgv(ctx.install, ctx.home, base.space, p, base.folder === real(ctx.userHome), serverEnv);
	let made: { tab: string; terminal: string };
	try {
		made = await appJson<{ tab: string; terminal: string }>(ctx.run, ["do", "tab.new", JSON.stringify({ space: base.space, name: "tower", folder: base.folder, argv, focus: false })]);
	} catch (error) {
		await rollbackClaim(store, p, base.space, claimed, true);
		throw error;
	}
	const now = ctx.now();
	const controller: Controller = { terminal: made.terminal, tab: made.tab, since: now, launched: now };
	await store.saveController(base.space, base, controller);
	if (store.mode === "server" && takenFrom) await store.takeUpTower(base.space, takenFrom);
	// The launch is recorded, so the marker has done its work: removed before the split, so a failed split leaves none behind.
	fs.rmSync(path.join(p.dir, "taken-from"), { force: true });
	await appJson(ctx.run, ["do", "tab.move", JSON.stringify({ id: made.tab, index: 1 })]);
	const space = await freshSpace(ctx, base.space);
	await ensureTowerPanes(ctx, controller, space);
}

export async function freshSpace(ctx: Context, id: string): Promise<AppSpace> {
	const { spaces } = await appJson<{ spaces: AppSpace[] }>(ctx.run, ["ls"]);
	const space = spaces.find(candidate => candidate.id === id);
	if (!space) throw new AirportError(`the workspace ${id} is not listed`);
	return space;
}

/** The tab that lists the controller's terminal, and that terminal's pane. */
export function towerTab(space: AppSpace, controller: Controller): { tab: AppSpace["tabs"][number]; pane: string } {
	for (const tab of space.tabs) {
		const entry = tab.terminals.find(each => each.terminal === controller.terminal);
		if (entry) return { tab, pane: entry.pane };
	}
	throw new AirportError(`tower tab ${controller.tab} does not list controller terminal ${controller.terminal}`);
}

/**
 * Makes what is missing of a tower tab's panes, never touching the controller's: a shell below it when none is beside it.
 * Panes there are left as they are, so a person's sizes survive.
 */
export async function ensureTowerPanes(ctx: Context, controller: Controller, space: AppSpace): Promise<void> {
	const { tab, pane: controllerPane } = towerTab(space, controller);
	if (!tab.terminals.some(entry => entry.terminal !== controller.terminal)) await appJson(ctx.run, ["do", "pane.split", JSON.stringify({ direction: "down", pane: controllerPane })]);
}

/**
 * The first tab named `tower` with a terminal that was started as this workspace's controller: the role file is named in
 * its command, or in what it runs now. A tab the user named `tower` is none. A tab `hc` cannot read stops the
 * workspace for this tick: making a tab beside a controller that could not be recognised would leave two.
 */
async function findControllerTab(ctx: Context, p: Paths, space: AppSpace): Promise<{ tab: AppSpace["tabs"][number]; terminal: string } | undefined> {
	const wanted = `--system-prompt-template=${p.role}`;
	for (const tab of space.tabs) {
		if (tab.name !== "tower") continue;
		// A tower tab holds a shell beside the controller, and either may come first.
		for (const { terminal } of tab.terminals) {
			const info = await hcJson<{ argv?: string[]; foreground?: { argv?: string[] } }>(ctx.run, ["get", terminal, "--json"]);
			if (info.argv?.includes(wanted) || info.foreground?.argv?.includes(wanted)) return { tab, terminal };
		}
	}
	return undefined;
}

/**
 * Gives a workspace its tower tab: a controller's tab that no store names is adopted, never made again. With `restore` false
 * a closed tab stays closed; with `restore` true a lost one is opened again, moved first, and a controller back at its shell restarted.
 * `pending`: `restore` was asked and no agent runs in the controller's terminal yet, so the caller should look again.
 * `listed`: the ids of every workspace Herdr lists. A tower made for an id with no store first takes up an earlier tower's conversation (`takeUpEarlier`), the one named by `earlier` first.
 * It makes a tower for any workspace it is given: whether a workspace is to have one is for `tick` (a proof), `choose` and `open` to decide.
 */
async function checkFolderAvailable(
	ctx: Context,
	store: ProgramStore,
	placeKey: string,
	spaceId: string,
	claimCtx: FolderClaimContext | undefined,
	earlier?: string,
): Promise<void> {
	if (store.mode !== "server" || claimCtx?.serverOlder) return;
	if (claimCtx) {
		await ensureFolderAvailable(store, placeKey, spaceId, claimCtx.spaces, claimCtx.known, claimCtx.live, earlier, claimCtx.freshlyClaimed);
		return;
	}
	const { spaces } = await appJson<{ spaces: AppSpace[] }>(ctx.run, ["ls"]);
	const known = new Map((await store.listTowers()).map(entry => [path.basename(entry.paths.dir), entry]));
	await ensureFolderAvailable(store, placeKey, spaceId, spaces, known, () => readLiveTerminals(ctx), earlier);
}

export async function ensureController(
	ctx: Context,
	space: AppSpace,
	restore: boolean,
	listed: ReadonlySet<string>,
	earlier?: string,
	storeArg?: ProgramStore,
	claimCtx?: FolderClaimContext,
): Promise<"created" | "pending" | "kept"> {
	const p = paths(ctx.home, space.id);
	const store = storeArg ?? openProgramStore(ctx);
	try {
		const tower = await store.loadTower(space.id);
		const marker = path.join(p.dir, "taken-from");
		if (store.mode === "server" && tower?.controller && fs.existsSync(marker)) {
			const pendingFrom = fs.readFileSync(marker, "utf8").trim();
			try {
				if (pendingFrom) await store.takeUpTower(space.id, pendingFrom);
				fs.rmSync(marker, { force: true });
			} catch (error) {
				if (error instanceof AirportError && (error.kind === "forbidden" || error.kind === "conflict")) {
					fs.rmSync(marker, { force: true });
				}
				throw error;
			}
		}
		const controller = tower?.controller;
		const index = controller ? space.tabs.findIndex(tab => tab.terminals.some(entry => entry.terminal === controller.terminal)) : -1;
		if (!tower || !controller || index < 0) {
			const found = await findControllerTab(ctx, p, space);
			if (tower && !restore && !found) return "kept";
			const placeKey = tower ? serverPlaceKey(tower) : folderPlaceKey(space.folder);
			await checkFolderAvailable(ctx, store, placeKey, space.id, claimCtx, earlier);
			const base: Tower = tower ?? { version: 2, space: space.id, ...(await controllerFolder(ctx, space, found?.terminal, store.mode === "server")), spaceFolder: space.folder, flights: [] };
			const claimed = await claimBeforeOpen(store, p, base, claimCtx);
			if (!found) {
				let takenFrom: string | undefined;
				try {
					takenFrom = !tower?.controller ? await takeUpEarlier(ctx, p, base, listed, earlier, store) : undefined;
				} catch (error) {
					await rollbackClaim(store, p, base.space, claimed, true);
					throw error;
				}
				if (!takenFrom && fs.existsSync(marker)) takenFrom = fs.readFileSync(marker, "utf8").trim() || undefined;
				await openController(ctx, store, p, base, takenFrom, claimed);
				return "created";
			}
			writeRole(ctx, p, base);
			const now = ctx.now();
			await store.saveController(space.id, base, { terminal: found.terminal, tab: found.tab.id, since: now, launched: now });
			return "kept";
		}
		if (!restore) return "kept";
		const tab = space.tabs[index];
		// Herdr's tab id can change under a stored controller (a tab closed and made again by hand); the tab holding its terminal is the tower's.
		const current = tab.id === controller.tab ? controller : { ...controller, tab: tab.id };
		if (current !== controller) await store.saveController(space.id, tower, current);
		if (index > 0) await appJson(ctx.run, ["do", "tab.move", JSON.stringify({ id: current.tab, index: 1 })]);
		const info = await hcJson<{ status: unknown; pid?: number; foreground?: { name?: string; pid?: number } }>(ctx.run, ["get", controller.terminal, "--json"]);
		if (info.status !== null) return "kept";
		// Only the terminal's own shell is typed into: a shell started inside it (su, sudo -s) can belong to another user.
		const ownShell = SHELLS.test(info.foreground?.name ?? "") && info.pid !== undefined && info.foreground?.pid === info.pid;
		if (ownShell && ctx.now() - controller.launched > RELAUNCH_AFTER_MS) {
			await checkFolderAvailable(ctx, store, serverPlaceKey(tower), space.id, claimCtx, earlier);
			const claimed = await claimBeforeOpen(store, p, tower, claimCtx);
			writeRole(ctx, p, tower);
			const serverEnv = claimed.tokenFile ? store.serverEnvForLaunch(claimed.tokenFile) : undefined;
			await hcJson(ctx.run, ["send", "--json", controller.terminal, shellLine(controllerArgv(ctx.install, ctx.home, space.id, p, tower.folder === real(ctx.userHome), serverEnv))]);
			await store.saveController(space.id, tower, { ...current, launched: ctx.now() });
		}
		return "pending";
	} finally {
		if (!storeArg) store.dispose();
	}
}
