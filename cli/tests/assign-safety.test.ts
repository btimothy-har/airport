import { afterEach, expect, test } from "bun:test";
import { type AirportClient, createClient } from "../../client/index.ts";
import { type CliFixture, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function startAckStream(client: AirportClient, towerId: string, terminalKey: string) {
	const acked: Array<{ kind: string; payload: unknown }> = [];
	const stream = client.events({
		towerId,
		scope: ["delivery_created"],
		onEvent: async () => {
			const list = await client.deliveries.list(terminalKey);
			for (const d of list) {
				if (d.state !== "pending") continue;
				const claimed = await client.deliveries.claim(d.id);
				acked.push({ kind: claimed.kind, payload: claimed.payload });
				await client.deliveries.ack(d.id, "idle_started");
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

async function setupAssignFixture(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const tA = f.world.shell(f.repo);
	const tAB = f.world.shell(f.repo);
	const tStart = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tAB).status = { app: "omp", state: "idle" };
	// tStart has no agent status yet (still starting within 120 s).

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["a", tA],
		["ab", tAB],
		["st", tStart],
	] as const) {
		await admin.agents.upsertFlight("sp1", id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 5_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const mint = async (flightId: string, terminal: string, towerId = "sp1") => {
		const m = await admin.http.mintToken({ role: "pilot", tower_id: towerId, flight_id: flightId, terminal_key: terminal });
		const client = createClient({ baseUrl: f.server!.url, tokenFile: m.token_file });
		await client.agents.registerSession(towerId, { key: `${towerId}/${flightId}@${terminal}`, terminal });
		await client.agents.updateSession(towerId, `${towerId}/${flightId}@${terminal}`, {
			terminal,
			worktree: `${f.repo}-${towerId}-${flightId}`,
		});
		return client;
	};
	const clientA = await mint("a", tA);
	const clientAB = await mint("ab", tAB);
	const clientStart = await mint("st", tStart);
	return { ctrlTerm, tA, tAB, tStart, admin, clientA, clientAB, clientStart, mint };
}

describeCli("airport assign safety and edge cases", target => {
	test("exact flight id matching, 60-line text whole, astral 2000/2001 bounds, and mixed-case tags", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tAB, admin, clientA, clientAB } = await setupAssignFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		const t1 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "one", body: "work" });
		await admin.tickets.postUpdate(t1.id, { state: "ready", text: "" });
		const t2 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "two", body: "work" });
		await admin.tickets.postUpdate(t2.id, { state: "ready", text: "" });

		// Astral 2001 code points and mixed-case tags refused before delivery.
		const overAstral = await f.run(target, ["assign", "a", String(t1.id), "\u{1F600}".repeat(2001)], { env: ctrlEnv });
		expect(overAstral.code).toBe(1);
		expect(overAstral.stderr).toBe(
			"assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab\n",
		);
		const mixedTag = await f.run(target, ["assign", "a", String(t1.id), "<Hc>nope"], { env: ctrlEnv });
		expect(mixedTag.code).toBe(1);
		expect(mixedTag.stderr).toBe("assign needs a text with no <hc> or <system-…> tag\n");

		const ackA = startAckStream(clientA, "sp1", tA);
		const ackAB = startAckStream(clientAB, "sp1", tAB);
		await Promise.all([ackA.ready, ackAB.ready]);
		try {
			// Exact id match: assigning to "a" delivers only to "a", never prefix-colliding "ab".
			const sixtyLines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
			const r1 = await f.run(target, ["assign", "a", String(t1.id), sixtyLines], { env: ctrlEnv });
			expect(r1.code).toBe(0);
			expect(r1.stdout).toBe(`assigned #${t1.id} to a\n`);
			expect(ackA.acked).toHaveLength(1);
			expect(ackAB.acked).toHaveLength(0);
			expect(ackA.acked[0]?.payload).toEqual({ ticket_id: t1.id, sent_back: false, text: sixtyLines });
			// Exactly 2000 astral code points accepted and delivered whole.
			const astral2000 = "\u{1F600}".repeat(2000);
			const r2 = await f.run(target, ["assign", "a", String(t2.id), astral2000], { env: ctrlEnv });
			expect(r2.code).toBe(0);
			expect(r2.stdout).toBe(`assigned #${t2.id} to a\n`);
			expect(ackA.acked[1]?.payload).toEqual({ ticket_id: t2.id, sent_back: false, text: astral2000 });
		} finally {
			ackA.stop();
			ackAB.stop();
		}
	}, 30_000);

	test("refuses starting, closed-live, and other-tower-live holders; reassigns blocked ended holder and done tickets", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tAB, tStart, admin, clientA, clientAB, clientStart, mint } = await setupAssignFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		// 1. Still-starting holder is NOT put back.
		const tStarting = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "starting", body: "work" });
		await admin.tickets.postUpdate(tStarting.id, { state: "ready", text: "" });
		await clientStart.tickets.postUpdate(tStarting.id, { state: "claimed", text: "mine" });
		const resStarting = await f.run(target, ["assign", "a", String(tStarting.id)], { env: ctrlEnv });
		expect(resStarting.code).toBe(1);
		expect(resStarting.stderr).toBe(`ticket #${tStarting.id} is held by sp1/st@${tStart}: ask its pilot to let it go\n`);
		expect((await admin.tickets.get(tStarting.id)).ticket.state).toBe("claimed");

		// 2. Closed flight whose terminal still runs: claimed refused, done assigned immediately.
		const tClosedLive = f.world.shell(f.repo);
		f.world.terminal(tClosedLive).status = { app: "omp", state: "idle" };
		const clientClosed = await mint("gone", tClosedLive);
		const tClosedClaimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "closed-claimed", body: "work" });
		await admin.tickets.postUpdate(tClosedClaimed.id, { state: "ready", text: "" });
		await clientClosed.tickets.postUpdate(tClosedClaimed.id, { state: "claimed", text: "working" });
		const tClosedDone = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "closed-done", body: "work" });
		await admin.tickets.postUpdate(tClosedDone.id, { state: "ready", text: "" });
		await clientClosed.tickets.postUpdate(tClosedDone.id, { state: "claimed", text: "working" });
		await clientClosed.tickets.postUpdate(tClosedDone.id, { state: "done", text: "ready" });

		const resClosedLive = await f.run(target, ["assign", "a", String(tClosedClaimed.id)], { env: ctrlEnv });
		expect(resClosedLive.code).toBe(1);
		expect(resClosedLive.stderr).toBe(
			`ticket #${tClosedClaimed.id} is held by sp1/gone@${tClosedLive}, whose terminal ${tClosedLive} may still run: end it in Herdr\n`,
		);

		// 3. Another tower's live holder refused; once its terminal finishes, reassigned cleanly.
		await admin.agents.createTower({ id: "sp2", place_key: f.placeKey, place_path: f.repo, repo_label: "beta" });
		const tOther = f.world.shell(f.repo);
		f.world.terminal(tOther).status = { app: "omp", state: "idle" };
		const clientOther = await mint("lark", tOther, "sp2");
		const tOtherHeld = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "other-tower", body: "work" });
		await admin.tickets.postUpdate(tOtherHeld.id, { state: "ready", text: "" });
		await clientOther.tickets.postUpdate(tOtherHeld.id, { state: "claimed", text: "elsewhere" });

		const resOtherLive = await f.run(target, ["assign", "a", String(tOtherHeld.id)], { env: ctrlEnv });
		expect(resOtherLive.code).toBe(1);
		expect(resOtherLive.stderr).toBe(
			`ticket #${tOtherHeld.id} is held by sp2/lark@${tOther}, a flight of another tower: bring it to the user\n`,
		);

		// 4. Blocked ticket held by an ended flight is reassigned cleanly; done ticket by another flight is first assignment,
		//    and sent back preserves branch/pull_url.
		const tBlocked = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "blocked", body: "work" });
		await admin.tickets.postUpdate(tBlocked.id, { state: "ready", text: "" });
		await clientAB.tickets.postUpdate(tBlocked.id, { state: "claimed", text: "start" });
		await clientAB.tickets.postUpdate(tBlocked.id, { state: "blocked", text: "waiting" });

		const tDone = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "done-pr", body: "work" });
		await admin.tickets.postUpdate(tDone.id, { state: "ready", text: "" });
		await clientA.tickets.postUpdate(tDone.id, { state: "claimed", text: "start" });
		await clientA.tickets.postUpdate(tDone.id, {
			state: "done",
			text: "shipped",
			branch: "feat/keep-me",
			pull: "https://example.test/pull/7",
		});

		f.world.terminal(tClosedLive).state = "finished";
		f.world.terminal(tAB).state = "finished";
		f.world.terminal(tOther).state = "finished";

		const ackA = startAckStream(clientA, "sp1", tA);
		await ackA.ready;
		try {
			const rClosedDone = await f.run(target, ["assign", "a", String(tClosedDone.id)], { env: ctrlEnv });
			expect(rClosedDone.code).toBe(0);
			expect(rClosedDone.stdout).toBe(`assigned #${tClosedDone.id} to a\n`);

			// Closed flight of this tower whose terminal has now ended is reassigned cleanly.
			const rClosedFreed = await f.run(target, ["assign", "a", String(tClosedClaimed.id)], { env: ctrlEnv });
			expect(rClosedFreed.code).toBe(0);
			expect(rClosedFreed.stdout).toBe(`assigned #${tClosedClaimed.id} to a\n`);

			// Another tower's finished holder passes the CLI live-holder check; the server enforces cross-tower ownership.
			const rOtherFreed = await f.run(target, ["assign", "a", String(tOtherHeld.id)], { env: ctrlEnv });
			expect(rOtherFreed.code).toBe(1);
			expect(rOtherFreed.stderr).not.toContain("a flight of another tower: bring it to the user");

			const rBlocked = await f.run(target, ["assign", "a", String(tBlocked.id), "take over"], { env: ctrlEnv });
			expect(rBlocked.code).toBe(0);
			expect(rBlocked.stdout).toBe(`assigned #${tBlocked.id} to a\n`);

			// Sent back to the flight that reported it done preserves branch and pull_url.
			const rBack = await f.run(target, ["assign", "a", String(tDone.id), "fix lint"], { env: ctrlEnv });
			expect(rBack.code).toBe(0);
			expect(rBack.stdout).toBe(`sent #${tDone.id} back to a\n`);
			const doneAfter = (await admin.tickets.get(tDone.id)).ticket;
			expect(doneAfter.branch).toBe("feat/keep-me");
			expect(doneAfter.pull).toBe("https://example.test/pull/7");
		} finally {
			ackA.stop();
		}
	}, 30_000);
});
