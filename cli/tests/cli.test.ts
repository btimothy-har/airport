import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../../program/cli/cli.ts";
import { cleanTempDirs, harness } from "../../testing/cli.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const RUST_BIN = process.env.AIRPORT_CLI_BIN ?? path.join(ROOT, "target/debug/airport");
const TS_CLI = path.join(ROOT, "program/cli/cli.ts");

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

describe("Rust airport CLI parity with existing TypeScript command", () => {
	test("unknown and missing commands print the exact same usage line and exit 1", () => {
		for (const args of [[], ["nope"], ["plan"], ["Status"], ["--json"], ["--help"]]) {
			const ts = runCmd(["bun", TS_CLI, ...args]);
			const rust = runCmd([RUST_BIN, ...args]);
			expect(rust.code).toBe(ts.code);
			expect(rust.code).toBe(1);
			expect(rust.stdout).toBe(ts.stdout);
			expect(rust.stderr).toBe(ts.stderr);
		}
	});

	test("version prints the exact same output with no version file and with recorded version files", async () => {
		const tsNoFile = runCmd(["bun", TS_CLI, "version"]);
		const rustNoFile = runCmd([RUST_BIN, "version"], { AIRPORT_INSTALL_DIR: undefined });
		expect(rustNoFile).toEqual(tsNoFile);
		expect(rustNoFile.stdout).toBe("none (no version file)\n");

		const cases: [string | undefined, string][] = [
			["0.2.0 0123456789abcdef\n", "0.2.0 (0123456)"],
			["dev\n", "dev (unknown)"],
			[undefined, "none (no version file)"],
		];
		try {
			for (const [text, expected] of cases) {
				const h = harness(() => ({}));
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-cli-parity-"));
				try {
					if (text !== undefined) {
						fs.writeFileSync(path.join(h.io.install, "version"), text);
						fs.writeFileSync(path.join(dir, "version"), text);
					}
					expect(await main(["version"], h.io)).toBe(0);
					const rust = runCmd([RUST_BIN, "version"], { AIRPORT_INSTALL_DIR: dir });
					expect(rust.code).toBe(0);
					expect(rust.stderr).toBe("");
					expect(rust.stdout).toBe(`${h.out.join("\n")}\n`);
					expect(rust.stdout).toBe(`${expected}\n`);
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
		} finally {
			cleanTempDirs();
		}
	});
});
