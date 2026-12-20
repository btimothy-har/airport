import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const mkTemp = (tag: string): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `airport-choose-spec-${tag}-`)));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withRustInstall(target: CliTarget): CliTarget {
	if (target.name !== "rust") return target;
	const install = mkTemp("install");
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/CONTROLLER_TEMPLATE.md"), "controller of {{label}}\n{{scope}}\n");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { name: "rust", cmd: [bin] };
}

function writeStubYazi(binDir: string, pickedPath: string): void {
	fs.writeFileSync(
		path.join(binDir, "yazi"),
		`#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--chooser-file" ]; then out="$2"; shift 2; continue; fi
	shift
done
printf '%s\\n' "${pickedPath}" > "$out"
`,
		{ mode: 0o755 },
	);
}

describeCli("airport choose giving a tower CLI specs", target => {
	test("choose yazi opens a git repo workspace with tower tab, companion shell and focus, refuses a held folder, prints plain-folder text, and wraps made-without-tower errors", async () => {
		const f = await createCliFixture({ server: true });
		const runTarget = withRustInstall(target);
		const bin = path.join(path.dirname(f.repo), "bin");

		// 1. Git repository: space.new, tower tab, companion shell, focus.
		writeStubYazi(bin, f.repo);
		expect(await f.run(runTarget, ["choose", "yazi"])).toEqual({
			code: 0,
			stdout: "",
			stderr: "",
		});
		const created = f.world.spaces.find(s => s.folder === f.repo);
		expect(created).toBeDefined();
		const towerTab = created!.tabs.find(t => t.name === "tower");
		expect(towerTab).toBeDefined();
		expect(towerTab!.terminals.length).toBeGreaterThanOrEqual(2);
		expect(f.world.shown).toMatchObject({ space: created!.id, tab: towerTab!.id });
		expect(f.world.calls.some(c => c[0] === "herdr-app" && c[1] === "do" && c[2] === "space.new")).toBe(true);
		expect(f.world.calls.some(c => c[0] === "herdr-app" && c[1] === "do" && c[2] === "pane.focus")).toBe(true);

		// 2. Folder held by the live tower: refuses before space.new and leaves no second workspace.
		const spacesBeforeHeld = f.world.spaces.length;
		const held = await f.run(runTarget, ["choose", "yazi"], { stdin: "\n" });
		expect(held.code).toBe(1);
		expect(held.stderr).toContain("this folder's tower is already open in workspace");
		expect(f.world.spaces.length).toBe(spacesBeforeHeld);

		// 3. Plain folder: prints the plain-folder line with no tower tab.
		const plain = mkTemp("plain");
		writeStubYazi(bin, plain);
		const plainRes = await f.run(runTarget, ["choose", "yazi"]);
		expect(plainRes.code).toBe(0);
		expect(plainRes.stdout).toContain("is plain omp, not an airport");
		const plainSpace = f.world.spaces.find(s => s.folder === plain);
		expect(plainSpace?.tabs.some(t => t.name === "tower") ?? false).toBe(false);

		// 4. Failure after space.new (fail tab.new): wraps error with "made without its tower".
		const repo2 = mkTemp("repo2");
		Bun.spawnSync(["git", "init", "-q", "-b", "main", repo2]);
		writeStubYazi(bin, repo2);
		f.world.fail.set("tab.new", "tab.new boom");
		const wrapped = await f.run(runTarget, ["choose", "yazi"], { stdin: "\n" });
		expect(wrapped.code).toBe(1);
		expect(wrapped.stderr).toContain("tab.new boom");
		expect(wrapped.stderr).toContain("was made without its tower: run airport open tower in it");
	}, 15_000);
});
