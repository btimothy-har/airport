import { expect, mock, test } from "bun:test";
import path from "node:path";

const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "keeper");

let runs: string[][] = [];
// The names `nextCommand` hands the keeper, one per call; with none left it waits for good, as Herdr's does until a key is pressed.
let commands: string[] = [];

mock.module("herdr", () => ({
	appHome: () => "/app",
	exec: async (_program: string, args: string[]) => {
		runs.push(args);
		return { code: 0, stdout: "", stderr: "" };
	},
	notify: () => {},
	nextCommand: () => (commands.length > 0 ? Promise.resolve(commands.shift()) : Promise.withResolvers().promise),
}));
mock.module("gpui-kit", () => ({ View: class {}, div: () => ({}) }));
const Keeper = (await import(path.join(SOURCE_DIR, "main.js"))).default;

const cx = { spawn: (run: (cx: unknown) => unknown) => run(cx) };

async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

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
