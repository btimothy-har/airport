import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildText, readBuild } from "../../../core/host/build.ts";
import { airportLayout, install, syncLayout } from "../../install/install.ts";
import type { Run } from "../../../core/host/run.ts";
import { AirportError } from "../../../core/store/store.ts";
import { builtTemplates } from "../../../testing/templates.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "install");

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const KEEPER = { id: "airport-keeper", type: "block", size: { px: 1 }, content: { mod: "airport" } };

/** The shape of Herdr's shipped main layout: a sidebar column and a `work` column of tabs, body and status. */
const mainLayout = () => ({
	id: "root",
	type: "row",
	divider: "line",
	children: [
		{ id: "sidebar", type: "column", size: { px: 268 }, children: [{ id: "spaces", type: "block", content: { mod: "spaces" } }] },
		{
			id: "work",
			type: "column",
			children: [
				{ id: "tabs", type: "block", size: { px: 42 }, content: { mod: "tabs" } },
				{ id: "work-body", type: "row", children: [{ id: "panes", type: "block", content: { mod: "pane" } }] },
				{ id: "status", type: "block", size: { px: 28 }, content: { mod: "workspace-status" } },
			],
		},
	],
});

type Node = { id: string; content?: { mod?: string }; children?: Node[]; cloned_from?: unknown };

/** How many keeper blocks a layout holds, at any depth. */
const keepers = (node: Node): number => (node.id === "airport-keeper" ? 1 : 0) + (node.children ?? []).reduce((sum, child) => sum + keepers(child), 0);

/** A Herdr home in a temp folder with the shipped main layout; the folder name may need shell quoting. */
const herdrHome = (name = "herdr"): string => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-")));
	tempDirs.push(root);
	const home = path.join(root, name);
	fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
	fs.writeFileSync(path.join(home, "layouts", "main.json"), JSON.stringify(mainLayout()));
	return home;
};

/** The state folder of a Herdr home made by `herdrHome`: beside it in its own temp folder, so no two homes share one. */
const stateOf = (home: string): string => path.join(path.dirname(home), "state");

const readLayout = (home: string, name: string): Node => JSON.parse(fs.readFileSync(path.join(home, "layouts", `${name}.json`), "utf8")) as Node;

const answer = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

/** A scripted window: the run it answers with, and every command it was given. */
type Window = { run: Run; calls: { cmd: string[]; env?: Record<string, string> }[] };

/** A scripted Herdr window for `home`: it answers `status`, `layout.switch` and `tab.close`, and `layout.clone` copies main.json as Herdr does. */
const herdrWindow = (home: string, running = true): Window => {
	const calls: Window["calls"] = [];
	const run: Run = async (cmd, options) => {
		calls.push({ cmd, env: options?.env });
		if (cmd[0] !== "herdr-app") throw new Error(`unexpected command: ${cmd.join(" ")}`);
		if (!running) return { code: 1, stdout: "", stderr: `herdr-app: no Herdr window at ${home}/herdr-app.sock: No such file or directory (os error 2)\n` };
		if (cmd[1] === "status") return answer({ layout: "main", space: null, tab: null });
		if (cmd[1] === "do" && cmd[2] === "layout.clone") {
			const target = path.join(home, "layouts", "airport.json");
			if (fs.existsSync(target)) return answer({ error: "cannot clone layout: File exists (os error 17)" });
			fs.writeFileSync(target, JSON.stringify({ ...readLayout(home, "main"), cloned_from: { name: "main", version: "0.1.16" } }));
			return answer({ ok: true });
		}
		if (cmd[1] === "do" && (cmd[2] === "layout.switch" || cmd[2] === "tab.close")) return answer({ ok: true });
		throw new Error(`unexpected command: ${cmd.join(" ")}`);
	};
	return { run, calls };
};

const FOUND: Record<string, string> = { hc: "/opt/h/bin/hc", "herdr-app": "/opt/h/bin/herdr-app", git: "/usr/bin/git", lazygit: "/nix/p/bin/lazygit" };
const BUILD = { version: "0.2.0", commit: "0123456789abcdef" };
const tools = (missing?: string) => ({ bun: process.execPath, which: (name: string): string | null => (name === missing ? null : (FOUND[name] ?? null)), build: BUILD });
const PATH_DIRS = [...new Set([path.dirname(process.execPath), "/opt/h/bin", "/usr/bin", "/nix/p/bin"])].join(":");

/** A copy of the product root: the folder `install` takes its files from. */
const SOURCE = ((): string => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-source-copy-")));
	tempDirs.push(root);
	const copy = path.join(root, "airport");
	fs.cpSync(path.join(SOURCE_DIR, "..", ".."), copy, { recursive: true, filter: file => !["node_modules", ".git", "extras"].includes(path.basename(file)) && !file.endsWith(".test.ts") });
	fs.mkdirSync(path.join(copy, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(copy, "prompts", "templates", "FLIGHT_TEMPLATE.md"), builtTemplates().flight);
	return copy;
})();

describe("the airport layout", () => {
	test("airportLayout adds one keeper block as the last child of work and leaves its input alone", () => {
		const main = mainLayout();
		const layout = airportLayout(main) as Node;
		const [sidebar, work] = mainLayout().children;
		expect(layout).toEqual({ ...mainLayout(), children: [sidebar, { ...work, children: [...work.children, KEEPER] }] });
		expect(main).toEqual(mainLayout());
		expect(airportLayout(layout)).toEqual(layout);
	});

	test("airportLayout finds the work column at any depth", () => {
		const nested = { id: "root", type: "row", children: [{ id: "outer", type: "column", children: [{ id: "work", type: "column", children: [] }] }] };
		expect(airportLayout(nested)).toEqual({ id: "root", type: "row", children: [{ id: "outer", type: "column", children: [{ id: "work", type: "column", children: [KEEPER] }] }] });
	});

	test("airportLayout refuses a layout without a work column", () => {
		const message = 'layouts/main.json has no "work" column: Herdr\'s main layout changed';
		expect(() => airportLayout({ id: "root", type: "row", children: [{ id: "sidebar", type: "column", children: [] }] })).toThrow(message);
		expect(() => airportLayout({ id: "root", type: "row", children: [{ id: "work", type: "block" }] })).toThrow(message);
	});

	test("syncLayout does nothing until the airport layout exists", () => {
		const home = herdrHome();
		expect(syncLayout(home)).toBe(false);
		fs.rmSync(path.join(home, "layouts", "main.json"));
		expect(syncLayout(home)).toBe(false);
		expect(fs.readdirSync(path.join(home, "layouts"))).toEqual([]);
	});

	test("syncLayout rewrites the clone as main plus the keeper, keeps cloned_from, and then finds nothing to do", () => {
		const home = herdrHome();
		const clone = path.join(home, "layouts", "airport.json");
		const clonedFrom = { name: "main", version: "0.1.16" };
		fs.writeFileSync(clone, JSON.stringify({ ...mainLayout(), cloned_from: clonedFrom }));
		expect(syncLayout(home)).toBe(true);
		expect(readLayout(home, "airport")).toEqual({ ...(airportLayout(mainLayout()) as Node), cloned_from: clonedFrom });
		const then = new Date(Date.now() - 60_000);
		fs.utimesSync(clone, then, then);
		const before = fs.statSync(clone).mtimeMs;
		expect(syncLayout(home)).toBe(false);
		expect(fs.statSync(clone).mtimeMs).toBe(before);
	});

	test("syncLayout follows a change in the shipped main layout", () => {
		const home = herdrHome();
		fs.writeFileSync(path.join(home, "layouts", "airport.json"), JSON.stringify(airportLayout(mainLayout())));
		expect(syncLayout(home)).toBe(false);
		const [sidebar, work] = mainLayout().children;
		const changed = { ...mainLayout(), children: [{ ...sidebar, children: [...sidebar.children, { id: "agents", type: "block", content: { mod: "agents" } }] }, work] };
		fs.writeFileSync(path.join(home, "layouts", "main.json"), JSON.stringify(changed));
		expect(syncLayout(home)).toBe(true);
		const synced = readLayout(home, "airport");
		expect(synced).toEqual(airportLayout(changed) as Node);
		expect(keepers(synced)).toBe(1);
		expect(synced.cloned_from).toBeUndefined();
	});
});

describe("install", () => {
	test("install refuses when a needed program is missing, and writes nothing", async () => {
		for (const name of ["hc", "herdr-app", "git"]) {
			const home = herdrHome();
			const { run, calls } = herdrWindow(home);
			await expect(install(home, SOURCE, tools(name), run, {})).rejects.toThrow(`airport install: ${name} is not on PATH`);
			expect(calls).toEqual([]);
			expect(fs.readdirSync(home)).toEqual(["layouts"]);
		}
	});

	test.each([
		{ name: "controller template", missing: ["CONTROLLER_TEMPLATE.md"], named: "CONTROLLER_TEMPLATE.md" },
		{ name: "flight template", missing: ["FLIGHT_TEMPLATE.md"], named: "FLIGHT_TEMPLATE.md" },
		{ name: "controller template and the flight template, the controller's first", missing: ["CONTROLLER_TEMPLATE.md", "FLIGHT_TEMPLATE.md"], named: "CONTROLLER_TEMPLATE.md" },
	])("install refuses a source with no $name, naming the file and how to get it back, before any command and any folder", async ({ missing, named }) => {
		const home = herdrHome();
		const state = stateOf(home);
		const source = path.join(path.dirname(home), "source-airport");
		fs.cpSync(SOURCE, source, { recursive: true });
		for (const file of missing) fs.rmSync(path.join(source, "prompts", "templates", file));
		const { run, calls } = herdrWindow(home);
		const refused = await install(home, source, tools(), run, { AIRPORT_HOME: state }).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(AirportError);
		expect((refused as AirportError).message).toBe(`airport install: ${path.join(source, "prompts", "templates", named)} is missing: restore it from git or run make template to build it (a release carries it)`);
		expect(calls).toEqual([]);
		expect(fs.readdirSync(home)).toEqual(["layouts"]);
		expect(fs.existsSync(state)).toBe(false);
	});

	test("install refuses when Herdr is not running for that home, and writes nothing", async () => {
		const home = herdrHome();
		const { run, calls } = herdrWindow(home, false);
		await expect(install(home, SOURCE, tools(), run, {})).rejects.toThrow(`airport install: Herdr is not running for ${home}: start it and run again`);
		expect(calls).toEqual([{ cmd: ["herdr-app", "status"], env: { HERDR_APP_HOME: home } }]);
		expect(fs.readdirSync(home)).toEqual(["layouts"]);
	});

	test("install refuses a home that does not exist or is a file with the same text, runs no command, and makes no home and no lock", async () => {
		const root = path.dirname(herdrHome());
		const absent = path.join(root, "absent");
		const file = path.join(root, "file");
		fs.writeFileSync(file, "x");
		for (const home of [absent, file]) {
			const { run, calls } = herdrWindow(home);
			await expect(install(home, SOURCE, tools(), run, { AIRPORT_HOME: stateOf(home) })).rejects.toThrow(`airport install: Herdr is not running for ${home}: start it and run again`);
			expect(calls).toEqual([]);
			expect(fs.existsSync(path.join(home, "airport-install.lock"))).toBe(false);
		}
		expect(fs.existsSync(absent)).toBe(false);
		expect(fs.readFileSync(file, "utf8")).toBe("x");
	});

	const listing = (home: string): string[] => fs.readdirSync(home, { recursive: true }).map(String).sort();
	/** The message of the AirportError `install` rejected with. */
	const refusal = async (installing: Promise<unknown>): Promise<string> => {
		const error = await installing.then(out => new Error(`expected a refusal, got: ${JSON.stringify(out)}`), (thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(AirportError);
		return (error as AirportError).message;
	};

	test("install copies the mod and the program, writes the wrapper, and clones and syncs the layout", async () => {
		const home = herdrHome();
		const state = path.join(path.dirname(home), "state");
		const { run, calls } = herdrWindow(home);
		const { written } = await install(home, SOURCE, tools(), run, { AIRPORT_HOME: state, HC_SESSION: "tbx" });

		const installed = [
			"mods/airport/main.js", "mods/airport/mod.json", "mods/airport-tickets/main.js", "mods/airport-tickets/mod.json",
			...["agents.ts", "deliveries.ts", "errors.ts", "events.ts", "http.ts", "index.ts", "message-board.ts", "plans.ts", "schema.d.ts", "scratchpad.ts", "tickets.ts"].map(name => `airport/client/${name}`),
			...["text.ts", "links.ts"].map(name => `airport/core/format/${name}`),
			...["build.ts", "places.ts", "run.ts", "server-env.ts", "templates.ts"].map(name => `airport/core/host/${name}`),
			...["store.ts", "server-map.ts", "sqlite.ts", "scratchpad.ts", "deliveries.ts", "plans.ts", "plan-store.ts"].map(name => `airport/core/store/${name}`),
			...["entries.ts", "grouping.ts", "labels.ts", "lifecycle.ts", "limits.ts", "names.ts", "news.ts", "open.ts", "reading.ts", "schema.ts", "session-rows.ts", "shared.ts", "types.ts"].map(name => `airport/core/store/tickets/${name}`),
			...["scratchpad-show.ts", "controller.yml", "register.ts", "look.ts", "updates.ts", "flight-tool.ts", "flightplan-tool.ts", "scratchpad-tool.ts", "scratchpad-command.ts"].map(name => `airport/omp-session/controller/${name}`),
			...["flight.yml", "index.ts", "util.ts", "plan-view.ts", "plan-view-model.ts", "commits.ts", "kinds.ts", "checker.ts", "tool.ts", "register.ts", "mailbox.ts", "server-mailbox.ts"].map(name => `airport/omp-session/flight/${name}`),
			...["research.yaml", "design.yaml", "spec.yaml", "build.yaml", "spec-build.yaml", "review.yaml"].map(name => `airport/omp-session/flight/kinds/${name}`),
			...["publish.ts", "reporter.ts", "reporter.md", "reporter.yml"].map(name => `airport/omp-session/reporter/${name}`),
			...["extension.ts", "session.ts", "store.ts", "lifecycle.ts", "airport-process.ts", "tool-reply.ts", "turns.ts", "flight-params.ts", "board-tool.ts", "ticket-tool.ts", "ticket-text.ts", "report-tool.ts", "report-filing.ts"].map(name => `airport/omp-session/shared/${name}`),
			...["index.ts", "towers.ts", "plans.ts", "scratchpad.ts", "deliveries.ts", "tickets.ts", "news.ts", "board.ts"].map(name => `airport/omp-session/shared/server/${name}`),
			...["server-store.ts", "store.ts"].map(name => `airport/program/${name}`),
			...["board.ts"].map(name => `airport/program/board/${name}`),
			...["cli.ts"].map(name => `airport/program/cli/${name}`),
			...["close-flight.ts", "copies.ts", "flight-state.ts", "flightplan.ts", "guards.ts", "launch.ts", "messages.ts", "new-flight.ts", "ops.ts", "sessions.ts", "start-flight.ts", "status.ts", "ticket-views.ts"].map(name => `airport/program/flights/${name}`),
			...["extras.ts", "install.ts", "keys.ts", "server-agent.ts", "upgrade.ts"].map(name => `airport/program/install/${name}`),
			...["choosers.ts", "controller-command.ts", "earlier-flights.ts", "give-tower.ts", "old-files.ts", "open.ts", "park.ts", "take-up.ts", "tick-lock.ts", "tick.ts", "tower-tab.ts", "types.ts", "controller.sh"].map(name => `airport/program/tower/${name}`),
			...["devils-advocate.md", "flight-reviewer.md", "flight-validator.md"].map(name => `airport/prompts/agents/${name}`),
			...["plugin.json"].map(name => `airport/prompts/commands/.claude-plugin/${name}`),
			...["away.md", "offline.md", "back.md", "briefing.md", "reset.md"].map(name => `airport/prompts/commands/commands/${name}`),
			...["SKILL.md", "sessions.md"].map(name => `airport/prompts/commands/skills/coordinating-flights/${name}`),
			...["SKILL.md"].map(name => `airport/prompts/commands/skills/thinking-with-the-user/${name}`),
			...["SKILL.md", "dispatch.md"].map(name => `airport/prompts/skills/flight-review/${name}`),
			...["conventions.md", "correctness.md", "data.md", "design.md", "docs.md", "history.md", "integration.md", "objectives.md", "risk.md", "rollout.md", "scope.md", "security.md", "simplicity.md", "tests.md"].map(name => `airport/prompts/skills/flight-review/lenses/${name}`),
			...["SKILL.md"].map(name => `airport/prompts/skills/flightplan/${name}`),
			...["SKILL.md"].map(name => `airport/prompts/skills/piloting/${name}`),
			...["SKILL.md"].map(name => `airport/prompts/skills/planning-flights/${name}`),
			...["SKILL.md"].map(name => `airport/prompts/skills/writing-tests/${name}`),
			...["CONTROLLER_TEMPLATE.md", "FLIGHT_TEMPLATE.md"].map(name => `airport/prompts/templates/${name}`),
		];
		for (const file of installed) {
			const mod = file.startsWith("mods/airport/") ? "herdr-views/keeper" : file.startsWith("mods/airport-tickets/") ? "herdr-views/board" : undefined;
			const from = mod ? path.join(SOURCE, mod, path.basename(file)) : path.join(SOURCE, file.slice("airport/".length));
			expect(fs.readFileSync(path.join(home, file), "utf8")).toBe(fs.readFileSync(from, "utf8"));
		}
		const files = fs.readdirSync(path.join(home, "airport"), { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory());
		expect(files.filter(entry => entry.name.endsWith(".test.ts"))).toEqual([]);
		expect(files.map(entry => path.join(entry.parentPath, entry.name)).sort()).toEqual([...installed.filter(file => file.startsWith("airport/")).map(file => path.join(home, file)), path.join(home, "airport", "airport"), path.join(home, "airport", "version")].sort());
		expect(fs.readFileSync(path.join(home, "airport", "version"), "utf8")).toBe("0.2.0 0123456789abcdef\n");
		// The compiled program's entry and its macros stay out of the installed program.
		for (const file of ["binary.ts", "payload.ts"]) {
			const folder = file === "binary.ts" ? "cli" : "install";
			expect(fs.existsSync(path.join(SOURCE, "program", folder, file))).toBe(true);
			expect(fs.existsSync(path.join(home, "airport", "program", folder, file))).toBe(false);
		}
		expect(fs.existsSync(path.join(home, "airport", "testing"))).toBe(false);

		const wrapper = path.join(home, "airport", "airport");
		expect(fs.readFileSync(wrapper, "utf8")).toBe(
			`#!/bin/sh\nexport HERDR_APP_HOME='${home}' AIRPORT_HOME='${state}' HC_SESSION='tbx'\nPATH='${PATH_DIRS}':"$PATH" exec '${process.execPath}' '${home}/airport/program/cli/cli.ts' "$@"\n`,
		);
		expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
		expect(fs.statSync(path.join(home, "airport", "program", "tower", "controller.sh")).mode & 0o777).toBe(0o755);

		expect(calls.every(call => call.env?.HERDR_APP_HOME === home)).toBe(true);
		expect(calls.map(call => call.cmd.slice(0, 3).join(" "))).toEqual(["herdr-app status", "herdr-app do layout.clone"]);
		expect(JSON.parse(calls[1].cmd[3])).toEqual({ name: "main", as: "airport" });
		expect(calls[1].cmd).toHaveLength(4);
		expect(readLayout(home, "airport")).toEqual({ ...(airportLayout(mainLayout()) as Node), cloned_from: { name: "main", version: "0.1.16" } });

		for (const expected of [wrapper, path.join(home, "mods", "airport", "main.js"), path.join(home, "airport", "program", "cli", "cli.ts"), path.join(home, "airport", "omp-session", "flight", "flight.yml")]) expect(written).toContain(expected);
		for (const file of written) {
			expect(file.startsWith(`${home}/`)).toBe(true);
			expect(fs.existsSync(file)).toBe(true);
		}
		expect(fs.readdirSync(path.dirname(home)).sort()).toEqual(["herdr", "state"]);
	});

	test("a second install shows the existing layout instead of cloning, and leaves one keeper", async () => {
		const home = herdrHome();
		const first = herdrWindow(home);
		await install(home, SOURCE, tools(), first.run, { AIRPORT_HOME: stateOf(home) });
		const wrapper = fs.readFileSync(path.join(home, "airport", "airport"), "utf8");
		const second = herdrWindow(home);
		await install(home, SOURCE, tools(), second.run, { AIRPORT_HOME: stateOf(home) });
		expect(second.calls.map(call => call.cmd.slice(0, 3).join(" "))).toEqual(["herdr-app status", "herdr-app do layout.switch"]);
		expect(JSON.parse(second.calls[1].cmd[3])).toEqual({ name: "airport" });
		expect(keepers(readLayout(home, "airport"))).toBe(1);
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8")).toBe(wrapper);
	});

	test("a first install writes the Herdr home's real path to herdr-home in the state folder, and a second install from the same home passes", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.readFileSync(path.join(state, "herdr-home"), "utf8")).toBe(`${home}\n`);
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.readFileSync(path.join(state, "herdr-home"), "utf8")).toBe(`${home}\n`);
	});

	test("an install through a symbolic link to the home records the real path, and installs through the real path and through the link both pass", async () => {
		const home = herdrHome();
		const link = path.join(path.dirname(home), "link");
		fs.symlinkSync(home, link);
		const state = stateOf(home);
		await install(link, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.readFileSync(path.join(state, "herdr-home"), "utf8")).toBe(`${home}\n`);
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		await install(link, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.readFileSync(path.join(state, "herdr-home"), "utf8")).toBe(`${home}\n`);
	});

	test("the state folder an install makes is private to its user, and so is the herdr-home file in it", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.statSync(state).mode & 0o777).toBe(0o700);
		expect(fs.statSync(path.join(state, "herdr-home")).mode & 0o777).toBe(0o600);
	});

	test("an install from another Herdr home with the same state folder is refused, and writes nothing under either folder", async () => {
		const first = herdrHome();
		const second = herdrHome();
		const state = stateOf(first);
		await install(first, SOURCE, tools(), herdrWindow(first).run, { AIRPORT_HOME: state });
		const before = fs.readdirSync(state, { recursive: true }).sort();
		const { run, calls } = herdrWindow(second);
		await expect(install(second, SOURCE, tools(), run, { AIRPORT_HOME: state })).rejects.toThrow(
			`airport install: the state folder ${state} belongs to the airport of ${first}: give this one its own with AIRPORT_HOME=<folder>, or remove ${path.join(state, "herdr-home")} when that home is gone`,
		);
		expect(fs.readdirSync(second)).toEqual(["layouts"]);
		expect(fs.readdirSync(state, { recursive: true }).sort()).toEqual(before);
		expect(fs.readFileSync(path.join(state, "herdr-home"), "utf8")).toBe(`${first}\n`);
		expect(calls.map(call => call.cmd[1])).toEqual(["status"]);
	});

	test("an install removes the files of an earlier version and keeps the files it just wrote", async () => {
		const home = herdrHome();
		const program = path.join(home, "airport");
		fs.mkdirSync(path.join(program, "old"), { recursive: true });
		const strays = [path.join(program, "cli.ts"), path.join(program, "old", "controller-extension.ts")];
		for (const stray of strays) fs.writeFileSync(stray, "// an earlier version\n");
		fs.mkdirSync(path.join(home, "mods", "other"), { recursive: true });
		fs.writeFileSync(path.join(home, "mods", "other", "main.js"), "// another mod\n");

		const { written } = await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });

		for (const stray of strays) expect(fs.existsSync(stray)).toBe(false);
		expect(fs.statSync(path.join(program, "old")).isDirectory()).toBe(true);
		for (const file of written) expect(fs.existsSync(file)).toBe(true);
		expect(fs.existsSync(path.join(program, "program", "cli", "cli.ts"))).toBe(true);
		expect(fs.existsSync(path.join(home, "mods", "other", "main.js"))).toBe(true);
	});

	test("install refuses when AIRPORT_HOME is inside the installed program, and copies nothing", async () => {
		for (const state of ["airport", path.join("airport", "state"), path.join("airport", "..", "airport", "program")]) {
			const home = herdrHome();
			const { run } = herdrWindow(home);
			await expect(install(home, SOURCE, tools(), run, { AIRPORT_HOME: path.join(home, state) })).rejects.toThrow(`airport install: AIRPORT_HOME is inside ${path.join(home, "airport")}: its files would be deleted`);
			expect(fs.existsSync(path.join(home, "mods"))).toBe(false);
			expect(fs.existsSync(path.join(home, "airport", "version"))).toBe(false);
		}
	});

	test("install refuses when the state folder is inside the folder a link at <herdr home>/airport leads to, or its parent is a link into <herdr home>/airport, and copies nothing", async () => {
		const home = herdrHome();
		const target = path.join(path.dirname(home), "target");
		fs.mkdirSync(target);
		fs.symlinkSync(target, path.join(home, "airport"));
		const { run } = herdrWindow(home);
		await expect(install(home, SOURCE, tools(), run, { AIRPORT_HOME: path.join(target, "state") })).rejects.toThrow(`airport install: AIRPORT_HOME is inside ${path.join(home, "airport")}: its files would be deleted`);
		expect(fs.existsSync(path.join(home, "mods"))).toBe(false);

		const next = herdrHome();
		fs.mkdirSync(path.join(next, "airport"));
		const link = path.join(path.dirname(next), "link");
		fs.symlinkSync(path.join(next, "airport"), link);
		await expect(install(next, SOURCE, tools(), herdrWindow(next).run, { AIRPORT_HOME: path.join(link, "state") })).rejects.toThrow(`airport install: AIRPORT_HOME is inside ${path.join(next, "airport")}: its files would be deleted`);
		expect(fs.existsSync(path.join(next, "mods"))).toBe(false);
	});

	test("a state folder that is a sibling of the program folder with a name that starts like it is accepted and left alone", async () => {
		const home = herdrHome();
		const state = path.join(home, "airport-state");
		fs.mkdirSync(state);
		fs.writeFileSync(path.join(state, "scratchpad.db"), "kept");
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.readFileSync(path.join(state, "scratchpad.db"), "utf8")).toBe("kept");
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8")).toContain(`AIRPORT_HOME='${state}'`);
	});

	test("a non-test script in the program's folders is copied, and its test and a note beside it are not", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-source-")));
		tempDirs.push(root);
		const source = path.join(root, "airport");
		for (const dir of ["herdr-views/keeper", "herdr-views/board", "client", "program/tower", "core/store", "prompts/commands/skills/x", "omp-session/flight/steps", "omp-session/tests/flight", "core/tests/store", "prompts/agents", "prompts/skills/y", "prompts/templates"]) fs.mkdirSync(path.join(source, dir), { recursive: true });
		for (const file of ["herdr-views/keeper/main.js", "herdr-views/keeper/mod.json", "herdr-views/board/main.js", "herdr-views/board/mod.json", "client/index.ts", "program/tower/controller.sh", "prompts/templates/CONTROLLER_TEMPLATE.md", "prompts/templates/FLIGHT_TEMPLATE.md", "prompts/commands/skills/x/SKILL.md", "omp-session/flight/index.ts", "omp-session/tests/flight/index.test.ts", "omp-session/flight/steps/build.yaml", "prompts/agents/a.md", "prompts/skills/y/SKILL.md", "core/store/tool.ts", "core/tests/store/tool.test.ts", "core/store/notes.md"]) fs.writeFileSync(path.join(source, file), `// ${file}\n`);

		const home = herdrHome();
		const { written } = await install(home, source, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });

		expect(fs.readFileSync(path.join(home, "airport", "core", "store", "tool.ts"), "utf8")).toBe("// core/store/tool.ts\n");
		expect(written).toContain(path.join(home, "airport", "core", "store", "tool.ts"));
		expect(fs.readdirSync(path.join(home, "airport")).sort()).toEqual(["airport", "client", "core", "omp-session", "program", "prompts", "version"]);
		// The engine's files and the skills folder's go with it, the engine's tests do not.
		for (const file of ["omp-session/flight/index.ts", "omp-session/flight/steps/build.yaml", "prompts/skills/y/SKILL.md"]) expect(fs.existsSync(path.join(home, "airport", file))).toBe(true);
		expect(fs.existsSync(path.join(home, "airport", "omp-session", "tests", "flight", "index.test.ts"))).toBe(false);
	});

	test("the overlay each flight's omp reads keeps omp from making a worktree of its own, has omp report its program status to herdr-core, and runs every subagent in the flight's own process, where the plan's verdict slot is", () => {
		expect(Bun.YAML.parse(fs.readFileSync(path.join(SOURCE, "omp-session", "flight", "flight.yml"), "utf8"))).toEqual({ worktree: { onStart: "off" }, terminal: { programStatus: true }, task: { workerThreads: 0 } });
		// The pinned omp knows the setting by that name: a release that renamed it would leave the overlay with no effect.
		const known = Bun.spawnSync(["omp", "config", "get", "task.workerThreads"]);
		expect(known.stdout.toString() + known.stderr.toString()).not.toContain("Unknown setting");
	});

	test("the wrapper names only the variables the installer had, and quotes a home that needs it", async () => {
		const home = herdrHome("her dr's");
		const { run } = herdrWindow(home);
		const state = stateOf(home);
		await install(home, SOURCE, tools(), run, { AIRPORT_HOME: state, HC_SESSION: "", HC_SOCKET: "/s/core.sock" });
		const quoted = home.replace("'", "'\\''");
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n")).toEqual([
			"#!/bin/sh",
			`export HERDR_APP_HOME='${quoted}' AIRPORT_HOME='${state}' HC_SOCKET='/s/core.sock'`,
			`PATH='${PATH_DIRS}':"$PATH" exec '${process.execPath}' '${quoted}/airport/program/cli/cli.ts' "$@"`,
			"",
		]);
	});

	test("a relative AIRPORT_HOME is written to the wrapper as the absolute folder the guard checked", async () => {
		const home = herdrHome();
		const relative = path.relative(process.cwd(), stateOf(home));
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: relative });
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8")).toContain(`AIRPORT_HOME='${stateOf(home)}'`);
	});

	test("the installed wrapper runs the installed program", async () => {
		const home = herdrHome("her dr's");
		const { run } = herdrWindow(home);
		await install(home, SOURCE, tools(), run, { AIRPORT_HOME: path.join(path.dirname(home), "state") });
		const proc = Bun.spawnSync([path.join(home, "airport", "airport"), "nope"]);
		expect(proc.exitCode).toBe(1);
		expect(proc.stderr.toString()).toContain("tick");
		expect(proc.stderr.toString()).toContain("install");
	});

	test("given the compiled program, install puts a copy at bin/airport, the wrapper runs it, and a source install afterwards removes it", async () => {
		const home = herdrHome("her dr's");
		const compiled = path.join(path.dirname(home), "downloaded");
		fs.writeFileSync(compiled, '#!/bin/sh\necho "compiled $*"\n', { mode: 0o755 });
		const binary = path.join(home, "airport", "bin", "airport");
		for (const from of [compiled, binary]) {
			const { written } = await install(home, SOURCE, { binary: from, which: tools().which, build: BUILD }, herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });
			expect(written).toContain(binary);
			expect(fs.readFileSync(binary, "utf8")).toBe(fs.readFileSync(compiled, "utf8"));
			expect(fs.statSync(binary).mode & 0o777).toBe(0o755);
		}
		const quoted = home.replace("'", "'\\''");
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n")[2]).toBe(`PATH='/opt/h/bin:/usr/bin:/nix/p/bin':"$PATH" exec '${quoted}/airport/bin/airport' "$@"`);
		expect(Bun.spawnSync([path.join(home, "airport", "airport"), "tick", "--boot"]).stdout.toString()).toBe("compiled tick --boot\n");
		expect(fs.readdirSync(path.join(home, "airport", "bin"))).toEqual(["airport"]);

		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });
		expect(fs.existsSync(binary)).toBe(false);
	});

	test("the version file holds the build install was given, never AIRPORT_VERSION, and is the last file install writes", async () => {
		const home = herdrHome();
		const { written } = await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home), AIRPORT_VERSION: "9.9.9", AIRPORT_COMMIT: "ffffffff" });
		const version = path.join(home, "airport", "version");
		expect(fs.readFileSync(version, "utf8")).toBe("0.2.0 0123456789abcdef\n");
		expect(written.at(-1)).toBe(version);
		expect(readBuild(path.join(home, "airport"))).toEqual(BUILD);
	});

	const failing = (window: Window): Run => async (cmd, options) => (cmd[2] === "layout.clone" || cmd[2] === "layout.switch" ? answer({ error: "no such layout" }) : window.run(cmd, options));

	test("an install that stops at the layout leaves no version file, even where an earlier install left one, and does not touch keys.json", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		const program = path.join(home, "airport");
		const keysFile = path.join(home, "keys.json");
		fs.writeFileSync(keysFile, `${JSON.stringify({ global: { "cmd-n": "space.new" }, terminal: { "cmd-f": "terminal.search" } }, null, 2)}\n`);
		const stock = fs.readFileSync(keysFile);
		await expect(install(home, SOURCE, tools(), failing(herdrWindow(home)), { AIRPORT_HOME: state })).rejects.toThrow("layout.clone failed: no such layout");
		expect(fs.existsSync(path.join(program, "airport"))).toBe(true);
		expect(fs.existsSync(path.join(program, "version"))).toBe(false);
		// The keys are set up after the layout, so a stop at the layout leaves keys.json as it was.
		expect(fs.readFileSync(keysFile).equals(stock)).toBe(true);

		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.existsSync(path.join(program, "version"))).toBe(true);
		await expect(install(home, SOURCE, tools(), failing(herdrWindow(home)), { AIRPORT_HOME: state })).rejects.toThrow("layout.switch failed: no such layout");
		expect(fs.existsSync(path.join(program, "version"))).toBe(false);
	});

	test("an install that stops after it began to copy files leaves no version file, even where an earlier install left one", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		const program = path.join(home, "airport");
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		expect(fs.existsSync(path.join(program, "version"))).toBe(true);
		const missing = { binary: path.join(path.dirname(home), "missing"), which: tools().which, build: BUILD };
		await expect(install(home, SOURCE, missing, herdrWindow(home).run, { AIRPORT_HOME: state })).rejects.toThrow("ENOENT");
		expect(fs.existsSync(path.join(program, "program", "cli", "cli.ts"))).toBe(true);
		expect(fs.existsSync(path.join(program, "version"))).toBe(false);
	});

	const wrapperOf = (home: string): string => path.join(home, "airport", "airport");
	/** An install into `home` that links the wrapper from `bin` (the extras' notes are another test file's); `env` adds to the environment and holds a PATH that lists `bin` unless it says otherwise. Answers the notes. */
	const linking = async (home: string, bin: string, env: NodeJS.ProcessEnv = { PATH: `/usr/bin:${bin}` }): Promise<string[]> =>
		(await install(home, SOURCE, { ...tools(), bin }, herdrWindow(home).run, { AIRPORT_HOME: stateOf(home), ...env })).notes.filter(note => !note.startsWith("extras:"));

	test("with no bin folder, install makes no link and has no link notes", async () => {
		const home = herdrHome();
		const { notes } = await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home), PATH: "/usr/bin" });
		expect(notes.filter(note => !note.startsWith("extras:"))).toEqual([]);
		expect(fs.readdirSync(path.dirname(home)).sort()).toEqual(["herdr", "state"]);
	});

	test("a bin folder with no airport in it gets a link to the wrapper, and a missing bin folder is made", async () => {
		const home = herdrHome();
		const bin = path.join(path.dirname(home), "a", "b", "bin");
		const link = path.join(bin, "airport");
		expect(await linking(home, bin)).toEqual([`Linked ${link} to ${wrapperOf(home)}.`]);
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(fs.readlinkSync(link)).toBe(wrapperOf(home));
		expect(fs.readFileSync(link, "utf8")).toBe(fs.readFileSync(wrapperOf(home), "utf8"));
	});

	test("a link that already leads to the wrapper is left as it is and gets no note", async () => {
		const home = herdrHome();
		const bin = path.join(path.dirname(home), "bin");
		await linking(home, bin);
		expect(await linking(home, bin)).toEqual([]);
		expect(fs.readlinkSync(path.join(bin, "airport"))).toBe(wrapperOf(home));
	});

	test("another link in the bin folder, to a file or to nothing, is left as it is, with a note naming where it points", async () => {
		const home = herdrHome();
		const bin = path.join(path.dirname(home), "bin");
		const link = path.join(bin, "airport");
		const other = path.join(path.dirname(home), "other-airport");
		fs.mkdirSync(bin);
		fs.writeFileSync(other, "#!/bin/sh\n");
		for (const target of [other, "/somewhere/else", "/opt/other/bin/airport"]) {
			fs.rmSync(link, { force: true });
			fs.symlinkSync(target, link);
			expect(await linking(home, bin)).toEqual([`${link} is a link to ${target}: left as it is; this airport runs as ${wrapperOf(home)}`]);
			expect(fs.readlinkSync(link)).toBe(target);
		}
	});

	test("a plain file named airport in the bin folder is left as it is, with a note", async () => {
		const home = herdrHome();
		const bin = path.join(path.dirname(home), "bin");
		const link = path.join(bin, "airport");
		fs.mkdirSync(bin);
		fs.writeFileSync(link, "mine\n");
		expect(await linking(home, bin)).toEqual([`${link} is not a link: left as it is; this airport runs as ${wrapperOf(home)}`]);
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(false);
		expect(fs.readFileSync(link, "utf8")).toBe("mine\n");
	});

	test("a bin folder the link cannot be made in gives a note and does not stop the install", async () => {
		const home = herdrHome();
		const bin = path.join(path.dirname(home), "bin");
		fs.writeFileSync(bin, "not a folder\n");
		const notes = await linking(home, bin);
		expect(notes).toHaveLength(1);
		expect(notes[0].startsWith(`could not link ${path.join(bin, "airport")}: `)).toBe(true);
		expect(notes[0].endsWith(`; this airport runs as ${wrapperOf(home)}`)).toBe(true);
		expect(readBuild(path.join(home, "airport"))).toEqual(BUILD);
	});

	test("a bin folder that is not one of PATH's entries gets a note, and entries are compared as resolved paths", async () => {
		const cases: [(bin: string) => NodeJS.ProcessEnv, boolean][] = [
			[() => ({}), false],
			[() => ({ PATH: "" }), false],
			[() => ({ PATH: "/usr/bin:/opt/other" }), false],
			[bin => ({ PATH: `${bin}x:/usr/bin` }), false],
			[bin => ({ PATH: `/usr/bin:${bin}` }), true],
			[bin => ({ PATH: `${bin}:/usr/bin` }), true],
			[bin => ({ PATH: `/usr/bin:${bin}/` }), true],
			[bin => ({ PATH: `/usr/bin:${bin}/../bin` }), true],
		];
		for (const [pathOf, listed] of cases) {
			const home = herdrHome();
			const bin = path.join(path.dirname(home), "bin");
			const notes = await linking(home, bin, pathOf(bin));
			expect(notes.includes(`${bin} is not on PATH: add it to your shell's PATH, or run ${wrapperOf(home)}`)).toBe(!listed);
			expect(notes.filter(note => note.includes("is not on PATH"))).toHaveLength(listed ? 0 : 1);
			expect(fs.readlinkSync(path.join(bin, "airport"))).toBe(wrapperOf(home));
		}
	});

	test("an install that finds the lock held refuses, runs no command and writes nothing, and leaves the lock", async () => {
		const home = herdrHome();
		const lock = path.join(home, "airport-install.lock");
		fs.mkdirSync(lock);
		const state = stateOf(home);
		const before = listing(home);
		const { run, calls } = herdrWindow(home);
		expect(await refusal(install(home, SOURCE, tools(), run, { AIRPORT_HOME: state }))).toBe(
			`airport install: another install is running for ${home} (${lock}): run it again when that one ends, or remove ${lock} if none is running`,
		);
		expect(calls).toEqual([]);
		expect(listing(home)).toEqual(before);
		expect(fs.existsSync(lock)).toBe(true);
		expect(fs.existsSync(state)).toBe(false);
	});

	test("an install takes over a lock 11 minutes old and refuses one 5 minutes old", async () => {
		for (const [minutes, taken] of [[11, true], [5, false]] as const) {
			const home = herdrHome();
			const lock = path.join(home, "airport-install.lock");
			fs.mkdirSync(lock);
			const then = new Date(Date.now() - minutes * 60_000);
			fs.utimesSync(lock, then, then);
			const installing = install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });
			if (taken) await installing;
			else
				expect(await refusal(installing)).toBe(
					`airport install: another install is running for ${home} (${lock}): run it again when that one ends, or remove ${lock} if none is running`,
				);
			expect(fs.existsSync(lock)).toBe(!taken);
		}
	});

	test("an install frees the lock when it ends, whether it installed or refused", async () => {
		const home = herdrHome();
		const lock = path.join(home, "airport-install.lock");
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) });
		expect(fs.existsSync(lock)).toBe(false);
		await refusal(install(home, SOURCE, tools(), herdrWindow(home, false).run, { AIRPORT_HOME: stateOf(home) }));
		expect(fs.existsSync(lock)).toBe(false);
		await refusal(install(home, SOURCE, tools("git"), herdrWindow(home).run, { AIRPORT_HOME: stateOf(home) }));
		expect(fs.existsSync(lock)).toBe(false);
	});
});

describe("the airport's keys", () => {
	const STOCK_KEYS = { global: { "cmd-n": "space.new", "cmd-t": "tab.new" }, terminal: { "cmd-f": "terminal.search" } };
	const AIRPORT_SECTION = { "cmd-shift-n": "airport.yazi", "cmd-alt-n": "airport.lazygit", "cmd-shift-t": "airport.tickets" };

	test("an install sets up the keys in the Herdr home's keys.json and resolves with its line, and a second install resolves with none", async () => {
		const home = herdrHome();
		const file = path.join(home, "keys.json");
		fs.writeFileSync(file, `${JSON.stringify(STOCK_KEYS, null, 2)}\n`);
		const env = { AIRPORT_HOME: stateOf(home) };

		const first = await install(home, SOURCE, tools(), herdrWindow(home).run, env);

		expect(first.keys).toEqual([`Bound in ${file} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-shift-t airport.tickets`]);
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ...STOCK_KEYS, "layout:airport": AIRPORT_SECTION });

		const bytes = fs.readFileSync(file, "utf8");
		const second = await install(home, SOURCE, tools(), herdrWindow(home).run, env);

		expect(second.keys).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe(bytes);
	});
});

describe("the version file", () => {
	const folderWith = (text?: string): string => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-version-")));
		tempDirs.push(dir);
		if (text !== undefined) fs.writeFileSync(path.join(dir, "version"), text);
		return dir;
	};

	test("readBuild reads a version and a commit, gives a file of one word the commit unknown, and answers undefined for no file or an empty one", () => {
		expect(readBuild(folderWith("0.2.0 0123456789abcdef\n"))).toEqual({ version: "0.2.0", commit: "0123456789abcdef" });
		expect(readBuild(folderWith("0.2.0  0123456789abcdef"))).toEqual({ version: "0.2.0", commit: "0123456789abcdef" });
		expect(readBuild(folderWith("dev\n"))).toEqual({ version: "dev", commit: "unknown" });
		expect(readBuild(folderWith())).toBeUndefined();
		expect(readBuild(folderWith(""))).toBeUndefined();
	});

	test("buildText gives the version and the commit's first seven characters, and says so when there is no version file", () => {
		expect(buildText({ version: "0.2.0", commit: "0123456789abcdef" })).toBe("0.2.0 (0123456)");
		expect(buildText({ version: "dev", commit: "unknown" })).toBe("dev (unknown)");
		expect(buildText(undefined)).toBe("none (no version file)");
	});
});

describe("server mode install", () => {
	const fakeServer = (dir: string, body = "#!/bin/sh\necho server\n"): string => {
		const file = path.join(dir, "airport-server");
		fs.writeFileSync(file, body, { mode: 0o644 });
		return file;
	};

	test("install with server lays bin/airport-server with mode 0755, keeps it through the sweep, and exports AIRPORT_SERVER_URL_FILE without AIRPORT_SERVER_HOME for the default home", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		const userHome = path.join(path.dirname(home), "user");
		fs.mkdirSync(userHome, { recursive: true });
		const srcServer = fakeServer(path.dirname(home));
		const defaultSrvHome = path.join(userHome, ".local", "state", "airport-server");
		const result = await install(home, SOURCE, { ...tools(), server: srcServer }, herdrWindow(home).run, { AIRPORT_HOME: state, HOME: userHome });
		const laid = path.join(home, "airport", "bin", "airport-server");
		expect(result.serverHome).toBe(defaultSrvHome);
		expect(result.written).toContain(laid);
		expect(fs.readFileSync(laid, "utf8")).toBe(fs.readFileSync(srcServer, "utf8"));
		expect(fs.statSync(laid).mode & 0o777).toBe(0o755);
		expect(fs.readdirSync(path.join(home, "airport", "bin"))).toEqual(["airport-server"]);
		const wrapper = fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n");
		expect(wrapper[1]).toBe(`export HERDR_APP_HOME='${home}' AIRPORT_HOME='${state}' AIRPORT_SERVER_URL_FILE='${path.join(defaultSrvHome, "server.url")}'`);
	});

	test("install with server and a non-default server home (explicit relative or XDG_STATE_HOME) exports both AIRPORT_SERVER_URL_FILE and resolved AIRPORT_SERVER_HOME", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		const userHome = path.join(path.dirname(home), "user");
		const customSrvHome = path.join(path.dirname(home), "srv-home");
		const xdgState = path.join(path.dirname(home), "xdg");
		fs.mkdirSync(userHome, { recursive: true });
		const srcServer = fakeServer(path.dirname(home));

		const relative = path.relative(process.cwd(), customSrvHome);
		await install(home, SOURCE, { ...tools(), server: srcServer }, herdrWindow(home).run, { AIRPORT_HOME: state, HOME: userHome, AIRPORT_SERVER_HOME: relative });
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n")[1]).toBe(
			`export HERDR_APP_HOME='${home}' AIRPORT_HOME='${state}' AIRPORT_SERVER_URL_FILE='${path.join(customSrvHome, "server.url")}' AIRPORT_SERVER_HOME='${customSrvHome}'`,
		);

		await install(home, SOURCE, { ...tools(), server: srcServer }, herdrWindow(home).run, { AIRPORT_HOME: state, HOME: userHome, XDG_STATE_HOME: xdgState });
		const xdgSrvHome = path.join(xdgState, "airport-server");
		expect(fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n")[1]).toBe(
			`export HERDR_APP_HOME='${home}' AIRPORT_HOME='${state}' AIRPORT_SERVER_URL_FILE='${path.join(xdgSrvHome, "server.url")}' AIRPORT_SERVER_HOME='${xdgSrvHome}'`,
		);
	});

	test("install without server removes a previously laid bin/airport-server, drops server vars from the wrapper, and leaves the older state folder untouched", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		const userHome = path.join(path.dirname(home), "user");
		const customSrvHome = path.join(path.dirname(home), "srv-home");
		fs.mkdirSync(state, { recursive: true });
		fs.mkdirSync(userHome, { recursive: true });
		const legacyDb = path.join(state, "airport.db");
		fs.writeFileSync(legacyDb, "legacy-data");
		const srcServer = fakeServer(path.dirname(home));

		await install(home, SOURCE, { ...tools(), server: srcServer }, herdrWindow(home).run, { AIRPORT_HOME: state, HOME: userHome, AIRPORT_SERVER_HOME: customSrvHome });
		const laid = path.join(home, "airport", "bin", "airport-server");
		expect(fs.existsSync(laid)).toBe(true);
		expect(fs.readFileSync(legacyDb, "utf8")).toBe("legacy-data");

		const back = await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state, HOME: userHome, AIRPORT_SERVER_HOME: customSrvHome });
		expect(back.serverHome).toBeUndefined();
		expect(fs.existsSync(laid)).toBe(false);
		const wrapper = fs.readFileSync(path.join(home, "airport", "airport"), "utf8").split("\n");
		expect(wrapper[1]).toBe(`export HERDR_APP_HOME='${home}' AIRPORT_HOME='${state}'`);
		expect(fs.readFileSync(legacyDb, "utf8")).toBe("legacy-data");
	});

	test("install with a missing server binary or AIRPORT_SERVER_HOME inside the program folder (including via symlink to a non-existent folder) refuses before removing version", async () => {
		const home = herdrHome();
		const state = stateOf(home);
		await install(home, SOURCE, tools(), herdrWindow(home).run, { AIRPORT_HOME: state });
		const versionFile = path.join(home, "airport", "version");
		expect(fs.existsSync(versionFile)).toBe(true);

		const missing = path.join(path.dirname(home), "no-such-server");
		await expect(install(home, SOURCE, { ...tools(), server: missing }, herdrWindow(home).run, { AIRPORT_HOME: state })).rejects.toThrow(`airport install: server binary not found: ${missing}`);
		expect(fs.existsSync(versionFile)).toBe(true);

		const srcServer = fakeServer(path.dirname(home));
		const link = path.join(path.dirname(home), "link-into-program");
		fs.symlinkSync(path.join(home, "airport"), link);
		for (const inside of [path.join(home, "airport", "srv"), path.join(link, "nonexistent", "srv")]) {
			await expect(install(home, SOURCE, { ...tools(), server: srcServer }, herdrWindow(home).run, { AIRPORT_HOME: state, AIRPORT_SERVER_HOME: inside })).rejects.toThrow(
				`airport install: AIRPORT_SERVER_HOME is inside ${path.join(home, "airport")}: its files would be deleted`,
			);
			expect(fs.existsSync(versionFile)).toBe(true);
		}
	});
});
