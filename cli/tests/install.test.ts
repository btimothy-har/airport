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

describeCli("airport install", target => {
	test("refuses missing home, --server without value, missing server binary, and stopped Herdr", async () => {
		const f = await createCliFixture();
		const t = checkoutTarget(target);
		const sb = makeSandbox();

		expect(await f.run(t, ["install"], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "install needs <herdr home>\n",
		});
		expect(await f.run(t, ["install", sb.herdrHome, "--server"], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "--server needs a value\n",
		});
		const missing = path.join(sb.root, "no-such-server");
		expect(await f.run(t, ["install", sb.herdrHome, "--server", missing], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: `airport install: server binary not found: ${missing}\n`,
		});
		expect(
			await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
				env: sb.env({ STUB_HERDR_DOWN: "1" }),
			}),
		).toEqual({
			code: 1,
			stdout: "",
			stderr: `airport install: Herdr is not running for ${sb.herdrHome}: start it and run again\n`,
		});
	});

	test("installs from a checkout with --server, reinstalls idempotently keeping server mode, and reports replace and state-folder change", async () => {
		const f = await createCliFixture({ server: true });
		const t = checkoutTarget(target);
		const sb = makeSandbox();
		const srvHome = path.dirname(f.server!.urlFile);

		const first = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([first.code, first.stderr]).toEqual([0, ""]);
		const countFiles = (dir: string): number =>
			fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).length;
		const totalFiles = countFiles(path.join(sb.herdrHome, "airport")) + countFiles(path.join(sb.herdrHome, "mods"));
		const firstLines = first.stdout.trimEnd().split("\n");
		expect(firstLines.slice(0, 4)).toEqual([
			`Installed the airport dev (unknown) into ${path.join(sb.herdrHome, "airport")} (${totalFiles} files).`,
			`Mode: server (${f.server!.urlFile}).`,
			`State folder: ${sb.state}.`,
			`Linked ${path.join(sb.xdgBin, "airport")} to ${path.join(sb.herdrHome, "airport", "airport")}.`,
		]);
		expect(firstLines[4]).toStartWith(`Laid extras in ${path.join(sb.root, "omp-agent")}: `);
		expect(firstLines[5]).toBe(
			`Bound in ${path.join(sb.herdrHome, "keys.json")} "layout:airport": cmd-shift-n airport.yazi, cmd-alt-n airport.lazygit, cmd-alt-t airport.tower, cmd-shift-t airport.tickets`,
		);
		expect(firstLines).toHaveLength(6);
		expect(first.stdout).not.toContain("Close and reopen");
		expect(fs.existsSync(path.join(sb.root, "omp-agent", "airport-extras.json"))).toBe(true);

		const laidServer = path.join(sb.herdrHome, "airport", "bin", "airport-server");
		expect(fs.statSync(laidServer).mode & 0o777).toBe(0o755);
		expect(fs.readFileSync(path.join(sb.herdrHome, "airport", "prompts", "templates", "FLIGHT_TEMPLATE.md"), "utf8")).toBe(
			"# Flight template fixture\n",
		);
		expect(fs.readFileSync(path.join(sb.herdrHome, "airport", "version"), "utf8")).toBe("dev unknown\n");
		expect(fs.readFileSync(path.join(sb.herdrHome, "airport", "server-version"), "utf8")).toBe("dev unknown\n");
		expect(JSON.parse(fs.readFileSync(path.join(sb.herdrHome, "layouts", "airport.json"), "utf8")).children[0].children).toEqual([
			{ id: "airport-keeper", type: "block", size: { px: 1 }, content: { mod: "airport" } },
		]);
		expect(fs.readFileSync(path.join(sb.herdrHome, "airport", "airport"), "utf8")).toContain(
			`AIRPORT_SERVER_URL_FILE='${f.server!.urlFile}'`,
		);
		// Idempotent reinstall without --server keeps server mode & binary, switches layout, stays silent on keys, prints reopen.
		const second = await f.run(t, ["install", sb.herdrHome], {
			env: sb.env({ AIRPORT_SERVER_HOME: srvHome }),
		});
		expect([second.code, second.stderr]).toEqual([0, ""]);
		expect(second.stdout).toContain("Mode: server (kept; the server binary was not rebuilt).\n");
		expect(second.stdout).not.toContain("Bound in ");
		expect(second.stdout).toContain("Close and reopen an open ticket board: it keeps the earlier version's script.\n");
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
		expect(third.stdout).toContain(
			`State folder changed: was ${sb.state}, now ${newState}: running sessions and the tickets of local mode stay in the old folder; install again with AIRPORT_HOME=${sb.state} to keep it.\n`,
		);
		expect(third.stdout).toContain(
			`Replaced bin/airport-server: a running server keeps the old build until restarted (run \`airport server-agent on\` on macOS, or stop and start \`AIRPORT_SERVER_HOME=${srvHome} ${laidServer} serve\`).\n`,
		);

		// Changing AIRPORT_SERVER_HOME on a --server reinstall prints the Mode changed advice.
		const srvHome2 = path.join(sb.root, "srv-home-2");
		const fourth = await f.run(t, ["install", sb.herdrHome, "--server", sb.fakeServer], {
			env: sb.env({ AIRPORT_HOME: newState, AIRPORT_SERVER_HOME: srvHome2 }),
		});
		expect([fourth.code, fourth.stderr]).toEqual([0, ""]);
		expect(fourth.stdout).toContain(
			"Mode changed: running sessions' `airport` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again (end each controller's omp so the airport starts it again; end each flight's omp and start the flight again with `airport start <id>`).\nClose and reopen an open ticket board: it keeps the earlier version's script.\n",
		);
	});
});

describe("Rust install server-only refusals", () => {
	const rustTarget = resolveCliTargets().targets.find(t => t.name === "rust");

	test.skipIf(!rustTarget)("refuses first install without --server and refuses --local", async () => {
		const f = await createCliFixture();
		const t = checkoutTarget(rustTarget!);
		const sb = makeSandbox();

		expect(await f.run(t, ["install", sb.herdrHome], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: a server binary is needed: pass --server <path>\n",
		});
		expect(await f.run(t, ["install", sb.herdrHome, "--local"], { env: sb.env() })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport install: --local is not supported: pass --server <path>\n",
		});
	});
});
