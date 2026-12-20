import { afterAll, afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";
import { makeInstallCheckout, makeInstallSandbox, runInstallCmd, targetInInstallCheckout } from "./install-helpers.ts";

const tempDirs: string[] = [];

// Lightweight templated checkout built once per file (copies only what `install` reads, skipping `target/` and `node_modules`).
let templatedCheckout: string | undefined;
function getCheckout(): string {
	if (templatedCheckout) return templatedCheckout;
	templatedCheckout = makeInstallCheckout(tempDirs).dir;
	return templatedCheckout;
}

function checkoutTarget(target: CliTarget): CliTarget {
	return targetInInstallCheckout(target, getCheckout());
}

function makeSandbox() {
	return makeInstallSandbox(tempDirs);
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

const requiredPaths = [
	"airport/airport",
	"airport/bin/airport",
	"airport/bin/airport-server",
	"airport/client/index.ts",
	"airport/core/store/tickets/types.ts",
	"airport/omp-session/shared/extension.ts",
	"airport/prompts/templates/CONTROLLER_TEMPLATE.md",
	"airport/prompts/templates/FLIGHT_TEMPLATE.md",
	"airport/server-version",
	"airport/version",
	"mods/airport-tickets/main.js",
	"mods/airport-tickets/mod.json",
	"mods/airport/main.js",
	"mods/airport/mod.json",
	"layouts/airport.json",
];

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
			expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);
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
		const first = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([first.code, first.stderr]).toEqual([0, ""]);
		for (const required of requiredPaths) {
			expect(fs.existsSync(path.join(sb.herdrHome, required)), required).toBe(true);
		}
		expect(fs.existsSync(path.join(sb.root, "omp-agent", "airport-extras.json"))).toBe(true);
		expect(fs.statSync(laidServer).mode & 0o777).toBe(0o755);
		expect(fs.readFileSync(path.join(program, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "utf8")).toBe(
			"# Flight template fixture\n",
		);
		const firstWrapper = fs.readFileSync(wrapperPath);
		expect(fs.statSync(path.join(program, "bin", "airport")).mode & 0o777).toBe(0o755);
		expect(fs.existsSync(path.join(program, "program"))).toBe(false);

		// Idempotent reinstall without --server or AIRPORT_SERVER_HOME keeps server mode, server home, and byte-equal wrapper.
		const second = await f.run(t, ["install", sb.herdrHome], {
			env: sb.env(),
		});
		expect([second.code, second.stderr]).toEqual([0, ""]);
		expect(fs.readFileSync(wrapperPath)).toEqual(firstWrapper);
		expect(fs.existsSync(laidServer)).toBe(true);

		// Read the settings received by the executable, not the wrapper's shell syntax.
		const cliBin = path.join(program, "bin", "airport");
		const savedBin = `${cliBin}.saved`;
		fs.renameSync(cliBin, savedBin);
		try {
			fs.writeFileSync(cliBin, '#!/bin/sh\nprintf "%s\\n" "$HERDR_APP_HOME" "$AIRPORT_HOME" "$AIRPORT_SERVER_URL_FILE" "$AIRPORT_SERVER_HOME" "${AIRPORT_SERVER_URL-unset}" "$PATH"\n', { mode: 0o755 });
			const probe = runInstallCmd([wrapperPath], sb.env({ PATH: "/usr/bin:/bin", AIRPORT_HOME: "/wrong-state", AIRPORT_SERVER_URL: "http://stale.invalid" }), sb.root);
			expect(probe.code).toBe(0);
			const [herdrHome, state, urlFile, serverHome, directUrl, searchPath] = probe.stdout.split("\n");
			expect({ herdrHome, state, urlFile, serverHome, directUrl }).toEqual({
				herdrHome: sb.herdrHome,
				state: sb.state,
				urlFile: f.server!.urlFile,
				serverHome: srvHome,
				directUrl: "unset",
			});
			expect(searchPath.split(":")).toContain(path.dirname(process.execPath));
			expect(searchPath.split(":")).toContain(sb.stubBin);
		} finally {
			fs.renameSync(savedBin, cliBin);
		}

		// Reinstall with --server and a new AIRPORT_HOME reports both replace and state-folder change.
		const newState = path.join(sb.root, "state-2");
		const third = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_HOME: newState, AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([third.code, third.stderr]).toEqual([0, ""]);
		expect(third.stdout).toContain(`State folder changed: was ${sb.state}, now ${newState}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME=${sb.state} to keep it.`);
		const tokenFile = path.join(srvHome, "human-token");
		expect(third.stdout).toContain(`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome} AIRPORT_ADMIN_TOKEN_FILE=${tokenFile} ${laidServer} serve\`).`);

		// Changing AIRPORT_SERVER_HOME on a --server reinstall prints the Mode changed advice.
		const srvHome2 = path.join(sb.root, "srv-home-2");
		const fourth = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_HOME: newState, AIRPORT_SERVER_HOME: srvHome2 }),
		});
		expect([fourth.code, fourth.stderr]).toEqual([0, ""]);
		expect(fourth.stdout).toContain(`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome2} AIRPORT_ADMIN_TOKEN_FILE=${tokenFile} ${laidServer} serve\`).`);
		expect(fourth.stdout).toContain("Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`).");
	});

	test("install with --server over a local-mode wrapper warns that running sessions must restart", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const srvHome = path.dirname(f.server!.urlFile);
		const program = path.join(sb.herdrHome, "airport");
		const wrapperPath = path.join(program, "airport");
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
		expect(res.stdout).toContain("Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`).");
	});

	test("refuses first install without --server and refuses --local without writing", async () => {
		const f = await createCliFixture();
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const before = listTree(sb.root);

		expect(await f.run(t, ["install", sb.herdrHome], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)\n",
		});
		expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);

		expect(await f.run(t, ["install", sb.herdrHome, "--local"], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: --local is not supported: pass --server <path>\n",
		});
		expect(listTree(sb.root).filter(p => p !== "herdr.log")).toEqual(before);
	});

	test("installs without bun on PATH, sweeps an earlier TypeScript program/ tree, and runs version through the installed wrapper", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(target);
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
		const ver = runInstallCmd([wrapperPath, "version"], sb.env({ PATH: noBunPath }), sb.root);
		expect(ver.code).toBe(0);
	});
});
