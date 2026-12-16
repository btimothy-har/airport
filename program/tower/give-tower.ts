import * as path from "node:path";
import { plainPlaceText } from "../../core/host/places.ts";
import { type Context, appJson, real } from "../../core/host/run.ts";
import { AirportError, load, paths, stores } from "../../core/store/store.ts";
import { controllerFolder } from "./controller-command.ts";
import { earlierTowerOf } from "./take-up.ts";
import { withTickLock } from "./tick-lock.ts";
import { ensureController, ensureTowerPanes, freshSpace, INBOX_MOD, towerTab } from "./tower-tab.ts";
import type { AppSpace } from "./types.ts";

const PLAIN_TAB = "omp";

/**
 * Gives a workspace its tower on request and shows its tower tab, all under the tick lock: the workspace is read from a fresh `herdr-app ls` once the lock is held, so a tick
 * that ran meanwhile is seen. `made` makes the workspace first (`choose`) and answers its id; without it the shown workspace is given one. `restore`: a closed tab is made again,
 * a controller at its shell restarted and a tower of fewer panes given the rest. A tower tab made now has all its panes already.
 */
export async function giveTower(ctx: Context, restore: boolean, made?: () => Promise<string>): Promise<string | undefined> {
	let plain: string | undefined;
	await withTickLock(ctx, async () => {
		const id = await made?.();
		const { spaces } = await appJson<{ spaces: (AppSpace & { active: boolean })[] }>(ctx.run, ["ls"]);
		const space = id === undefined ? spaces.find(candidate => candidate.active) : spaces.find(candidate => candidate.id === id);
		if (!space) throw new AirportError(id === undefined ? "open tower needs a workspace" : `the new workspace ${id} is not listed`);
		if (space.machine !== null) throw new AirportError("a workspace on another machine gets no tower");
		const known = new Map(stores(ctx.home).map(entry => [path.basename(entry.paths.dir), entry]));
		const listed = new Set(spaces.map(candidate => candidate.id));
		const earlier = known.get(space.id)?.tower ? undefined : await earlierTowerOf(ctx, space, known, listed);
		// A folder with neither git (with a main checkout) nor an entry in the places file is plain omp: it gets no tower, unless it had one.
		if (!known.get(space.id)?.tower && !earlier) {
			const place = await controllerFolder(ctx, space);
			if (!place.repo) {
				plain = place.folder;
				if (!space.tabs.some(tab => tab.name === PLAIN_TAB)) await appJson(ctx.run, ["do", "tab.new", JSON.stringify({ space: space.id, name: PLAIN_TAB, folder: place.folder, argv: ["omp", ...(place.folder === real(ctx.userHome) ? ["--allow-home"] : [])], focus: true })]);
				return;
			}
		}
		const outcome = await ensureController(ctx, space, restore, listed, earlier);
		const p = paths(ctx.home, space.id);
		const tower = load(p);
		const controller = tower?.controller;
		if (!tower || !controller) return;
		// The tower tab is made without showing it, so the workspace shown is as it was. The tower was asked for: show it.
		if (outcome !== "created" && restore) {
			await ensureTowerPanes(ctx, p, tower, controller, space, { shell: "always", focus: "controller" });
			return;
		}
		const shown = outcome === "created" ? await freshSpace(ctx, space.id) : space;
		const { pane } = towerTab(shown, controller);
		await appJson(ctx.run, ["do", "pane.focus", JSON.stringify({ pane })]);
	});
	return plain === undefined ? undefined : `${plainPlaceText(ctx.userHome, plain)} A plain omp session is open there.`;
}

/** Shows the tower tab's inbox pane and gives it the keyboard, making what is missing of the tower's panes. A workspace with no tower, or whose tower tab is closed, is for `open tower`. */
export async function openInboxPane(ctx: Context): Promise<void> {
	await withTickLock(ctx, async () => {
		const { spaces } = await appJson<{ spaces: (AppSpace & { active: boolean })[] }>(ctx.run, ["ls"]);
		const space = spaces.find(candidate => candidate.active);
		if (!space) throw new AirportError("open inbox needs a workspace");
		if (space.machine !== null) throw new AirportError("a workspace on another machine gets no tower");
		const p = paths(ctx.home, space.id);
		const tower = load(p);
		const controller = tower?.controller;
		if (!tower || !controller) throw new AirportError("no tower in this workspace: run airport open tower first");
		const tab = space.tabs.find(each => each.terminals.some(entry => entry.terminal === controller.terminal));
		if (!tab) throw new AirportError("the tower tab is closed: run airport open tower first");
		// A closed shell stays closed while the inbox pane lives; when both are gone, down then right restores the canonical tree.
		await ensureTowerPanes(ctx, p, tower, controller, space, { shell: "if-no-inbox", focus: "inbox" });
		await appJson(ctx.run, ["do", `${INBOX_MOD}.focus`]);
	});
}
