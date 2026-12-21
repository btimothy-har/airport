import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
afterEach(async () => {
	await cleanupCliFixtures();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
	if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
	return res.stdout.toString();
}

describeCli("airport close", target => {
	test("enforces guards, missing arg, unknown flight, and refuses unendable terminal without releasing tickets", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const liveTerm = f.world.shell(f.repo);
		f.world.setState(liveTerm, "live", "idle");
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const towerId = tower.id;
		await admin.agents.updateTower(towerId, {
			label: "alpha", folder: f.repo, space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
		});
		await admin.agents.upsertFlight(towerId, "kestrel-10", {
			id: "kestrel-10", title: "Fix parser", charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: liveTerm, launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "wt/kestrel-10", base: "refs/heads/main" },
		});
		const claimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Claimed", body: "b" });
		await admin.tickets.postUpdate(claimed.id, { state: "ready", text: "ready" });
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "kestrel-10", terminal_key: liveTerm });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await pilot.tickets.postUpdate(claimed.id, { state: "claimed", text: "working" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const runClose = (args: string[], extra: Record<string, string> = {}) =>
			f.run(target, ["close", ...args], { env: { ...env, ...extra } });

		expect((await runClose(["kestrel-10"], { AIRPORT_FLIGHT: "owl-1" })).stderr).toBe("flights do not change the tower\n");
		expect((await runClose(["kestrel-10"], { OMPCODE: "1" })).stderr).toBe("close is refused in an agent's shell: use the flight tool\n");
		expect((await runClose([])).stderr).toBe("close needs flight\n");
		expect((await runClose([""])).stderr).toBe("close needs flight\n");
		expect((await runClose(["missing-1"])).stderr).toBe("no flight missing-1\n");

		f.world.failHc("kill", "denied", "still busy", liveTerm);
		const unendable = await runClose(["kestrel-10"]);
		expect(unendable.code).toBe(1);
		expect(unendable.stderr).toBe(`flight kestrel-10: terminal ${liveTerm} could not be ended (hc kill failed: still busy): end it, then close again\n`);
		// Claimed ticket stays claimed and flight stays in the tower.
		expect((await admin.tickets.get(claimed.id)).ticket.state).toBe("claimed");
		expect((await admin.agents.listFlights(towerId)).some(fl => fl.id === "kestrel-10")).toBe(true);
	}, 30_000);

	test("closes flight, releases claimed but keeps done ticket, saves patch before removing worktree, keeps branch, and prints session file", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const flightTerm = f.world.shell(f.repo);
		f.world.setState(flightTerm, "live", "idle");
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const towerId = tower.id;
		await admin.agents.updateTower(towerId, {
			label: "alpha", folder: f.repo, space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1000, launched: 1000 },
		});

		// Create a real linked git worktree with uncommitted work so remove_copy saves a patch and keeps the branch.
		const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-close-wt-")));
		tempDirs.push(wtParent);
		const wtPath = path.join(wtParent, "kestrel-10");
		git(f.repo, "worktree", "add", "-b", "wt/kestrel-10", wtPath);
		fs.writeFileSync(path.join(wtPath, "dirty.txt"), "uncommitted work\n");

		await admin.agents.upsertFlight(towerId, "kestrel-10", {
			id: "kestrel-10", title: "Fix parser", charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: flightTerm, launched: 1000,
			copy: { kind: "full", path: wtPath, branch: "wt/kestrel-10", base: "refs/heads/main" },
		});

		// Create an omp session file and record its id on the session row.
		const ompDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-close-omp-")));
		tempDirs.push(ompDir);
		const sessDir = path.join(ompDir, "sessions", "proj");
		fs.mkdirSync(sessDir, { recursive: true });
		const sessFile = path.join(sessDir, "2026-12-20T00-00-00-000Z_omp-sess-1.jsonl");
		fs.writeFileSync(sessFile, '{"type":"session"}\n');
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "kestrel-10", terminal_key: flightTerm });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		const sessKey = `${towerId}/kestrel-10@${flightTerm}`;
		await pilot.agents.registerSession(towerId, { key: sessKey, terminal: flightTerm });
		await pilot.agents.updateSession(towerId, sessKey, { terminal: flightTerm, worktree: wtPath, omp_session_id: "omp-sess-1" });

		// Claimed ticket (must be released), done ticket (must stay done), assigned-only ticket (reported).
		const claimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Claimed", body: "b" });
		await admin.tickets.postUpdate(claimed.id, { state: "ready", text: "ready" });
		await pilot.tickets.postUpdate(claimed.id, { state: "claimed", text: "working" });
		const doneT = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Done", body: "b" });
		await admin.tickets.postUpdate(doneT.id, { state: "ready", text: "ready" });
		await pilot.tickets.postUpdate(doneT.id, { state: "claimed", text: "working" });
		await pilot.tickets.postUpdate(doneT.id, { state: "done", text: "finished" });
		const assigned = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Assigned", body: "b" });
		await admin.tickets.postUpdate(assigned.id, { state: "ready", text: "ready" });
		await admin.tickets.assign(assigned.id, { terminal_key: flightTerm, text: "take it" });
		// Ticket claimed by another session of the same flight must stay claimed after close.
		const otherTerm = f.world.shell(f.repo);
		const otherTok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "kestrel-10", terminal_key: otherTerm });
		const otherPilot = createClient({ baseUrl: f.server!.url, tokenFile: otherTok.token_file });
		const otherClaimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Other session", body: "b" });
		await admin.tickets.postUpdate(otherClaimed.id, { state: "ready", text: "ready" });
		await otherPilot.tickets.postUpdate(otherClaimed.id, { state: "claimed", text: "taken elsewhere" });
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm, PI_CODING_AGENT_DIR: ompDir };
		const res = await f.run(target, ["close", "kestrel-10"], { env });
		expect(res.code).toBe(0);
		expect(res.stderr).toBe("");
		expect(res.stdout).toContain(`Back in the queue: #${claimed.id}`);
		expect(res.stdout).toContain(`Assigned to it and not claimed: #${assigned.id}: assign them to another flight`);
		expect(res.stdout).toContain("patch");
		expect(res.stdout).toContain(sessFile);

		// Worktree removed, patch saved, branch kept, claimed released, done untouched, flight removed.
		expect(fs.existsSync(wtPath)).toBe(false);
		expect(git(f.repo, "branch", "--list", "wt/kestrel-10").trim()).toContain("wt/kestrel-10");
		const claimedAfter = await admin.tickets.get(claimed.id);
		expect(claimedAfter.ticket.state).toBe("ready");
		expect(claimedAfter.updates.at(-1)?.text).toBe("the flight was closed");
		expect((await admin.tickets.get(doneT.id)).ticket.state).toBe("done");
		expect((await admin.tickets.get(otherClaimed.id)).ticket.state).toBe("claimed");
		expect((await admin.agents.listFlights(towerId)).some(fl => fl.id === "kestrel-10")).toBe(false);
	}, 30_000);
});
