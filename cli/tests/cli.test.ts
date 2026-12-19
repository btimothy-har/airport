import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { main } from "../../program/cli/cli.ts";
import { cleanTempDirs, harness } from "../../testing/cli.ts";
import { resolveCliTargets } from "../../testing/cli-spec.ts";

const ROOT = path.resolve(import.meta.dir, "../..");

afterAll(cleanTempDirs);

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

describe("Rust airport CLI parity with the TypeScript command", () => {
	const { targets } = resolveCliTargets();
	const tsCmd = targets.find(t => t.name === "ts")!.cmd;
	const rustBin = targets.find(t => t.name === "rust")?.cmd[0];

	test("unknown and missing commands print the exact same usage line and exit 1", () => {
		expect(rustBin).toBeDefined();
		for (const args of [[], ["nope"], ["plan"], ["land", "a"], ["Status"], ["STATUS"], ["statusx"], ["--json"], ["--help"], [""]]) {
			const ts = runCmd([...tsCmd, ...args]);
			const rust = runCmd([rustBin!, ...args]);
			expect(rust.code).toBe(ts.code);
			expect(rust.code).toBe(1);
			expect(rust.stdout).toBe(ts.stdout);
			expect(rust.stderr).toBe(ts.stderr);
		}
	});

	test("version prints the exact same output with and without recorded version files, and ignores version without the wrapper", async () => {
		expect(rustBin).toBeDefined();
		const cases: [string | undefined, string][] = [
			["0.2.0 0123456789abcdef\n", "0.2.0 (0123456)"],
			["dev\n", "dev (unknown)"],
			[undefined, "none (no version file)"],
		];
		for (const [text, expected] of cases) {
			const h = harness(() => ({}));
			const binDir = path.join(h.io.install, "bin");
			fs.mkdirSync(binDir, { recursive: true });
			const binCopy = path.join(binDir, "airport");
			fs.copyFileSync(rustBin!, binCopy);
			fs.writeFileSync(path.join(h.io.install, "airport"), "#!/bin/sh\n");
			if (text !== undefined) {
				fs.writeFileSync(path.join(h.io.install, "version"), text);
			}
			expect(await main(["version"], h.io)).toBe(0);
			const rust = runCmd([binCopy, "version"]);
			expect(rust.code).toBe(0);
			expect(rust.stderr).toBe("");
			expect(rust.stdout).toBe(`${h.out.join("\n")}\n`);
			expect(rust.stdout).toBe(`${expected}\n`);
		}

		// Without the `<install>/airport` wrapper, a neighbouring version file is ignored.
		const h = harness(() => ({}));
		const binDir = path.join(h.io.install, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const binCopy = path.join(binDir, "airport");
		fs.copyFileSync(rustBin!, binCopy);
		fs.writeFileSync(path.join(h.io.install, "version"), "9.9.9 deadbeef\n");
		const uninstalled = runCmd([binCopy, "version"]);
		expect(uninstalled.code).toBe(0);
		expect(uninstalled.stdout).toBe("none (no version file)\n");
	});
});
