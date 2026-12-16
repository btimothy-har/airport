import * as fs from "node:fs";
import * as path from "node:path";
import { type Context, appJson, hcJson, real } from "../../core/host/run.ts";
import { AirportError, type Controller, type Paths, type Tower, load, paths, update } from "../../core/store/store.ts";
import { controllerArgv, controllerFolder, shellLine, writeRole } from "./controller-command.ts";
import { takeUpEarlier } from "./take-up.ts";
import type { AppSpace } from "./types.ts";

// omp takes a while to start after the launch line is typed; a shell seen sooner is not a lost controller.
const RELAUNCH_AFTER_MS = 60_000;
export const INBOX_MOD = "airport-inbox";
const SHELLS = /^-?(zsh|bash|fish|sh|dash|ksh)$/;

function saveController(p: Paths, base: Tower, controller: Controller): void {
	update(p, current => ({ ...(current ?? base), controller }));
}

/** Opens the tower tab without showing it, records its terminal as the controller, and only then moves the tab first (a failed move must not lead to a second tab); its shell and inbox panes follow. */
async function openController(ctx: Context, p: Paths, base: Tower): Promise<void> {
	writeRole(ctx, p, base);
	const argv = controllerArgv(ctx.install, ctx.home, base.space, p, base.folder === real(ctx.userHome));
	const made = await appJson<{ tab: string; terminal: string }>(ctx.run, ["do", "tab.new", JSON.stringify({ space: base.space, name: "tower", folder: base.folder, argv, focus: false })]);
	const now = ctx.now();
	const controller: Controller = { terminal: made.terminal, tab: made.tab, since: now, launched: now };
	saveController(p, base, controller);
	// The launch is recorded, so the marker has done its work: removed before the splits, a failure of one leaves none behind.
	fs.rmSync(path.join(p.dir, "taken-from"), { force: true });
	await appJson(ctx.run, ["do", "tab.move", JSON.stringify({ id: made.tab, index: 1 })]);
	const space = await freshSpace(ctx, base.space);
	await ensureTowerPanes(ctx, p, base, controller, space, { shell: "always", focus: "none" });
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
 * Makes what is missing of a tower tab's panes, never touching the controller's: a shell below it when none is beside it, then the inbox pane to its right when
 * the stored one is gone (a `pane.focus` finds it out; Herdr lists no mod pane). Panes there are left as they are, so a person's sizes survive.
 */
export async function ensureTowerPanes(ctx: Context, p: Paths, tower: Tower, controller: Controller, space: AppSpace, opts: { shell: "always" | "if-no-inbox"; focus: "none" | "controller" | "inbox" }): Promise<void> {
	const { tab, pane: controllerPane } = towerTab(space, controller);
	const focus = (pane: string): Promise<unknown> => appJson(ctx.run, ["do", "pane.focus", JSON.stringify({ pane })]);
	let inboxPane = controller.inboxPane;
	let focused = false;
	if (inboxPane) {
		try {
			await focus(inboxPane);
			focused = true;
		} catch (error) {
			if (!(error instanceof AirportError) || error.kind !== "no such pane") throw error;
			inboxPane = undefined;
		}
	}
	const needShell = opts.shell === "always" || (opts.shell === "if-no-inbox" && !inboxPane);
	if (needShell && !tab.terminals.some(entry => entry.terminal !== controller.terminal)) await appJson(ctx.run, ["do", "pane.split", JSON.stringify({ direction: "down", pane: controllerPane })]);
	if (!inboxPane) {
		const made = await appJson<{ pane: string }>(ctx.run, ["do", "pane.split", JSON.stringify({ direction: "right", pane: controllerPane, mod: INBOX_MOD, props: { space: space.id, tower: true, controller: controller.terminal } })]);
		inboxPane = made.pane;
		saveController(p, tower, { ...controller, inboxPane });
	}
	if (opts.focus === "inbox" && !focused) await focus(inboxPane);
	if (opts.focus === "controller") await focus(controllerPane);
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
export async function ensureController(ctx: Context, space: AppSpace, restore: boolean, listed: ReadonlySet<string>, earlier?: string): Promise<"created" | "pending" | "kept"> {
	const p = paths(ctx.home, space.id);
	const store = load(p);
	const controller = store?.controller;
	const index = controller ? space.tabs.findIndex(tab => tab.terminals.some(entry => entry.terminal === controller.terminal)) : -1;
	if (!store || !controller || index < 0) {
		const found = await findControllerTab(ctx, p, space);
		if (store && !restore && !found) return "kept";
		const base: Tower = store ?? { version: 2, space: space.id, ...(await controllerFolder(ctx, space, found?.terminal)), spaceFolder: space.folder, flights: [] };
		if (!found) {
			if (!store) await takeUpEarlier(ctx, p, base, listed, earlier);
			await openController(ctx, p, base);
			return "created";
		}
		writeRole(ctx, p, base);
		const now = ctx.now();
		// A store of the same tab keeps its inbox pane; one of another tab names a pane that is gone with it.
		const inboxPane = store?.controller?.tab === found.tab.id ? store.controller.inboxPane : undefined;
		saveController(p, base, { terminal: found.terminal, tab: found.tab.id, since: now, launched: now, inboxPane });
		return "kept";
	}
	if (!restore) return "kept";
	const tab = space.tabs[index];
	// Herdr's tab id can change under a stored controller (a tab closed and made again by hand); the tab holding its terminal is the tower's.
	const current = tab.id === controller.tab ? controller : { ...controller, tab: tab.id, inboxPane: undefined };
	if (current !== controller) saveController(p, store, current);
	if (index > 0) await appJson(ctx.run, ["do", "tab.move", JSON.stringify({ id: current.tab, index: 1 })]);
	const info = await hcJson<{ status: unknown; pid?: number; foreground?: { name?: string; pid?: number } }>(ctx.run, ["get", controller.terminal, "--json"]);
	if (info.status !== null) return "kept";
	// Only the terminal's own shell is typed into: a shell started inside it (su, sudo -s) can belong to another user.
	const ownShell = SHELLS.test(info.foreground?.name ?? "") && info.pid !== undefined && info.foreground?.pid === info.pid;
	if (ownShell && ctx.now() - controller.launched > RELAUNCH_AFTER_MS) {
		writeRole(ctx, p, store);
		await hcJson(ctx.run, ["send", "--json", controller.terminal, shellLine(controllerArgv(ctx.install, ctx.home, space.id, p, store.folder === real(ctx.userHome)))]);
		saveController(p, store, { ...current, launched: ctx.now() });
	}
	return "pending";
}
