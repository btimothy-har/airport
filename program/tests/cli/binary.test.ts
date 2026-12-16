import { CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE } from "../../../core/host/templates.ts";
import { payload, templates } from "../../install/payload.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "cli");

const run = async (cmd: string[], env: Record<string, string | undefined>) => {
	const child = Bun.spawn(cmd, { cwd: os.tmpdir(), env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { stdout, stderr, code };
};

test("the compiled program carries the built flight prompt template and prints the version and commit it was built with, wherever it runs", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-binary-"));
	try {
		const program = path.join(dir, "airport");
		const built = await run([process.execPath, "build", "--compile", path.join(SOURCE_DIR, "binary.ts"), "--outfile", program], { ...process.env, AIRPORT_VERSION: "1.2.3", AIRPORT_COMMIT: "0123456789abcdef" });
		if (built.code !== 0) throw new Error(`bun build --compile ended with ${built.code}: ${built.stderr}`);
		// What it prints was fixed when it was compiled: its own environment names neither.
		const ran = await run([program, "version"], { ...process.env, AIRPORT_VERSION: "", AIRPORT_COMMIT: "" });
		expect(ran.stdout).toBe("1.2.3 (0123456)\n");
		expect(ran.code).toBe(0);
		expect(fs.readFileSync(program).toString("latin1")).toMatch(/Generated from omp \d/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test("a compile with no omp reachable fails instead of building a program without the template", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-binary-"));
	// A fresh home: a companion omp install in the real one must not satisfy the build.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-binary-home-"));
	try {
		const built = await run([process.execPath, "build", "--compile", path.join(SOURCE_DIR, "binary.ts"), "--outfile", path.join(dir, "airport")], { ...process.env, HOME: home, PATH: path.dirname(process.execPath), OMP_PACKAGE: undefined });
		expect(built.code).not.toBe(0);
		expect(built.stderr).toContain("system prompt build failed");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	}
}, 60_000);

test("templates() answers the built flight template under the path install picks it from, and payload() does not carry it but carries the controller's template", () => {
	const built = templates();
	expect(Object.keys(built)).toEqual([FLIGHT_TEMPLATE]);
	expect(built[FLIGHT_TEMPLATE]?.startsWith("{# Generated from omp")).toBe(true);
	expect(built[FLIGHT_TEMPLATE]?.split("\n")).toContain("# Your work");
	expect(Object.keys(payload()).filter(file => file in built)).toEqual([]);
	expect(payload()[CONTROLLER_TEMPLATE]?.split("\n")).toContain("⁂ Who you are");
}, 60_000);
