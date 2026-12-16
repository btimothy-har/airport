import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Interactive } from "../../tower/types.ts";
import { AirportError } from "../../../core/store/store.ts";
import { upgrade } from "../../install/upgrade.ts";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "install");

const RELEASES = "https://github.com/btimothy-har/airport/releases";
const LATEST = `${RELEASES}/latest/download/install.sh`;
const named = (version: string): string => `${RELEASES}/download/airport-v${version}/install.sh`;
/** The install.sh a release carries: the one in the repository with the release's version written into it, as release.sh does. */
const installSh = (version: string): string => fs.readFileSync(path.join(SOURCE_DIR, "scripts", "install.sh"), "utf8").replace(/^version=.*$/m, `version=${version}`);
const built = (version: string, commit = "0123456789abcdef"): string => `${version} ${commit}\n`;

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface Setup {
	/** The text of `<install>/version`: 0.1.0's by default, `null` for no file. */
	installed?: string | null;
	/** Whether the wrapper `<install>/airport` is there. */
	wrapper?: boolean;
	/** What each file GitHub serves answers, by URL; a URL not here is a 404. */
	files?: Record<string, string>;
	/** The code the script ends with, or a failure to start it. */
	script?: { code?: number; fails?: Error };
}

interface Launch { cmd: string[]; cwd: string; env: Record<string, string> }

/** A Herdr home in a temp folder with an install in it, a stand-in GitHub behind `fetch`, and a stand-in for running the script. */
function world(setup: Setup = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-upgrade-test-")));
	tempDirs.push(root);
	const install = path.join(root, "home", "airport");
	fs.mkdirSync(install, { recursive: true });
	if (setup.wrapper !== false) fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	if (setup.installed !== null) fs.writeFileSync(path.join(install, "version"), setup.installed ?? built("0.1.0"));
	const out: string[] = [];
	const env: NodeJS.ProcessEnv = {};
	const launches: Launch[] = [];
	const interactive: Interactive = async (cmd, options) => {
		launches.push({ cmd, cwd: options.cwd, env: options.env });
		if (setup.script?.fails) throw setup.script.fails;
		return setup.script?.code ?? 0;
	};
	return {
		install,
		home: path.dirname(install),
		out,
		env,
		launches,
		urls: [] as string[],
		signals: [] as (AbortSignal | null | undefined)[],
		async run(wanted?: string, flags: { force?: boolean } = {}, respond?: (url: string) => Response): Promise<number> {
			const real = globalThis.fetch;
			const stub = Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					const url = String(input);
					this.urls.push(url);
					this.signals.push(init?.signal);
					if (respond) return respond(url);
					const body = setup.files?.[url];
					return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
				},
				{ preconnect: real.preconnect },
			);
			Object.defineProperty(globalThis, "fetch", { value: stub, configurable: true, writable: true });
			try {
				return await upgrade(install, wanted, { force: false, ...flags }, { interactive, env, out: text => out.push(text) });
			} finally {
				Object.defineProperty(globalThis, "fetch", { value: real, configurable: true, writable: true });
			}
		},
	};
}

/** The message of the refusal a call ends in: it must be the airport's own, and starts as every upgrade refusal does. */
async function refusal(call: Promise<unknown>): Promise<string> {
	const settled = await call.then(
		value => `it answered ${String(value)}`,
		(error: unknown) => error,
	);
	if (!(settled instanceof AirportError)) throw new Error(`expected a refusal, got: ${String(settled)}`);
	expect(settled.message.startsWith("airport upgrade: ")).toBe(true);
	return settled.message;
}

const latest = (version: string): Record<string, string> => ({ [LATEST]: installSh(version) });

describe("upgrade", () => {
	describe("refuses before it asks GitHub anything", () => {
		test("to run where no airport is installed, before every other check", async () => {
			const w = world({ wrapper: false, installed: null });
			expect(await refusal(w.run("main", { force: true }))).toBe("airport upgrade: run it from an installed airport: <herdr home>/airport/airport upgrade");
			expect(w.urls).toEqual([]);
		});

		test("an install with no version unless forced, before it looks at the name asked for", async () => {
			for (const installed of [null, "", "\n"]) {
				const w = world({ installed });
				expect(await refusal(w.run("main"))).toBe("airport upgrade: this install has no version (an install that stopped short): run it again with --force to install a release");
				expect(w.urls).toEqual([]);
			}
		});

		test("a development install unless forced, before it looks at the name asked for", async () => {
			for (const [installed, shown] of [[built("dev"), "dev (0123456)"], ["dev\n", "dev (unknown)"]]) {
				const w = world({ installed });
				expect(await refusal(w.run("main"))).toBe(`airport upgrade: this is a development install (${shown}): run it again with --force to replace it with a release`);
				expect(w.urls).toEqual([]);
			}
		});

		test("a name that is not a version, even with --force", async () => {
			for (const wanted of ["main", "latest", "v0.2.0", "0.2", "0.2.0.1", "1.2.3-", "0.2.0+build", "0.2.0 ", "../0.2.0", "1.2.3-a/b", "01.2.3", ""]) {
				const w = world();
				expect(await refusal(w.run(wanted, { force: true }))).toBe(`airport upgrade: not a version: ${wanted} (one looks like 0.2.0)`);
				expect(w.urls).toEqual([]);
				expect(w.launches).toEqual([]);
			}
		});
	});

	describe("the release", () => {
		test("is the newest one's install.sh, run as text with the home from the install's folder, adding no variable to its environment, and fetched under a time limit", async () => {
			const w = world({ files: latest("0.2.0") });
			expect(await w.run()).toBe(0);
			expect(w.urls).toEqual([LATEST]);
			expect(w.signals[0]).toBeInstanceOf(AbortSignal);
			expect(w.out).toEqual(["Upgrading the airport from 0.1.0 (0123456) to 0.2.0."]);
			expect(w.launches).toEqual([{ cmd: ["sh", "-c", installSh("0.2.0"), "sh", w.home], cwd: w.home, env: {} }]);
		});

		test("is the named version's install.sh, also a pre-release", async () => {
			for (const version of ["0.3.0", "0.3.0-rc.1"]) {
				const w = world({ files: { [named(version)]: installSh(version) } });
				expect(await w.run(version)).toBe(0);
				expect(w.urls).toEqual([named(version)]);
				expect(w.out).toEqual([`Upgrading the airport from 0.1.0 (0123456) to ${version}.`]);
			}
		});

		test("that does not exist is refused in plain words, and nothing runs", async () => {
			const none = world();
			expect(await refusal(none.run())).toBe("airport upgrade: there is no release yet");
			const missing = world({ files: latest("0.2.0") });
			expect(await refusal(missing.run("0.3.0"))).toBe("airport upgrade: there is no release 0.3.0");
			expect([none.launches, missing.launches]).toEqual([[], []]);
		});

		test("that GitHub fails to give is refused with its status or the reason it could not be reached", async () => {
			const status = world();
			expect(await refusal(status.run(undefined, {}, () => new Response("down", { status: 502 })))).toBe(`airport upgrade: github.com answered 502 for ${LATEST}`);
			const unreachable = world();
			expect(await refusal(unreachable.run(undefined, {}, () => { throw new DOMException("The operation timed out.", "TimeoutError"); }))).toBe("airport upgrade: could not reach github.com: The operation timed out.");
			expect([status.launches, unreachable.launches]).toEqual([[], []]);
		});

		test("whose install.sh names no version is refused", async () => {
			for (const script of ["#!/bin/sh\n", "version=\n", "version=latest\n", "version=01.2.3\n"]) {
				const w = world({ files: { [LATEST]: script } });
				expect(await refusal(w.run())).toBe("airport upgrade: the install.sh of the newest release names no version");
				expect(w.launches).toEqual([]);
			}
		});
	});

	describe("the version", () => {
		test("is left alone when the install has it already, whether it was named or is the newest", async () => {
			for (const wanted of [undefined, "0.2.0"]) {
				const w = world({ installed: built("0.2.0", "aaaaaaaaaaaaaaaa"), files: { ...latest("0.2.0"), [named("0.2.0")]: installSh("0.2.0") } });
				expect(await w.run(wanted)).toBe(0);
				expect(w.out).toEqual(["The airport is at 0.2.0 already."]);
				expect(w.launches).toEqual([]);
			}
		});

		test("is installed again over the same release with --force", async () => {
			const w = world({ installed: built("0.2.0"), files: latest("0.2.0") });
			expect(await w.run(undefined, { force: true })).toBe(0);
			expect(w.out).toEqual(["Installing the airport 0.2.0 again."]);
			expect(w.launches.map(launch => launch.cmd.slice(4))).toEqual([[w.home]]);
		});

		test("is not moved to when the newest release is older than the install, with or without --force", async () => {
			for (const force of [false, true]) {
				const w = world({ installed: built("0.3.0"), files: latest("0.2.0") });
				expect(await w.run(undefined, { force })).toBe(0);
				expect(w.out).toEqual(["The newest release, 0.2.0, is older than this install's 0.3.0: name a version to move back to it."]);
				expect(w.launches).toEqual([]);
			}
		});

		test("is ordered as a semantic version, not as text", async () => {
			const rows: [string, string, boolean][] = [
				["0.10.0", "0.9.0", false],
				["0.2.0", "0.2.0-rc.1", false],
				["1.0.0", "0.99.99", false],
				["0.9.0", "0.10.0", true],
				["0.2.0-rc.1", "0.2.0", true],
				["0.99.99", "1.0.0", true],
			];
			for (const [installed, newest, moves] of rows) {
				const w = world({ installed: built(installed), files: latest(newest) });
				expect(await w.run()).toBe(0);
				expect(w.launches).toHaveLength(moves ? 1 : 0);
			}
		});

		test("is moved back to when an older version is named, in words that say so", async () => {
			const w = world({ installed: built("0.2.0"), files: { [named("0.1.0")]: installSh("0.1.0") } });
			expect(await w.run("0.1.0")).toBe(0);
			expect(w.out).toEqual(["Moving the airport back from 0.2.0 (0123456) to 0.1.0."]);
			expect(w.launches).toHaveLength(1);
		});

		test("replaces a development install or one with no version when forced, never called a move back", async () => {
			for (const [installed, shown] of [[built("dev"), "dev (0123456)"], [null, "none (no version file)"], ["", "none (no version file)"]]) {
				const w = world({ installed, files: latest("0.2.0") });
				expect(await w.run(undefined, { force: true })).toBe(0);
				expect(w.out).toEqual([`Upgrading the airport from ${shown} to 0.2.0.`]);
				expect(w.launches.map(launch => launch.cmd.slice(4))).toEqual([[w.home]]);
			}
		});
	});

	describe("the script", () => {
		test("is given the home as HERDR_APP_HOME types it when that is an absolute path to this install's home, and as its real path otherwise", async () => {
			const w = world({ files: latest("0.2.0") });
			const root = path.dirname(w.home);
			const link = path.join(root, "typed");
			fs.symlinkSync(w.home, link);
			const other = path.join(root, "other");
			fs.mkdirSync(other);
			const rows = [[link, link], [other, w.home], [path.join(root, "missing"), w.home], [path.relative(process.cwd(), w.home), w.home]];
			for (const [typed] of rows) {
				w.env.HERDR_APP_HOME = typed;
				expect(await w.run(undefined, { force: true })).toBe(0);
			}
			expect(w.launches.map(launch => launch.cmd[4])).toEqual(rows.map(([, passed]) => passed));
		});

		test("ends with its own non-zero code, which is returned as it is", async () => {
			const w = world({ files: latest("0.2.0"), script: { code: 3 } });
			expect(await w.run()).toBe(3);
		});
	});
});
