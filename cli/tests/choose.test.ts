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

function writeStubYazi(binDir: string, pickedPath: string, cwdOut?: string): void {
	const recordCwd = cwdOut ? `pwd > ${JSON.stringify(cwdOut)}\n` : "";
	fs.writeFileSync(
		path.join(binDir, "yazi"),
		`#!/bin/sh
${recordCwd}out=""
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
		const cwdFile = path.join(path.dirname(f.repo), "yazi.cwd");
		writeStubYazi(bin, f.repo, cwdFile);
		expect(await f.run(runTarget, ["choose", "yazi"])).toEqual({
			code: 0,
			stdout: "",
			stderr: "",
		});
		expect(fs.realpathSync(fs.readFileSync(cwdFile, "utf8").trim())).toBe(fs.realpathSync(f.repo));
		const created = f.world.spaces.find(s => s.folder === f.repo);
		expect(created).toBeDefined();
		const towerTab = created!.tabs.find(t => t.name === "tower");
		expect(towerTab).toBeDefined();
		expect(towerTab!.terminals.length).toBeGreaterThanOrEqual(2);
		expect(f.world.shown).toMatchObject({ space: created!.id, tab: towerTab!.id });
		expect(f.world.calls.some(c => c[0] === "herdr-app" && c[1] === "do" && c[2] === "space.new")).toBe(true);
		expect(f.world.calls.some(c => c[0] === "herdr-app" && c[1] === "do" && c[2] === "pane.focus")).toBe(true);

		// 2. Folder held by the live tower: refuses before space.new with exact stderr and leaves no second workspace.
		const spacesBeforeHeld = f.world.spaces.length;
		const held = await f.run(runTarget, ["choose", "yazi"], { stdin: "\n" });
		expect(held).toEqual({
			code: 1,
			stdout: "",
			stderr: `this folder's tower is already open in workspace ${created!.id} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${f.placeKey}\` in a plain terminal)\nPress any key to close.\n`,
		});
		expect(f.world.spaces.length).toBe(spacesBeforeHeld);

		// 3. Plain folder: prints exact plain-folder text with no tower tab.
		const plain = mkTemp("plain");
		writeStubYazi(bin, plain);
		const plainRes = await f.run(runTarget, ["choose", "yazi"]);
		expect(plainRes).toEqual({
			code: 0,
			stdout: `${plain} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one. A plain omp session is open there.\n`,
			stderr: "",
		});
		const plainSpace = f.world.spaces.find(s => s.folder === plain);
		expect(plainSpace?.tabs.some(t => t.name === "tower") ?? false).toBe(false);

		// 4. Failure after space.new before controller saved (fail tab.new): exact "made without its tower" stderr.
		const repo2 = mkTemp("repo2");
		Bun.spawnSync(["git", "init", "-q", "-b", "main", repo2]);
		writeStubYazi(bin, repo2);
		f.world.fail.set("tab.new", "tab.new boom");
		const wrapped = await f.run(runTarget, ["choose", "yazi"], { stdin: "\n" });
		f.world.fail.clear();
		const sp2 = f.world.spaces.find(s => s.folder === repo2);
		expect(sp2).toBeDefined();
		expect(wrapped).toEqual({
			code: 1,
			stdout: "",
			stderr: `herdr-app tab.new failed: tab.new boom; the workspace ${sp2!.id} was made without its tower: run airport open tower in it\nPress any key to close.\n`,
		});

		// 5. Failure after controller saved (fail pane.split:down): exact "made with an incomplete tower layout" stderr.
		const repo3 = mkTemp("repo3");
		Bun.spawnSync(["git", "init", "-q", "-b", "main", repo3]);
		writeStubYazi(bin, repo3);
		f.world.fail.set("pane.split:down", "split boom");
		const incomplete = await f.run(runTarget, ["choose", "yazi"], { stdin: "\n" });
		f.world.fail.clear();
		const sp3 = f.world.spaces.find(s => s.folder === repo3);
		expect(sp3).toBeDefined();
		expect(incomplete).toEqual({
			code: 1,
			stdout: "",
			stderr: `herdr-app pane.split failed: split boom; the workspace ${sp3!.id} was made with an incomplete tower layout: run airport open tower in it\nPress any key to close.\n`,
		});
	}, 20_000);
});
