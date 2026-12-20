import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

export function makeInstallCheckout(tempDirs: string[], opts: { gitInit?: boolean } = {}): { dir: string; shortSha?: string } {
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
	if (!opts.gitInit) return { dir };

	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	const gitOpts = { cwd: dir, env: gitEnv, encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], timeout: 20_000 };
	for (const args of [
		["init", "-q"],
		["add", "prompts/templates/FLIGHT_TEMPLATE.md"],
		["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
	]) {
		const res = spawnSync("git", args, gitOpts);
		if (res.signal) throw new Error(`git ${args.join(" ")} killed by ${res.signal}`);
		if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	}
	const headRes = spawnSync("git", ["rev-parse", "HEAD"], gitOpts);
	if (headRes.signal || headRes.status !== 0) throw new Error(`git rev-parse failed: ${headRes.stderr}`);
	return { dir, shortSha: headRes.stdout.trim().slice(0, 7) };
}

export function targetInInstallCheckout(target: CliTarget, checkout: string): CliTarget {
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

export function makeInstallSandbox(tempDirs: string[]) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-install-spec-")));
	tempDirs.push(root);
	const herdrHome = path.join(root, "herdr");
	const state = path.join(root, "state");
	const userHome = path.join(root, "user");
	const xdgBin = path.join(root, "xdg-bin");
	const xdgState = path.join(root, "xdg-state");
	const stubBin = path.join(root, "stub-bin");
	const herdrLog = path.join(root, "herdr.log");
	const fakeServer = path.join(root, "fake-airport-server");

	for (const d of [path.join(herdrHome, "layouts"), userHome, xdgState, stubBin]) fs.mkdirSync(d, { recursive: true });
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
	fs.writeFileSync(path.join(stubBin, "hc"), '#!/bin/sh\necho \'{"terminals":[]}\'\n', { mode: 0o755 });

	const env = (extra: Record<string, string> = {}): Record<string, string> => ({
		PATH: `${stubBin}:${path.dirname(process.execPath)}:${xdgBin}:/usr/bin:/bin`,
		HOME: userHome,
		XDG_BIN_HOME: xdgBin,
		XDG_STATE_HOME: xdgState,
		AIRPORT_HOME: state,
		PI_CODING_AGENT_DIR: path.join(root, "omp-agent"),
		...extra,
	});

	return { root, herdrHome, state, userHome, xdgBin, xdgState, stubBin, herdrLog, fakeServer, env };
}

export function runInstallCmd(cmd: string[], env: Record<string, string>, cwd: string) {
	const res = spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: "utf8", timeout: 20_000 });
	if (res.signal) throw new Error(`command timed out or killed by ${res.signal}: ${cmd.join(" ")}`);
	return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}
