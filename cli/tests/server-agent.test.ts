import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets } from "../../testing/cli-spec.ts";

const isMac = process.platform === "darwin";
const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeAgentSandbox(label = "com.example.airport.spec") {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-agent-spec-")));
	tempDirs.push(root);
	const agentDir = path.join(root, "agents");
	const serverHome = path.join(root, "server-home");
	const loadedFile = path.join(root, "loaded");
	const logFile = path.join(root, "launchctl.log");
	const launchctl = path.join(root, "stub-launchctl");
	fs.writeFileSync(
		launchctl,
		[
			"#!/bin/sh",
			`echo "$*" >> '${logFile}'`,
			'case "$1" in',
			`  print) [ -f '${loadedFile}' ] && exit 0 || exit 113 ;;`,
			`  bootstrap) touch '${loadedFile}'; exit 0 ;;`,
			`  bootout) [ -n "$STUB_BOOTOUT_CODE" ] && { echo "$STUB_BOOTOUT_ERR" >&2; exit "$STUB_BOOTOUT_CODE"; }; rm -f '${loadedFile}'; exit 0 ;;`,
			"  kickstart) exit 0 ;;",
			'  *) echo "unexpected: $*" >&2; exit 2 ;;',
			"esac",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	const plistPath = path.join(agentDir, `${label}.plist`);
	const env = (extra: Record<string, string> = {}): Record<string, string> => ({
		AIRPORT_SERVER_HOME: serverHome,
		AIRPORT_SERVER_AGENT_LABEL: label,
		AIRPORT_SERVER_AGENT_DIR: agentDir,
		AIRPORT_SERVER_AGENT_LAUNCHCTL: launchctl,
		...extra,
	});
	return { root, label, agentDir, serverHome, loadedFile, logFile, plistPath, env };
}

describeCli("airport server-agent", target => {
	test("refuses missing, unknown, and extra arguments", async () => {
		const f = await createCliFixture();
		for (const args of [["server-agent"], ["server-agent", "reload"], ["server-agent", "on", "extra"]]) {
			expect(await f.run(target, args)).toEqual({ code: 1, stdout: "", stderr: "server-agent needs on | off | restart | status\n" });
		}
	});

	test("refuses on, off, and restart in controller or flight sessions while allowing status", async () => {
		const f = await createCliFixture();
		const box = makeAgentSandbox();
		for (const role of ["controller", "flight"]) {
			for (const action of ["on", "off", "restart"]) {
				expect(await f.run(target, ["server-agent", action], { env: box.env({ AIRPORT_ROLE: role }) })).toEqual({
					code: 1, stdout: "", stderr: "airport server-agent on|off|restart runs in a terminal of yours, not in a controller's or flight's session\n",
				});
			}
			const st = await f.run(target, ["server-agent", "status"], { env: box.env({ AIRPORT_ROLE: role }) });
			if (isMac) {
				expect([st.code, st.stderr]).toEqual([0, ""]);
				expect(st.stdout).toContain(`label: ${box.label}\n`);
			} else {
				expect(st).toEqual({ code: 1, stdout: "", stderr: "airport server-agent: only supported on macOS\n" });
			}
		}
	});

	test.skipIf(isMac)("refuses every action off macOS before running launchctl", async () => {
		const f = await createCliFixture();
		const box = makeAgentSandbox();
		for (const action of ["on", "off", "restart", "status"]) {
			expect(await f.run(target, ["server-agent", action], { env: box.env() })).toEqual({ code: 1, stdout: "", stderr: "airport server-agent: only supported on macOS\n" });
		}
		expect(fs.existsSync(box.logFile)).toBe(false);
	});

	test.skipIf(!isMac)("refuses partial override sets and invalid labels before running launchctl", async () => {
		const f = await createCliFixture();
		const box = makeAgentSandbox();
		expect(await f.run(target, ["server-agent", "status"], { env: { AIRPORT_SERVER_AGENT_LABEL: "com.example.partial" } })).toEqual({
			code: 1, stdout: "", stderr: "airport server-agent: AIRPORT_SERVER_AGENT_LABEL, AIRPORT_SERVER_AGENT_DIR, and AIRPORT_SERVER_AGENT_LAUNCHCTL must all be set together\n",
		});
		expect(await f.run(target, ["server-agent", "status"], { env: box.env({ AIRPORT_SERVER_AGENT_LABEL: "../evil" }) })).toEqual({
			code: 1, stdout: "", stderr: "airport server-agent: invalid label ../evil: use letters, digits, dots, underscores or hyphens starting with a letter or digit\n",
		});
		expect(fs.existsSync(box.logFile)).toBe(false);
	});

	test.skipIf(!isMac)("status, restart, and off match launchd lifecycle", async () => {
		const f = await createCliFixture();
		const box = makeAgentSandbox();

		const missingBin = await f.run(target, ["server-agent", "on"], { env: box.env() });
		expect(missingBin.code).toBe(1);
		expect(missingBin.stderr).toStartWith("airport server-agent: server binary not installed at ");
		expect(missingBin.stderr).toEndWith("/bin/airport-server: install with SERVER=1 first\n");

		const absent = await f.run(target, ["server-agent", "status"], { env: box.env() });
		expect(absent.code).toBe(0);
		expect(absent.stderr).toBe("");
		const absentLines = absent.stdout.trimEnd().split("\n");
		expect(absentLines.slice(0, 3)).toEqual([`label: ${box.label}`, `plist: absent (${box.plistPath})`, "agent: not loaded"]);
		expect(absentLines[3]).toStartWith("server: not installed (");

		expect(await f.run(target, ["server-agent", "restart"], { env: box.env() })).toEqual({
			code: 1, stdout: "", stderr: `airport server-agent: ${box.label} is not loaded: run \`airport server-agent on\` to start it\n`,
		});

		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.plistPath, "<plist/>");
		fs.writeFileSync(box.loadedFile, "");

		const loaded = await f.run(target, ["server-agent", "status"], { env: box.env() });
		expect([loaded.code, loaded.stderr]).toEqual([0, ""]);
		expect(loaded.stdout).toContain(`plist: installed (${box.plistPath})\nagent: loaded\n`);
		expect(await f.run(target, ["server-agent", "restart"], { env: box.env() })).toEqual({
			code: 0, stdout: `Server agent restarted: ${box.label}.\n`, stderr: "",
		});
		expect(await f.run(target, ["server-agent", "off"], { env: box.env({ STUB_BOOTOUT_CODE: "1", STUB_BOOTOUT_ERR: "permission denied" }) })).toEqual({
			code: 1, stdout: "", stderr: "airport server-agent: launchctl bootout failed: permission denied\n",
		});
		expect(fs.existsSync(box.plistPath)).toBe(true);
		expect(await f.run(target, ["server-agent", "off"], { env: box.env() })).toEqual({
			code: 0, stdout: `Server agent off: ${box.label}.\n`, stderr: "",
		});
		expect(fs.existsSync(box.plistPath)).toBe(false);
	});
});

describe("Rust server-agent installed layout", () => {
	const rustBin = resolveCliTargets().targets.find(t => t.name === "rust")?.cmd[0];

	test.skipIf(!rustBin || !isMac)("on writes plist, reloads via bootout+bootstrap, and status probes a live scratch server", async () => {
		const f = await createCliFixture({ server: true });
		const box = makeAgentSandbox("com.example.airport.installed");
		const install = path.join(box.root, "install");
		const binDir = path.join(install, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const cliCopy = path.join(binDir, "airport");
		fs.copyFileSync(rustBin!, cliCopy);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		const serverStub = path.join(binDir, "airport-server");
		fs.writeFileSync(
			serverStub,
			'#!/bin/sh\nif [ "$1" = "status" ] && [ -n "$STUB_SERVER_URL" ]; then echo "$STUB_SERVER_URL"; exit 0; fi\necho "not running" >&2; exit 1\n',
			{ mode: 0o755 },
		);

		const runInstalled = (args: string[], extra: Record<string, string> = {}) =>
			f.run({ name: "rust", cmd: [cliCopy] }, args, { env: box.env({ AIRPORT_SERVER_URL_FILE: "", ...extra }) });

		const firstOn = await runInstalled(["server-agent", "on"], { AIRPORT_BIND: "127.0.0.1:0" });
		expect(firstOn.code).toBe(0);
		expect(firstOn.stdout).toBe(`Server agent on: ${box.label} (${box.plistPath}).\n`);
		expect(fs.statSync(box.plistPath).mode & 0o777).toBe(0o644);
		expect(fs.statSync(box.serverHome).mode & 0o777).toBe(0o700);
		const plist = fs.readFileSync(box.plistPath, "utf8");
		expect(plist).toContain(`<string>${serverStub}</string>`);
		expect(plist).toContain("<key>AIRPORT_BIND</key>\n\t\t<string>127.0.0.1:0</string>");
		expect(plist).toContain("<key>AIRPORT_SERVER_MANAGED</key>\n\t\t<string>1</string>");

		const reloadOn = await runInstalled(["server-agent", "on"]);
		expect(reloadOn.code).toBe(0);
		expect(fs.readFileSync(box.logFile, "utf8")).toContain("bootout ");
		expect(fs.readFileSync(box.plistPath, "utf8")).not.toContain("AIRPORT_BIND");

		const liveStatus = await runInstalled(["server-agent", "status"], { STUB_SERVER_URL: f.server!.url });
		expect(liveStatus.code).toBe(0);
		expect(liveStatus.stdout).toContain(`server: up (${f.server!.url}, build `);
	});
});
