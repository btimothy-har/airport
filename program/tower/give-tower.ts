import * as path from "node:path";
import { plainPlaceText, serverPlainPlaceText } from "../../core/host/places.ts";
import { type Context, type Live, appJson, folderPlaceKey, real } from "../../core/host/run.ts";
import { AirportError } from "../../core/store/store.ts";
import { openProgramStore } from "../store.ts";
import { controllerFolder } from "./controller-command.ts";
import { ensureFolderAvailable, readLiveTerminals } from "./folder-claim.ts";
import { closeEarlierFlights } from "./earlier-flights.ts";
import { earlierTowerOf } from "./take-up.ts";
import { ensureController, ensureTowerPanes, freshSpace, towerTab } from "./tower-tab.ts";
import { withTowerLock } from "./tower-lock.ts";
import type { AppSpace } from "./types.ts";

const PLAIN_TAB = "omp";

/**
 * Gives a workspace its tower on request and shows its tower tab. `made` makes the workspace first (`choose`) and answers its id; without it the shown workspace is given one.
 * `restore`: a closed tab is made again, a controller at its shell restarted at once and a tower of fewer panes given the rest. A tower tab made now has all its panes already.
 */
export async function giveTower(ctx: Context, restore: boolean, made?: () => Promise<string>, chosenFolder?: string): Promise<string | undefined> {
	const result = await withTowerLock(ctx, async (): Promise<{ said?: string; sweep: boolean }> => {
		const store = openProgramStore(ctx);
		try {
			let livePromise: Promise<Live | undefined> | undefined;
			const getLive = (): Promise<Live | undefined> => (livePromise ??= readLiveTerminals(ctx));
			if (chosenFolder !== undefined && store.mode === "server") {
				const { spaces: beforeSpaces } = await appJson<{ spaces: (AppSpace & { active: boolean })[] }>(ctx.run, ["ls"]);
				const beforeKnown = new Map((await store.listTowers()).map(entry => [path.basename(entry.paths.dir), entry]));
				await ensureFolderAvailable(store, folderPlaceKey(chosenFolder), undefined, beforeSpaces, beforeKnown, getLive, undefined, ctx.now());
			}
			const id = await made?.();
			const { spaces } = await appJson<{ spaces: (AppSpace & { active: boolean })[] }>(ctx.run, ["ls"]);
			const space = id === undefined ? spaces.find(candidate => candidate.active) : spaces.find(candidate => candidate.id === id);
			if (!space) throw new AirportError(id === undefined ? "open tower needs a workspace" : `the new workspace ${id} is not listed`);
			if (space.machine !== null) throw new AirportError("a workspace on another machine gets no tower");
			const known = new Map((await store.listTowers()).map(entry => [path.basename(entry.paths.dir), entry]));
			const listed = new Set(spaces.map(candidate => candidate.id));
			const earlier = known.get(space.id)?.tower ? undefined : await earlierTowerOf(ctx, space, known, listed);
			const existingTower = known.get(space.id)?.tower;
			// A folder with neither git (with a main checkout) nor an entry in the places file is plain omp: it gets no tower, unless it had one.
			if (!existingTower && !earlier) {
				const place = await controllerFolder(ctx, space, undefined, store.mode === "server");
				if (!place.repo) {
					if (!space.tabs.some(tab => tab.name === PLAIN_TAB)) await appJson(ctx.run, ["do", "tab.new", JSON.stringify({ space: space.id, name: PLAIN_TAB, folder: place.folder, argv: ["omp", ...(place.folder === real(ctx.userHome) ? ["--allow-home"] : [])], focus: true })]);
					return { said: `${store.mode === "server" ? serverPlainPlaceText(place.folder) : plainPlaceText(ctx.userHome, place.folder)} A plain omp session is open there.`, sweep: false };
				}
			}
			const outcome = await ensureController(ctx, space, restore || !existingTower?.controller, listed, earlier, store, { spaces, known, live: getLive });
			const tower = await store.loadTower(space.id);
			const controller = tower?.controller;
			if (!tower || !controller) return { sweep: false };
			// The tower tab is made without showing it, so the workspace shown is as it was. The tower was asked for: show it.
			if (outcome !== "created" && restore) await ensureTowerPanes(ctx, controller, space);
			const shown = outcome === "created" ? await freshSpace(ctx, space.id) : space;
			const { pane } = towerTab(shown, controller);
			await appJson(ctx.run, ["do", "pane.focus", JSON.stringify({ pane })]);
			return { said: outcome === "starting" ? "the controller is still starting: try again in a few seconds" : undefined, sweep: true };
		} finally {
			store.dispose();
		}
	});
	if (!result.sweep) return result.said;
	const closingErrors = await closeEarlierFlights(ctx);
	const lines = [...(result.said ? [result.said] : []), ...closingErrors];
	return lines.length > 0 ? lines.join("\n") : undefined;
}
