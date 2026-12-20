import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

// Lightweight templated checkout built once per file (copies only what `install` reads, skipping `target/` and `node_modules`).
let templatedCheckout: string | undefined;
function getCheckout(): string {
	if (templatedCheckout) return templatedCheckout;
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-checkout-")));
	tempDirs.push(dir);
	for (const folder of ["herdr-views", "client", "core", "program", "omp-session", "prompts", "extras"]) {
		fs.cpSync(path.join(REPO_ROOT, folder), path.join(dir, folder), {
			recursive: true,
			filter: p => {
				const base = path.basename(p);
				return base !== "tests" && base !== "node_modules" && !base.endsWith(".test.ts");
			},
		});
	}
	fs.mkdirSync(path.join(dir, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(dir, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "# Flight template fixture\n");
	templatedCheckout = dir;
	return dir;
}

function checkoutTarget(target: CliTarget): CliTarget {
	const checkout = getCheckout();
	if (target.name === "ts") {
		return { name: "ts", cmd: [process.execPath, path.join(checkout, "program", "cli", "cli.ts")] };
	}
	const dst = path.join(checkout, "target", "debug", "airport");
	if (!fs.existsSync(dst)) {
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.copyFileSync(target.cmd[0], dst);
		fs.chmodSync(dst, 0o755);
	}
	return { name: "rust", cmd: [dst] };
}

function makeSandbox() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-spec-")));
	tempDirs.push(root);
	const herdrHome = path.join(root, "herdr");
	const state = path.join(root, "state");
	const userHome = path.join(root, "user");
	const xdgBin = path.join(root, "xdg-bin");
	const stubBin = path.join(root, "stub-bin");
	const herdrLog = path.join(root, "herdr.log");
	const fakeServer = path.join(root, "fake-airport-server");

	for (const d of [path.join(herdrHome, "layouts"), userHome, stubBin]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(
		path.join(herdrHome, "layouts", "main.json"),
		JSON.stringify({ id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] }),
	);
	fs.writeFileSync(path.join(herdrHome, "keys.json"), `${JSON.stringify({ global: { "cmd-n": "space.new" } }, null, 2)}\n`);
	fs.writeFileSync(fakeServer, "#!/bin/sh\necho fake-server\n", { mode: 0o755 });

	// Stub herdr-app (status, layout.clone, layout.switch) and hc (ls --all --json).
	fs.writeFileSync(
		path.join(stubBin, "herdr-app"),
		[
			"#!/bin/sh",
			`echo "$HERDR_APP_HOME|$*" >> '${herdrLog}'`,
			'[ -n "$STUB_HERDR_DOWN" ] && { echo "no Herdr window" >&2; exit 1; }',
			'case "$1:$2" in',
			'  status:) echo \'{"layout":"main","space":null,"tab":null}\'; exit 0 ;;',
			'  do:layout.clone) cp "$HERDR_APP_HOME/layouts/main.json" "$HERDR_APP_HOME/layouts/airport.json"; echo \'{"ok":true}\'; exit 0 ;;',
			'  do:layout.switch) echo \'{"ok":true}\'; exit 0 ;;',
			'  *) echo "unexpected herdr-app $*" >&2; exit 2 ;;',
			"esac",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(stubBin, "hc"),
		'#!/bin/sh\necho \'{"terminals":[]}\'\n',
		{ mode: 0o755 },
	);

	const env = (extra: Record<string, string> = {}): Record<string, string> => ({
		PATH: `${stubBin}:${path.dirname(process.execPath)}:${xdgBin}:/usr/bin:/bin`,
		HOME: userHome,
		XDG_BIN_HOME: xdgBin,
		AIRPORT_HOME: state,
		PI_CODING_AGENT_DIR: path.join(root, "omp-agent"),
		...extra,
	});

	return { root, herdrHome, state, userHome, xdgBin, herdrLog, fakeServer, env };
}

afterEach(async () => {
	await cleanupCliFixtures();
});

afterAll(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function listTree(root: string, base = root): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
		const full = path.join(root, entry.name);
		const rel = path.relative(base, full);
		if (entry.isDirectory()) {
			out.push(`${rel}/`, ...listTree(full, base));
		} else {
			out.push(rel);
		}
	}
	return out.sort();
}

function listFiles(dir: string, base: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter(e => !e.isDirectory())
		.map(e => path.relative(base, path.join(e.parentPath, e.name)))
		.sort();
}

function expectedLaidPaths(checkout: string, targetName: string): string[] {
	const out: string[] = [
		"airport/airport",
		...(targetName === "rust" ? ["airport/bin/airport"] : []),
		"airport/bin/airport-server",
		"airport/prompts/templates/CONTROLLER_TEMPLATE.md",
		"airport/prompts/templates/FLIGHT_TEMPLATE.md",
		"airport/server-version",
		"airport/version",
		"mods/airport-tickets/main.js",
		"mods/airport-tickets/mod.json",
		"mods/airport/main.js",
		"mods/airport/mod.json",
	];
	const walk = (folder: string, wanted: (rel: string) => boolean) => {
		const walkDir = (relDir: string) => {
			for (const entry of fs.readdirSync(path.join(checkout, relDir), { withFileTypes: true })) {
				if (entry.name === "tests" || entry.name === "node_modules") continue;
				const rel = `${relDir}/${entry.name}`;
				if (entry.isDirectory()) walkDir(rel);
				else if (entry.isFile() && wanted(rel)) out.push(`airport/${rel}`);
			}
		};
		walkDir(folder);
	};
	const codeFolders = targetName === "rust" ? ["client", "core"] : ["client", "core", "program"];
	for (const folder of codeFolders) {
		walk(folder, rel => rel !== "program/cli/binary.ts" && rel !== "program/install/payload.ts" && rel.endsWith(".ts"));
	}
	walk("omp-session", () => true);
	for (const folder of ["prompts/commands", "prompts/agents", "prompts/skills"]) walk(folder, () => true);
	return out.sort();
}

describeCli("airport install", target => {
	test("refuses missing home, --server without value, missing server binary, and stopped Herdr without writing", async () => {
		const f = await createCliFixture();
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const before = listTree(sb.root);
		const missing = path.join(sb.root, "no-such-server");

		for (const [args, env, expectedErr] of [
			[["install"], sb.env(), "install needs <herdr home>\n"],
			[["install", sb.herdrHome, "--server"], sb.env(), "--server needs a value\n"],
			[
				["install", sb.herdrHome, "--server", sb.fakeServer],
				sb.env({ STUB_HERDR_DOWN: "1" }),
				`airport install: Herdr is not running for ${sb.herdrHome}: start it and run again\n`,
			],
			[["install", sb.herdrHome, "--server", missing], sb.env(), `airport install: server binary not found: ${missing}\n`],
		] as [string[], Record<string, string>, string][]) {
			expect(await f.run(t, args, { env })).toEqual({ code: 1, stdout: "", stderr: expectedErr });
			// TS creates herdr/airport and state before checking --server; Rust refuses before mkdir.
			if (target.name === "rust" || !args.includes(missing)) {
				expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);
			}
		}
	});

	test("installs from a checkout with --server, reinstalls idempotently keeping server mode, and reports replace and state-folder change", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const srvHome = path.dirname(f.server!.urlFile);
		const program = path.join(sb.herdrHome, "airport");
		const wrapperPath = path.join(program, "airport");
		const laidServer = path.join(program, "bin", "airport-server");
		const reopen = "Close and reopen an open ticket board: it keeps the earlier version's script.";
		const expected = expectedLaidPaths(getCheckout(), target.name);

		const first = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([first.code, first.stderr]).toEqual([0, ""]);
		const laid = [...listFiles(program, sb.herdrHome), ...listFiles(path.join(sb.herdrHome, "mods"), sb.herdrHome)].sort();
		expect(laid).toEqual(expected);
		const firstLines = first.stdout.trimEnd().split("\n");
		expect(firstLines).toHaveLength(6);
		expect(firstLines[4]).toStartWith(`Laid extras in ${path.join(sb.root, "omp-agent")}: `);
		expect([...firstLines.slice(0, 4), firstLines[5]]).toEqual([
			`Installed the airport dev (unknown) into ${program} (${expected.length} files).`,
			`Mode: server (${f.server!.urlFile}).`,
			`State folder: ${sb.state}.`,
			`Linked ${path.join(sb.xdgBin, "airport")} to ${wrapperPath}.`,
			`Bound in ${path.join(sb.herdrHome, "keys.json")} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t airport.tickets`,
		]);
		expect(fs.existsSync(path.join(sb.root, "omp-agent", "airport-extras.json"))).toBe(true);
		expect(fs.statSync(laidServer).mode & 0o777).toBe(0o755);
		expect(fs.readFileSync(path.join(program, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "utf8")).toBe(
			"# Flight template fixture\n",
		);
		expect(fs.readFileSync(path.join(program, "version"), "utf8")).toBe("dev unknown\n");
		expect(fs.readFileSync(path.join(program, "server-version"), "utf8")).toBe("dev unknown\n");
		expect(JSON.parse(fs.readFileSync(path.join(sb.herdrHome, "layouts", "airport.json"), "utf8")).children[0].children).toEqual([
			{ id: "airport-keeper", type: "block", size: { px: 1 }, content: { mod: "airport" } },
		]);
		const expectedExec =
			target.name === "rust"
				? `exec '${path.join(program, "bin", "airport")}' "$@"`
				: `exec '${process.execPath}' '${path.join(program, "program", "cli", "cli.ts")}' "$@"`;
		const expectedWrapper = [
			"#!/bin/sh",
			"unset AIRPORT_SERVER_URL",
			`export HERDR_APP_HOME='${sb.herdrHome}' AIRPORT_HOME='${sb.state}' AIRPORT_SERVER_URL_FILE='${f.server!.urlFile}' AIRPORT_SERVER_HOME='${srvHome}'`,
			`PATH='${path.dirname(process.execPath)}:${path.join(sb.root, "stub-bin")}:/usr/bin':"$PATH" ${expectedExec}`,
			"",
		].join("\n");
		expect(fs.readFileSync(wrapperPath, "utf8")).toBe(expectedWrapper);
		if (target.name === "rust") {
			expect(fs.statSync(path.join(program, "bin", "airport")).mode & 0o777).toBe(0o755);
			expect(fs.existsSync(path.join(program, "program"))).toBe(false);
		}

		// Idempotent reinstall without --server or AIRPORT_SERVER_HOME keeps server mode, server home, and byte-equal wrapper.
		const second = await f.run(t, ["install", sb.herdrHome], {
			env: sb.env(),
		});
		expect([second.code, second.stderr]).toEqual([0, ""]);
		expect(second.stdout.trimEnd().split("\n")).toEqual([
			`Installed the airport dev (unknown) into ${program} (${expected.length} files).`,
			"Mode: server (kept; the server binary was not rebuilt).",
			`State folder: ${sb.state}.`,
			reopen,
		]);
		expect(fs.readFileSync(wrapperPath, "utf8")).toBe(expectedWrapper);
		expect(fs.existsSync(laidServer)).toBe(true);
		const logLines = fs.readFileSync(sb.herdrLog, "utf8").trim().split("\n");
		expect(logLines.some(l => l.includes("do layout.clone"))).toBe(true);
		expect(logLines.some(l => l.includes("do layout.switch"))).toBe(true);

		// Reinstall with --server and a new AIRPORT_HOME reports both replace and state-folder change.
		const newState = path.join(sb.root, "state-2");
		const third = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_HOME: newState, AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([third.code, third.stderr]).toEqual([0, ""]);
		expect(third.stdout.trimEnd().split("\n")).toEqual([
			`Installed the airport dev (unknown) into ${program} (${expected.length} files).`,
			`Mode: server (${f.server!.urlFile}).`,
			`State folder changed: was ${sb.state}, now ${newState}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME=${sb.state} to keep it.`,
			`State folder: ${newState}.`,
			`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome} ${laidServer} serve\`).`,
			reopen,
		]);

		// Changing AIRPORT_SERVER_HOME on a --server reinstall prints the Mode changed advice.
		const srvHome2 = path.join(sb.root, "srv-home-2");
		const fourth = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_HOME: newState, AIRPORT_SERVER_HOME: srvHome2 }),
		});
		expect([fourth.code, fourth.stderr]).toEqual([0, ""]);
		expect(fourth.stdout.trimEnd().split("\n")).toEqual([
			`Installed the airport dev (unknown) into ${program} (${expected.length} files).`,
			`Mode: server (${path.join(srvHome2, "server.url")}).`,
			`State folder: ${newState}.`,
			`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome2} ${laidServer} serve\`).`,
			"Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`).",
			reopen,
		]);
	});

	test("install with --server over a local-mode wrapper prints Mode changed advice and reopen line", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const srvHome = path.dirname(f.server!.urlFile);
		const program = path.join(sb.herdrHome, "airport");
		const wrapperPath = path.join(program, "airport");
		const expected = expectedLaidPaths(getCheckout(), target.name);
		fs.mkdirSync(program, { recursive: true });
		const localWrapper = [
			"#!/bin/sh",
			"unset AIRPORT_SERVER_URL AIRPORT_SERVER_URL_FILE AIRPORT_SERVER_HOME",
			`export HERDR_APP_HOME='${sb.herdrHome}' AIRPORT_HOME='${sb.state}'`,
			`PATH='${path.dirname(process.execPath)}:${path.join(sb.root, "stub-bin")}:/usr/bin':"$PATH" exec '${process.execPath}' '${path.join(program, "program", "cli", "cli.ts")}' "$@"`,
			"",
		].join("\n");
		fs.writeFileSync(wrapperPath, localWrapper, { mode: 0o755 });
		const res = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([res.code, res.stderr]).toEqual([0, ""]);
		const lines = res.stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(8);
		expect(lines[4]).toStartWith(`Laid extras in ${path.join(sb.root, "omp-agent")}: `);
		expect([...lines.slice(0, 4), ...lines.slice(5)]).toEqual([
			`Installed the airport dev (unknown) into ${program} (${expected.length} files).`,
			`Mode: server (${f.server!.urlFile}).`,
			`State folder: ${sb.state}.`,
			`Linked ${path.join(sb.xdgBin, "airport")} to ${wrapperPath}.`,
			`Bound in ${path.join(sb.herdrHome, "keys.json")} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t airport.tickets`,
			"Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`).",
			"Close and reopen an open ticket board: it keeps the earlier version's script.",
		]);
	});
});

describe("Rust install server-only refusals", () => {
	const rustTarget = resolveCliTargets().targets.find(t => t.name === "rust");

	test.skipIf(!rustTarget)("refuses first install without --server and refuses --local without writing", async () => {
		const f = await createCliFixture();
		const t = checkoutTarget(rustTarget!);
		const sb = makeSandbox();
		const before = listTree(sb.root);

		expect(await f.run(t, ["install", sb.herdrHome], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: a server binary is needed: pass --server <path>\n",
		});
		expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);

		expect(await f.run(t, ["install", sb.herdrHome, "--local"], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: --local is not supported: pass --server <path>\n",
		});
		expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);
	});

	test.skipIf(!rustTarget)("installs without bun on PATH, sweeps an earlier TypeScript program/ tree, and runs version through the installed wrapper", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(rustTarget!);
		const sb = makeSandbox();
		const srvHome = path.dirname(f.server!.urlFile);
		const program = path.join(sb.herdrHome, "airport");
		const wrapperPath = path.join(program, "airport");
		// Seed an earlier TypeScript install's program/ folder and wrapper.
		fs.mkdirSync(path.join(program, "program", "cli"), { recursive: true });
		fs.writeFileSync(path.join(program, "program", "cli", "cli.ts"), "// old ts cli\n");
		fs.writeFileSync(
			wrapperPath,
			`#!/bin/sh\nunset AIRPORT_SERVER_URL\nexport HERDR_APP_HOME='${sb.herdrHome}' AIRPORT_HOME='${sb.state}' AIRPORT_SERVER_URL_FILE='${f.server!.urlFile}' AIRPORT_SERVER_HOME='${srvHome}'\nPATH='/usr/bin':"$PATH" exec '/no/bun' '${path.join(program, "program", "cli", "cli.ts")}' "$@"\n`,
			{ mode: 0o755 },
		);

		// Run Rust install with a PATH that has stub-bin + /usr/bin:/bin and NO bun.
		const noBunPath = `${path.join(sb.root, "stub-bin")}:${sb.xdgBin}:/usr/bin:/bin`;
		const res = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ PATH: noBunPath, AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([res.code, res.stderr]).toEqual([0, ""]);
		expect(fs.existsSync(path.join(program, "program"))).toBe(false);
		expect(fs.statSync(path.join(program, "bin", "airport")).mode & 0o777).toBe(0o755);
		for (const rel of [
			"omp-session/shared/extension.ts",
			"omp-session/flight/index.ts",
			"omp-session/flight/flight.yml",
			"omp-session/controller/controller.sh",
			"prompts/skills/flightplan/SKILL.md",
		]) {
			expect(fs.existsSync(path.join(program, rel))).toBe(true);
		}
		const ver = Bun.spawnSync([wrapperPath, "version"], { stdout: "pipe", stderr: "pipe" });
		expect([ver.exitCode, ver.stdout.toString("utf8"), ver.stderr.toString("utf8")]).toEqual([0, "dev (unknown)\n", ""]);
	});
});
