import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { extraFiles } from "../../install/extras.ts";
import { install } from "../../install/install.ts";
import { payload } from "../../install/payload.ts";
import type { Run } from "../../../core/host/run.ts";
import { FIXTURE, LAID, filesIn, laidLine, manifestFor, manifestOf, put, scratchFolders } from "../../../testing/extras.ts";
import { builtTemplates } from "../../../testing/templates.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "install");

const ROOT = path.resolve(SOURCE_DIR, "..", "..");
const scratch = scratchFolders();
afterAll(scratch.clean);

const FOUND: Record<string, string> = { hc: "/opt/h/bin/hc", "herdr-app": "/opt/h/bin/herdr-app", git: "/usr/bin/git", lazygit: "/nix/p/bin/lazygit" };
const tools = { bun: process.execPath, which: (name: string): string | null => FOUND[name] ?? null, build: { version: "0.2.0", commit: "0123456789abcdef" } };
const MAIN = { id: "root", type: "row", children: [{ id: "work", type: "column", children: [{ id: "tabs", type: "block", content: { mod: "tabs" } }] }] };

/** The airport's files with `FIXTURE`'s extras in place of the real ones, as `install` takes them. */
const SOURCE = ((): string => {
	const copy = path.join(scratch.make(), "airport");
	fs.cpSync(ROOT, copy, { recursive: true, filter: file => !["node_modules", ".git", "extras"].includes(path.basename(file)) && !file.endsWith(".test.ts") });
	fs.mkdirSync(path.join(copy, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(copy, "prompts", "templates", "FLIGHT_TEMPLATE.md"), builtTemplates().flight);
	return put(copy, FIXTURE);
})();

/** A running Herdr home, its state folder and an agent folder that does not exist yet. */
function machine(): { home: string; state: string; agent: string; run: Run } {
	const root = scratch.make();
	const home = path.join(root, "herdr");
	fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
	fs.writeFileSync(path.join(home, "layouts", "main.json"), JSON.stringify(MAIN));
	const run: Run = async cmd => {
		if (cmd[0] === "herdr-app" && cmd[2] === "layout.clone") fs.writeFileSync(path.join(home, "layouts", "airport.json"), JSON.stringify(MAIN));
		return { code: 0, stdout: JSON.stringify({ ok: true, layout: "main", space: null, tab: null }), stderr: "" };
	};
	return { home, state: path.join(root, "state"), agent: path.join(root, "agent"), run };
}

describe("the install and the extras", () => {
	test("an install lays the extras into the agent folder, ends its notes with theirs, and writes its version last", async () => {
		const { home, state, agent, run } = machine();
		const order: string[] = [];
		const rename = fs.renameSync;
		const write = fs.writeFileSync;
		const renamed = spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
			order.push(path.basename(String(to)));
			return rename(from, to);
		}) as typeof fs.renameSync);
		const wrote = spyOn(fs, "writeFileSync").mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
			order.push(path.basename(String(target)));
			return (write as (...args: unknown[]) => void)(target, ...rest);
		}) as typeof fs.writeFileSync);
		let notes: string[] = [];
		let written: string[] = [];
		try {
			({ notes, written } = await install(home, SOURCE, tools, run, { AIRPORT_HOME: state, PI_CODING_AGENT_DIR: agent }));
		} finally {
			renamed.mockRestore();
			wrote.mockRestore();
		}
		expect(notes).toEqual([laidLine(agent, { added: 6 })]);
		expect(manifestOf(agent)).toEqual(manifestFor(LAID));
		expect(filesIn(agent)).toEqual([...Object.keys(LAID), "airport-extras.json"].sort());
		expect(order.lastIndexOf("airport-extras.json")).toBeGreaterThan(-1);
		expect(order.indexOf("version")).toBeGreaterThan(order.lastIndexOf("airport-extras.json"));
		expect(written.filter(file => file.startsWith(agent))).toEqual([]);
	});

	test("an install with no agent folder named says so and lays nothing", async () => {
		const { home, state, run } = machine();
		const { notes } = await install(home, SOURCE, tools, run, { AIRPORT_HOME: state });
		expect(notes).toEqual(["extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid"]);
	});
});

describe("the repository's extras", () => {
	const lay = extraFiles(ROOT);

	test("the files laid are the roster, the agent, the command, the two skills and every rule", () => {
		const rules = fs.readdirSync(path.join(ROOT, "extras", "code-standards", "rules")).map(file => `rules/${file}`);
		expect(lay.map(file => file.to)).toEqual(["WATCHDOG.yml", "agents/data-model-specialist.md", "commands/pr.md", ...rules, "skills/browser-checks/SKILL.md", "skills/pull-request/SKILL.md"].sort());
	});

	test("every extras file is text and no symlink is below extras/", () => {
		const links = fs.readdirSync(path.join(ROOT, "extras"), { recursive: true, withFileTypes: true }).filter(entry => entry.isSymbolicLink());
		expect(links).toEqual([]);
		for (const { from } of lay) {
			expect(fs.lstatSync(path.join(ROOT, from)).isFile()).toBe(true);
			expect(() => new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(ROOT, from)))).not.toThrow();
		}
	});

	test("the payload carries the laid files and nothing else from extras/", () => {
		const carried = Object.keys(payload()).filter(file => file.startsWith("extras/"));
		expect(carried).toEqual(lay.map(file => file.from));
	});

	test("no skill, agent, command or rule of extras/ has the name of one under prompts/, which a controller and a flight load already", () => {
		const units = (names: string[]): Set<string> => new Set(names.flatMap(name => /(?:^|\/)(skills\/[^/]+)\//.exec(name)?.[1] ?? /(?:^|\/)((?:agents|commands|rules)\/[^/]+\.md)$/.exec(name)?.[1] ?? []));
		const own = units(fs.readdirSync(path.join(ROOT, "prompts"), { recursive: true }).map(String));
		const laid = units(lay.map(file => file.to));
		expect([...laid].filter(unit => own.has(unit))).toEqual([]);
	});
});
