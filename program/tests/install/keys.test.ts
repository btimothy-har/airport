import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setUpKeys } from "../../install/keys.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const STOCK = { global: { "cmd-n": "space.new" }, terminal: { "cmd-f": "terminal.search" } };
const AIRPORT = { "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-alt-t": "airport.tower", "cmd-shift-t": "mod.open:airport-tickets" };
const BY_HAND = `Add them to its "layout:airport" section: "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-alt-t": "airport.tower", "cmd-shift-t": "mod.open:airport-tickets".`;

/** A Herdr home holding keys.json with `text` (none: no file), and the file's path. */
const home = (text?: string): { dir: string; file: string } => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-keys-")));
	tempDirs.push(dir);
	const file = path.join(dir, "keys.json");
	if (text !== undefined) fs.writeFileSync(file, text);
	return { dir, file };
};

test.each([
	["two spaces and a final newline", "  ", "\n"],
	["tabs and no final newline", "\t", ""],
])("an absent layout:airport section is written with %s kept, and the other sections stay", (_case, indent, end) => {
	const { dir, file } = home(`${JSON.stringify(STOCK, null, indent)}${end}`);

	expect(setUpKeys(dir)).toEqual([`Bound in ${file} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t mod.open:airport-tickets`]);

	expect(fs.readFileSync(file, "utf8")).toBe(`${JSON.stringify({ ...STOCK, "layout:airport": AIRPORT }, null, indent)}${end}`);
});

test("a section that holds the keys already is left as it is and says nothing", () => {
	const { dir, file } = home(`${JSON.stringify({ ...STOCK, "layout:airport": { ...AIRPORT, "cmd-x": "mine" } }, null, 2)}\n`);
	const before = fs.readFileSync(file);

	expect(setUpKeys(dir)).toEqual([]);

	expect(fs.readFileSync(file).equals(before)).toBe(true);
});

test.each([
	["there is no keys.json", undefined, "does not exist"],
	["it has comments", '{ // mine\n "global": {} }', "is not plain JSON"],
	["it is a list", "[]", "is not plain JSON"],
	["the section is empty", '{"layout:airport": {}}', 'has a "layout:airport" section without them'],
	["the section holds only the old three keys", `{"layout:airport": ${JSON.stringify({ "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-shift-t": "airport.tickets" })}}`, 'has a "layout:airport" section without them'],
	["the section binds a key to another action", `{"layout:airport": ${JSON.stringify({ ...AIRPORT, "cmd-alt-n": "mine" })}}`, 'has a "layout:airport" section without them'],
	["the section is not an object", '{"layout:airport": "x"}', 'has a "layout:airport" section without them'],
	["the section is null", '{"layout:airport": null}', 'has a "layout:airport" section without them'],
])("when %s the keys are printed to add by hand and nothing is written", (_case, text, why) => {
	const { dir, file } = home(text);
	const before = text === undefined ? undefined : fs.readFileSync(file);

	expect(setUpKeys(dir)).toEqual([`Did not set up the airport's keys: ${file} ${why}. ${BY_HAND}`]);

	expect(fs.existsSync(file) ? fs.readFileSync(file) : undefined).toEqual(before);
});

test("a keys.json whose write stops half way is printed for adding by hand and keeps its bytes, with no staged file left", () => {
	const { dir, file } = home(`${JSON.stringify(STOCK)}\n`);
	const before = fs.readFileSync(file);
	const write = fs.writeFileSync;
	const stopped = spyOn(fs, "writeFileSync").mockImplementation(((target: fs.PathOrFileDescriptor) => {
		write(target, "{");
		throw new Error("disk full");
	}) as typeof fs.writeFileSync);
	try {
		expect(setUpKeys(dir)).toEqual([`Did not set up the airport's keys: ${file} could not be written (disk full). ${BY_HAND}`]);
	} finally {
		stopped.mockRestore();
	}
	expect(fs.readFileSync(file).equals(before)).toBe(true);
	expect(fs.readdirSync(dir)).toEqual(["keys.json"]);
});
