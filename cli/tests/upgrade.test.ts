import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, resolveCliTargets } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describeCli("airport upgrade", target => {
	test("refuses controller and flight sessions before any install check", async () => {
		const f = await createCliFixture();
		for (const role of ["controller", "flight"]) {
			expect(await f.run(target, ["upgrade"], { env: { AIRPORT_ROLE: role } })).toEqual({
				code: 1,
				stdout: "",
				stderr: "airport upgrade runs in a terminal of yours, not in a controller's or flight's session\n",
			});
		}
	});

	test("refuses when not run from an installed airport, and treats empty AIRPORT_ROLE as unset", async () => {
		const f = await createCliFixture();
		expect(await f.run(target, ["upgrade"], { env: { AIRPORT_ROLE: "" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport upgrade: run it from an installed airport: <herdr home>/airport/airport upgrade\n",
		});
	});
});

describe("Rust upgrade installed layout", () => {
	const rustBin = resolveCliTargets().targets.find(t => t.name === "rust")?.cmd[0];

	test.skipIf(!rustBin)("refuses dev/missing/bad version before curl, upgrades via stub curl, and forwards script exit code", async () => {
		const f = await createCliFixture();
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-upgrade-spec-")));
		tempDirs.push(root);
		const home = path.join(root, "home"), install = path.join(home, "airport");
		const binDir = path.join(install, "bin"), stubBin = path.join(root, "stub-bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.mkdirSync(stubBin, { recursive: true });
		const cliCopy = path.join(binDir, "airport");
		fs.copyFileSync(rustBin!, cliCopy);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		const curlLog = path.join(root, "curl.log"), scriptRan = path.join(root, "script.ran");
		fs.writeFileSync(
			path.join(stubBin, "curl"),
			`#!/bin/sh\necho "$*" >> '${curlLog}'\nprintf '#!/bin/sh\\nversion=%s\\necho "ran:$1" >> %s\\nexit %s\\n\\n200' "\${STUB_VER:-0.2.0}" '${scriptRan}' "\${STUB_EXIT:-0}"\n`,
			{ mode: 0o755 },
		);
		const runInstalled = (args: string[], extra: Record<string, string> = {}) =>
			f.run({ name: "rust", cmd: [cliCopy] }, args, { env: { PATH: `${stubBin}:/usr/bin:/bin`, ...extra } });

		expect(await runInstalled(["upgrade"])).toEqual({ code: 1, stdout: "", stderr: "airport upgrade: this install has no version (an install that stopped short): run it again with --force to install a release\n" });
		fs.writeFileSync(path.join(install, "version"), "dev 0123456789abcdef\n");
		expect(await runInstalled(["upgrade"])).toEqual({ code: 1, stdout: "", stderr: "airport upgrade: this is a development install (dev (0123456)): run it again with --force to replace it with a release\n" });
		expect(await runInstalled(["upgrade", "main", "--force"])).toEqual({ code: 1, stdout: "", stderr: "airport upgrade: not a version: main (one looks like 0.2.0)\n" });
		expect(fs.existsSync(curlLog)).toBe(false);

		fs.writeFileSync(path.join(install, "version"), "0.1.0 0123456789abcdef\n");
		expect(await runInstalled(["upgrade"], { STUB_VER: "0.2.0", STUB_EXIT: "3" })).toEqual({ code: 3, stdout: "Upgrading the airport from 0.1.0 (0123456) to 0.2.0.\n", stderr: "" });
		expect(fs.readFileSync(scriptRan, "utf8")).toBe(`ran:${home}\n`);
		expect(fs.readFileSync(curlLog, "utf8")).toBe("-q -sSL --max-time 30 -w \n%{http_code} -- https://github.com/btimothy-har/airport/releases/latest/download/install.sh\n");

		fs.writeFileSync(path.join(install, "version"), "0.2.0 0123456789abcdef\n");
		fs.rmSync(scriptRan);
		expect(await runInstalled(["upgrade"], { STUB_VER: "0.2.0" })).toEqual({ code: 0, stdout: "The airport is at 0.2.0 already.\n", stderr: "" });
		expect(fs.existsSync(scriptRan)).toBe(false);
	});
});
