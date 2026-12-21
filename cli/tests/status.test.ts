import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AirportClient, createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";
import type { HerdrStandIn, StandInTerminal } from "../../testing/herdr-standin.ts";

afterEach(cleanupCliFixtures);

function makeFlight(
	repo: string,
	id: string,
	title: string,
	terminal: string,
	opts: { launched?: number; copyPath?: string; kind?: "full" | "partial"; subfolder?: string } = {},
) {
	return {
		id,
		title,
		charter: `Scope for ${id}`,
		repo: { key: repo, label: "alpha", main: repo },
		terminal,
		launched: opts.launched ?? Date.now(),
		copy: {
			kind: opts.kind ?? ("full" as const),
			path: opts.copyPath ?? path.join(path.dirname(repo), `wt-${id}`),
			branch: `wt/${id}`,
			base: "refs/heads/main",
			subfolder: opts.subfolder,
		},
	};
}

async function mintClient(
	baseUrl: string,
	admin: AirportClient,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id: string | null,
	terminal_key: string,
) {
	const minted = await admin.http.mintToken({ role, tower_id, flight_id, terminal_key });
	return { tokenFile: minted.token_file, client: createClient({ baseUrl, tokenFile: minted.token_file }) };
}

async function createClaimedTicket(ctrl: AirportClient, pilot: AirportClient, placeKey: string, title: string) {
	const ticket = await ctrl.tickets.create({ place_key: placeKey, place_label: "alpha", title, body: "b" });
	await ctrl.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
	await pilot.tickets.postUpdate(ticket.id, { state: "claimed", text: "" });
	return ticket;
}

async function connectLiveSession(client: AirportClient, space: string, id: string, term: string, opts: { worktree?: string; omp?: string; activity?: "working" | "idle" | "blocked" | "error"; herdr?: HerdrStandIn } = {}) {
	const key = `${space}/${id}@${term}`;
	await client.agents.registerSession(space, { key, terminal: term });
	const stream = client.events({
		towerId: space,
		sessionKey: key,
		onEvent: () => {},
		onError: () => {},
	});
	await stream.ready;
	if (opts.worktree || opts.omp) {
		await client.agents.updateSession(space, key, {
			terminal: term,
			worktree: opts.worktree,
			omp_session_id: opts.omp,
		});
	}
	if (opts.herdr) {
		opts.herdr.sendStarted(term, opts.activity ? { state: opts.activity } : null);
		await Bun.sleep(40);
	}
	return stream;
}

async function endSessionViaHerdr(
	admin: AirportClient,
	herdr: HerdrStandIn,
	space: string,
	key: string,
	snapshot: StandInTerminal[],
) {
	herdr.setNextSnapshot(snapshot);
	herdr.dropClient();
	await herdr.waitConnected(2);
	const deadline = Date.now() + 4_000;
	while (Date.now() < deadline) {
		const sessions = await admin.agents.listSessions(space, key);
		if (sessions.find(s => s.key === key)?.presence === "ended") return;
		// Real-server integration poll: Herdr snapshot reconciliation runs asynchronously on the server.
		await Bun.sleep(25);
	}
	throw new Error(`timed out waiting for ${key} to end via Herdr`);
}

describeCli("airport status", target => {
	test("status reports server session states, ticket holders, and worktree with zero hc calls", async () => {
		const f = await createCliFixture({ server: true, herdr: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const [tLive, tPrev, tEnded, tStart] = [
			f.world.shell(f.repo),
			f.world.shell(f.repo),
			f.world.shell(f.repo),
			f.world.shell(f.repo),
		];

		const wtA = path.join(path.dirname(f.repo), "wt-a");
		const wtOther = path.join(path.dirname(f.repo), "wt-other");
		for (const d of [wtA, wtOther]) fs.mkdirSync(d, { recursive: true });

		const now = Date.now();
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.upsertFlight("sp1", "owl-1", makeFlight(f.repo, "owl-1", "Checkout flow", tLive, { launched: now - 3_000, copyPath: wtA, kind: "partial", subfolder: "sub" }));
		await admin.agents.upsertFlight("sp1", "jay-2", makeFlight(f.repo, "jay-2", "Search", tEnded, { launched: now - 2_000 }));
		await admin.agents.upsertFlight("sp1", "fox-3", makeFlight(f.repo, "fox-3", "Booting", tStart, { launched: now - 1_000 }));

		const { client: prevPilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tPrev);
		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", "sp1", null, "controller:sp1");
		const { client: pilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tLive);
		const { client: endedPilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "jay-2", tEnded);

		const liveStream = await connectLiveSession(pilot, "sp1", "owl-1", tLive, {
			worktree: wtOther,
			omp: "omp-a",
			activity: "working",
			herdr: f.herdr,
		});
		try {
			await endedPilot.agents.registerSession("sp1", { key: `sp1/jay-2@${tEnded}`, terminal: tEnded });
			await endSessionViaHerdr(admin, f.herdr!, "sp1", `sp1/jay-2@${tEnded}`, [
				{ address: tLive, state: "live", status: { state: "working" } },
				{ address: tEnded, state: "finished" },
			]);

			const t1 = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready one", body: "b" });
			await ctrl.tickets.postUpdate(t1.id, { state: "ready", text: "" });
			const t2 = await createClaimedTicket(ctrl, pilot, f.placeKey, "Claimed one");
			const tBlocked = await createClaimedTicket(ctrl, prevPilot, f.placeKey, "Blocked earlier");
			await prevPilot.tickets.postUpdate(tBlocked.id, { state: "blocked", text: "wait" });
			const t3 = await createClaimedTicket(ctrl, pilot, f.placeKey, "Done one");
			await pilot.tickets.postUpdate(t3.id, { state: "done", text: "finished" });
			await ctrl.tickets.assign(t1.id, { terminal_key: tLive, text: "please take" });

			f.world.calls.length = 0;
			const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
			const plain = await f.run(target, ["status"], { env });
			expect(plain.code).toBe(0);
			expect(plain.stderr).toBe("");
			const holds = plain.stdout.split("\n").find(line => line.trimStart().startsWith("holds:"));
			expect(holds).toContain(`#${t2.id} claimed`);
			expect(holds).toContain(`#${tBlocked.id} blocked`);
			expect(plain.stdout).toContain(`assigned, not claimed yet: #${t1.id}`);
			expect(plain.stdout).toContain(`done: #${t3.id} (owl-1)`);
			expect(f.world.calls).toEqual([]);

			const jsonOnly = await f.run(target, ["status", "--json"], { env });
			expect(jsonOnly.code).toBe(0);
			const parsed = JSON.parse(jsonOnly.stdout);
			expect(parsed.space).toBe("sp1");
			expect(parsed.label).toBe("alpha");
			expect(parsed.repos).toEqual([{ key: f.placeKey, label: "alpha" }]);
			expect(parsed.flights.find((x: { id: string }) => x.id === "owl-1")).toEqual({
				id: "owl-1",
				title: "Checkout flow",
				repo: f.placeKey,
				terminal: tLive,
				session: "live",
				activity: "working",
				worktree: wtOther,
				omp: "omp-a",
			});
			expect(
				parsed.flights
					.map((x: { id: string; session: string; condition?: string }) => [x.id, x.session, x.condition])
					.sort((a: string[], b: string[]) => a[0].localeCompare(b[0])),
			).toEqual([
				["fox-3", "starting", undefined],
				["jay-2", "ended", "ended"],
				["owl-1", "live", undefined],
			]);
		} finally {
			liveStream.close();
		}
	}, 30_000);

	test("classifies server conditions (unregistered, blocked, error, held) and prints PLAN_MARK with --with-text", async () => {
		const f = await createCliFixture({ server: true, herdr: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });

		const streams: Array<{ close(): void }> = [];
		try {
			const mkLive = async (id: string, activity: "working" | "blocked" | "error", omp?: string) => {
				const term = f.world.shell(f.repo);
				await admin.agents.upsertFlight("sp1", id, makeFlight(f.repo, id, id, term));
				const { client: pilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", id, term);
				const stream = await connectLiveSession(pilot, "sp1", id, term, { omp, activity, herdr: f.herdr });
				streams.push(stream);
				return { term, pilot };
			};

			// Unregistered past STARTING_MS vs fresh starting.
			await admin.agents.upsertFlight("sp1", "unreg-1", makeFlight(f.repo, "unreg-1", "unreg-1", f.world.shell(f.repo), { launched: Date.now() - 200_000 }));
			await admin.agents.upsertFlight("sp1", "unreg-fresh", makeFlight(f.repo, "unreg-fresh", "unreg-fresh", f.world.shell(f.repo), { launched: Date.now() }));

			await mkLive("blk-1", "blocked");
			await mkLive("err-1", "error");

			const { pilot: heldPilot } = await mkLive("held-1", "working", "omp-held");
			const plan = await heldPilot.plans.create({
				omp_session_id: "omp-held",
				base: "main",
				objectives: ["Ship status"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["passes"] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			await heldPilot.plans.act(plan.id, { by: "pilot", act: { op: "start", id: "build" } });
			await heldPilot.plans.act(plan.id, { by: "pilot", act: { op: "criteria", id: "build", criteria: ["new"], reason: "update" } });

			const { pilot: activePilot } = await mkLive("plan-ok", "working", "omp-active");
			const activePlan = await activePilot.plans.create({
				omp_session_id: "omp-active",
				base: "main",
				objectives: ["Active work"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			await activePilot.plans.act(activePlan.id, { by: "pilot", act: { op: "start", id: "build" } });

			const res = await f.run(target, ["status", "--json", "--with-text"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
			});
			expect(res.code).toBe(0);
			const parsed = JSON.parse(res.stdout);
			const byId = Object.fromEntries(parsed.flights.map((x: { id: string }) => [x.id, x]));
			expect(byId["unreg-1"].session).toBe("unknown");
			expect(byId["unreg-1"].condition).toBe("unregistered");
			expect(byId["unreg-fresh"].condition).toBeUndefined();
			expect(byId["blk-1"].condition).toBe("blocked");
			expect(byId["err-1"].condition).toBe("error");
			expect(byId["held-1"].condition).toBe("held");
			expect(byId["held-1"].planHolds).toBe(1);
			expect(byId["plan-ok"].condition).toBeUndefined();
			expect(byId["plan-ok"].planHolds).toBeUndefined();
			expect(parsed.text).toContain("Each plan line below carries its pilot's words");
		} finally {
			for (const s of streams) s.close();
		}
	}, 30_000);

	test("status is strictly read-only for controller and flights and unaffected when hc ls fails", async () => {
		const f = await createCliFixture({ server: true, herdr: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const [tLive, tEnded] = [f.world.shell(f.repo), f.world.shell(f.repo)];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.places.set({ folder: f.placeKey, worktree_folder: "/wt-root" });
		await admin.agents.upsertFlight("sp1", "owl-1", makeFlight(f.repo, "owl-1", "Live", tLive));
		await admin.agents.upsertFlight("sp1", "jay-2", makeFlight(f.repo, "jay-2", "Ended", tEnded, { launched: Date.now() - 200_000 }));

		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", "sp1", null, "controller:sp1");
		const { client: endedPilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "jay-2", tEnded);
		const { tokenFile: liveTokenFile } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tLive);
		await endedPilot.agents.registerSession("sp1", { key: `sp1/jay-2@${tEnded}`, terminal: tEnded });
		await endSessionViaHerdr(admin, f.herdr!, "sp1", `sp1/jay-2@${tEnded}`, [
			{ address: tEnded, state: "finished" },
		]);

		const ticket = await createClaimedTicket(ctrl, endedPilot, f.placeKey, "Ended claim");
		f.world.failHc("ls", "internal");

		// Flight status succeeds without calling hc ls and leaves tickets untouched.
		const flightRes = await f.run(target, ["status", "--json", "--with-text"], {
			env: { AIRPORT_FLIGHT: "owl-1", AIRPORT_SPACE: "sp1", AIRPORT_TOKEN_FILE: liveTokenFile },
		});
		expect(flightRes.code).toBe(0);
		expect((await ctrl.tickets.get(ticket.id)).ticket.state).toBe("claimed");
		const flightJson = JSON.parse(flightRes.stdout);
		expect(flightJson.flights.find((x: { id: string }) => x.id === "jay-2").condition).toBe("ended");
		expect(flightJson.text).toContain(`holds: #${ticket.id} claimed`);
		expect(flightJson.text).not.toContain("Place settings from");
		// Controller status (both plain text and --json) ALSO succeeds without calling hc ls and leaves tickets untouched.
		const ctrlText = await f.run(target, ["status"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(ctrlText.code).toBe(0);
		expect(ctrlText.stdout).toContain("Place settings from");
		expect((await ctrl.tickets.get(ticket.id)).ticket.state).toBe("claimed");
		const ctrlRes = await f.run(target, ["status", "--json"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(ctrlRes.code).toBe(0);
		expect((await ctrl.tickets.get(ticket.id)).ticket.state).toBe("claimed");
	}, 30_000);

	test("reports no tower yet when workspace has no tower", async () => {
		const f = await createCliFixture({ server: true });
		const sp2 = f.world.space("sp2", f.repo);
		const t2 = sp2.tabs[0].terminals[0];

		const plain = await f.run(target, ["status"], { env: { HC_TERMINAL_ID: t2 } });
		expect(plain.code).toBe(1);
		expect(plain.stderr).toBe("this workspace has no tower yet\n");
	}, 30_000);
});
