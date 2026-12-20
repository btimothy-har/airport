import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveRustCliBin } from "../../testing/cli-spec.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runCmd(cmd: string[], env: Record<string, string | undefined> = {}): { code: number; stdout: string; stderr: string } {
	const merged: Record<string, string> = {};
	for (const [k, v] of Object.entries({ ...process.env, ...env })) {
		if (v !== undefined) merged[k] = v;
	}
	const res = Bun.spawnSync(cmd, { cwd: ROOT, env: merged, stdout: "pipe", stderr: "pipe" });
	return {
		code: res.exitCode,
		stdout: res.stdout.toString("utf8"),
		stderr: res.stderr.toString("utf8"),
	};
}

describe("Rust airport CLI usage and version", () => {
	const rustBin = resolveRustCliBin();

	test("unknown and missing commands print usage and exit 1", () => {
		const expectedUsage =
			"usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade | park | version\n";
		for (const args of [[], ["nope"], ["plan"], ["land", "a"], ["Status"], ["STATUS"], ["statusx"], ["--json"], ["--help"], [""]]) {
			const rust = runCmd([rustBin!, ...args]);
			expect(rust.code).toBe(1);
			expect(rust.stdout).toBe("");
			expect(rust.stderr).toBe(expectedUsage);
		}
	});

	test("version prints recorded version files and ignores version without the wrapper", () => {
		const cases: [string | undefined, string][] = [
			["0.2.0 0123456789abcdef\n", "0.2.0 (0123456)"],
			["dev\n", "dev (unknown)"],
			[undefined, "none (no version file)"],
		];
		for (const [text, expected] of cases) {
			const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-cli-ver-")));
			tempDirs.push(install);
			const binDir = path.join(install, "bin");
			fs.mkdirSync(binDir, { recursive: true });
			const binCopy = path.join(binDir, "airport");
			fs.copyFileSync(rustBin!, binCopy);
			fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n");
			if (text !== undefined) fs.writeFileSync(path.join(install, "version"), text);
			const rust = runCmd([binCopy, "version"]);
			expect(rust.code).toBe(0);
			expect(rust.stderr).toBe("");
			expect(rust.stdout).toBe(`${expected}\n`);
		}

		// Without the `<install>/airport` wrapper, a neighbouring version file is ignored.
		const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-cli-ver-")));
		tempDirs.push(install);
		const binDir = path.join(install, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const binCopy = path.join(binDir, "airport");
		fs.copyFileSync(rustBin!, binCopy);
		fs.writeFileSync(path.join(install, "version"), "9.9.9 deadbeef\n");
		const uninstalled = runCmd([binCopy, "version"]);
		expect(uninstalled.code).toBe(0);
		expect(uninstalled.stdout).toBe("none (no version file)\n");
	});
});
