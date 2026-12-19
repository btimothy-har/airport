import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentFolder, layExtras } from "./extras.ts";
import { setUpKeys } from "./keys.ts";
import type { Build } from "../../core/host/build.ts";
import { type Run, appJson, real } from "../../core/host/run.ts";
import { defaultServerHome, SERVER_HOME_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, serverHome } from "../../core/host/server-env.ts";
import { agentPlistPath } from "./server-agent.ts";
import { CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE } from "../../core/host/templates.ts";
import { AirportError, airportHome, tryLock } from "../../core/store/store.ts";

interface LayoutNode { id?: unknown; content?: { mod?: unknown }; children?: LayoutNode[] }

const KEEPER = { id: "airport-keeper", type: "block", size: { px: 1 }, content: { mod: "airport" } };

function findColumn(node: LayoutNode, id: string): LayoutNode | undefined {
	if (node.id === id && Array.isArray(node.children)) return node;
	for (const child of node.children ?? []) {
		const found = findColumn(child, id);
		if (found) return found;
	}
	return undefined;
}

/** Herdr's main layout plus a one-pixel block that runs the keeper mod, as the last child of the `work` column. */
export function airportLayout(main: unknown): Record<string, unknown> {
	const layout = structuredClone(main) as LayoutNode;
	const work = findColumn(layout, "work");
	if (!work?.children) throw new AirportError(`layouts/main.json has no "work" column: Herdr's main layout changed`);
	if (!work.children.some(child => child.id === KEEPER.id)) work.children.push(structuredClone(KEEPER));
	return layout as Record<string, unknown>;
}

/** Brings `layouts/airport.json` back in line with `layouts/main.json`, once Herdr has made it; true when it wrote. */
export function syncLayout(herdrHome: string): boolean {
	const layouts = path.join(herdrHome, "layouts");
	const target = path.join(layouts, "airport.json");
	if (!fs.existsSync(target)) return false;
	const current = JSON.parse(fs.readFileSync(target, "utf8")) as { cloned_from?: unknown };
	const main = JSON.parse(fs.readFileSync(path.join(layouts, "main.json"), "utf8"));
	const wanted = { ...airportLayout(main), ...(current.cloned_from === undefined ? {} : { cloned_from: current.cloned_from }) };
	if (isDeepStrictEqual(current, wanted)) return false;
	fs.writeFileSync(target, `${JSON.stringify(wanted, null, 2)}\n`);
	return true;
}

/** Single-quotes `value` for a POSIX shell. */
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

// Longer than an install takes; a lock a killed install left is taken over after it.
const INSTALL_LOCK_STALE_MS = 10 * 60_000;

type InstallTools = ({ bun: string } | { binary: string }) & { which: (name: string) => string | null; build: Build; bin?: string; server?: string; local?: boolean; userHome?: string };

export interface InstallResult {
	written: string[];
	notes: string[];
	keys: string[];
	mode: "server" | "local";
	previousMode?: "server" | "local";
	serverUrlFile?: string;
	previousServerUrlFile?: string;
	keptServer: boolean;
	replacedServer: boolean;
	stateFolder: string;
	previousStateFolder?: string;
	stateFolderChanged: boolean;
}

function readWrapperVar(text: string, name: string): string | undefined {
	const match = text.match(new RegExp(`${name}='((?:[^']|'\\\\'')*)'`));
	return match ? match[1].replaceAll("'\\''", "'") : undefined;
}

function readWrapper(wrapperPath: string): (({ mode: "server"; urlFile: string } | { mode: "local" }) & { stateFolder?: string }) | undefined {
	if (!fs.existsSync(wrapperPath)) return undefined;
	const text = fs.readFileSync(wrapperPath, "utf8");
	const urlFile = readWrapperVar(text, SERVER_URL_FILE_ENV);
	const stateFolder = readWrapperVar(text, "AIRPORT_HOME");
	return urlFile ? { mode: "server", urlFile, stateFolder } : { mode: "local", stateFolder };
}

/** True when `candidate` resolves inside (or equal to) `parentReal`, following symlinks on the nearest existing ancestor. */
function isInside(parentReal: string, candidate: string): boolean {
	const resolved = path.resolve(candidate);
	const tail: string[] = [];
	let cur = resolved;
	while (!fs.existsSync(cur)) {
		tail.unshift(path.basename(cur));
		cur = path.dirname(cur);
	}
	const real = path.join(fs.realpathSync(cur), ...tail);
	const rel = path.relative(parentReal, real);
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Installs the mod, the program (the Herdr side, the omp side and the product root's own scripts) and a layout that runs the mod into `herdrHome`,
 * and returns the files it copied and the wrapper it wrote, notes on the link in `tools.bin`, and what it did about the airport's keys (`setUpKeys`). `source` is the product root: a folder laid out like the repository's root.
 * The wrapper runs `cli.ts` with `tools.bun`, or, given `tools.binary` (the compiled program), a copy of it at `<herdrHome>/airport/bin/airport`.
 * First it refuses, before any file change, a source with no controller template or no built flight template (`CONTROLLER_TEMPLATE`, `FLIGHT_TEMPLATE`), which it always copies to `<herdrHome>/airport/prompts/templates/`.
 * Under the lock it refuses a state folder whose `<state>/herdr-home` names another Herdr home, and records the Herdr home in `<state>/herdr-home`.
 * It removes every other file under `<herdrHome>/airport`, so neither the state folder nor `AIRPORT_SERVER_HOME` may be there.
 * Given `tools.server`, it stages and renames a copy at `<herdrHome>/airport/bin/airport-server` and exports `AIRPORT_SERVER_URL_FILE` (and `AIRPORT_SERVER_HOME` when not the default) in the wrapper; given `tools.local`, it refuses while the login agent's plist exists and otherwise removes `bin/airport-server` and unsets server variables; with neither, it keeps the mode recorded in the earlier wrapper (keeping `bin/airport-server` when in server mode; a first install is local).
 * Just before `version` it lays the extras into omp's agent folder (`agentFolder(env)`: `PI_CODING_AGENT_DIR`, else `<HOME>/.omp/agent`) with `layExtras`, and ends `notes` with its notes.
 * It records `tools.build` in `<herdrHome>/airport/version`, the last file it writes; it removes the earlier one before it copies the first file.
 * Given `tools.bin`, it links `<bin>/airport` to the wrapper when nothing is there, else notes what is there; it also notes a link it could not make and a `bin` that is not on PATH.
 * Herdr must be running for that home: it makes the layout file. The keys the install adds go into the home's `keys.json` after the mods and the layout are in place: a key bound before its mod ran does nothing until the file is saved again.
 * One install runs at a time per Herdr home: another refuses while `<herdrHome>/airport-install.lock` is held.
 */
export async function install(herdrHome: string, source: string, tools: InstallTools, run: Run, env: NodeJS.ProcessEnv): Promise<InstallResult> {
	// A running Herdr made its home, a folder, which the lock folder needs.
	if (!fs.statSync(herdrHome, { throwIfNoEntry: false })?.isDirectory()) throw new AirportError(`airport install: Herdr is not running for ${herdrHome}: start it and run again`);
	// Before a file changes: a controller and a flight start from these files (the controller's is tracked, the flight's is built by `make template`).
	const missing = [CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE].find(template => !fs.existsSync(path.join(source, template)));
	if (missing) throw new AirportError(`airport install: ${path.join(source, missing)} is missing: restore it from git or run make template to build it (a release carries it)`);
	const state = path.resolve(airportHome(env));
	// Beside `<herdrHome>/airport`, never in it: the install sweeps that folder.
	const lock = path.join(herdrHome, "airport-install.lock");
	const release = tryLock(lock, INSTALL_LOCK_STALE_MS);
	if (!release) throw new AirportError(`airport install: another install is running for ${herdrHome} (${lock}): run it again when that one ends, or remove ${lock} if none is running`);
	try {
		return await laydown(herdrHome, source, tools, run, env, state);
	} finally {
		release();
	}
}

async function laydown(herdrHome: string, source: string, tools: InstallTools, run: Run, env: NodeJS.ProcessEnv, state: string): Promise<InstallResult> {
	for (const name of ["hc", "herdr-app", "git"]) {
		if (!tools.which(name)) throw new AirportError(`airport install: ${name} is not on PATH`);
	}
	const app: Run = cmd => run(cmd, { env: { HERDR_APP_HOME: herdrHome } });
	try {
		await appJson(app, ["status"]);
	} catch (error) {
		if (!(error instanceof AirportError)) throw error;
		throw new AirportError(`airport install: Herdr is not running for ${herdrHome}: start it and run again`);
	}

	// `status` puts back a claimed ticket whose holder's terminal its own herdr-core does not list, so two Herdr homes on one ticket file would release each other's live sessions.
	const realHerdrHome = fs.realpathSync(herdrHome);
	const marker = path.join(state, "herdr-home");
	if (fs.existsSync(marker)) {
		const other = fs.readFileSync(marker, "utf8").trim();
		if (other !== realHerdrHome) throw new AirportError(`airport install: the state folder ${state} belongs to the airport of ${other}: give this one its own with AIRPORT_HOME=<folder>, or remove ${marker} when that home is gone`);
	}

	const program = path.join(herdrHome, "airport");
	// Made first so that real paths can be compared: a link at `<herdr home>/airport` must not hide a state folder that is inside the folder it leads to.
	fs.mkdirSync(program, { recursive: true });
	fs.mkdirSync(state, { recursive: true, mode: 0o700 });
	const realProgram = fs.realpathSync(program);
	if (isInside(realProgram, state)) {
		throw new AirportError(`airport install: AIRPORT_HOME is inside ${program}: its files would be deleted`);
	}
	if (tools.server !== undefined && tools.local) {
		throw new AirportError("airport install: cannot take both --server and --local");
	}
	const wrapper = path.join(program, "airport");
	const serverBinary = path.join(program, "bin", "airport-server");
	const serverVersion = path.join(program, "server-version");
	const previous = readWrapper(wrapper);
	let resolvedServerHome: string | undefined;
	let keptServer = false;
	let replacedServer = false;
	if (tools.server !== undefined) {
		if (!fs.statSync(tools.server, { throwIfNoEntry: false })?.isFile()) {
			throw new AirportError(`airport install: server binary not found: ${tools.server}`);
		}
		resolvedServerHome = path.resolve(serverHome(env));
		if (isInside(realProgram, resolvedServerHome)) {
			throw new AirportError(`airport install: ${SERVER_HOME_ENV} is inside ${program}: its files would be deleted`);
		}
		replacedServer = fs.existsSync(serverBinary);
	} else if (tools.local) {
		const plistPath = agentPlistPath(env, tools.userHome ?? env.HOME ?? os.homedir());
		if (fs.existsSync(plistPath)) {
			throw new AirportError("airport install: the server login agent is still installed: run `airport server-agent off` first");
		}
	} else if (previous?.mode === "server") {
		resolvedServerHome = path.dirname(previous.urlFile);
		keptServer = true;
	}
	fs.writeFileSync(marker, `${realHerdrHome}\n`, { mode: 0o600 });

	// Gone before the first file changes: a stop from here on leaves no version, never the earlier one beside the new files.
	fs.rmSync(path.join(program, "version"), { force: true });
	const written: string[] = [];
	const copy = (from: string, toDir: string): void => {
		fs.mkdirSync(toDir, { recursive: true });
		const to = path.join(toDir, path.basename(from));
		fs.copyFileSync(from, to);
		written.push(to);
	};
	const isProgram = (file: string): boolean => file.endsWith(".ts");
	for (const file of ["main.js", "mod.json"]) copy(path.join(source, "herdr-views", "keeper", file), path.join(herdrHome, "mods", "airport"));
	for (const file of ["main.js", "mod.json"]) copy(path.join(source, "herdr-views", "board", file), path.join(herdrHome, "mods", "airport-tickets"));
	// The compiled program's entry and its macros are the program itself, not files it runs.
	// Every file of a folder, at the same path under the program, but those in its `tests` folder; `wanted` picks among them by path from `source`.
	const copyTree = (folder: string, wanted: (file: string) => boolean): void => {
		const root = path.join(source, folder);
		for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
			const file = path.join(folder, path.relative(root, path.join(entry.parentPath, entry.name)));
			const parts = file.split(path.sep);
			if (entry.isFile() && !parts.includes("tests") && !parts.includes("node_modules") && wanted(file)) copy(path.join(source, file), path.join(program, path.dirname(file)));
		}
	};
	// The program: its `.ts` files (the compiled program's entry and its macros are the program itself, not files it runs) and the controller's start script. The omp side, the flight plan engine with its kinds too, which a flight loads with `--extension`.
	for (const folder of ["client", "core", "program"]) copyTree(folder, file => file !== path.join("program", "cli", "binary.ts") && file !== path.join("program", "install", "payload.ts") && (isProgram(path.basename(file)) || file === path.join("program", "tower", "controller.sh")));
	copyTree("omp-session", () => true);
	// The folders omp reads as plugin roots (`--plugin-dir`), every file in each at the same paths: `prompts/commands/` (skills and commands for controllers alone) and `prompts/` itself, whose `agents/` and `skills/` both roles load.
	for (const folder of ["commands", "agents", "skills"]) copyTree(path.join("prompts", folder), () => true);
	// The prompt templates: the flight's is built (a release carries it; a checkout has it after `make template`) and the controller's is a tracked file; both are required and were checked at the start. The rest of prompts/templates/ reaches no machine otherwise.
	for (const template of [CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE]) copy(path.join(source, template), path.dirname(path.join(program, template)));
	// Herdr runs the controller's start script as a program, whatever mode the checkout gave it.
	fs.chmodSync(path.join(program, "program", "tower", "controller.sh"), 0o755);

	let start: string;
	if ("binary" in tools) {
		// Renamed into place: a keeper's tick may be running the copy it replaces, which may be the program running this install.
		const binary = path.join(program, "bin", "airport");
		const staged = `${binary}.new-${process.pid}`;
		fs.mkdirSync(path.dirname(binary), { recursive: true });
		fs.copyFileSync(tools.binary, staged);
		fs.chmodSync(staged, 0o755);
		fs.renameSync(staged, binary);
		written.push(binary);
		start = quote(binary);
	} else {
		start = `${quote(tools.bun)} ${quote(path.join(program, "program", "cli", "cli.ts"))}`;
	}
	if (tools.server !== undefined) {
		// Staged and renamed into place like bin/airport; kept by the sweep when laid or kept, and removed by it on any install that ends in local mode.
		const staged = `${serverBinary}.new-${process.pid}`;
		fs.mkdirSync(path.dirname(serverBinary), { recursive: true });
		fs.copyFileSync(tools.server, staged);
		fs.chmodSync(staged, 0o755);
		fs.renameSync(staged, serverBinary);
		written.push(serverBinary);
		fs.writeFileSync(serverVersion, `${tools.build.version} ${tools.build.commit}\n`);
		written.push(serverVersion);
	} else if (keptServer) {
		if (fs.existsSync(serverBinary)) written.push(serverBinary);
		if (fs.existsSync(serverVersion)) written.push(serverVersion);
	}

	// A terminal Herdr starts has the core's PATH, not a login shell's: the wrapper names the folders of what the program runs, the folder choosers too.
	// The compiled program needs no bun, but omp may: an omp installed with bun starts with `#!/usr/bin/env bun`.
	const runtime = "bun" in tools ? tools.bun : tools.which("bun");
	const dirs = new Set([runtime, ...["hc", "herdr-app", "git", "omp", "gh", "yazi", "lazygit"].map(name => tools.which(name))].flatMap(file => (file ? [path.dirname(file)] : [])));
	const variables = [`HERDR_APP_HOME=${quote(herdrHome)}`, `AIRPORT_HOME=${quote(state)}`];
	for (const name of ["HC_SESSION", "HC_SOCKET"]) {
		if (env[name]) variables.push(`${name}=${quote(env[name])}`);
	}
	const serverUrlFile = resolvedServerHome ? path.join(resolvedServerHome, "server.url") : undefined;
	if (resolvedServerHome && serverUrlFile) {
		variables.push(`${SERVER_URL_FILE_ENV}=${quote(serverUrlFile)}`);
		if (resolvedServerHome !== path.resolve(defaultServerHome(env))) {
			variables.push(`${SERVER_HOME_ENV}=${quote(resolvedServerHome)}`);
		}
	}
	const unsetLine = serverUrlFile ? `unset ${SERVER_URL_ENV}` : `unset ${SERVER_URL_ENV} ${SERVER_URL_FILE_ENV} ${SERVER_HOME_ENV}`;
	fs.writeFileSync(wrapper, `#!/bin/sh\n${unsetLine}\nexport ${variables.join(" ")}\nPATH=${quote([...dirs].join(":"))}:"$PATH" exec ${start} "$@"\n`);
	fs.chmodSync(wrapper, 0o755);
	written.push(wrapper);

	const notes: string[] = [];
	if (tools.bin) {
		const link = path.join(tools.bin, "airport");
		try {
			const there = fs.lstatSync(link, { throwIfNoEntry: false });
			if (!there) {
				fs.mkdirSync(tools.bin, { recursive: true });
				fs.symlinkSync(wrapper, link);
				notes.push(`Linked ${link} to ${wrapper}.`);
			} else if (!there.isSymbolicLink() || fs.readlinkSync(link) !== wrapper) {
				notes.push(`${link} is ${there.isSymbolicLink() ? `a link to ${fs.readlinkSync(link)}` : "not a link"}: left as it is; this airport runs as ${wrapper}`);
			}
		} catch (error) {
			// The link is a convenience: a folder the person cannot write to must not stop an install that is already changing files.
			if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
			notes.push(`could not link ${link}: ${(error as Error).message}; this airport runs as ${wrapper}`);
		}
		const bin = path.resolve(tools.bin);
		if (!(env.PATH ?? "").split(":").some(entry => path.resolve(entry) === bin)) {
			notes.push(`${tools.bin} is not on PATH: add it to your shell's PATH, or run ${wrapper}`);
		}
	}

	// Files only, and only below `program`: readdir does not follow a link to a folder.
	const kept = new Set(written);
	for (const entry of fs.readdirSync(program, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		if (!entry.isDirectory() && !kept.has(file)) fs.unlinkSync(file);
	}

	if (fs.existsSync(path.join(herdrHome, "layouts", "airport.json"))) await appJson(app, ["do", "layout.switch", JSON.stringify({ name: "airport" })]);
	else await appJson(app, ["do", "layout.clone", JSON.stringify({ name: "main", as: "airport" })]);
	syncLayout(herdrHome);
	const keys = setUpKeys(herdrHome);
	const agent = agentFolder(env);
	notes.push(...(agent ? layExtras(source, agent) : ["extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid"]));
	// Last: an install that stops short leaves no version, which `upgrade` then asks `--force` to install over.
	const version = path.join(program, "version");
	fs.writeFileSync(version, `${tools.build.version} ${tools.build.commit}\n`);
	written.push(version);
	return {
		written,
		notes,
		keys,
		mode: serverUrlFile ? "server" : "local",
		previousMode: previous?.mode,
		serverUrlFile,
		previousServerUrlFile: previous?.mode === "server" ? previous.urlFile : undefined,
		keptServer,
		replacedServer,
		stateFolder: state,
		previousStateFolder: previous?.stateFolder,
		stateFolderChanged: previous?.stateFolder !== undefined && real(previous.stateFolder) !== real(state),
	};
}
