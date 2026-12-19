import { beforeEach, expect, mock, test } from "bun:test";
import path from "node:path";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "board");

// The ticket board (herdr-views/board/main.js) watches the airport home for changes to the ticket file. Herdr and its UI kits exist only inside
// Herdr, so they are stood in for: `watchFolder` hands every watcher the same batch, and `exec` records which program runs each
// change starts and answers once `held` settles.
const FOLDER = "/home";
const TICKETS = `${FOLDER}/${TICKET_FILE}`;
let watchers: ((paths: string[]) => void)[] = [];
let runs: string[][] = [];
let held: Promise<void> = Promise.resolve();
// The names `nextCommand` hands the keeper, one per call; with none left it waits for good, as Herdr's does until a key is pressed.
let commands: string[] = [];

mock.module("herdr", () => ({
	appHome: () => "/app",
	exec: async (_program: string, args: string[]) => {
		runs.push(args);
		await held;
		return { code: 0, stdout: JSON.stringify({ watch: FOLDER, watchFile: TICKETS, queues: [] }), stderr: "" };
	},
	watchFolder: () => {
		const { promise, resolve } = Promise.withResolvers<string[]>();
		watchers.push(resolve);
		return promise;
	},
	notify: () => {},
	spaces: () => [],
	machines: () => [{ name: null, layout: "ready" }],
	nextCommand: () => (commands.length > 0 ? Promise.resolve(commands.shift()) : Promise.withResolvers().promise),
	props: () => ({ space: "sp1" }),
	closeOverlay: () => {},
	theme: () => ({}),
}));
mock.module("gpui-kit", () => ({ View: class {}, div: () => ({}) }));
mock.module("gpui-base", () => ({ h_flex: () => ({}), v_flex: () => ({}), Popover: {}, InputState: {}, Input: {}, ScrollHandle: {}, Scrollbar: {} }));
// After the mocks, and by a computed path: the mods are plain JavaScript that tsc does not type.
const mod = async (name: string) => (await import(path.join(SOURCE_DIR, "..", name, "main.js"))).default;
const [Keeper, Board] = await Promise.all([mod("keeper"), mod("board")]);

const cx = { spawn: (run: (cx: unknown) => unknown) => run(cx), notify: () => {}, timer: { after: () => {} } };

async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Bun.sleep(0);
}

/** Hands the batch to every watch waiting, then lets the runs it starts go as far as they can; answers the runs started. */
async function change(...paths: string[]): Promise<string[][]> {
	const waiting = watchers;
	watchers = [];
	runs = [];
	for (const resolve of waiting) resolve(paths);
	await settle();
	return runs.toSorted();
}

beforeEach(async () => {
	watchers = [];
	held = Promise.resolve();
	// Without init, which would start the board's refresh timer: only the state the watch and the read use, and a quiet window long past, so a
	// mod that still had one would not hide behind it.
	const board = Object.assign(Object.create(Board.prototype), { loading: false, again: false, quietUntil: 0, open: null, readSpace: null, scope: "tower", assignee: "", find: { value: () => "" }, watched: null });
	board.watch({ watch: FOLDER, watchFile: TICKETS }, cx);
	await settle();
	expect(watchers).toHaveLength(1);
});

const BOARD_READ = ["board", "sp1", "--scope", "tower"];

test("a read's rewrite of a -shm file wakes no mod, so its read does not set itself off", async () => {
	expect(await change(`${TICKETS}-shm`)).toEqual([]);
});

test("a write, to a -wal file or the file itself, wakes the board once, however soon after the last", async () => {
	for (const written of [`${TICKETS}-wal`, TICKETS]) expect(await change(written, `${TICKETS}-shm`)).toEqual([BOARD_READ]);
	expect(await change(FOLDER)).toEqual([BOARD_READ]);
});

test("a write while its run is going is read once more after it", async () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	held = promise;
	expect(await change(`${TICKETS}-wal`)).toEqual([BOARD_READ]);
	expect(await change(`${TICKETS}-wal`)).toEqual([]);
	expect(await change(`${TICKETS}-wal`)).toEqual([]);
	runs = [];
	resolve();
	await settle();
	expect(runs.toSorted()).toEqual([BOARD_READ]);
});
test("an empty watch folder (server mode) starts no file watcher", async () => {
	watchers = [];
	const board = Object.assign(Object.create(Board.prototype), { loading: false, again: false, quietUntil: 0, open: null, readSpace: null, scope: "tower", assignee: "", find: { value: () => "" }, watched: null });
	board.watch({ watch: "", watchFile: "" }, cx);
	await settle();
	expect(watchers).toEqual([]);
});

test("the keeper makes no tick call on init and forwards each command name unchanged to airport open", async () => {
	commands = [];
	runs = [];
	Keeper.prototype.init.call(Object.create(Keeper.prototype), {}, cx);
	await settle();
	expect(runs).toEqual([]);

	commands = ["tower", "yazi", "finder"];
	runs = [];
	Keeper.prototype.init.call(Object.create(Keeper.prototype), {}, cx);
	await settle();
	expect(runs).toEqual([["open", "tower"], ["open", "yazi"], ["open", "finder"]]);
});
