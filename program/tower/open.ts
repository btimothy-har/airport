import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Context, appJson, hcJson } from "../../core/host/run.ts";
import { AirportError } from "../../core/store/store.ts";
import { syncLayout } from "../install/install.ts";
import { openProgramStore } from "../store.ts";
import { CHOOSERS } from "./choosers.ts";
import { giveTower } from "./give-tower.ts";
import type { AppSpace, Interactive } from "./types.ts";


// The board's tab is the workspace's tab of its name: one with a shell split beside it is still it.
const TICKETS_VIEW = { tab: "Tickets", mod: "airport-tickets" };

/**
 * Shows the ticket board in the shown workspace, in the form `how` names:
 * - `popup`: over the workspace (`mod.open`, which closes it again when it shows); when the workspace keeps the board in a
 *   tab, that tab is selected instead.
 * - `tab`: the workspace's tab of the board's name is selected, or made, and its popup is closed.
 * A board shown in its tab is then given the keyboard: Herdr hands a selected tab's mod pane none.
 */
async function openView(ctx: Context, how: "popup" | "tab", view: typeof TICKETS_VIEW): Promise<void> {
	const { spaces } = await appJson<{ spaces: (AppSpace & { active: boolean })[] }>(ctx.run, ["ls"]);
	const space = spaces.find(each => each.active);
	if (!space) throw new AirportError(`open ${view.tab.toLowerCase()} needs a workspace`);
	const tab = space.tabs.find(each => each.name === view.tab);
	const popup = ["do", "mod.open", JSON.stringify({ name: view.mod })];
	if (!tab && how === "popup") {
		await appJson(ctx.run, popup);
		return;
	}
	// Herdr lists a mod's popup among its overlays by the mod's name.
	if ((await appJson<{ overlays: string[] }>(ctx.run, ["status"])).overlays.includes(view.mod)) await appJson(ctx.run, popup);
	if (tab) await appJson(ctx.run, ["do", "tab.select", JSON.stringify({ id: tab.id })]);
	else await appJson(ctx.run, ["do", "tab.new", JSON.stringify({ space: space.id, name: view.tab, mod: view.mod, props: { space: space.id } })]);
	await appJson(ctx.run, ["do", `${view.mod}.focus`]);
}

// The views' forms by the name `open` takes.
const VIEW_FORMS: Record<string, ["popup" | "tab", typeof TICKETS_VIEW] | undefined> = {
	tickets: ["popup", TICKETS_VIEW],
	"tickets-tab": ["tab", TICKETS_VIEW],
};

// Herdr learns of a terminal a moment after `hc run` answers; until then its peek fails.
const PEEK_TRIES = 10;
const PEEK_WAIT_MS = 300;

/** Ends a terminal; one hc has already removed (it removes a `--rm` terminal as it ends) is done. */
async function kill(ctx: Context, address: string): Promise<void> {
	try {
		await hcJson(ctx.run, ["kill", "--json", address]);
	} catch (error) {
		if (!(error instanceof AirportError) || error.kind !== "not_found") throw error;
	}
}

/**
 * Shows a folder chooser over the shown workspace: a terminal without a tab that runs `choose`, started in that
 * workspace's folder and peeked at. Herdr closes the peek when the terminal ends. One chooser runs at a time, and
 * asked again while its panel shows, the command closes the chooser instead, as Herdr's own palette and help close.
 * `tickets` and `tickets-tab` show the ticket board instead; `tower` gives the shown workspace a tower, or shows the one it has (`giveTower`).
 */
export async function open(ctx: Context, name: string | undefined): Promise<string | void> {
	if (name === "tower") {
		let layoutError: string | undefined;
		try {
			syncLayout(path.dirname(ctx.install));
		} catch (error) {
			layoutError = `layout: ${error instanceof Error ? error.message : String(error)}`;
		}
		const said = await giveTower(ctx, true);
		return [said, layoutError].filter(Boolean).join("\n") || undefined;
	}
	const form = VIEW_FORMS[name ?? ""];
	if (form) return openView(ctx, ...form);
	const chooser = CHOOSERS[name ?? ""];
	if (!chooser || !name) throw new AirportError(`open needs a chooser, a board or the tower: ${[...Object.keys(CHOOSERS), ...Object.keys(VIEW_FORMS), "tower"].join(" or ")}`);
	const { spaces } = await appJson<{ spaces: { folder: string; active: boolean }[] }>(ctx.run, ["ls"]);
	const folder = spaces.find(space => space.active)?.folder || ctx.userHome;
	// Herdr shows one peek. A chooser under another, or one whose panel was closed, would run on unseen, in the folder
	// and from the build it was started with: every chooser that runs is ended first.
	const titles = Object.values(CHOOSERS).map(each => each?.title);
	const { terminals } = await hcJson<{ terminals: { address: string; name?: string }[] }>(ctx.run, ["ls", "--json"]);
	const running = terminals.filter(terminal => terminal.name !== undefined && titles.includes(terminal.name));
	// Herdr lists a peek among its overlays as `layout`.
	const shown = running.length > 0 && (await appJson<{ overlays: string[] }>(ctx.run, ["status"])).overlays.includes("layout");
	for (const terminal of running) await kill(ctx, terminal.address);
	if (shown && running.some(terminal => terminal.name === chooser.title)) return;
	const started = await hcJson<{ address: string }>(ctx.run, ["run", "--bg", "--json", "--no-parent", "--rm", "--name", chooser.title, "--cwd", folder, "--", path.join(ctx.install, "airport"), "choose", name]);
	for (let attempt = 1; ; attempt++) {
		try {
			await appJson(ctx.run, ["do", "terminal.peek", JSON.stringify({ terminal: started.address })]);
			return;
		} catch (error) {
			if (!(error instanceof AirportError)) throw error;
			if (attempt === PEEK_TRIES) {
				// Nothing shows it, and it would run on unseen.
				await kill(ctx, started.address);
				throw error;
			}
			await ctx.sleep(PEEK_WAIT_MS);
		}
	}
}

/** Runs a folder chooser in the terminal this program is in, starting in `cwd`, and opens a workspace in the folder the chooser names, shown on its tower tab. */
export async function choose(ctx: Context, name: string | undefined, cwd: string, interactive: Interactive): Promise<string | undefined> {
	const chooser = CHOOSERS[name ?? ""];
	if (!chooser) throw new AirportError(`choose needs a chooser: ${Object.keys(CHOOSERS).join(" or ")}`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-choose-"));
	let folder = "";
	try {
		const { cmd, env } = chooser.start(dir, ctx);
		const code = await interactive(cmd, { cwd, env });
		if (code !== 0) throw new AirportError(code === 127 ? `${name} is not on PATH` : `${name} exited ${code}`);
		folder = await chooser.chosen(dir, cwd, ctx.run);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	if (!folder) return undefined;
	let made: string | undefined;
	try {
		return await giveTower(ctx, false, async () => (made = (await appJson<{ space: string }>(ctx.run, ["do", "space.new", JSON.stringify({ folder })])).space), folder);
	} catch (error) {
		if (made === undefined || !(error instanceof AirportError) || error.kind === "folder_claimed" || error.kind === "server_older") throw error;
		const store = openProgramStore(ctx);
		try {
			const layout = (await store.loadTower(made))?.controller ? "made with an incomplete tower layout" : "made without its tower";
			throw new AirportError(`${error.message}; the workspace ${made} was ${layout}: run airport open tower in it`);
		} finally {
			store.dispose();
		}
	}
}
