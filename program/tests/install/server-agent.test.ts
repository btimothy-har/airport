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
			AIRPORT_SERVER_DB_PATH: path.join(box.root, "custom.db"),
		};
		const plistPath = path.join(box.agentDir, "com.example.airport.test.plist");

		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: com.example.airport.test (${plistPath}).`,
		);
		expect(await serverAgent("on", { install: box.install, userHome: box.userHome, env, run, platform: "darwin", uid: 501 })).toBe(
			`Server agent on: com.example.airport.test (${plistPath}).`,
		);

		expect(calls.map(c => c.cmd)).toEqual([
			["launchctl", "bootout", "gui/501/com.example.airport.test"],
			["launchctl", "bootstrap", "gui/501", plistPath],
			["launchctl", "bootout", "gui/501/com.example.airport.test"],
			["launchctl", "bootstrap", "gui/501", plistPath],
		]);
		const plist = fs.readFileSync(plistPath, "utf8");
		expect(plist).toContain("<string>com.example.airport.test</string>");
		expect(plist).toContain(`<string>${box.binary}</string>\n\t\t<string>serve</string>`);
		expect(plist).toContain(`<key>AIRPORT_SERVER_HOME</key>\n\t\t<string>${box.serverHome}</string>`);
		expect(plist).toContain("<key>AIRPORT_BIND</key>\n\t\t<string>127.0.0.1:0</string>");
		expect(plist).toContain(`<key>AIRPORT_SERVER_DB_PATH</key>\n\t\t<string>${path.join(box.root, "custom.db")}</string>`);
		expect(plist).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(plist).toContain("<key>KeepAlive</key>\n\t<true/>");
		expect(plist).toContain(`<key>StandardOutPath</key>\n\t<string>${path.join(box.serverHome, "server.log")}</string>`);
		expect(fs.statSync(box.serverHome).mode & 0o777).toBe(0o700);
		expect(fs.existsSync(path.join(box.userHome, "Library"))).toBe(false);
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
		await expect(
			serverAgent("on", { install: present.install, userHome: present.userHome, env: { AIRPORT_SERVER_HOME: present.serverHome, [AGENT_DIR_ENV]: present.agentDir }, run, platform: "darwin", uid: 501 }),
		).rejects.toThrow("airport server-agent: launchctl bootstrap failed: bootstrap refused");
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
