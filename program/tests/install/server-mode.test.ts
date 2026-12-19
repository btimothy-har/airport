import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readBuild, readServerBuild } from "../../../core/host/build.ts";
import type { Run } from "../../../core/host/run.ts";
import { checkoutWithTemplates } from "../../../testing/templates.ts";
import { install } from "../../install/install.ts";
import { AGENT_DIR_ENV, AGENT_LABEL_ENV, AGENT_LAUNCHCTL_ENV } from "../../install/server-agent.ts";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const MAIN = {
	id: "root",
	type: "row",
	children: [{ id: "work", type: "column", children: [] }],
};

const SOURCE = checkoutWithTemplates();

const FOUND: Record<string, string> = { hc: "/opt/h/bin/hc", "herdr-app": "/opt/h/bin/herdr-app", git: "/usr/bin/git" };
const BUILD = { version: "0.2.0", commit: "0123456789abcdef" };
const tools = () => ({ bun: process.execPath, which: (name: string): string | null => FOUND[name] ?? null, build: BUILD });

function sandbox() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-srv-install-")));
	tempDirs.push(root);
	const home = path.join(root, "herdr");
	const state = path.join(root, "state");
	const userHome = path.join(root, "user");
	const agentDir = path.join(root, "agents");
	fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
	fs.mkdirSync(userHome, { recursive: true });
	fs.writeFileSync(path.join(home, "layouts", "main.json"), JSON.stringify(MAIN));
	const run: Run = async cmd => {
		if (cmd[1] === "status") return { code: 0, stdout: JSON.stringify({ layout: "main", space: null, tab: null }), stderr: "" };
		if (cmd[2] === "layout.clone") {
			fs.writeFileSync(path.join(home, "layouts", "airport.json"), JSON.stringify(MAIN));
			return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
		}
		return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
	};
	const fakeServer = (name = "airport-server", body = "#!/bin/sh\necho server\n"): string => {
		const file = path.join(root, name);
		fs.writeFileSync(file, body, { mode: 0o644 });
		return file;
	};
	return { root, home, state, userHome, agentDir, run, fakeServer };
}

describe("server mode install", () => {
	test("--server lays bin/airport-server with mode 0755, unsets AIRPORT_SERVER_URL, and exports AIRPORT_SERVER_URL_FILE without AIRPORT_SERVER_HOME for default home", async () => {
		const s = sandbox();
		const srcServer = s.fakeServer();
		const defaultSrvHome = path.join(s.userHome, ".local", "state", "airport-server");
		const res = await install(s.home, SOURCE, { ...tools(), server: srcServer, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome });
		const laid = path.join(s.home, "airport", "bin", "airport-server");
		expect(res.mode).toBe("server");
		expect(res.previousMode).toBeUndefined();
		expect(res.keptServer).toBe(false);
		expect(res.replacedServer).toBe(false);
		expect(res.serverUrlFile).toBe(path.join(defaultSrvHome, "server.url"));
		expect(res.written).toContain(laid);
		expect(fs.readFileSync(laid, "utf8")).toBe(fs.readFileSync(srcServer, "utf8"));
		expect(fs.statSync(laid).mode & 0o777).toBe(0o755);
		const lines = fs.readFileSync(path.join(s.home, "airport", "airport"), "utf8").split("\n");
		expect(lines[1]).toBe("unset AIRPORT_SERVER_URL");
		expect(lines[2]).toBe(`export HERDR_APP_HOME='${s.home}' AIRPORT_HOME='${s.state}' AIRPORT_SERVER_URL_FILE='${path.join(defaultSrvHome, "server.url")}'`);
	});

	test("--server with non-default server home (relative AIRPORT_SERVER_HOME or XDG_STATE_HOME) exports both AIRPORT_SERVER_URL_FILE and resolved AIRPORT_SERVER_HOME", async () => {
		const s = sandbox();
		const srcServer = s.fakeServer();
		const customSrvHome = path.join(s.root, "srv-home");
		const xdgState = path.join(s.root, "xdg");

		const relative = path.relative(process.cwd(), customSrvHome);
		await install(s.home, SOURCE, { ...tools(), server: srcServer, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome, AIRPORT_SERVER_HOME: relative });
		expect(fs.readFileSync(path.join(s.home, "airport", "airport"), "utf8").split("\n")[2]).toBe(
			`export HERDR_APP_HOME='${s.home}' AIRPORT_HOME='${s.state}' AIRPORT_SERVER_URL_FILE='${path.join(customSrvHome, "server.url")}' AIRPORT_SERVER_HOME='${customSrvHome}'`,
		);

		await install(s.home, SOURCE, { ...tools(), server: srcServer, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome, XDG_STATE_HOME: xdgState });
		const xdgSrvHome = path.join(xdgState, "airport-server");
		expect(fs.readFileSync(path.join(s.home, "airport", "airport"), "utf8").split("\n")[2]).toBe(
			`export HERDR_APP_HOME='${s.home}' AIRPORT_HOME='${s.state}' AIRPORT_SERVER_URL_FILE='${path.join(xdgSrvHome, "server.url")}' AIRPORT_SERVER_HOME='${xdgSrvHome}'`,
		);
	});

	test("plain install keeps server mode (with quoted home wrapper round-trip) and bin/airport-server; --server again reports replacedServer", async () => {
		const s = sandbox();
		const srvHome = path.join(s.root, "srv'home");
		const v1 = s.fakeServer("srv-v1", "#!/bin/sh\necho v1\n");
		const v2 = s.fakeServer("srv-v2", "#!/bin/sh\necho v2\n");
		const laid = path.join(s.home, "airport", "bin", "airport-server");
		const wrapperPath = path.join(s.home, "airport", "airport");

		await install(s.home, SOURCE, { ...tools(), server: v1, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome, AIRPORT_SERVER_HOME: srvHome });
		const firstWrapper = fs.readFileSync(wrapperPath, "utf8");

		// Plain install with no server env vars still keeps the recorded server mode, exact wrapper, and binary.
		const kept = await install(s.home, SOURCE, { ...tools(), userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome });
		expect(kept.mode).toBe("server");
		expect(kept.previousMode).toBe("server");
		expect(kept.keptServer).toBe(true);
		expect(kept.replacedServer).toBe(false);
		expect(kept.serverUrlFile).toBe(path.join(srvHome, "server.url"));
		expect(fs.readFileSync(wrapperPath, "utf8")).toBe(firstWrapper);
		expect(fs.readFileSync(laid, "utf8")).toBe("#!/bin/sh\necho v1\n");

		// Re-installing with --server replaces the binary and sets replacedServer.
		const rebuilt = await install(s.home, SOURCE, { ...tools(), server: v2, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome, AIRPORT_SERVER_HOME: srvHome });
		expect(rebuilt.replacedServer).toBe(true);
		expect(rebuilt.keptServer).toBe(false);
		expect(fs.readFileSync(laid, "utf8")).toBe("#!/bin/sh\necho v2\n");
	});

	test("--local refuses before touching files while the login agent plist exists, and otherwise removes bin/airport-server, unsets server vars, and leaves legacy airport.db untouched", async () => {
		const s = sandbox();
		fs.mkdirSync(s.state, { recursive: true });
		const legacyDb = path.join(s.state, "airport.db");
		fs.writeFileSync(legacyDb, "legacy-data");
		const srvHome = path.join(s.root, "srv-home");
		const srcServer = s.fakeServer();
		const env = { AIRPORT_HOME: s.state, HOME: s.userHome, AIRPORT_SERVER_HOME: srvHome, [AGENT_DIR_ENV]: s.agentDir, [AGENT_LABEL_ENV]: "com.example.test", [AGENT_LAUNCHCTL_ENV]: "stub-launchctl" };
		await install(s.home, SOURCE, { ...tools(), server: srcServer, userHome: s.userHome }, s.run, env);
		const laid = path.join(s.home, "airport", "bin", "airport-server");
		const versionFile = path.join(s.home, "airport", "version");
		fs.mkdirSync(s.agentDir, { recursive: true });
		const plist = path.join(s.agentDir, "com.example.test.plist");
		fs.writeFileSync(plist, "<plist/>");

		await expect(install(s.home, SOURCE, { ...tools(), local: true, userHome: s.userHome }, s.run, env)).rejects.toThrow(
			"airport install: the server login agent is still installed: run `airport server-agent off` first",
		);
		expect(fs.existsSync(laid)).toBe(true);
		expect(fs.existsSync(versionFile)).toBe(true);

		fs.rmSync(plist);
		const back = await install(s.home, SOURCE, { ...tools(), local: true, userHome: s.userHome }, s.run, env);
		expect(back.mode).toBe("local");
		expect(back.previousMode).toBe("server");
		expect(fs.existsSync(laid)).toBe(false);
		const lines = fs.readFileSync(path.join(s.home, "airport", "airport"), "utf8").split("\n");
		expect(lines[1]).toBe("unset AIRPORT_SERVER_URL AIRPORT_SERVER_URL_FILE AIRPORT_SERVER_HOME");
		expect(lines[2]).toBe(`export HERDR_APP_HOME='${s.home}' AIRPORT_HOME='${s.state}'`);
		expect(fs.readFileSync(legacyDb, "utf8")).toBe("legacy-data");
	});

	test("refuses --server + --local together, missing server binary, or AIRPORT_SERVER_HOME inside program (including via symlink to non-existent folder) before removing version", async () => {
		const s = sandbox();
		await install(s.home, SOURCE, { ...tools(), userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, HOME: s.userHome });
		const versionFile = path.join(s.home, "airport", "version");
		const srcServer = s.fakeServer();

		await expect(install(s.home, SOURCE, { ...tools(), server: srcServer, local: true, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state })).rejects.toThrow(
			"airport install: cannot take both --server and --local",
		);
		expect(fs.existsSync(versionFile)).toBe(true);

		const missing = path.join(s.root, "no-such-server");
		await expect(install(s.home, SOURCE, { ...tools(), server: missing, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state })).rejects.toThrow(
			`airport install: server binary not found: ${missing}`,
		);
		expect(fs.existsSync(versionFile)).toBe(true);

		const link = path.join(s.root, "link-into-program");
		fs.symlinkSync(path.join(s.home, "airport"), link);
		for (const inside of [path.join(s.home, "airport", "srv"), path.join(link, "nonexistent", "srv")]) {
			await expect(install(s.home, SOURCE, { ...tools(), server: srcServer, userHome: s.userHome }, s.run, { AIRPORT_HOME: s.state, AIRPORT_SERVER_HOME: inside })).rejects.toThrow(
				`airport install: AIRPORT_SERVER_HOME is inside ${path.join(s.home, "airport")}: its files would be deleted`,
			);
			expect(fs.existsSync(versionFile)).toBe(true);
		}
	});

	test("--server records server-version, plain install preserves it across program updates, --server updates it, and --local deletes it", async () => {
		const s = sandbox();
		const srcServer = s.fakeServer();
		const program = path.join(s.home, "airport");
		const versionFile = path.join(program, "version");
		const serverVersionFile = path.join(program, "server-version");
		const env = { AIRPORT_HOME: s.state, HOME: s.userHome, [AGENT_DIR_ENV]: s.agentDir, [AGENT_LABEL_ENV]: "com.example.test", [AGENT_LAUNCHCTL_ENV]: "stub-launchctl" };
		const buildA = { version: "dev", commit: "aaaaaaa1111111" };
		const buildB = { version: "dev", commit: "bbbbbbb2222222" };

		await install(s.home, SOURCE, { ...tools(), build: buildA, server: srcServer, userHome: s.userHome }, s.run, env);
		expect(fs.readFileSync(serverVersionFile, "utf8")).toBe("dev aaaaaaa1111111\n");
		expect(readServerBuild(program)).toEqual(buildA);

		await install(s.home, SOURCE, { ...tools(), build: buildB, userHome: s.userHome }, s.run, env);
		expect(fs.readFileSync(versionFile, "utf8")).toBe("dev bbbbbbb2222222\n");
		expect(readBuild(program)).toEqual(buildB);
		expect(fs.readFileSync(serverVersionFile, "utf8")).toBe("dev aaaaaaa1111111\n");
		expect(readServerBuild(program)).toEqual(buildA);

		await install(s.home, SOURCE, { ...tools(), build: buildB, server: srcServer, userHome: s.userHome }, s.run, env);
		expect(fs.readFileSync(serverVersionFile, "utf8")).toBe("dev bbbbbbb2222222\n");
		expect(readServerBuild(program)).toEqual(buildB);

		await install(s.home, SOURCE, { ...tools(), build: buildB, local: true, userHome: s.userHome }, s.run, env);
		expect(fs.existsSync(serverVersionFile)).toBe(false);
		expect(readServerBuild(program)).toBeUndefined();
	});
});
