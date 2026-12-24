import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..", "..");
const basePath = process.env.PATH ?? "/usr/bin:/bin";
const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeScratchDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function runMake(args: string[], env: Record<string, string>, stdin?: string) {
	const res = Bun.spawnSync(["make", ...args], {
		cwd: repoRoot,
		env,
		stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: res.exitCode,
		stdout: new TextDecoder().decode(res.stdout),
		stderr: new TextDecoder().decode(res.stderr),
	};
}

describe("Makefile default target and install guard", () => {
	test("bare make and nested include with no target print help and leave HERDR_HOME untouched", () => {
		const herdrHome = makeScratchDir("airport-make-default-");
		const env = { PATH: basePath, HOME: herdrHome, HERDR_HOME: herdrHome };

		const bare = runMake([], env);
		expect(bare.code).toBe(0);
		expect(bare.stderr).toBe("");
		expect(bare.stdout).toContain("Usage: make <target>");
		expect(bare.stdout).toContain("airport");
		expect(fs.readdirSync(herdrHome)).toEqual([]);

		const nested = runMake(["-f", "-"], env, "include Makefile\n");
		expect(nested.code).toBe(0);
		expect(nested.stderr).toBe("");
		expect(nested.stdout).toContain("Usage: make <target>");
		expect(fs.readdirSync(herdrHome)).toEqual([]);
	});
	test("make airport refuses inside an airport session when HERDR_HOME is not given explicitly", () => {
		const scratchHome = makeScratchDir("airport-make-guard-");

		const refused = runMake(["-j2", "airport"], { PATH: basePath, HOME: scratchHome, AIRPORT_ROLE: "flight" });
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain("pass HERDR_HOME=<dir> explicitly");
		expect(fs.readdirSync(scratchHome)).toEqual([]);

		const refusedEmpty = runMake(
			["airport", "HERDR_HOME="],
			{ PATH: basePath, HOME: scratchHome, AIRPORT_ROLE: "flight" },
		);
		expect(refusedEmpty.code).not.toBe(0);
		expect(refusedEmpty.stderr).toContain("pass HERDR_HOME=<dir> explicitly");

		const allowedCli = runMake(
			["-n", "airport", `HERDR_HOME=${scratchHome}`],
			{ PATH: basePath, HOME: scratchHome, AIRPORT_ROLE: "flight" },
		);
		expect(allowedCli.code).toBe(0);
		expect(allowedCli.stderr).toBe("");
		expect(fs.readdirSync(scratchHome)).toEqual([]);

		const allowedEnv = runMake(
			["-n", "airport"],
			{ PATH: basePath, HOME: scratchHome, HERDR_HOME: scratchHome, AIRPORT_ROLE: "controller" },
		);
		expect(allowedEnv.code).toBe(0);
		expect(allowedEnv.stderr).toBe("");
		expect(fs.readdirSync(scratchHome)).toEqual([]);

		const allowedOutsideSession = runMake(["-n", "airport"], { PATH: basePath, HOME: scratchHome });
		expect(allowedOutsideSession.code).toBe(0);
		expect(allowedOutsideSession.stderr).toBe("");
		expect(fs.readdirSync(scratchHome)).toEqual([]);
	});
});
