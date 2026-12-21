import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliFixture } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function seedTower(f: CliFixture, space = "sp1") {
	const sp = f.world.space(space, f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.updateTower(tower.id, {
		label: "alpha",
		folder: f.repo,
		space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo },
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1_000, launched: 1_000 },
	});
	return { towerId: tower.id, sp, ctrlTerm, admin };
}

function herdrMutations(f: CliFixture): string[][] {
	return f.world.calls.filter(
		c => (c[0] === "hc" && ["kill", "rm", "send"].includes(c[1])) || (c[0] === "herdr-app" && c[1] === "do"),
	);
}

describeCli("airport status safety, settling, and privacy", target => {
	test("status text and JSON carry no ticket title, body, or note", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, admin } = await seedTower(f);
		const liveTerm = f.world.shell(f.repo);
		f.world.setState(liveTerm, "live", "working");
		await admin.agents.upsertFlight(towerId, "a", {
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
		const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "a", terminal_key: liveTerm });
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
		await pilot.tickets.postUpdate(tClaimed.id, { state: "claimed", text: "SECRET-NOTE-CLAIMED" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const textRes = await f.run(target, ["status"], { env });
		const jsonRes = await f.run(target, ["status", "--json"], { env });
		expect(textRes.code).toBe(0);
		expect(jsonRes.code).toBe(0);

		expect(textRes.stdout).toContain(`new: #${tNew.id}`);
		expect(textRes.stdout).toContain(`holds: #${tClaimed.id} claimed`);
		for (const secret of ["SECRET-TITLE", "SECRET-BODY", "SECRET-NOTE"]) {
			expect(textRes.stdout).not.toContain(secret);
			expect(jsonRes.stdout).not.toContain(secret);
		}
	}, 30_000);

	test("status is strictly read-only: leaves ended flights and claims untouched and makes zero Herdr mutations", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, admin } = await seedTower(f);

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
			await admin.agents.upsertFlight(towerId, id, {
				id,
				title: id,
				charter: "c",
				repo: { key: f.placeKey, label: "alpha", main: f.repo },
				terminal: term,
				launched,
				copy: { kind: "full", path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
			});
		}

		// Exercise both cases: end-1 has a session row and end-2 does not.
		const end1Tok = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: "end-1", terminal_key: tEnded1 });
		const end1Client = createClient({ baseUrl: f.server!.url, tokenFile: end1Tok.token_file });
		await end1Client.agents.registerSession(towerId, { key: `${towerId}/end-1@${tEnded1}`, terminal: tEnded1 });

		const tEarlierLive = f.world.shell(f.repo);
		const tOtherTowerLive = f.world.shell(f.repo);
		f.world.setState(tEarlierLive, "live", "idle");
		f.world.setState(tOtherTowerLive, "live", "idle");
		const otherPlaceKey = `${f.placeKey}-other`;
		const otherTower = await admin.agents.createTower({ place_key: otherPlaceKey, place_path: f.repo, repo_label: "alpha" });

		const mkClaimed = async (flightId: string, term: string, markDone = false, tid = towerId, placeKey = f.placeKey) => {
			const tk = await admin.tickets.create({ place_key: placeKey, place_label: "alpha", title: flightId, body: "b" });
			await admin.tickets.postUpdate(tk.id, { state: "ready", text: "r" });
			const tok = await admin.http.mintToken({ role: "pilot", tower_id: tid, flight_id: flightId, terminal_key: term });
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
		const otherTowerTk = await mkClaimed("end-1", tOtherTowerLive, false, otherTower.id, otherPlaceKey);
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const first = await f.run(target, ["status"], { env });
		expect(first.code).toBe(0);

		// Read-only: every claimed ticket stays claimed.
		expect((await admin.tickets.get(liveTk)).ticket).toMatchObject({ state: "claimed", holder: `${towerId}/live-1@${tLive}` });
		expect((await admin.tickets.get(startTk)).ticket).toMatchObject({ state: "claimed", holder: `${towerId}/start-1@${tStarting}` });
		expect((await admin.tickets.get(end1Tk)).ticket).toMatchObject({ state: "claimed", holder: `${towerId}/end-1@${tEnded1}` });
		expect((await admin.tickets.get(end1DoneTk)).ticket).toMatchObject({ state: "done", holder: null });
		expect((await admin.tickets.get(end2NoRowTk)).ticket).toMatchObject({ state: "claimed", holder: `${towerId}/end-2@${tEnded2}` });
		expect((await admin.tickets.get(earlierTk)).ticket).toMatchObject({ state: "claimed", holder: `${towerId}/end-1@${tEarlierLive}` });
		expect((await admin.tickets.get(otherTowerTk)).ticket).toMatchObject({ state: "claimed", holder: `${otherTower.id}/end-1@${tOtherTowerLive}` });
		expect(herdrMutations(f)).toEqual([]);
		expect(f.world.calls.some(c => c[0] === "hc" && c[1] === "ls")).toBe(false);
	}, 30_000);

	test("status does not attribute a different workspace's claims to a same-id flight", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, admin } = await seedTower(f, "sp1");
		const tA = f.world.shell(f.repo);
		f.world.setState(tA, "live", "working");
		await admin.agents.upsertFlight(towerId, "a", {
			id: "a",
			title: "Work",
			charter: "c",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: tA,
			launched: Date.now() - 5_000,
			copy: { kind: "full", path: `${f.repo}-a`, branch: "wt/a", base: "main" },
		});
		// Same flight id "a" in another workspace sp2 holds a ticket on a LIVE terminal -> must stay claimed and NOT appear under sp1's flight a.
		const tSp2 = f.world.shell(f.repo);
		f.world.setState(tSp2, "live", "idle");
		const otherPlaceKey = `${f.placeKey}-other`;
		const otherTower = await admin.agents.createTower({ place_key: otherPlaceKey, place_path: f.repo, repo_label: "alpha" });
		const sp2Tok = await admin.http.mintToken({ role: "pilot", tower_id: otherTower.id, flight_id: "a", terminal_key: tSp2 });
		const sp2Pilot = createClient({ baseUrl: f.server!.url, tokenFile: sp2Tok.token_file });
		const otherWsTk = await admin.tickets.create({ place_key: otherPlaceKey, place_label: "alpha", title: "other ws", body: "b" });
		await admin.tickets.postUpdate(otherWsTk.id, { state: "ready", text: "r" });
		await sp2Pilot.tickets.postUpdate(otherWsTk.id, { state: "claimed", text: "c" });
		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const res = await f.run(target, ["status", "--json"], { env });
		expect(res.code).toBe(0);
		expect(JSON.parse(res.stdout).flights).toContainEqual(expect.objectContaining({ id: "a", terminal: tA, session: "starting" }));

		const textRes = await f.run(target, ["status"], { env });
		expect(textRes.code).toBe(0);
		expect(textRes.stdout).not.toContain("holds:");
		expect((await admin.tickets.get(otherWsTk.id)).ticket).toMatchObject({ state: "claimed", holder: `${otherTower.id}/a@${tSp2}` });
		expect(herdrMutations(f)).toEqual([]);
	}, 30_000);
});
