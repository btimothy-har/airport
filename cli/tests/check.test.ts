import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function makeFlight(repo: string, id: string, title: string, terminal: string, copyPath: string, launched = Date.now()) {
	return {
		id,
		title,
		charter: `Scope for ${id}`,
		repo: { key: repo, label: "alpha", main: repo },
		terminal,
		launched,
		copy: {
			kind: "full" as const,
			path: copyPath,
			branch: `wt/${id}`,
			base: "refs/heads/main",
		},
	};
}

describeCli("airport check", target => {
	test("reports live and dialog-blocked flights, requires two sightings before settling, and keeps working copy", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const tOk = f.world.shell(f.repo);
		const tBlocked = f.world.shell(f.repo);
		const tGone = f.world.shell(f.repo);
		f.world.setState(tOk, "live", "working");
		f.world.setState(tBlocked, "live", "blocked");
		f.world.setState(tGone, "finished");

		const wtOk = path.join(path.dirname(f.repo), "wt-ok");
		const wtBlocked = path.join(path.dirname(f.repo), "wt-blocked");
		const wtGone = path.join(path.dirname(f.repo), "wt-gone");
		for (const d of [wtOk, wtBlocked, wtGone]) fs.mkdirSync(d, { recursive: true });

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", { label: "alpha" });
		await admin.agents.upsertFlight("sp1", "owl-10", makeFlight(f.repo, "owl-10", "Live work", tOk, wtOk));
		await admin.agents.upsertFlight("sp1", "jay-11", makeFlight(f.repo, "jay-11", "Dialog", tBlocked, wtBlocked));
		await admin.agents.upsertFlight("sp1", "fox-12", makeFlight(f.repo, "fox-12", "Gone work", tGone, wtGone));

		const ctrlMint = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlMint.token_file });
		const goneMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "fox-12", terminal_key: tGone });
		const gonePilot = createClient({ baseUrl: f.server!.url, tokenFile: goneMint.token_file });
		await gonePilot.agents.registerSession("sp1", { key: `sp1/fox-12@${tGone}`, terminal: tGone });
		const stateSpaceDir = path.join(path.dirname(f.repo), "state", "spaces", "sp1");
		fs.mkdirSync(stateSpaceDir, { recursive: true });
		fs.writeFileSync(path.join(stateSpaceDir, "flight-fox-12.token-id"), `${goneMint.token_id}\n`);
		const emptyServerHome = path.join(path.dirname(f.repo), "no-human-token-server-home");
		fs.mkdirSync(emptyServerHome, { recursive: true });

		const ticket = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Held task", body: "b" });
		await ctrl.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
		await gonePilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });

		// Flight's own token is refused by the flight guard before touching server or markers.
		const okMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-10", terminal_key: tOk });
		const flightRefused = await f.run(target, ["check"], {
			env: {
				AIRPORT_FLIGHT: "owl-10",
				AIRPORT_SPACE: "sp1",
				HC_TERMINAL_ID: tOk,
				AIRPORT_SERVER_URL: f.server!.url,
				AIRPORT_SERVER_URL_FILE: "",
				AIRPORT_TOKEN_FILE: okMint.token_file,
				AIRPORT_ADMIN_TOKEN_FILE: "",
				AIRPORT_SERVER_HOME: emptyServerHome,
				XDG_CONFIG_HOME: emptyServerHome,
			},
		});
		expect(flightRefused.code).toBe(1);
		expect(flightRefused.stderr).toBe("flights do not change the tower\n");

		// Controller's own token only (no human/admin token file or server URL file reachable).
		const env = {
			AIRPORT_ROLE: "controller",
			AIRPORT_SPACE: "sp1",
			HC_TERMINAL_ID: ctrlTerm,
			OMPCODE: "1",
			AIRPORT_SERVER_URL: f.server!.url,
			AIRPORT_SERVER_URL_FILE: "",
			AIRPORT_TOKEN_FILE: ctrlMint.token_file,
			AIRPORT_ADMIN_TOKEN_FILE: "",
			AIRPORT_SERVER_HOME: emptyServerHome,
			XDG_CONFIG_HOME: emptyServerHome,
		};
		const dry1 = await f.run(target, ["check", "--dry-run"], { env });
		expect(dry1.code).toBe(0);
		expect(dry1.stdout).toContain("Tower alpha: 3 flights checked (dry run)");
		expect(dry1.stdout).toContain(`- owl-10 (${tOk}): ok`);
		expect(dry1.stdout).toContain(`- jay-11 (${tBlocked}): blocked on a dialog`);
		expect(dry1.stdout).toContain(`- fox-12 (${tGone}): gone (first sighting; dry run)`);
		const marker = path.join(path.dirname(f.repo), "state", "spaces", "sp1", "gone", "fox-12");
		expect(fs.existsSync(marker)).toBe(false);

		// First real sighting writes marker and closes nothing.
		const first = await f.run(target, ["check"], { env });
		expect(first.code).toBe(0);
		expect(first.stdout).toContain(`- fox-12 (${tGone}): gone (first sighting; run again after 30s to settle)`);
		expect(fs.existsSync(marker)).toBe(true);
		expect((await admin.agents.listFlights("sp1")).map(fl => fl.id)).toContain("fox-12");
		expect((await admin.tickets.get(ticket.id)).ticket.state).toBe("claimed");
		// Age marker past GONE_CONFIRM_MS (30s): dry-run still changes nothing.
		const [, markerKey] = fs.readFileSync(marker, "utf8").split("\n");
		fs.writeFileSync(marker, `${Date.now() - 35_000}\n${markerKey}\n`);
		const dry2 = await f.run(target, ["check", "--dry-run"], { env });
		expect(dry2.code).toBe(0);
		expect(dry2.stdout).toContain(`- fox-12 (${tGone}): gone (would end session; would release #${ticket.id}; dry run)`);
		expect((await admin.agents.listFlights("sp1")).map(fl => fl.id)).toContain("fox-12");
		expect((await admin.tickets.get(ticket.id)).ticket.state).toBe("claimed");

		// Second real sighting marks session ended and releases ticket; leaves flight record, token, and working copy.
		const second = await f.run(target, ["check"], { env });
		expect(second.code).toBe(0);
		expect(second.stdout).toContain(`- fox-12 (${tGone}): gone (session ended; released #${ticket.id}; start it again or close it)`);
		expect((await admin.agents.listFlights("sp1")).map(fl => fl.id)).toContain("fox-12");
		expect((await admin.tickets.get(ticket.id)).ticket.state).toBe("ready");
		const sessionsAfter = await admin.agents.listSessions("sp1", `sp1/fox-12@${tGone}`);
		expect(sessionsAfter.find(s => s.key === `sp1/fox-12@${tGone}`)?.presence).toBe("ended");
		expect(fs.existsSync(path.join(stateSpaceDir, "flight-fox-12.token-id"))).toBe(true);
		expect(fs.existsSync(marker)).toBe(false);
		expect(fs.existsSync(wtGone)).toBe(true);
	}, 30_000);

	test("settles own-tower orphaned claims on second sighting while sparing foreign-tower claims", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const tOld = f.world.shell(f.repo);
		const tForeign = f.world.shell(f.repo);
		f.world.setState(tOld, "finished");
		f.world.setState(tForeign, "finished");

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.updateTower("sp1", { label: "alpha" });
		const otherPlaceKey = `${f.placeKey}-other`;
		await admin.agents.createTower({ id: "sp2", place_key: otherPlaceKey, place_path: f.repo, repo_label: "alpha" });

		const ctrlMint = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: ctrlMint.token_file });
		const oldMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "old-99", terminal_key: tOld });
		const oldPilot = createClient({ baseUrl: f.server!.url, tokenFile: oldMint.token_file });
		const foreignMint = await admin.http.mintToken({ role: "pilot", tower_id: "sp2", flight_id: "hawk-10", terminal_key: tForeign });
		const foreignPilot = createClient({ baseUrl: f.server!.url, tokenFile: foreignMint.token_file });

		const ownTicket = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Own orphan", body: "b" });
		await ctrl.tickets.postUpdate(ownTicket.id, { state: "ready", text: "" });
		await oldPilot.tickets.postUpdate(ownTicket.id, { state: "claimed", text: "" });

		const foreignTicket = await ctrl.tickets.create({ place_key: otherPlaceKey, place_label: "alpha", title: "Foreign held", body: "b" });
		await ctrl.tickets.postUpdate(foreignTicket.id, { state: "ready", text: "" });
		await foreignPilot.tickets.postUpdate(foreignTicket.id, { state: "claimed", text: "" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const first = await f.run(target, ["check"], { env });
		expect(first.code).toBe(0);
		expect(first.stdout).toContain(`- holder old-99@${tOld} (holds #${ownTicket.id}): gone (first sighting; run again after 30s to settle)`);
		expect(first.stdout).not.toContain("hawk-10");
		expect((await admin.tickets.get(ownTicket.id)).ticket.state).toBe("claimed");
		expect((await admin.tickets.get(foreignTicket.id)).ticket.state).toBe("claimed");

		const holdersDir = path.join(path.dirname(f.repo), "state", "spaces", "sp1", "gone-holders");
		for (const file of fs.readdirSync(holdersDir)) {
			const full = path.join(holdersDir, file);
			const lines = fs.readFileSync(full, "utf8").split("\n");
			fs.writeFileSync(full, `${Date.now() - 35_000}\n${lines[1]}\n`);
		}

		const second = await f.run(target, ["check"], { env });
		expect(second.code).toBe(0);
		expect(second.stdout).toContain(`- holder old-99@${tOld}: released #${ownTicket.id}`);
		expect((await admin.tickets.get(ownTicket.id)).ticket.state).toBe("ready");
		expect((await admin.tickets.get(foreignTicket.id)).ticket.state).toBe("claimed");
	}, 30_000);
});
