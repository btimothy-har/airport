import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Run } from "../../../core/host/run.ts";
import { AirportError } from "../../../core/store/store.ts";
import {
	AGENT_DIR_ENV,
	AGENT_LABEL_ENV,
	AGENT_LAUNCHCTL_ENV,
	DEFAULT_AGENT_LABEL,
	SERVER_MANAGED_ENV,
	SERVER_RESTART_INTERVAL_ENV,
	serverAgent,
} from "../../install/server-agent.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sandbox(withBinary = true) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-agent-")));
	tempDirs.push(root);
	const install = path.join(root, "airport");
	const userHome = path.join(root, "home");
	const serverHome = path.join(root, "server-home");
	const agentDir = path.join(root, "agents");
	const binary = path.join(install, "bin", "airport-server");
	fs.mkdirSync(userHome, { recursive: true });
	if (withBinary) {
		fs.mkdirSync(path.dirname(binary), { recursive: true });
		fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	const overrides = (label = "com.example.airport.test") => ({
		[AGENT_LABEL_ENV]: label,
		[AGENT_DIR_ENV]: agentDir,
		[AGENT_LAUNCHCTL_ENV]: "/stub/launchctl",
	});
	return { root, install, userHome, serverHome, agentDir, binary, overrides };
}

const noSleep = async (): Promise<void> => {};

describe("server-agent", () => {
	test("on writes plist, runs overridden launchctl, waits for bootout before bootstrap on reload, and updates plist", async () => {
		const box = sandbox();
		const calls: string[][] = [];
		let printReplies = [113, 0, 0, 113];
		const run: Run = async cmd => {
			calls.push(cmd);
			if (cmd[0] === "/stub/launchctl" && cmd[1] === "print") return { code: printReplies.shift() ?? 113, stdout: "", stderr: "" };
			if (cmd[0] === "/stub/launchctl" && (cmd[1] === "bootout" || cmd[1] === "bootstrap")) return { code: 0, stdout: "", stderr: "" };
			if (cmd[0] === box.binary && cmd[1] === "status") return { code: 1, stdout: "", stderr: "not running\n" };
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides(), AIRPORT_BIND: "127.0.0.1:0" };
		const plistPath = path.join(box.agentDir, "com.example.airport.test.plist");

		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, sleep: noSleep, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: com.example.airport.test (${plistPath}).`,
		);
		expect(
			await serverAgent("on", { install: box.install, userHome: box.userHome, env: { ...env, AIRPORT_BIND: "127.0.0.1:7421" }, run, sleep: noSleep, platform: "darwin", uid: 501 }),
		).toBe(`Server agent on: com.example.airport.test (${plistPath}).`);

		expect(calls).toEqual([
			["/stub/launchctl", "print", "gui/501/com.example.airport.test"],
			[box.binary, "status"],
			["/stub/launchctl", "bootstrap", "gui/501", plistPath],
			["/stub/launchctl", "print", "gui/501/com.example.airport.test"],
			["/stub/launchctl", "bootout", "gui/501/com.example.airport.test"],
			["/stub/launchctl", "print", "gui/501/com.example.airport.test"],
			["/stub/launchctl", "print", "gui/501/com.example.airport.test"],
			["/stub/launchctl", "bootstrap", "gui/501", plistPath],
		]);
		const logPath = path.join(box.serverHome, "server.log");
		expect(fs.readFileSync(plistPath, "utf8")).toBe(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
				'<plist version="1.0">',
				"<dict>",
				"\t<key>Label</key>",
				"\t<string>com.example.airport.test</string>",
				"\t<key>ProgramArguments</key>",
				"\t<array>",
				`\t\t<string>${box.binary}</string>`,
				"\t\t<string>serve</string>",
				"\t</array>",
				"\t<key>EnvironmentVariables</key>",
				"\t<dict>",
				"\t\t<key>AIRPORT_BIND</key>",
				"\t\t<string>127.0.0.1:7421</string>",
				"\t\t<key>AIRPORT_SERVER_HOME</key>",
				`\t\t<string>${box.serverHome}</string>`,
				"\t\t<key>AIRPORT_SERVER_MANAGED</key>",
				"\t\t<string>1</string>",
				"\t</dict>",
				"\t<key>RunAtLoad</key>",
				"\t<true/>",
				"\t<key>KeepAlive</key>",
				"\t<true/>",
				"\t<key>StandardOutPath</key>",
				`\t<string>${logPath}</string>`,
				"\t<key>StandardErrorPath</key>",
				`\t<string>${logPath}</string>`,
				"</dict>",
				"</plist>",
				"",
			].join("\n"),
		);
		expect(fs.statSync(box.serverHome).mode & 0o777).toBe(0o700);
		expect(fs.existsSync(path.join(box.userHome, "Library"))).toBe(false);
	});

	test("on treats whitespace-only AIRPORT_RESTART_INTERVAL_SECS as unset", async () => {
		const box = sandbox();
		const run: Run = async cmd => (cmd[1] === "print" || cmd[1] === "status" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" });
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides(), [SERVER_RESTART_INTERVAL_ENV]: "   " };
		await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, sleep: noSleep, platform: "darwin", uid: 501 });
		const plist = fs.readFileSync(path.join(box.agentDir, "com.example.airport.test.plist"), "utf8");
		expect(plist).toContain(`\t\t<key>${SERVER_MANAGED_ENV}</key>\n\t\t<string>1</string>`);
		expect(plist).not.toContain(SERVER_RESTART_INTERVAL_ENV);
	});

	test.each([
		["3600", "3600"],
		["0", "0"],
		[" 3600 ", "3600"],
	])("on forwards valid AIRPORT_RESTART_INTERVAL_SECS %j as %j sorted alphabetically", async (raw, expected) => {
		const box = sandbox();
		const run: Run = async cmd => (cmd[1] === "print" || cmd[1] === "status" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" });
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides(), [SERVER_RESTART_INTERVAL_ENV]: raw };
		await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, sleep: noSleep, platform: "darwin", uid: 501 });
		const plist = fs.readFileSync(path.join(box.agentDir, "com.example.airport.test.plist"), "utf8");
		expect(plist).toContain(
			[
				`\t\t<key>${SERVER_RESTART_INTERVAL_ENV}</key>`,
				`\t\t<string>${expected}</string>`,
				"\t\t<key>AIRPORT_SERVER_HOME</key>",
				`\t\t<string>${box.serverHome}</string>`,
				`\t\t<key>${SERVER_MANAGED_ENV}</key>`,
				"\t\t<string>1</string>",
			].join("\n"),
		);
	});

	test.each(["-1", "abc", "1.5", "+5", "18446744073709551616"])("on refuses invalid AIRPORT_RESTART_INTERVAL_SECS %j without writing plist or running launchctl", async bad => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides(), [SERVER_RESTART_INTERVAL_ENV]: bad };
		await expect(
			serverAgent("on", { install: box.install, userHome: box.userHome, env, run, sleep: noSleep, platform: "darwin", uid: 501 }),
		).rejects.toThrow(
			new AirportError(`airport server-agent: invalid ${SERVER_RESTART_INTERVAL_ENV} ${bad}: use a non-negative integer number of seconds`),
		);
		expect(calls).toEqual([]);
		expect(fs.existsSync(path.join(box.agentDir, "com.example.airport.test.plist"))).toBe(false);
	});

	test("on uses default launchctl, LaunchAgents folder, and HOME server home when overrides are absent, and pins to AIRPORT_SERVER_URL_FILE when set", async () => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return cmd[1] === "print" || cmd[1] === "status" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" };
		};
		const defaultPlist = path.join(box.userHome, "Library", "LaunchAgents", `${DEFAULT_AGENT_LABEL}.plist`);
		const defaultSrvHome = path.join(box.userHome, ".local", "state", "airport-server");
		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env: { HOME: box.userHome }, run, sleep: noSleep, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: ${DEFAULT_AGENT_LABEL} (${defaultPlist}).`,
		);
		expect(calls).toEqual([
			["launchctl", "print", `gui/501/${DEFAULT_AGENT_LABEL}`],
			[box.binary, "status"],
			["launchctl", "bootstrap", "gui/501", defaultPlist],
		]);
		expect(fs.readFileSync(defaultPlist, "utf8")).toContain(`<key>AIRPORT_SERVER_HOME</key>\n\t\t<string>${defaultSrvHome}</string>`);
		const pinnedHome = path.join(box.root, "pinned-srv");
		await serverAgent("on", {
			install: box.install,
			userHome: box.userHome,
			env: { HOME: box.userHome, XDG_STATE_HOME: path.join(box.root, "other-xdg"), AIRPORT_SERVER_URL_FILE: path.join(pinnedHome, "server.url") },
			run,
			sleep: noSleep,
			platform: "darwin",
			uid: 501,
		});
		expect(fs.readFileSync(defaultPlist, "utf8")).toContain(`<key>AIRPORT_SERVER_HOME</key>\n\t\t<string>${pinnedHome}</string>`);
	});

	test("on XML-escapes special characters in paths", async () => {
		const box = sandbox();
		const weirdHome = path.join(box.root, "srv&<home>");
		const run: Run = async cmd => (cmd[1] === "print" || cmd[1] === "status" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" });
		const env = { AIRPORT_SERVER_HOME: weirdHome, ...box.overrides("com.example.a_b-1") };
		await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, sleep: noSleep, platform: "darwin", uid: 501 });
		const plist = fs.readFileSync(path.join(box.agentDir, "com.example.a_b-1.plist"), "utf8");
		expect(plist).toContain(`<string>${path.join(box.root, "srv&amp;&lt;home&gt;")}</string>`);
	});

	test.each([
		["only label", { [AGENT_LABEL_ENV]: "com.example.a" }],
		["only dir", { [AGENT_DIR_ENV]: "/tmp/agents" }],
		["only launchctl", { [AGENT_LAUNCHCTL_ENV]: "/stub/launchctl" }],
		["label and dir", { [AGENT_LABEL_ENV]: "com.example.a", [AGENT_DIR_ENV]: "/tmp/agents" }],
		["label and launchctl", { [AGENT_LABEL_ENV]: "com.example.a", [AGENT_LAUNCHCTL_ENV]: "/stub/launchctl" }],
		["dir and launchctl", { [AGENT_DIR_ENV]: "/tmp/agents", [AGENT_LAUNCHCTL_ENV]: "/stub/launchctl" }],
	])("refuses partial override set (%s) with one line and runs nothing", async (_name, partial) => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		await expect(serverAgent("status", { install: box.install, userHome: box.userHome, env: partial, run, platform: "darwin", uid: 501 })).rejects.toThrow(
			`airport server-agent: ${AGENT_LABEL_ENV}, ${AGENT_DIR_ENV}, and ${AGENT_LAUNCHCTL_ENV} must all be set together`,
		);
		expect(calls).toEqual([]);
	});

	test.each(["../evil", "-bad", ".bad", "a/b", "a b", "com.a&b"])("refuses invalid label %s before running any command", async badLabel => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		await expect(serverAgent("status", { install: box.install, userHome: box.userHome, env: box.overrides(badLabel), run, platform: "darwin", uid: 501 })).rejects.toThrow(
			`airport server-agent: invalid label ${badLabel}`,
		);
		expect(calls).toEqual([]);
	});

	test("on refuses when an external server already answers for the home, and writes nothing", async () => {
		const box = sandbox();
		const run: Run = async (cmd, options) => {
			if (cmd[1] === "print") return { code: 113, stdout: "", stderr: "" };
			if (cmd[0] === box.binary && cmd[1] === "status") {
				expect(options?.env?.AIRPORT_SERVER_HOME).toBe(box.serverHome);
				return { code: 0, stdout: "http://127.0.0.1:7420\n", stderr: "" };
			}
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		await expect(
			serverAgent("on", { install: box.install, userHome: box.userHome, env: { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides() }, run, sleep: noSleep, platform: "darwin", uid: 501 }),
		).rejects.toThrow(`airport server-agent: a server is already running for ${box.serverHome} (http://127.0.0.1:7420) outside launchd: stop it first`);
		expect(fs.existsSync(box.agentDir)).toBe(false);
	});

	test("on refuses missing binary, bootout timeout, and bootstrap failure, keeping plist and saying the agent is off on final failure", async () => {
		const missing = sandbox(false);
		const calls: string[][] = [];
		const noRun: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		await expect(
			serverAgent("on", { install: missing.install, userHome: missing.userHome, env: { AIRPORT_SERVER_HOME: missing.serverHome, ...missing.overrides() }, run: noRun, sleep: noSleep, platform: "darwin", uid: 501 }),
		).rejects.toThrow(`airport server-agent: server binary not installed at ${missing.binary}: install with SERVER=1 first`);
		expect(calls).toEqual([]);

		const bootFail = sandbox(true);
		const failPlist = path.join(bootFail.agentDir, "com.example.airport.test.plist");
		const failRun: Run = async cmd => {
			if (cmd[1] === "print" || cmd[1] === "status") return { code: 1, stdout: "", stderr: "" };
			if (cmd[1] === "bootstrap") return { code: 5, stdout: "", stderr: "bootstrap refused" };
			return { code: 0, stdout: "", stderr: "" };
		};
		await expect(
			serverAgent("on", { install: bootFail.install, userHome: bootFail.userHome, env: { AIRPORT_SERVER_HOME: bootFail.serverHome, ...bootFail.overrides() }, run: failRun, sleep: noSleep, platform: "darwin", uid: 501 }),
		).rejects.toThrow(`airport server-agent: launchctl bootstrap failed (bootstrap refused); plist kept at ${failPlist} and the agent is off`);
		expect(fs.existsSync(failPlist)).toBe(true);

		const stuck = sandbox(true);
		const stuckPlist = path.join(stuck.agentDir, "com.example.airport.test.plist");
		const stuckRun: Run = async cmd => (cmd[1] === "bootout" ? { code: 1, stdout: "", stderr: "busy" } : { code: 0, stdout: "", stderr: "" });
		await expect(
			serverAgent("on", { install: stuck.install, userHome: stuck.userHome, env: { AIRPORT_SERVER_HOME: stuck.serverHome, ...stuck.overrides() }, run: stuckRun, sleep: noSleep, platform: "darwin", uid: 501 }),
		).rejects.toThrow(`airport server-agent: com.example.airport.test did not unload after bootout (busy) (it is still loaded); plist kept at ${stuckPlist}: run \`airport server-agent off\`, then \`on\``);
		expect(fs.existsSync(stuckPlist)).toBe(true);
	});

	test("off removes plist on exit 0, 3, or 113 using overridden launchctl, and keeps plist with launchctl output on other failures", async () => {
		const box = sandbox();
		const plistPath = path.join(box.agentDir, "com.example.airport.test.plist");
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides() };
		const expectedCmd = ["/stub/launchctl", "bootout", "gui/501/com.example.airport.test"];

		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(plistPath, "<plist/>");
		const failCalls: string[][] = [];
		await expect(
			serverAgent("off", {
				install: box.install,
				userHome: box.userHome,
				env,
				run: async cmd => {
					failCalls.push(cmd);
					return { code: 1, stdout: "", stderr: "permission denied" };
				},
				platform: "darwin",
				uid: 501,
			}),
		).rejects.toThrow("airport server-agent: launchctl bootout failed: permission denied");
		expect(failCalls).toEqual([expectedCmd]);
		expect(fs.existsSync(plistPath)).toBe(true);

		for (const code of [0, 3, 113]) {
			fs.writeFileSync(plistPath, "<plist/>");
			const calls: string[][] = [];
			expect(
				await serverAgent("off", {
					install: box.install,
					userHome: box.userHome,
					env,
					run: async cmd => {
						calls.push(cmd);
						return { code, stdout: "", stderr: "" };
					},
					platform: "darwin",
					uid: 501,
				}),
			).toBe("Server agent off: com.example.airport.test.");
			expect(calls).toEqual([expectedCmd]);
			expect(fs.existsSync(plistPath)).toBe(false);
		}
	});

	test("status reports plist, launchctl print, and airport-server status for up (with and without health commit), down, and missing binary", async () => {
		const box = sandbox();
		const plistPath = path.join(box.agentDir, "custom.label.plist");
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(plistPath, "<plist/>");
		const env = { AIRPORT_SERVER_HOME: box.serverHome, ...box.overrides("custom.label") };

		const upRun: Run = async (cmd, options) => {
			if (cmd[0] === "/stub/launchctl" && cmd[1] === "print") return { code: 0, stdout: "state = running\n", stderr: "" };
			if (cmd[0] === box.binary && cmd[1] === "status") {
				expect(options?.env?.AIRPORT_SERVER_HOME).toBe(box.serverHome);
				return { code: 0, stdout: "http://127.0.0.1:7420\n", stderr: "" };
			}
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		const healthFetch = async (input: string | URL | Request) => {
			expect(String(input)).toBe("http://127.0.0.1:7420/api/v1/health");
			return new Response(JSON.stringify({ status: "ok", commit: "abcdef1234567890" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		expect(await serverAgent("status", { install: box.install, userHome: box.userHome, env, run: upRun, fetch: healthFetch, platform: "darwin", uid: 501 })).toBe(
			["label: custom.label", `plist: installed (${plistPath})`, "agent: loaded", "server: up (http://127.0.0.1:7420, build abcdef1)"].join("\n"),
		);

		const failingFetch = async () => {
			throw new Error("connection refused");
		};
		expect(await serverAgent("status", { install: box.install, userHome: box.userHome, env, run: upRun, fetch: failingFetch, platform: "darwin", uid: 501 })).toBe(
			["label: custom.label", `plist: installed (${plistPath})`, "agent: loaded", "server: up (http://127.0.0.1:7420)"].join("\n"),
		);

		fs.rmSync(plistPath);
		const downRun: Run = async cmd => {
			if (cmd[0] === "/stub/launchctl") return { code: 113, stdout: "", stderr: "not found" };
			if (cmd[0] === box.binary && cmd[1] === "status") return { code: 1, stdout: "", stderr: "server is not running\n" };
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		expect(await serverAgent("status", { install: box.install, userHome: box.userHome, env, run: downRun, fetch: failingFetch, platform: "darwin", uid: 501 })).toBe(
			["label: custom.label", `plist: absent (${plistPath})`, "agent: not loaded", "server: down (server is not running)"].join("\n"),
		);

		const noBin = sandbox(false);
		expect(
			await serverAgent("status", {
				install: noBin.install,
				userHome: noBin.userHome,
				env: { AIRPORT_SERVER_HOME: noBin.serverHome, ...noBin.overrides(DEFAULT_AGENT_LABEL) },
				run: async () => ({ code: 113, stdout: "", stderr: "" }),
				fetch: failingFetch,
				platform: "darwin",
				uid: 501,
			}),
		).toBe([`label: ${DEFAULT_AGENT_LABEL}`, `plist: absent (${path.join(noBin.agentDir, `${DEFAULT_AGENT_LABEL}.plist`)})`, "agent: not loaded", `server: not installed (${noBin.binary})`].join("\n"));
	});

	test("restart checks launchctl print and runs kickstart -k when the agent is loaded", async () => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		const out = await serverAgent("restart", { install: box.install, userHome: box.userHome, env: box.overrides(), run, platform: "darwin", uid: 501 });
		expect(out).toBe("Server agent restarted: com.example.airport.test.");
		expect(calls).toEqual([
			["/stub/launchctl", "print", "gui/501/com.example.airport.test"],
			["/stub/launchctl", "kickstart", "-k", "gui/501/com.example.airport.test"],
		]);
	});

	test("restart refuses without calling kickstart when the agent is not loaded", async () => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 113, stdout: "", stderr: "Could not find service" };
		};
		const err = await serverAgent("restart", { install: box.install, userHome: box.userHome, env: box.overrides(), run, platform: "darwin", uid: 501 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AirportError);
		expect((err as AirportError).message).toBe("airport server-agent: com.example.airport.test is not loaded: run `airport server-agent on` to start it");
		expect(calls).toEqual([["/stub/launchctl", "print", "gui/501/com.example.airport.test"]]);
	});

	test("restart reports launchctl print failure on non-not-loaded exit codes", async () => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 1, stdout: "", stderr: "domain unavailable\n" };
		};
		const err = await serverAgent("restart", { install: box.install, userHome: box.userHome, env: box.overrides(), run, platform: "darwin", uid: 501 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AirportError);
		expect((err as AirportError).message).toBe("airport server-agent: launchctl print failed: domain unavailable");
		expect(calls).toEqual([["/stub/launchctl", "print", "gui/501/com.example.airport.test"]]);
	});

	test("restart reports launchctl kickstart failure with stderr", async () => {
		const box = sandbox();
		const run: Run = async cmd => {
			if (cmd[1] === "print") return { code: 0, stdout: "state = running\n", stderr: "" };
			if (cmd[1] === "kickstart") return { code: 1, stdout: "", stderr: "permission denied\n" };
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		const err = await serverAgent("restart", { install: box.install, userHome: box.userHome, env: box.overrides(), run, platform: "darwin", uid: 501 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AirportError);
		expect((err as AirportError).message).toBe("airport server-agent: launchctl kickstart failed: permission denied");
	});

	test.each(["on", "off", "restart", "status"] as const)("off macOS, server-agent %s refuses with one line and runs nothing", async action => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		const err = await serverAgent(action, { install: box.install, userHome: box.userHome, env: box.overrides(), run, platform: "linux", uid: 1000 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AirportError);
		expect((err as AirportError).message).toBe("airport server-agent: only supported on macOS");
		expect(calls).toEqual([]);
	});
});
