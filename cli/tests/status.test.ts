import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AirportClient, createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function makeFlight(
	repo: string,
	id: string,
	title: string,
	terminal: string,
	opts: { launched?: number; effort?: "lo" | "med" | "hi"; copyPath?: string; kind?: "full" | "partial"; subfolder?: string } = {},
) {
	return {
		id,
		title,
		charter: `Scope for ${id}`,
		repo: { key: repo, label: "alpha", main: repo },
		effort: opts.effort,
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

describeCli("airport status", target => {
	test("text, --json, and --json --with-text render flights, queues, place settings, server commit, and session files", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const [tLive, tPrev, tEnded, tStart] = [f.world.shell(f.repo), f.world.shell(f.repo), f.world.shell(f.repo), f.world.shell(f.repo)];
		f.world.setState(tLive, "live", "working");
		f.world.setState(tPrev, "live", "working");
		f.world.setState(tEnded, "finished");
		f.world.setState(tStart, "live", null);

		const wtA = path.join(path.dirname(f.repo), "wt-a");
		const wtOther = path.join(path.dirname(f.repo), "wt-other");
		const piDir = path.join(path.dirname(f.repo), "pi-agent");
		const sessSub = path.join(piDir, "sessions", "proj-a");
		for (const d of [wtA, wtOther, sessSub]) fs.mkdirSync(d, { recursive: true });
		const sessFile = path.join(sessSub, "2026-12-20T07-30-00-000Z_omp-a.jsonl");
		fs.writeFileSync(sessFile, "{}\n");

		const now = Date.now();
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const health = await admin.http.health();
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.places.set({ folder: f.placeKey, worktree_folder: "/wt-root", extra_paths: ["docs"], setup_command: "make setup" });
		await admin.agents.upsertFlight("sp1", "owl-1", makeFlight(f.repo, "owl-1", "Checkout flow", tLive, { launched: now - 3_000, effort: "hi", copyPath: wtA, kind: "partial", subfolder: "sub" }));
		await admin.agents.upsertFlight("sp1", "jay-2", makeFlight(f.repo, "jay-2", "Search", tEnded, { launched: now - 2_000, effort: "lo" }));
		await admin.agents.upsertFlight("sp1", "fox-3", makeFlight(f.repo, "fox-3", "Booting", tStart, { launched: now - 1_000, effort: "med" }));

		const { client: prevPilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tPrev);
		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", "sp1", null, "controller:sp1");
		const { client: pilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tLive);
		await pilot.agents.registerSession("sp1", { key: `sp1/owl-1@${tLive}`, terminal: tLive });
		await pilot.agents.updateSession("sp1", `sp1/owl-1@${tLive}`, { terminal: tLive, worktree: wtOther, omp_session_id: "omp-a" });

		const t1 = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready one", body: "b" });
		await ctrl.tickets.postUpdate(t1.id, { state: "ready", text: "" });
		const t2 = await createClaimedTicket(ctrl, pilot, f.placeKey, "Claimed one");
		const tBlocked = await createClaimedTicket(ctrl, prevPilot, f.placeKey, "Blocked earlier");
		await prevPilot.tickets.postUpdate(tBlocked.id, { state: "blocked", text: "wait" });
		const t3 = await createClaimedTicket(ctrl, pilot, f.placeKey, "Done one");
		await pilot.tickets.postUpdate(t3.id, { state: "done", text: "finished" });
		const t4 = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Fresh one", body: "b" });
		await ctrl.tickets.assign(t1.id, { terminal_key: tLive, text: "please take" });

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm, PI_CODING_AGENT_DIR: piDir };
		const plain = await f.run(target, ["status"], { env });
		expect(plain.code).toBe(0);
		expect(plain.stderr).toBe("");
		expect(plain.stdout).toContain("Tower alpha: 3 flights, airport ");
		expect(plain.stdout).toContain(`, server ${health.commit.trim().slice(0, 7)}`);
		expect(plain.stdout).toContain(`Place settings from ${f.placeKey}: worktree folder /wt-root, extra paths docs, setup command set`);
		expect(plain.stdout).toContain(`- owl-1 [live] Checkout flow\n  repo alpha, effort hi (slow role, else thinking high), terminal ${tLive} (working), worktree ${wtOther}, omp session omp-a`);
		expect(plain.stdout).toContain(`  session file ${sessFile}`);
		expect(plain.stdout).toContain(`  working copy ${wtA} (partial), branch wt/owl-1, subfolder sub`);
		expect(plain.stdout).toContain(`  holds: #${t2.id} claimed, #${tBlocked.id} blocked`);
		expect(plain.stdout).toContain(`  assigned, not claimed yet: #${t1.id}`);
		expect(plain.stdout).toContain(`- jay-2 [ended] Search\n  repo alpha, effort lo (smol role, else thinking low), terminal ${tEnded}`);
		expect(plain.stdout).toContain("  condition: ended");
		expect(plain.stdout).toContain(`- fox-3 [starting] Booting\n  repo alpha, effort med (default role), terminal ${tStart}`);
		expect(plain.stdout).toContain(`Queue of alpha\nready: #${t1.id}\nnew: #${t4.id}\ndone: #${t3.id} (owl-1)`);
		expect(f.world.calls.some(c => c[0] === "hc" && c[1] === "get" && c[2] === tLive)).toBe(false);

		const jsonOnly = await f.run(target, ["status", "--json"], { env });
		expect(jsonOnly.code).toBe(0);
		const parsed = JSON.parse(jsonOnly.stdout);
		expect(parsed.text).toBeUndefined();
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
		expect(parsed.flights.map((x: { id: string; session: string; condition?: string }) => [x.id, x.session, x.condition]).sort((a: string[], b: string[]) => a[0].localeCompare(b[0]))).toEqual([
			["fox-3", "starting", undefined],
			["jay-2", "ended", "ended"],
			["owl-1", "live", undefined],
		]);

		const withText = await f.run(target, ["status", "--json", "--with-text"], { env });
		expect(withText.code).toBe(0);
		expect(`${JSON.parse(withText.stdout).text}\n`).toBe(plain.stdout);
	}, 30_000);

	test("classifies unplaced, shared, unregistered, blocked, error, held, and idle conditions", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", "sp1", null, "controller:sp1");

		const sharedWt = path.join(path.dirname(f.repo), "wt-shared");
		const heldWt = path.join(path.dirname(f.repo), "wt-held");
		const idleWt = path.join(path.dirname(f.repo), "wt-idle");
		for (const d of [sharedWt, heldWt, idleWt]) fs.mkdirSync(d, { recursive: true });

		const mk = async (id: string, status: string, launched = Date.now(), worktree?: string, omp?: string) => {
			const term = f.world.shell(f.repo);
			f.world.setState(term, "live", status);
			await admin.agents.upsertFlight("sp1", id, makeFlight(f.repo, id, id, term, { launched }));
			if (!worktree && !omp) return { term, pilot: undefined };
			const { client: pilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", id, term);
			await pilot.agents.registerSession("sp1", { key: `sp1/${id}@${term}`, terminal: term });
			await pilot.agents.updateSession("sp1", `sp1/${id}@${term}`, { terminal: term, worktree, omp_session_id: omp });
			return { term, pilot };
		};

		await mk("unplaced-1", "working", Date.now(), f.repo);
		await mk("shared-1", "working", Date.now(), sharedWt);
		await mk("shared-2", "working", Date.now(), sharedWt);
		await mk("unreg-1", "working", Date.now() - 200_000);
		await mk("unreg-fresh", "working", Date.now());
		await mk("blk-1", "blocked", Date.now(), path.join(path.dirname(f.repo), "wt-blk"));
		await mk("err-1", "error", Date.now(), path.join(path.dirname(f.repo), "wt-err"));

		const { pilot: heldPilot } = await mk("held-1", "working", Date.now(), heldWt, "omp-held");
		const plan = await heldPilot!.plans.create({
			omp_session_id: "omp-held",
			base: "main",
			objectives: ["Ship status"],
			tickets: [],
			steps: [
				{ id: "build", kind: "build", goal: "Build", criteria: ["passes"] },
				{ id: "review", kind: "review", goal: "Review", criteria: [] },
			],
		});
		await heldPilot!.plans.act(plan.id, { by: "pilot", act: { op: "start", id: "build" } });
		await heldPilot!.plans.act(plan.id, { by: "pilot", act: { op: "criteria", id: "build", criteria: ["new"], reason: "update" } });
		const { pilot: activePilot } = await mk("plan-ok", "working", Date.now(), path.join(path.dirname(f.repo), "wt-plan-ok"), "omp-active");
		const activePlan = await activePilot!.plans.create({
			omp_session_id: "omp-active",
			base: "main",
			objectives: ["Active work"],
			tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }, { id: "review", kind: "review", goal: "Review", criteria: [] }],
		});
		await activePilot!.plans.act(activePlan.id, { by: "pilot", act: { op: "start", id: "build" } });

		const { term: idleTerm, pilot: idlePilot } = await mk("idle-1", "idle", Date.now(), idleWt);
		f.world.terminal(idleTerm).status_ms = Date.now() - 11 * 60_000;
		await createClaimedTicket(ctrl, idlePilot!, f.placeKey, "Held by idle");

		const { term: idleFreeTerm } = await mk("idle-free", "idle", Date.now(), path.join(path.dirname(f.repo), "wt-free"));
		f.world.terminal(idleFreeTerm).status_ms = Date.now() - 11 * 60_000;
		const { term: idleFailTerm, pilot: idleFailPilot } = await mk("idle-fail", "idle", Date.now(), path.join(path.dirname(f.repo), "wt-fail"));
		f.world.failHc("get", "internal", "stalled", idleFailTerm);
		f.world.terminal(idleFailTerm).status_ms = Date.now() - 11 * 60_000;
		await createClaimedTicket(ctrl, idleFailPilot!, f.placeKey, "Held by failing probe");
		const { term: idleAsgnTerm } = await mk("idle-asgn", "idle", Date.now(), path.join(path.dirname(f.repo), "wt-asgn"));
		f.world.terminal(idleAsgnTerm).status_ms = Date.now() - 11 * 60_000;
		const asgnTicket = await ctrl.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Assigned to idle", body: "b" });
		await ctrl.tickets.postUpdate(asgnTicket.id, { state: "ready", text: "" });
		await ctrl.tickets.assign(asgnTicket.id, { terminal_key: idleAsgnTerm, text: "take" });

		const res = await f.run(target, ["status", "--json", "--with-text"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(res.code).toBe(0);
		const parsed = JSON.parse(res.stdout);
		const byId = Object.fromEntries(parsed.flights.map((x: { id: string }) => [x.id, x]));
		expect(byId["unplaced-1"].condition).toBe("unplaced");
		expect(byId["shared-1"].condition).toBe("shared");
		expect(byId["shared-2"].condition).toBe("shared");
		expect(byId["unreg-1"].condition).toBe("unregistered");
		expect(byId["unreg-fresh"].condition).toBeUndefined();
		expect(byId["blk-1"].condition).toBe("blocked");
		expect(byId["err-1"].condition).toBe("error");
		expect(byId["held-1"].condition).toBe("held");
		expect(byId["held-1"].planHolds).toBe(1);
		expect(byId["plan-ok"].condition).toBeUndefined();
		expect(byId["plan-ok"].planHolds).toBeUndefined();
		expect(byId["idle-1"].condition).toBe("idle");
		expect(byId["idle-free"].condition).toBeUndefined();
		expect(byId["idle-fail"].condition).toBeUndefined();
		expect(byId["idle-asgn"].condition).toBe("idle");
		expect(f.world.calls.some(c => c[0] === "hc" && c[1] === "get" && c[2] === idleFreeTerm)).toBe(false);
		expect(parsed.text).toContain("Each plan line below carries its pilot's words");
	}, 30_000);

	test("releases ended/stale tickets for controller, stays read-only for flights, and fails closed on unreadable terminals", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const [tLive, tEnded, tOld] = [f.world.shell(f.repo), f.world.shell(f.repo), f.world.shell(f.repo)];
		f.world.setState(tLive, "live", "working");
		f.world.setState(tEnded, "live", null);
		f.world.setState(tOld, "finished");

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.createTower({ id: "sp-old", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.places.set({ folder: f.placeKey, worktree_folder: "/wt-root" });
		await admin.agents.upsertFlight("sp1", "owl-1", makeFlight(f.repo, "owl-1", "Live", tLive));
		await admin.agents.upsertFlight("sp1", "jay-2", makeFlight(f.repo, "jay-2", "Ended", tEnded, { launched: Date.now() - 200_000 }));

		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", "sp1", null, "controller:sp1");
		const { client: endedPilot } = await mintClient(f.server!.url, admin, "pilot", "sp1", "jay-2", tEnded);
		const { tokenFile: liveTokenFile } = await mintClient(f.server!.url, admin, "pilot", "sp1", "owl-1", tLive);
		const { client: stalePilot } = await mintClient(f.server!.url, admin, "pilot", "sp-old", "old-1", tOld);

		const ticket = await createClaimedTicket(ctrl, endedPilot, f.placeKey, "Ended claim");
		const staleTicket = await createClaimedTicket(ctrl, stalePilot, f.placeKey, "Stale claim");
		const ticketStates = async () => [
			(await ctrl.tickets.get(ticket.id)).ticket.state,
			(await ctrl.tickets.get(staleTicket.id)).ticket.state,
		];

		// Flight status is strictly read-only and omits place settings.
		const flightRes = await f.run(target, ["status", "--json", "--with-text"], {
			env: { AIRPORT_FLIGHT: "owl-1", AIRPORT_SPACE: "sp1", AIRPORT_TOKEN_FILE: liveTokenFile },
		});
		expect(flightRes.code).toBe(0);
		expect(JSON.parse(flightRes.stdout).text).not.toContain("Place settings from");
		expect(await ticketStates()).toEqual(["claimed", "claimed"]);
		const flightJson = JSON.parse(flightRes.stdout);
		expect(flightJson.flights.find((x: { id: string }) => x.id === "jay-2").condition).toBe("ended");
		expect(flightJson.text).toContain(`holds: #${ticket.id} claimed`);

		// Unreadable terminals: reports unknown and releases nothing.
		f.world.failHc("ls", "internal");
		const unread = await f.run(target, ["status", "--json", "--with-text"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(unread.code).toBe(0);
		const unreadJson = JSON.parse(unread.stdout);
		expect(unreadJson.flights.every((x: { session: string }) => x.session === "unknown")).toBe(true);
		expect(unreadJson.text).toContain("The terminals could not be read: flights are shown as unknown.");
		expect(await ticketStates()).toEqual(["claimed", "claimed"]);

		// Readable terminals for controller (`--json` poll): releases ended (live shell) and stale (blocked) tickets.
		await stalePilot.tickets.postUpdate(staleTicket.id, { state: "blocked", text: "stuck" });
		f.world.hcFail.delete("ls");
		const settled = await f.run(target, ["status", "--json"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(settled.code).toBe(0);
		expect(await ticketStates()).toEqual(["ready", "ready"]);
	}, 30_000);

	test("reports held-folder hint when workspace has no tower yet", async () => {
		const f = await createCliFixture({ server: true });
		const sp1 = f.world.space("sp1", f.repo);
		const sp2 = f.world.space("sp2", f.repo);
		const t2 = sp2.tabs[0].terminals[0];

		const plain = await f.run(target, ["status"], { env: { HC_TERMINAL_ID: t2 } });
		expect(plain.code).toBe(1);
		expect(plain.stderr).toBe("this workspace has no tower yet\n");

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: sp1.id, place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const { client: ctrl } = await mintClient(f.server!.url, admin, "controller", sp1.id, null, `controller:${sp1.id}`);
		await ctrl.agents.claimFolder(sp1.id);

		const held = await f.run(target, ["status"], { env: { HC_TERMINAL_ID: t2 } });
		expect(held.code).toBe(1);
		expect(held.stderr).toBe(
			`this folder's tower is already open in workspace sp1 (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${f.placeKey}\` in a plain terminal)\n`,
		);
	}, 30_000);

	test("surfaces earlier-flights sweep errors while still exiting 0", async () => {
		const f = await createCliFixture({ server: true });
		const spNew = f.world.space("sp-new", f.repo);
		const ctrlTerm = spNew.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({
			id: "sp-new",
			place_key: f.placeKey,
			place_path: f.repo,
			repo_label: "alpha",
			controller_terminal_key: "controller:sp-new",
		});
		await admin.agents.updateTower("sp-new", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			controller: { terminal: ctrlTerm, tab: spNew.tabs[0].id, since: 5_000, launched: 5_000 },
		});
		await admin.agents.createTower({
			id: "sp-old",
			place_key: f.placeKey,
			place_path: f.repo,
			repo_label: "alpha",
			controller_terminal_key: "controller:sp-old",
		});
		await admin.agents.updateTower("sp-old", {
			label: "alpha",
			folder: f.repo,
			space_folder: f.repo,
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			controller: { terminal: "t-old-ctrl", tab: "tb-old", since: 1_000, launched: 1_000 },
		});
		await admin.agents.upsertFlight("sp-old", "f-old", makeFlight(f.repo, "f-old", "Old", "tf-old"));
		// Make gone-since a directory so reading it as a file fails with EISDIR.
		const badMarker = path.join(path.dirname(f.repo), "state", "spaces", "sp-old", "gone-since");
		fs.mkdirSync(badMarker, { recursive: true });

		const res = await f.run(target, ["status"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-new", HC_TERMINAL_ID: ctrlTerm },
		});
		expect(res.code).toBe(0);
		const lines = res.stdout.trimEnd().split("\n");
		expect(lines.at(-1)).toMatch(/^alpha: (EISDIR|Is a directory)/);
		expect(fs.statSync(badMarker).isDirectory()).toBe(true);
		expect((await admin.agents.listFlights("sp-old")).map(fl => fl.id)).toEqual(["f-old"]);
	}, 30_000);
});
