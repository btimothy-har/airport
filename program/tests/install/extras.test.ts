import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { extraFiles, layExtras } from "../../install/extras.ts";
import { LAID, age, changed, filesIn, laidLine, manifestFor, manifestOf, put, read, scratchFolders, sha, snapshot, yours } from "../../../testing/extras.ts";

const scratch = scratchFolders();
afterEach(scratch.clean);

test("a first install lays only the laid shapes, records each file's hash and says so once", () => {
	const { source, agent } = scratch.world();
	expect(layExtras(source, agent)).toEqual([laidLine(agent, { added: 6 })]);
	expect(filesIn(agent)).toEqual([...Object.keys(LAID), "airport-extras.json"].sort());
	for (const [to, content] of Object.entries(LAID)) expect(read(agent, to)).toBe(content);
	expect(manifestOf(agent)).toEqual(manifestFor(LAID));
});

test("two extras folders that give one target are refused and nothing is laid", () => {
	const { source, agent } = scratch.world({ "extras/a/rules/r.md": "1", "extras/b/rules/r.md": "2" });
	expect(() => extraFiles(source)).toThrow("rules/r.md is in both");
	expect(layExtras(source, agent)).toEqual([expect.stringMatching(/^extras: could not use .*rules\/r\.md is in both/)]);
	expect(fs.existsSync(agent)).toBe(false);
});

test("a second install with the same source says nothing and rewrites nothing", () => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	age(agent);
	const before = snapshot(agent);
	expect(layExtras(source, agent)).toEqual([]);
	expect(snapshot(agent)).toEqual(before);
});

test("a changed source file refreshes the copy the airport wrote, leaves the person's edited copy, and the next install calls it theirs", () => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	put(source, { "extras/b/rules/r.md": "R2", "extras/b/agents/g.md": "G2" });
	put(agent, { "agents/g.md": "MINE" });
	age(agent);
	const before = snapshot(agent);
	expect(layExtras(source, agent)).toEqual([changed("agents/g.md"), laidLine(agent, { refreshed: 1 })]);
	const after = snapshot(agent);
	expect(read(agent, "rules/r.md")).toBe("R2");
	for (const file of ["WATCHDOG.yml", "agents/g.md", "commands/c.md", "skills/s/SKILL.md", "skills/s/refs/x.md"]) expect(after[file]).toBe(before[file]);
	expect(manifestOf(agent)).toEqual(manifestFor({ ...LAID, "rules/r.md": "R2" }, ["agents/g.md"]));
	expect(layExtras(source, agent)).toEqual([yours("agents/g.md")]);
});

test("a source file that is gone removes only the unchanged copy: an edited one is named and let go, a deleted one is let go silently, and a folder stays", () => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	fs.rmSync(path.join(source, "extras/b"), { recursive: true });
	put(agent, { "rules/r.md": "MINE" });
	fs.rmSync(path.join(agent, "agents/g.md"));
	expect(layExtras(source, agent)).toEqual([changed("rules/r.md"), laidLine(agent, { removed: 1 })]);
	expect(read(agent, "rules/r.md")).toBe("MINE");
	expect(fs.readdirSync(path.join(agent, "commands"))).toEqual([]);
	expect(manifestOf(agent)).toEqual(manifestFor({ "WATCHDOG.yml": "W1", "skills/s/SKILL.md": "S1", "skills/s/refs/x.md": "X1" }));
});

test.each([
	["a rule", "rules/r.md"],
	["an agent", "agents/g.md"],
	["a command", "commands/c.md"],
	["the roster", "WATCHDOG.yml"],
	["one file of a skill folder that holds another file the airport lays", "skills/s/SKILL.md"],
])("%s of the person's is left as it is, named, never recorded, and the other files are laid", (_case, target) => {
	const { source, agent } = scratch.world();
	put(agent, { [target]: "MINE" });
	expect(layExtras(source, agent)).toEqual([yours(target), laidLine(agent, { added: 5 })]);
	expect(read(agent, target)).toBe("MINE");
	expect(manifestOf(agent)).toEqual(manifestFor(LAID, [target]));
});

test("keys that are not extras files are named, never touched and dropped from the manifest", () => {
	const { source, agent } = scratch.world();
	const root = path.dirname(agent);
	put(root, { outside: "X" });
	put(agent, { "notes.txt": "N", "rules/sub/x.md": "M" });
	const manifest = path.join(agent, "airport-extras.json");
	const keys = { "../outside": [sha("X")], "skills/../../outside": [sha("X")], "rules/sub/x.md": [sha("M")], "notes.txt": [sha("N")] };
	fs.writeFileSync(manifest, JSON.stringify({ version: 1, files: keys }));
	expect(layExtras(source, agent)).toEqual([...Object.keys(keys).map(key => `extras: ignored ${key} in ${manifest}: it is not an extras file`), laidLine(agent, { added: 6 })]);
	expect([read(root, "outside"), read(agent, "notes.txt"), read(agent, "rules/sub/x.md")]).toEqual(["X", "N", "M"]);
	expect(manifestOf(agent)).toEqual(manifestFor(LAID));
});

test.each([
	["bad JSON", "{", "it is not valid JSON"],
	["another version", '{"version":2,"files":{}}', "its version is not 1"],
	["no files map", '{"version":1}', "it has no files map"],
])("a manifest with %s gives one note and leaves everything as it was", (_case, text, why) => {
	const { source, agent } = scratch.world();
	put(agent, { "airport-extras.json": text, "rules/r.md": "R1" });
	age(agent);
	const before = snapshot(agent);
	expect(layExtras(source, agent)).toEqual([`extras: ${path.join(agent, "airport-extras.json")} cannot be read (${why}): nothing was laid or removed`]);
	expect(snapshot(agent)).toEqual(before);
});

test("a source with no extras lays and removes nothing even with a full manifest, and says so", () => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	age(agent);
	const before = snapshot(agent);
	expect(layExtras(scratch.make(), agent)).toEqual(["extras: this airport carries no extras: nothing was laid or removed"]);
	expect(snapshot(agent)).toEqual(before);
});
