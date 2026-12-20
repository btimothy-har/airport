import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

function makeGitCheckout(): { dir: string; shortSha: string } {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-git-")));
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
	const gitEnv = {
		...process.env,
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	for (const args of [
		["init", "-q"],
		["add", "prompts/templates/FLIGHT_TEMPLATE.md"],
		["commit", "-q", "-m", "init"],
	]) {
		const res = spawnSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" });
		if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	}
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, env: gitEnv, encoding: "utf8" }).stdout.trim();
	return { dir, shortSha: head.slice(0, 7) };
}

function targetInCheckout(target: CliTarget, checkout: string): CliTarget {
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
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-safety-")));
	tempDirs.push(root);
	const herdrHome = path.join(root, "herdr");
	const state = path.join(root, "state");
	const userHome = path.join(root, "user");
	const xdgBin = path.join(root, "xdg-bin");
	const stubBin = path.join(root, "stub-bin");
	const fakeServer = path.join(root, "fake-airport-server");

	for (const d of [path.join(herdrHome, "layouts"), userHome, stubBin]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(
		path.join(herdrHome, "layouts", "main.json"),
		JSON.stringify({ id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] }),
	);
	fs.writeFileSync(path.join(herdrHome, "keys.json"), `${JSON.stringify({ global: { "cmd-n": "space.new" } }, null, 2)}\n`);
	fs.writeFileSync(fakeServer, "#!/bin/sh\necho fake-server\n", { mode: 0o755 });
	fs.writeFileSync(
		path.join(stubBin, "herdr-app"),
		[
			"#!/bin/sh",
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
	fs.writeFileSync(path.join(stubBin, "hc"), '#!/bin/sh\necho \'{"terminals":[]}\'\n', { mode: 0o755 });

	return { root, herdrHome, state, userHome, xdgBin, stubBin, fakeServer };
}

function runCmd(cmd: string[], env: Record<string, string>, cwd: string) {
	const res = spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: "utf8" });
	return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

afterAll(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describeCli("airport install safety and wrapper execution", target => {
	test("git checkout prints dev (<sha>), links XDG_BIN_HOME or HOME/.local/bin, wrapper runs version, and missing agent folder prints note", () => {
		const { dir: checkout, shortSha } = makeGitCheckout();
		const cli = targetInCheckout(target, checkout);
		const sb = makeSandbox();

		// 1. Real git checkout with XDG_BIN_HOME links into XDG_BIN_HOME and prints dev (<sha>).
		const basePath = `${sb.stubBin}:${path.dirname(process.execPath)}:${sb.xdgBin}:/usr/bin:/bin`;
		const first = runCmd(
			[...cli.cmd, "install", sb.herdrHome, "--server", sb.fakeServer],
			{
				PATH: basePath,
				HOME: sb.userHome,
				XDG_BIN_HOME: sb.xdgBin,
				AIRPORT_HOME: sb.state,
				PI_CODING_AGENT_DIR: path.join(sb.root, "omp-agent"),
			},
			checkout,
		);
		expect(first.stderr).toBe("");
		expect(first.code).toBe(0);
		expect(first.stdout).toContain(`Installed the airport dev (${shortSha}) into ${path.join(sb.herdrHome, "airport")}`);
		expect(fs.readlinkSync(path.join(sb.xdgBin, "airport"))).toBe(path.join(sb.herdrHome, "airport", "airport"));

		// 2. Installed wrapper actually runs the installed program and prints the installed build.
		const wrapper = path.join(sb.herdrHome, "airport", "airport");
		const ver = runCmd([wrapper, "version"], { PATH: basePath, HOME: sb.userHome }, sb.root);
		expect(ver.stderr).toBe("");
		expect(ver.code).toBe(0);
		expect(ver.stdout).toBe(`dev (${shortSha})\n`);

		// 3. Without XDG_BIN_HOME, links into $HOME/.local/bin/airport.
		const sbHomeBin = makeSandbox();
		const homeBinPath = `${sbHomeBin.stubBin}:${path.dirname(process.execPath)}:${path.join(sbHomeBin.userHome, ".local", "bin")}:/usr/bin:/bin`;
		const second = runCmd(
			[...cli.cmd, "install", sbHomeBin.herdrHome, "--server", sbHomeBin.fakeServer],
			{
				PATH: homeBinPath,
				HOME: sbHomeBin.userHome,
				AIRPORT_HOME: sbHomeBin.state,
				PI_CODING_AGENT_DIR: path.join(sbHomeBin.root, "omp-agent"),
			},
			checkout,
		);
		expect(second.stderr).toBe("");
		expect(second.code).toBe(0);
		expect(fs.readlinkSync(path.join(sbHomeBin.userHome, ".local", "bin", "airport"))).toBe(
			path.join(sbHomeBin.herdrHome, "airport", "airport"),
		);

		// 4. With no PI_CODING_AGENT_DIR and empty HOME, prints the no-agent-folder note.
		const sbNoAgent = makeSandbox();
		const noAgentPath = `${sbNoAgent.stubBin}:${path.dirname(process.execPath)}:${sbNoAgent.xdgBin}:/usr/bin:/bin`;
		const third = runCmd(
			[...cli.cmd, "install", sbNoAgent.herdrHome, "--server", sbNoAgent.fakeServer],
			{
				PATH: noAgentPath,
				HOME: "",
				XDG_BIN_HOME: sbNoAgent.xdgBin,
				AIRPORT_HOME: sbNoAgent.state,
			},
			checkout,
		);
		expect(third.stderr).toBe("");
		expect(third.code).toBe(0);
		expect(third.stdout).toContain(
			"extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid",
		);
	}, 30_000);
});
