import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { openScratchpad, SCRATCHPAD_FILE } from "../core/store/scratchpad.ts";
import { type AppSpace, type Interactive } from "../program/tower/types.ts";
import { appJson } from "../core/host/run.ts";
import { AirportError, paths, stores, update } from "../core/store/store.ts";
import { type Fixture, fixture, type PaneNode, ticketsOf } from "./world.ts";

/** The pane of the mod in a tab's split tree, when it holds one. */
export const modPaneOf = (f: Fixture, tab: string): string | undefined => {
	const find = (node: PaneNode): string | undefined => (node.kind === "mod" ? node.pane : node.kind === "terminal" ? undefined : (find(node.children[0]) ?? find(node.children[1])));
	return find(f.world.treeOf(tab)!);
};

/** The lock a tick, `open tower` and `choose` take. */
export const lockOf = (f: Fixture): string => path.join(f.state, "tick.lock");
export const files = (f: Fixture, id: string): string[] => (fs.existsSync(paths(f.state, id).ompSessions) ? fs.readdirSync(paths(f.state, id).ompSessions) : []);
export const entries = (f: Fixture, id: string): [number, string, boolean][] => {
	const pad = openScratchpad(path.join(f.state, SCRATCHPAD_FILE));
	try {
		return pad.all(id).map(entry => [entry.id, entry.text, entry.struck !== null]);
	} finally {
		pad.dispose();
	}
};
export const rows = (f: Fixture): unknown[] => {
	const db = new Database(path.join(f.state, "airport.db"), { readonly: true });
	try {
		return db.query("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space").all();
	} finally {
		db.close();
	}
};
export const ENTRIES: [number, string, boolean][] = [[1, "a rule", false]];
/** The `controllers` row a take-up gives `id`: the watch interval and the two cursors `notesOf` sets. */
export const ROW = (id: string): unknown[] => [{ space: id, watch: 45, logCursor: 40, messageCursor: 7 }];
/** A chooser that is quit in `folder`: it writes the folder to the last file its command line names, or to the one its environment names. */
export const quitIn = (folder: string): Interactive => async (cmd, options) => {
	fs.writeFileSync(options.env.LAZYGIT_NEW_DIR_FILE ?? cmd[4], folder);
	return 0;
};
/** The error a call ends with; fails when it ends without one or with another kind. */
export const refused = async (call: Promise<unknown>): Promise<AirportError> => {
	try {
		await call;
	} catch (error) {
		if (error instanceof AirportError) return error;
		throw error;
	}
	throw new Error("expected an AirportError, and the call ended without one");
};
/** Shows the first tab of workspace `id`. */
export const shownIn = (f: Fixture, id: string): void => {
	f.world.shown = { space: id, tab: f.world.spaces.find(space => space.id === id)!.tabs[0].id };
};
/** The `herdr-app` commands from call number `from` on: `ls`, or the name of a `do` command. */
export const app = (f: Fixture, from = 0): string[] => f.world.calls.slice(from).filter(call => call[0] === "herdr-app").map(call => (call[1] === "do" ? call[2] : call[1]));
export const holders = (f: Fixture): string[] => stores(f.state).map(entry => path.basename(entry.paths.dir));
export const towerTabs = (f: Fixture): { space: string; tab: string }[] => f.world.spaces.flatMap(space => space.tabs.filter(tab => tab.name === "tower").map(tab => ({ space: space.id, tab: tab.id })));
/** What `herdr-app ls` lists, as `tick` and `open` read it. */
export const listing = async (f: Fixture): Promise<{ spaces: AppSpace[]; listed: Set<string> }> => {
	const { spaces } = await appJson<{ spaces: AppSpace[] }>(f.ctx.run, ["ls"]);
	return { spaces, listed: new Set(spaces.map(space => space.id)) };
};

export interface Earlier {
	folder?: string;
	label?: string;
	/** The default is the fixture's repository, which `takeUpEarlier` ranks first for a workspace there. */
	spaceFolder?: string;
	/** Whether the tower holds a session file; the default is that it does. */
	session?: boolean;
}
/** A tower whose workspace Herdr no longer lists: its store records `terminal` as its controller's, made at `since`, and it holds a session file `<id>.jsonl`. */
export const earlierTower = (f: Fixture, id: string, terminal: string, since: number, { folder = f.repo, label = path.basename(folder), spaceFolder = folder, session = true }: Earlier = {}): void => {
	update(paths(f.state, id), () => ({ version: 2, space: id, label, folder, spaceFolder, controller: { terminal, tab: "tb1", since, launched: since }, flights: [] }));
	if (session) {
		fs.mkdirSync(paths(f.state, id).ompSessions, { recursive: true });
		fs.writeFileSync(path.join(paths(f.state, id).ompSessions, `${id}.jsonl`), `the conversation of ${id}`);
	}
};
/** What an earlier tower holds besides its session files: a scratchpad entry and its `controllers` row, with watch interval 45 and cursors 40 and 7. */
export const notesOf = (f: Fixture, id: string): void => {
	const pad = openScratchpad(path.join(f.state, SCRATCHPAD_FILE));
	try {
		pad.write(id, "a rule", true, 1);
	} finally {
		pad.dispose();
	}
	const tickets = ticketsOf(f);
	try {
		tickets.setWatch(id, 45);
		tickets.markRead(id, { log: 40, messages: 7 }, new Map());
	} finally {
		tickets.dispose();
	}
};
/** `sp7`, listed and with no store, holds `terminal` (a shell, made at 1500) in a tab named 2; `sp1`, which Herdr no longer lists, recorded it as its controller's at 2000 and holds a session file. */
export const returned = (): { f: Fixture; terminal: string } => {
	const f = fixture();
	const space = f.world.space("sp7", f.repo);
	space.tabs[0].name = "2";
	const terminal = space.tabs[0].terminals[0];
	f.world.terminal(terminal).createdMs = 1_500;
	earlierTower(f, "sp1", terminal, 2_000);
	return { f, terminal };
};
/** `sp7` holds the controller terminals of two earlier towers, `sp1` (first terminal) and `sp2`. `ranked`: whether the tower's `spaceFolder` is `sp7`'s folder, which `takeUpEarlier` ranks first. */
export const pair = (sinces: [number, number], ranked: [boolean, boolean]): Fixture => {
	const f = fixture();
	const space = f.world.space("sp7", f.repo);
	const second = f.world.shell(f.repo);
	space.tabs.push({ id: "tb-second", name: "2", terminals: [second] });
	earlierTower(f, "sp1", space.tabs[0].terminals[0], sinces[0], { spaceFolder: ranked[0] ? f.repo : "/elsewhere" });
	earlierTower(f, "sp2", second, sinces[1], { spaceFolder: ranked[1] ? f.repo : "/elsewhere" });
	return f;
};
