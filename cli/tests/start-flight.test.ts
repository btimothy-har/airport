import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const tempDirs: string[] = [];
afterEach(async () => {
	await cleanupCliFixtures();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): CliTarget {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-start-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin", "airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { name: "rust", cmd: [bin] };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { name: "ts", cmd: [process.execPath, "-e", code, "--"] };
}

describeCli("airport start", target => {
	test("enforces guards, missing arg, unknown flight, and running-flight refusal", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const liveTerm = f.world.shell(f.repo);
		f.world.setState(liveTerm, "live", "idle");
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", {
			label: "alpha", folder: f.repo, space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
		});
		await admin.agents.upsertFlight("sp1", "kestrel-10", {
			id: "kestrel-10", title: "Fix parser", charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: liveTerm, launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "wt/kestrel-10", base: "refs/heads/main" },
		});

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const runStart = (args: string[], extra: Record<string, string> = {}) =>
			f.run(target, ["start", ...args], { env: { ...env, ...extra } });

		expect((await runStart(["kestrel-10"], { AIRPORT_FLIGHT: "owl-1" })).stderr).toBe("flights do not change the tower\n");
		expect((await runStart(["kestrel-10"], { OMPCODE: "1" })).stderr).toBe("start is refused in an agent's shell: use the flight tool\n");
		expect((await runStart([])).stderr).toBe("start needs flight\n");
		expect((await runStart([""])).stderr).toBe("start needs flight\n");
		expect((await runStart(["missing-1"])).stderr).toBe("no flight missing-1\n");
		const running = await runStart(["kestrel-10"]);
		expect(running.code).toBe(1);
		expect(running.stderr).toBe(`flight kestrel-10 is already running as ${liveTerm}\n`);
	}, 30_000);

	test("restarts ended flight continued when copy exists, and remade when copy is gone, reporting released and assigned tickets", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const endedTerm = f.world.shell(f.repo);
		f.world.setState(endedTerm, "finished", "idle");
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", {
			label: "alpha", folder: f.repo, space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
		});
		const customWt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-start-wt-")));
		tempDirs.push(customWt);
		await admin.places.set({ folder: f.placeKey, worktree_folder: customWt });

		// Existing worktree folder (with .git entry) -> continued start.
		const existingCopy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-start-copy-")));
		tempDirs.push(existingCopy);
		fs.writeFileSync(path.join(existingCopy, ".git"), "gitdir: ../.git/worktrees/x\n");
		await admin.agents.upsertFlight("sp1", "kestrel-10", {
			id: "kestrel-10", title: "Fix parser", charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: endedTerm, launched: 1000,
			copy: { kind: "full", path: existingCopy, branch: "wt/kestrel-10", base: "refs/heads/main" },
		});
		// Claimed ticket goes back in queue; assigned-only ticket is reported.
		const claimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Claimed", body: "body" });
		await admin.tickets.postUpdate(claimed.id, { state: "ready", text: "ready" });
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "kestrel-10", terminal_key: endedTerm });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await pilot.tickets.postUpdate(claimed.id, { state: "claimed", text: "working" });
		const assigned = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Assigned", body: "body" });
		await admin.tickets.postUpdate(assigned.id, { state: "ready", text: "ready" });
		await admin.tickets.assign(assigned.id, { terminal_key: endedTerm, text: "take it" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const wrapped = withTempInstall(target);

		const cont = await f.run(wrapped, ["start", "kestrel-10"], { env });
		expect(cont.code).toBe(0);
		expect(cont.stderr).toBe("");
		const contLines = cont.stdout.trim().split("\n");
		expect(contLines[0]).toMatch(new RegExp(`^started kestrel-10 again as .+ in ${existingCopy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
		expect(contLines[1]).toBe(`Back in the queue: #${claimed.id}`);
		expect(contLines[2]).toBe(`Assigned to its earlier session and not claimed: #${assigned.id}: assign them again`);

		// Remove the copy folder and mark the new terminal finished -> remade start.
		const afterCont = (await admin.agents.listFlights("sp1")).find(fl => fl.id === "kestrel-10")!;
		f.world.setState(afterCont.terminal, "finished", "idle");
		fs.rmSync(existingCopy, { recursive: true, force: true });

		const remade = await f.run(wrapped, ["start", "kestrel-10"], { env });
		expect(remade.code).toBe(0);
		expect(remade.stderr).toBe("");
		const remadeLines = remade.stdout.trim().split("\n");
		expect(remadeLines[0]).toMatch(/^started kestrel-10 again as .+ in /);
		expect(remadeLines[1]).toContain(`Its working copy ${existingCopy} was gone: made `);
		expect(remadeLines[1]).toContain("; the branches stay in the repository");
		const afterRemade = (await admin.agents.listFlights("sp1")).find(fl => fl.id === "kestrel-10")!;
		expect(afterRemade.copy.path.startsWith(customWt)).toBe(true);
	}, 45_000);

	test("refuses start in a workspace with no tower yet", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const t = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const res = await f.run(target, ["start", "kestrel-10"], { env: { HC_TERMINAL_ID: t } });
		expect(res.code).toBe(1);
		expect(res.stderr).toBe("this workspace has no tower yet\n");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.calls.filter(c => c[0] === "hc" && c[1] === "send")).toEqual([]);
		expect(await admin.agents.listTowers()).toEqual([]);
	}, 20_000);
});
