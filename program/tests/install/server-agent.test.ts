import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Run } from "../../../core/host/run.ts";
import { AirportError } from "../../../core/store/store.ts";
import { AGENT_DIR_ENV, AGENT_LABEL_ENV, DEFAULT_AGENT_LABEL, serverAgent } from "../../install/server-agent.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sandbox(withBinary = true): { root: string; install: string; userHome: string; serverHome: string; agentDir: string; binary: string } {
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
	return { root, install, userHome, serverHome, agentDir, binary };
}

describe("server-agent", () => {
	test("on writes the launchd plist, runs launchctl bootout and bootstrap, and is idempotent", async () => {
		const box = sandbox();
		const calls: { cmd: string[]; env?: Record<string, string> }[] = [];
		const run: Run = async (cmd, options) => {
			calls.push({ cmd, env: options?.env });
			if (cmd[0] === "launchctl" && cmd[1] === "bootout") return { code: calls.length === 1 ? 3 : 0, stdout: "", stderr: "" };
			if (cmd[0] === "launchctl" && cmd[1] === "bootstrap") return { code: 0, stdout: "", stderr: "" };
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		const env = {
			AIRPORT_SERVER_HOME: box.serverHome,
			[AGENT_LABEL_ENV]: "com.example.airport.test",
			[AGENT_DIR_ENV]: box.agentDir,
			AIRPORT_BIND: "127.0.0.1:0",
		};
		const plistPath = path.join(box.agentDir, "com.example.airport.test.plist");

		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: com.example.airport.test (${plistPath}).`,
		);
		const updatedEnv = { ...env, AIRPORT_BIND: "127.0.0.1:7421" };
		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env: updatedEnv, run, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: com.example.airport.test (${plistPath}).`,
		);

		expect(calls.map(c => c.cmd)).toEqual([
			["launchctl", "bootout", "gui/501/com.example.airport.test"],
			["launchctl", "bootstrap", "gui/501", plistPath],
			["launchctl", "bootout", "gui/501/com.example.airport.test"],
			["launchctl", "bootstrap", "gui/501", plistPath],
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

	test("on uses default LaunchAgents folder and HOME server home when overrides are absent, and pins to AIRPORT_SERVER_URL_FILE when set", async () => {
		const box = sandbox();
		const run: Run = async () => ({ code: 0, stdout: "", stderr: "" });
		const defaultPlist = path.join(box.userHome, "Library", "LaunchAgents", `${DEFAULT_AGENT_LABEL}.plist`);
		const defaultSrvHome = path.join(box.userHome, ".local", "state", "airport-server");
		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env: { HOME: box.userHome }, run, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: ${DEFAULT_AGENT_LABEL} (${defaultPlist}).`,
		);
		expect(fs.readFileSync(defaultPlist, "utf8")).toContain(`<key>AIRPORT_SERVER_HOME</key>\n\t\t<string>${defaultSrvHome}</string>`);

		const pinnedHome = path.join(box.root, "pinned-srv");
		await serverAgent("on", {
			install: box.install,
			userHome: box.userHome,
			env: { HOME: box.userHome, XDG_STATE_HOME: path.join(box.root, "other-xdg"), AIRPORT_SERVER_URL_FILE: path.join(pinnedHome, "server.url") },
			run,
			platform: "darwin",
			uid: 501,
		});
		expect(fs.readFileSync(defaultPlist, "utf8")).toContain(`<key>AIRPORT_SERVER_HOME</key>\n\t\t<string>${pinnedHome}</string>`);
	});

	test("on XML-escapes special characters in label and paths", async () => {
		const box = sandbox();
		const weirdHome = path.join(box.root, "srv&<home>");
		const run: Run = async () => ({ code: 0, stdout: "", stderr: "" });
		const env = {
			AIRPORT_SERVER_HOME: weirdHome,
			[AGENT_LABEL_ENV]: "com.example.a&b",
			[AGENT_DIR_ENV]: box.agentDir,
		};
		await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 });
		const plist = fs.readFileSync(path.join(box.agentDir, "com.example.a&b.plist"), "utf8");
		expect(plist).toContain("<string>com.example.a&amp;b</string>");
		expect(plist).toContain(`<string>${path.join(box.root, "srv&amp;&lt;home&gt;")}</string>`);
	});

	test("on refuses when the server binary is missing or launchctl bootstrap fails", async () => {
		const missing = sandbox(false);
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 1, stdout: "", stderr: "bootstrap refused" };
		};
		const env = { AIRPORT_SERVER_HOME: missing.serverHome, [AGENT_DIR_ENV]: missing.agentDir };
		await expect(serverAgent("on", { install: missing.install, userHome: missing.userHome, env, run, platform: "darwin", uid: 501 })).rejects.toThrow(
			`airport server-agent: server binary not installed at ${missing.binary}: install with SERVER=1 first`,
		);
		expect(calls).toEqual([]);
		expect(fs.existsSync(missing.agentDir)).toBe(false);

		const present = sandbox(true);
		const failedPlist = path.join(present.agentDir, `${DEFAULT_AGENT_LABEL}.plist`);
		await expect(
			serverAgent("on", { install: present.install, userHome: present.userHome, env: { AIRPORT_SERVER_HOME: present.serverHome, [AGENT_DIR_ENV]: present.agentDir }, run, platform: "darwin", uid: 501 }),
		).rejects.toThrow("airport server-agent: launchctl bootstrap failed: bootstrap refused");
		expect(fs.existsSync(failedPlist)).toBe(false);
	});

	test("off unloads and removes the plist and is idempotent when already absent", async () => {
		const box = sandbox();
		const plistPath = path.join(box.agentDir, `${DEFAULT_AGENT_LABEL}.plist`);
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(plistPath, "<plist/>");
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: calls.length === 1 ? 0 : 3, stdout: "", stderr: "" };
		};
		const env = { AIRPORT_SERVER_HOME: box.serverHome, [AGENT_DIR_ENV]: box.agentDir };

		expect(await serverAgent("off", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 })).toBe(`Server agent off: ${DEFAULT_AGENT_LABEL}.`);
		expect(fs.existsSync(plistPath)).toBe(false);
		expect(await serverAgent("off", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 })).toBe(`Server agent off: ${DEFAULT_AGENT_LABEL}.`);
		expect(calls).toEqual([
			["launchctl", "bootout", `gui/501/${DEFAULT_AGENT_LABEL}`],
			["launchctl", "bootout", `gui/501/${DEFAULT_AGENT_LABEL}`],
		]);
	});

	test("status reports plist, launchctl print, and airport-server status for up, down, and missing binary", async () => {
		const box = sandbox();
		const plistPath = path.join(box.agentDir, "custom.label.plist");
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(plistPath, "<plist/>");
		const env = { AIRPORT_SERVER_HOME: box.serverHome, [AGENT_LABEL_ENV]: "custom.label", [AGENT_DIR_ENV]: box.agentDir };

		const upRun: Run = async (cmd, options) => {
			if (cmd[0] === "launchctl" && cmd[1] === "print") return { code: 0, stdout: "state = running\n", stderr: "" };
			if (cmd[0] === box.binary && cmd[1] === "status") {
				expect(options?.env?.AIRPORT_SERVER_HOME).toBe(box.serverHome);
				return { code: 0, stdout: "http://127.0.0.1:7420\n", stderr: "" };
			}
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		expect(await serverAgent("status", { install: box.install, userHome: box.userHome, env, run: upRun, platform: "darwin", uid: 501 })).toBe(
			[`label: custom.label`, `plist: installed (${plistPath})`, "agent: loaded", "server: up (http://127.0.0.1:7420)"].join("\n"),
		);

		fs.rmSync(plistPath);
		const downRun: Run = async cmd => {
			if (cmd[0] === "launchctl") return { code: 113, stdout: "", stderr: "not found" };
			if (cmd[0] === box.binary && cmd[1] === "status") return { code: 1, stdout: "", stderr: "server is not running\n" };
			throw new Error(`unexpected command: ${cmd.join(" ")}`);
		};
		expect(await serverAgent("status", { install: box.install, userHome: box.userHome, env, run: downRun, platform: "darwin", uid: 501 })).toBe(
			[`label: custom.label`, `plist: absent (${plistPath})`, "agent: not loaded", "server: down (server is not running)"].join("\n"),
		);

		const noBin = sandbox(false);
		expect(
			await serverAgent("status", {
				install: noBin.install,
				userHome: noBin.userHome,
				env: { AIRPORT_SERVER_HOME: noBin.serverHome, [AGENT_DIR_ENV]: noBin.agentDir },
				run: async () => ({ code: 113, stdout: "", stderr: "" }),
				platform: "darwin",
				uid: 501,
			}),
		).toBe([`label: ${DEFAULT_AGENT_LABEL}`, `plist: absent (${path.join(noBin.agentDir, `${DEFAULT_AGENT_LABEL}.plist`)})`, "agent: not loaded", `server: not installed (${noBin.binary})`].join("\n"));
	});

	test.each(["on", "off", "status"] as const)("off macOS, server-agent %s refuses with one line and runs nothing", async action => {
		const box = sandbox();
		const calls: string[][] = [];
		const run: Run = async cmd => {
			calls.push(cmd);
			return { code: 0, stdout: "", stderr: "" };
		};
		const err = await serverAgent(action, { install: box.install, userHome: box.userHome, env: { [AGENT_DIR_ENV]: box.agentDir }, run, platform: "linux", uid: 1000 }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AirportError);
		expect((err as AirportError).message).toBe("airport server-agent: only supported on macOS");
		expect(calls).toEqual([]);
	});
});
