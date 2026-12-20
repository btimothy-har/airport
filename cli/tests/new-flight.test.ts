import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): { target: CliTarget; install: string } {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-new-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts/templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts/templates/FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin/airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { target: { name: "rust", cmd: [bin] }, install };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { target: { name: "ts", cmd: [process.execPath, "-e", code, "--"] }, install };
}

describeCli("airport new", target => {
	test("enforces guards, stdin JSON shape, validation order, and repo refusals", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
		});
		await admin.agents.upsertFlight("sp1", "existing", {
			id: "existing",
			title: "Old",
			charter: "Old",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: "t9",
			launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "wt/1", base: "refs/heads/main" },
		});
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "T", body: "B" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "ready" });
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "retired-10", terminal_key: "t8" });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotMint.token_file });
		await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "taking it" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const runNew = (stdin: string, extra: Record<string, string> = {}) =>
			f.run(target, ["new"], { env: { ...env, ...extra }, stdin });

		expect((await runNew("{}", { AIRPORT_FLIGHT: "owl-1" })).stderr).toBe("flights do not change the tower\n");
		expect((await runNew("{}", { OMPCODE: "1" })).stderr).toBe("new is refused in an agent's shell: use the flight tool\n");

		const cases: [string, string][] = [
			["not json", "new needs JSON on stdin: {id?, title, charter, repo?, effort?}\n"],
			[JSON.stringify({ id: "BAD", title: "", charter: "" }), 'flight id "BAD" must match ^[a-z][a-z0-9-]{0,23}$\n'],
			[JSON.stringify({ id: "tower", title: "T", charter: "C" }), "flight tower: tower is a word of the airport (tower, airport, flight, controller, ticket): give another name, or leave the name out for a callsign\n"],
			[JSON.stringify({ id: "existing", title: "", charter: "" }), "flight existing exists already\n"],
			[JSON.stringify({ id: "retired-10", title: "T", charter: "C" }), "flight retired-10: a closed flight of this tower had that name and still holds open tickets: give another name, or leave the name out for a callsign\n"],
			[JSON.stringify({ id: "a", title: "   \n\t\u0085 ", charter: "" }), "flight a: title must be one line of 1-80 characters\n"],
			[JSON.stringify({ id: "a", title: "T", charter: "  \u00a0 " }), "flight a: charter must be 1-8000 characters\n"],
			[JSON.stringify({ id: "a", title: "T", charter: "C", effort: "max" }), "flight a: effort must be lo, med or hi\n"],
			[JSON.stringify({ id: "a", title: "T", charter: "C", repo: "missing" }), "flight a: missing names no folder, or a bare repository\n"],
		];
		for (const [stdin, expectedErr] of cases) {
			const res = await runNew(stdin);
			expect(res.code).toBe(1);
			expect(res.stderr).toBe(expectedErr);
		}
		expect(f.world.runs()).toEqual([]);
	}, 30_000);

	test("launches a new flight, picks a callsign, honors place settings, and rolls back on early exit or still-running", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
		});

		const customWt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-new-wt-")));
		tempDirs.push(customWt);
		await admin.places.set({ folder: f.placeKey, worktree_folder: customWt });
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const wrapped = withTempInstall(target);

		// 1. Happy path with picked callsign and normalized title.
		const created = await f.run(wrapped.target, ["new"], {
			env,
			stdin: JSON.stringify({ title: "  Fix\tparser\u0085now ", charter: "Ship it", effort: "hi" }),
		});
		expect(created.code).toBe(0);
		expect(created.stderr).toBe("");
		const flights = await admin.agents.listFlights("sp1");
		expect(flights.length).toBe(1);
		const fl = flights[0];
		expect(fl.id).toMatch(/^[a-z]+-\d{2}$/);
		expect(fl.title).toBe("Fix parser now");
		expect(fl.effort).toBe("hi");
		expect(created.stdout).toBe(`started ${fl.id} · Fix parser now as ${fl.terminal}\n`);
		expect(fs.existsSync(fl.copy.path)).toBe(true);
		expect(path.dirname(fl.copy.path)).toBe(customWt);
		expect(f.world.runs()[0].argv[2]).toContain("--model=@slow");

		// 2. Early exit rolls back: terminal ended, flight not recorded, working copy removed.
		f.world.nextWait = { reason: "exit", ended: true, exit_code: 4 };
		const early = await f.run(wrapped.target, ["new"], {
			env,
			stdin: JSON.stringify({ id: "early-99999", title: "Boom", charter: "Fail fast" }),
		});
		expect(early.code).toBe(1);
		expect(early.stderr).toBe("flight early-99999 did not start (exit 4)\n");
		expect((await admin.agents.listFlights("sp1")).map(x => x.id)).toEqual([fl.id]);
		expect(fs.readdirSync(customWt)).toEqual([path.basename(fl.copy.path)]);

		// 3. hc wait failure + hc kill failure -> still-running keeps the working copy on disk.
		f.world.failHc("wait", "internal", "slow");
		f.world.failHc("kill", "denied", "no");
		const stuck = await f.run(wrapped.target, ["new"], {
			env,
			stdin: JSON.stringify({ id: "stuck-99999", title: "Stuck", charter: "Stay" }),
		});
		expect(stuck.code).toBe(1);
		expect(stuck.stderr).toContain("may still run: it could not be ended (hc kill failed: no); end it in Herdr");
		expect((await admin.agents.listFlights("sp1")).map(x => x.id)).toEqual([fl.id]);
		expect(fs.readdirSync(customWt).length).toBe(2);
	}, 45_000);
});
