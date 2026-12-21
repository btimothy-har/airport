import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { type CliFixture, cleanupCliFixtures, createCliFixture, describeCli, startAckStream } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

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
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	const towerId = tower.id;
	for (const [id, terminal] of [
		["a", tA],
		["ab", tAB],
		["st", tStart],
	] as const) {
		await admin.agents.upsertFlight(towerId, id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 5_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const mint = async (flightId: string, terminal: string, tid = towerId) => {
		const m = await admin.http.mintToken({ role: "pilot", tower_id: tid, flight_id: flightId, terminal_key: terminal });
		const client = createClient({ baseUrl: f.server!.url, tokenFile: m.token_file });
		await client.agents.registerSession(tid, { key: `${tid}/${flightId}@${terminal}`, terminal });
		await client.agents.updateSession(tid, `${tid}/${flightId}@${terminal}`, {
			terminal,
			worktree: `${f.repo}-${tid}-${flightId}`,
		});
		return client;
	};
	const clientA = await mint("a", tA);
	const clientAB = await mint("ab", tAB);
	const clientStart = await mint("st", tStart);
	const fileReady = async (title: string) => {
		const tk = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title, body: "work" });
		await admin.tickets.postUpdate(tk.id, { state: "ready", text: "" });
		return tk;
	};
	return { ctrlTerm, tA, tAB, tStart, admin, clientA, clientAB, clientStart, mint, fileReady, towerId };
}

describeCli("airport assign safety and edge cases", target => {
	test("exact flight id matching, 60-line text whole, astral 2000/2001 bounds, and mixed-case tags", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tAB, clientA, clientAB, fileReady, towerId } = await setupAssignFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const t1 = await fileReady("one");
		const t2 = await fileReady("two");
		// Astral 2001 code points and mixed-case tags refused before delivery.
		const overAstral = await f.run(target, ["assign", "a", String(t1.id), "\u{1F600}".repeat(2001)], { env: ctrlEnv });
		expect(overAstral.code).toBe(1);
		expect(overAstral.stderr).toBe(
			"assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab\n",
		);
		const mixedTag = await f.run(target, ["assign", "a", String(t1.id), "<Hc>nope"], { env: ctrlEnv });
		expect(mixedTag.code).toBe(1);
		expect(mixedTag.stderr).toBe("assign needs a text with no <hc> or <system-…> tag\n");

		const ackA = startAckStream(clientA, tA, "idle_started", towerId);
		const ackAB = startAckStream(clientAB, tAB, "idle_started", towerId);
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
		const { ctrlTerm, tA, tAB, tStart, admin, clientA, clientAB, clientStart, mint, fileReady, towerId } = await setupAssignFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const ackA = startAckStream(clientA, tA, "idle_started", towerId);
		await ackA.ready;
		try {
			// 1. Still-starting holder is NOT put back and nothing is delivered.
			const tStarting = await fileReady("starting");
			await clientStart.tickets.postUpdate(tStarting.id, { state: "claimed", text: "mine" });
			const resStarting = await f.run(target, ["assign", "a", String(tStarting.id)], { env: ctrlEnv });
			expect(resStarting.code).toBe(1);
			expect(resStarting.stderr).toBe(`ticket #${tStarting.id} is held by ${towerId}/st@${tStart}: ask its pilot to let it go\n`);
			const startingAfter = (await admin.tickets.get(tStarting.id)).ticket;
			expect(startingAfter.state).toBe("claimed");
			expect(startingAfter.holder).toBe(`${towerId}/st@${tStart}`);
			expect(ackA.acked).toHaveLength(0);

			// 2. Closed flight whose terminal still runs: claimed refused (nothing delivered, holder kept), done assigned immediately.
			const tClosedLive = f.world.shell(f.repo);
			f.world.terminal(tClosedLive).status = { app: "omp", state: "idle" };
			const clientClosed = await mint("gone", tClosedLive);
			const tClosedClaimed = await fileReady("closed-claimed");
			await clientClosed.tickets.postUpdate(tClosedClaimed.id, { state: "claimed", text: "working" });
			const tClosedDone = await fileReady("closed-done");
			await clientClosed.tickets.postUpdate(tClosedDone.id, { state: "claimed", text: "working" });
			await clientClosed.tickets.postUpdate(tClosedDone.id, { state: "done", text: "ready" });

			const resClosedLive = await f.run(target, ["assign", "a", String(tClosedClaimed.id)], { env: ctrlEnv });
			expect(resClosedLive.code).toBe(1);
			expect(resClosedLive.stderr).toBe(
				`ticket #${tClosedClaimed.id} is held by ${towerId}/gone@${tClosedLive}, whose terminal ${tClosedLive} may still run: end it in Herdr\n`,
			);
			const closedAfter = (await admin.tickets.get(tClosedClaimed.id)).ticket;
			expect(closedAfter.state).toBe("claimed");
			expect(closedAfter.holder).toBe(`${towerId}/gone@${tClosedLive}`);
			expect(ackA.acked).toHaveLength(0);

			const rClosedDone = await f.run(target, ["assign", "a", String(tClosedDone.id)], { env: ctrlEnv });
			expect(rClosedDone.code).toBe(0);
			expect(rClosedDone.stdout).toBe(`assigned #${tClosedDone.id} to a\n`);
			expect(ackA.acked).toHaveLength(1);

			// 3. Another tower's live holder refused (nothing delivered, holder kept).
			// Register sp2's pilot before putting the ended tower at the same place.
			const tOther = f.world.shell(f.repo);
			f.world.terminal(tOther).status = { app: "omp", state: "idle" };
			const db = new Database(path.join(f.server!.home, "airport.db"));
			let clientOther;
			try {
				db.run("PRAGMA busy_timeout = 5000");
				db.run(
					"INSERT INTO towers (id, place_key, place_path, repo_label, reports_enabled, created_at) VALUES (?, ?, ?, ?, 0, 1)",
					["sp2", `${f.placeKey}/other`, f.repo, "beta"],
				);
				clientOther = await mint("lark", tOther, "sp2");
				db.run("UPDATE towers SET ended_at = 1, place_key = ? WHERE id = 'sp2'", [f.placeKey]);
			} finally {
				db.close();
			}
			const tOtherHeld = await fileReady("other-tower");
			await clientOther.tickets.postUpdate(tOtherHeld.id, { state: "claimed", text: "elsewhere" });

			const resOtherLive = await f.run(target, ["assign", "a", String(tOtherHeld.id)], { env: ctrlEnv });
			expect(resOtherLive.code).toBe(1);
			expect(resOtherLive.stderr).toBe(
				`ticket #${tOtherHeld.id} is held by sp2/lark@${tOther}, a flight of another tower: bring it to the user\n`,
			);
			const otherAfter = (await admin.tickets.get(tOtherHeld.id)).ticket;
			expect(otherAfter.state).toBe("claimed");
			expect(otherAfter.holder).toBe(`sp2/lark@${tOther}`);
			expect(ackA.acked).toHaveLength(1);

			// 4. Blocked ended holder, closed finished holder, and send-back metadata preservation.
			const tBlocked = await fileReady("blocked");
			await clientAB.tickets.postUpdate(tBlocked.id, { state: "claimed", text: "start" });
			await clientAB.tickets.postUpdate(tBlocked.id, { state: "blocked", text: "waiting" });
			const tDone = await fileReady("done-pr");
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

			const rClosedFreed = await f.run(target, ["assign", "a", String(tClosedClaimed.id)], { env: ctrlEnv });
			expect(rClosedFreed.code).toBe(0);
			expect(rClosedFreed.stdout).toBe(`assigned #${tClosedClaimed.id} to a\n`);

			// Another tower's finished holder passes the CLI live-holder check; the server enforces cross-tower ownership.
			const rOtherFreed = await f.run(target, ["assign", "a", String(tOtherHeld.id)], { env: ctrlEnv });
			expect(rOtherFreed.code).toBe(1);
			expect(rOtherFreed.stderr).toBe(`ticket #${tOtherHeld.id} is held by another tower's flight\n`);
			expect((await admin.tickets.get(tOtherHeld.id)).ticket.holder).toBe(`sp2/lark@${tOther}`);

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
