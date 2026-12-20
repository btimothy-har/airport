import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliFixture, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(async () => {
	await cleanupCliFixtures();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withVersionInstall(target: CliTarget, versionLine?: string): CliTarget {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-stgap-install-")));
	tempDirs.push(install);
	if (versionLine !== undefined) fs.writeFileSync(path.join(install, "version"), versionLine);
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin/airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { name: "rust", cmd: [bin] };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { name: "ts", cmd: [process.execPath, "-e", code, "--"] };
}

async function seedTower(f: CliFixture, space = "sp1") {
	const sp = f.world.space(space, f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: space, place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.updateTower(space, {
		label: "alpha",
		folder: f.repo,
		space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1_000, launched: 1_000 },
	});
	return { sp, ctrlTerm, admin };
}

function herdrMutations(f: CliFixture): string[][] {
	return f.world.calls.filter(
		c => (c[0] === "hc" && ["kill", "rm", "send"].includes(c[1])) || (c[0] === "herdr-app" && c[1] === "do"),
	);
}

describeCli("airport status safety, settling, privacy, and rendering gaps", target => {
	test("status text and JSON carry no ticket title, body, or note, and version line reflects version file", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await seedTower(f);
		const liveTerm = f.world.shell(f.repo);
		f.world.setState(liveTerm, "live", "working");
		await admin.agents.upsertFlight("sp1", "a", {
			id: "a",
			title: "Work",
			charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: liveTerm,
			launched: Date.now() - 5_000,
			copy: { kind: "full", path: `${f.repo}-a`, branch: "wt/a", base: "main" },
		});

		const tNew = await admin.tickets.create({
			place_key: f.placeKey,
			place_label: "alpha",
			title: "SECRET-TITLE-NEW",
			body: "SECRET-BODY-NEW",
		});
		const tClaimed = await admin.tickets.create({
			place_key: f.placeKey,
			place_label: "alpha",
			title: "SECRET-TITLE-CLAIMED",
			body: "SECRET-BODY-CLAIMED",
		});
		await admin.tickets.postUpdate(tClaimed.id, { state: "ready", text: "SECRET-NOTE-READY" });
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: liveTerm });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await pilot.tickets.postUpdate(tClaimed.id, { state: "claimed", text: "SECRET-NOTE-CLAIMED" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const withVer = withVersionInstall(target, "0.2.0 0123456789abcdef\n");
		const textRes = await f.run(withVer, ["status"], { env });
		const jsonRes = await f.run(withVer, ["status", "--json"], { env });
		expect(textRes.code).toBe(0);
		expect(jsonRes.code).toBe(0);

		expect(textRes.stdout.split("\n")[0]).toBe("Tower alpha: 1 flight, airport 0.2.0 (0123456), server unknown");
		expect(textRes.stdout).toContain(`new: #${tNew.id}`);
		expect(textRes.stdout).toContain(`holds: #${tClaimed.id} claimed`);
		for (const secret of ["SECRET-TITLE", "SECRET-BODY", "SECRET-NOTE"]) {
			expect(textRes.stdout).not.toContain(secret);
			expect(jsonRes.stdout).not.toContain(secret);
		}
		const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
		expect(Object.keys(parsed)).not.toContain("version");
	}, 30_000);

	test("status settles ended flights before listing (even without a session row), spares live/starting holders and done tickets, and is idempotent", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await seedTower(f);

		const tLive = f.world.shell(f.repo);
		const tStarting = f.world.shell(f.repo);
		const tEnded1 = f.world.shell(f.repo);
		const tEnded2 = f.world.shell(f.repo);
		f.world.setState(tLive, "live", "Blocked"); // live with non-standard status: still spared!
		f.world.setState(tStarting, "live", null);
		f.world.setState(tEnded1, "finished");
		f.world.setState(tEnded2, "gone");

		const now = Date.now();
		for (const [id, term, launched] of [
			["live-1", tLive, now - 5_000],
			["start-1", tStarting, now],
			["end-1", tEnded1, now - 5_000],
			["end-2", tEnded2, now - 5_000],
		] as const) {
			await admin.agents.upsertFlight("sp1", id, {
				id,
				title: id,
				charter: "c",
				repo: { key: f.placeKey, label: "alpha", main: f.repo },
				terminal: term,
				launched,
				copy: { kind: "full", path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
			});
		}

		// Record a worktree on end-1 so we also verify ended row's worktree is shown; leave end-2 with NO session row.
		const end1Tok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "end-1", terminal_key: tEnded1 });
		const end1Client = createClient({ baseUrl: f.server!.url, tokenFile: end1Tok.token_file });
		await end1Client.agents.registerSession("sp1", { key: `sp1/end-1@${tEnded1}`, terminal: tEnded1 });
		await end1Client.agents.updateSession("sp1", `sp1/end-1@${tEnded1}`, { terminal: tEnded1, worktree: `${f.repo}-end-1-alt` });

		const tEarlierLive = f.world.shell(f.repo);
		const tOtherTowerLive = f.world.shell(f.repo);
		f.world.setState(tEarlierLive, "live", "idle");
		f.world.setState(tOtherTowerLive, "live", "idle");
		await admin.agents.createTower({ id: "sp2", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });

		const mkClaimed = async (flightId: string, term: string, markDone = false, towerId = "sp1") => {
			const tk = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: flightId, body: "b" });
			await admin.tickets.postUpdate(tk.id, { state: "ready", text: "r" });
			const tok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: flightId, terminal_key: term });
			const cl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
			await cl.tickets.postUpdate(tk.id, { state: "claimed", text: "c" });
			if (markDone) await cl.tickets.postUpdate(tk.id, { state: "done", text: "d" });
			return tk.id;
		};

		const liveTk = await mkClaimed("live-1", tLive);
		const startTk = await mkClaimed("start-1", tStarting);
		const end1Tk = await mkClaimed("end-1", tEnded1);
		const end1DoneTk = await mkClaimed("end-1", tEnded1, true);
		const end2NoRowTk = await mkClaimed("end-2", tEnded2);
		const earlierTk = await mkClaimed("end-1", tEarlierLive);
		const otherTowerTk = await mkClaimed("end-1", tOtherTowerLive, false, "sp2");
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const first = await f.run(target, ["status"], { env });
		expect(first.code).toBe(0);

		// Settled BEFORE listing: both ended flights' claimed tickets are already in ready: on the first run.
		expect(first.stdout).toContain(`ready: #${end1Tk}, #${end2NoRowTk}`);
		// Ended row's worktree is shown.
		expect(first.stdout).toContain(`worktree ${f.repo}-end-1-alt`);

		// Live holder (even with "Blocked" status), starting holder, done ticket, earlier live session of end-1,
		// and same-id live flight of another tower are all spared.
		expect((await admin.tickets.get(liveTk)).ticket).toMatchObject({ state: "claimed", holder: `sp1/live-1@${tLive}` });
		expect((await admin.tickets.get(startTk)).ticket).toMatchObject({ state: "claimed", holder: `sp1/start-1@${tStarting}` });
		expect((await admin.tickets.get(end1DoneTk)).ticket).toMatchObject({ state: "done", holder: null });
		expect((await admin.tickets.get(earlierTk)).ticket).toMatchObject({ state: "claimed", holder: `sp1/end-1@${tEarlierLive}` });
		expect((await admin.tickets.get(otherTowerTk)).ticket).toMatchObject({ state: "claimed", holder: `sp2/end-1@${tOtherTowerLive}` });
		// Both ended sessions' tickets released by controller:sp1 with SESSION_ENDED.
		const end1After = await admin.tickets.get(end1Tk);
		expect(end1After.ticket).toMatchObject({ state: "ready", holder: null });
		expect(end1After.updates.at(-1)).toMatchObject({
			kind: "release_session_end",
			author: "controller:sp1",
			text: "the flight's session ended",
		});
		const updatesCountBefore = end1After.updates.length;

		// Second status changes nothing (no duplicate release entry).
		const second = await f.run(target, ["status"], { env });
		expect(second.code).toBe(0);
		expect((await admin.tickets.get(end1Tk)).updates.length).toBe(updatesCountBefore);
		expect(herdrMutations(f)).toEqual([]);
	}, 30_000);

	test("status orders ticket numbers numerically (#9 before #10), isolates other workspaces, handles empty worktree and empty activity", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await seedTower(f, "sp1");
		const tA = f.world.shell(f.repo);
		f.world.setState(tA, "live", "");
		await admin.agents.upsertFlight("sp1", "a", {
			id: "a",
			title: "Work",
			charter: "c",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: tA,
			launched: Date.now() - 5_000,
			copy: { kind: "full", path: `${f.repo}-a`, branch: "wt/a", base: "main" },
		});
		// Bare session row with no worktree must omit worktree in text and JSON.
		const pilotATok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: tA });
		const pilotA = createClient({ baseUrl: f.server!.url, tokenFile: pilotATok.token_file });
		await pilotA.agents.registerSession("sp1", { key: `sp1/a@${tA}`, terminal: tA });

		// Create 10 tickets so #9 and #10 exist; verify #9 comes before #10 in new:.
		for (let i = 0; i < 10; i++) {
			await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: `t${i + 1}`, body: "b" });
		}

		// Same flight id "a" in another workspace sp2 holds a ticket on a LIVE terminal -> must stay claimed and NOT appear under sp1's flight a.
		const tSp2 = f.world.shell(f.repo);
		f.world.setState(tSp2, "live", "idle");
		await admin.agents.createTower({ id: "sp2", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const sp2Tok = await admin.http.mintToken({ role: "pilot", tower_id: "sp2", flight_id: "a", terminal_key: tSp2 });
		const sp2Pilot = createClient({ baseUrl: f.server!.url, tokenFile: sp2Tok.token_file });
		const otherWsTk = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "other ws", body: "b" });
		await admin.tickets.postUpdate(otherWsTk.id, { state: "ready", text: "r" });
		await sp2Pilot.tickets.postUpdate(otherWsTk.id, { state: "claimed", text: "c" });
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const res = await f.run(target, ["status", "--json"], { env });
		expect(res.code).toBe(0);
		const parsed = JSON.parse(res.stdout) as {
			flights: Array<{ id: string; session: string; activity: string; worktree?: string }>;
			text?: string;
		};
		expect(parsed.flights[0]).toMatchObject({ id: "a", session: "live", activity: "" });
		expect(parsed.flights[0]).not.toHaveProperty("worktree");

		const textRes = await f.run(target, ["status"], { env });
		expect(textRes.code).toBe(0);
		expect(textRes.stdout).toContain("new: #1, #2, #3, #4, #5, #6, #7, #8, #9, #10");
		expect(textRes.stdout).not.toContain("holds:");
		expect((await admin.tickets.get(otherWsTk.id)).ticket).toMatchObject({ state: "claimed", holder: `sp2/a@${tSp2}` });
		expect(herdrMutations(f)).toEqual([]);
	}, 30_000);
});
