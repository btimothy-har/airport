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

test("a compiled program installs from its unpacked payload including client/", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-binary-install-"));
	try {
		const program = path.join(dir, "airport");
		const built = await run([process.execPath, "build", "--compile", path.join(SOURCE_DIR, "binary.ts"), "--outfile", program], { ...process.env, AIRPORT_VERSION: "1.2.3", AIRPORT_COMMIT: "0123456789abcdef" });
		if (built.code !== 0) throw new Error(`bun build --compile ended with ${built.code}: ${built.stderr}`);
		const herdr = path.join(dir, "herdr");
		const state = path.join(dir, "state");
		const bin = path.join(dir, "bin");
		const home = path.join(dir, "home");
		const agent = path.join(dir, "agent");
		const stub = path.join(dir, "stub");
		const tmp = path.join(dir, "tmp");
		for (const folder of [path.join(herdr, "layouts"), bin, home, agent, stub, tmp]) fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(herdr, "layouts", "main.json"), JSON.stringify({ id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] }));
		fs.writeFileSync(path.join(stub, "hc"), '#!/bin/sh\necho \'{"terminals":[]}\'\n', { mode: 0o755 });
		fs.writeFileSync(path.join(stub, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		fs.writeFileSync(
			path.join(stub, "herdr-app"),
			'#!/bin/sh\nif [ "$1" = "status" ]; then echo \'{"layout":"main","space":null,"tab":null}\'; exit 0; fi\nif [ "$1" = "do" ] && [ "$2" = "layout.clone" ]; then cp "$HERDR_APP_HOME/layouts/main.json" "$HERDR_APP_HOME/layouts/airport.json"; echo \'{"ok":true}\'; exit 0; fi\necho \'{"ok":true}\'\n',
			{ mode: 0o755 },
		);
		const ran = await run([program, "install", herdr], {
			PATH: `${stub}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
			HOME: home,
			TMPDIR: tmp,
			AIRPORT_HOME: state,
			XDG_BIN_HOME: bin,
			PI_CODING_AGENT_DIR: agent,
		});
		expect(ran.stderr).toBe("");
		expect(ran.code).toBe(0);
		expect(fs.existsSync(path.join(herdr, "airport", "client", "index.ts"))).toBe(true);
		expect(fs.existsSync(path.join(herdr, "airport", "client", "schema.d.ts"))).toBe(true);
		expect(fs.existsSync(path.join(herdr, "airport", "bin", "airport"))).toBe(true);
		expect(fs.readFileSync(path.join(herdr, "airport", "version"), "utf8")).toBe("1.2.3 0123456789abcdef\n");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);
