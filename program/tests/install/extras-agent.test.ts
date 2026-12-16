import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentFolder, layExtras } from "../../install/extras.ts";
import { FIXTURE, age, changed, filesIn, laidLine, manifestOf, put, read, scratchFolders, sha, snapshot, yours } from "../../../testing/extras.ts";

const scratch = scratchFolders();
afterEach(scratch.clean);
afterEach(() => mock.restore());

test("a lock another install holds is waited for, then named, and nothing is written", () => {
	const { source, agent } = scratch.world();
	fs.mkdirSync(path.join(agent, "airport-extras.lock"), { recursive: true });
	expect(layExtras(source, agent, 100)).toEqual([`extras: another install is laying extras into ${agent}: run the install again when it ends`]);
	expect(filesIn(agent)).toEqual([]);
});

test("an install waits for another install's lock to end and then lays", () => {
	const { source, agent } = scratch.world();
	const lock = path.join(agent, "airport-extras.lock");
	fs.mkdirSync(lock, { recursive: true });
	// layExtras blocks its thread, so another process lets the lock go.
	Bun.spawn(["sh", "-c", `sleep 0.3; rmdir '${lock}'`]);
	expect(layExtras(source, agent, 5000)).toEqual([laidLine(agent, { added: 6 })]);
});

test("a lock a killed install left is taken over", () => {
	const { source, agent } = scratch.world();
	const lock = path.join(agent, "airport-extras.lock");
	fs.mkdirSync(lock, { recursive: true });
	const old = new Date(Date.now() - 120_000);
	fs.utimesSync(lock, old, old);
	expect(layExtras(source, agent, 100)).toEqual([laidLine(agent, { added: 6 })]);
});

test.each([
	["a run", '{"version":1,"files":{}}'],
	["a run that stops at a manifest it cannot read", "{"],
])("no lock is left behind by %s", (_case, manifest) => {
	const { source, agent } = scratch.world();
	put(agent, { "airport-extras.json": manifest });
	layExtras(source, agent);
	expect(fs.existsSync(path.join(agent, "airport-extras.lock"))).toBe(false);
});

test("an agent folder that is a file gives one note and never throws", () => {
	const { source, agent } = scratch.world();
	put(path.dirname(agent), { agent: "x" });
	expect(layExtras(source, agent)).toEqual([expect.stringMatching(new RegExp(`^extras: could not use ${agent}: .+: extras were not laid$`))]);
});

test.each([
	["PI_CODING_AGENT_DIR wins over HOME", { PI_CODING_AGENT_DIR: "/a", HOME: "/h" }, "/a"],
	["HOME names .omp/agent", { HOME: "/h" }, "/h/.omp/agent"],
	["neither names none", {}, undefined],
])("%s", (_case, env, expected) => {
	expect(agentFolder(env)).toBe(expected);
});

const PLACEMENTS = [
	{ place: "at the target", target: "rules/r.md", from: "extras/b/rules/r.md", linkAt: "rules/r.md", inside: "" },
	{ place: "as the kind folder", target: "rules/r.md", from: "extras/b/rules/r.md", linkAt: "rules", inside: "r.md" },
	{ place: "as the skill folder", target: "skills/s/SKILL.md", from: "extras/a/skills/s/SKILL.md", linkAt: "skills/s", inside: "SKILL.md" },
	{ place: "in the middle of the path", target: "skills/s/refs/x.md", from: "extras/a/skills/s/refs/x.md", linkAt: "skills/s/refs", inside: "x.md" },
];
const OPERATIONS = [
	{ op: "lay", note: yours },
	{ op: "refresh", note: changed },
	{ op: "remove", note: changed },
];

test.each(PLACEMENTS.flatMap(placement => OPERATIONS.map(operation => ({ ...placement, ...operation }))))("a link $place is the person's: the airport does not $op through it", ({ target, from, linkAt, inside, op, note }) => {
	const { source, agent } = scratch.world(op === "remove" ? Object.fromEntries(Object.entries(FIXTURE).filter(([file]) => file !== from)) : FIXTURE);
	const outside = put(scratch.make(), { [inside || "file"]: "THEIRS" });
	fs.mkdirSync(path.dirname(path.join(agent, linkAt)), { recursive: true });
	fs.symlinkSync(inside ? outside : path.join(outside, "file"), path.join(agent, linkAt));
	if (op !== "lay") put(agent, { "airport-extras.json": JSON.stringify({ version: 1, files: { [target]: [sha("THEIRS")] } }) });
	age(outside);
	const behind = snapshot(outside);
	expect(layExtras(source, agent)).toContain(note(target));
	expect(snapshot(outside)).toEqual(behind);
	expect(fs.lstatSync(path.join(agent, linkAt)).isSymbolicLink()).toBe(true);
});

test.each([
	["a new file is laid", "writeFileSync", 0, [sha("R1")]],
	["a file is refreshed", "renameSync", 1, [sha("R1"), sha("R2")]],
] as const)("the manifest holds the hashes of what is about to be written before %s", (_case, method, arg, expected) => {
	const { source, agent } = scratch.world();
	if (method === "renameSync") {
		layExtras(source, agent);
		put(source, { "extras/b/rules/r.md": "R2" });
	}
	const target = path.join(agent, "rules/r.md");
	const real = fs[method] as (...args: unknown[]) => unknown;
	let manifest: unknown;
	spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
		if (String(args[arg]) === target) manifest = manifestOf(agent).files["rules/r.md"];
		return real(...args);
	}) as never);
	layExtras(source, agent);
	expect(manifest).toEqual(expected);
});

test("a refresh that cannot be written leaves the old bytes, is named, and is done by the next install", () => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	put(source, { "extras/b/rules/r.md": "R2" });
	const obstacle = path.join(agent, `rules/r.md.new-${process.pid}`);
	fs.mkdirSync(obstacle);
	expect(layExtras(source, agent)).toEqual([expect.stringMatching(/^extras: could not lay rules\/r\.md: /)]);
	expect(read(agent, "rules/r.md")).toBe("R1");
	fs.rmdirSync(obstacle);
	expect(layExtras(source, agent)).toEqual([laidLine(agent, { refreshed: 1 })]);
	expect(read(agent, "rules/r.md")).toBe("R2");
});

test.each([
	["its write fails", "writeFileSync", (args: unknown[]) => String(args[1]) === "R2"],
	["its rename fails", "renameSync", (args: unknown[]) => String(args[1]) === "rules/r.md"],
] as const)("a refresh whose staged file is made and then %s leaves no staged file, the old bytes and a note", (_case, method, fails) => {
	const { source, agent } = scratch.world();
	layExtras(source, agent);
	put(source, { "extras/b/rules/r.md": "R2" });
	const real = fs[method] as (...args: unknown[]) => unknown;
	spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
		if (!fails(method === "renameSync" ? [args[0], path.relative(agent, String(args[1]))] : args)) return real(...args);
		if (method === "writeFileSync") real(...args);
		throw new Error("disk full");
	}) as never);
	expect(layExtras(source, agent)).toEqual(["extras: could not lay rules/r.md: disk full"]);
	expect(filesIn(agent).filter(file => file.includes(".new-"))).toEqual([]);
	expect(read(agent, "rules/r.md")).toBe("R1");
});
