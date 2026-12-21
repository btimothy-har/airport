import { afterEach, expect, test } from "bun:test";
import { type AirportClient, createClient } from "../../client/index.ts";
import { type CliFixture, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function ackStream(client: AirportClient, towerId: string, terminalKey: string, mode: "idle_started" | "failed" = "idle_started") {
	const acked: Array<{ kind: string; sender: string; payload: unknown }> = [];
	const stream = client.events({
		towerId,
		scope: ["delivery_created"],
		onEvent: async () => {
			const list = await client.deliveries.list(terminalKey);
			for (const d of list) {
				if (d.state !== "pending") continue;
				const claimed = await client.deliveries.claim(d.id);
				acked.push({ kind: claimed.kind, sender: claimed.sender, payload: claimed.payload });
				await client.deliveries.ack(d.id, mode);
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

async function setupSendFixture(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const tA = f.world.shell(f.repo);
	const tAB = f.world.shell(f.repo);
	const tStart = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tAB).status = { app: "omp", state: "idle" };

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["a", tA],
		["ab", tAB],
		["st", tStart],
	] as const) {
		await admin.agents.upsertFlight(tower.id, id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 5_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const mint = async (flightId: string, terminal: string) => {
		const m = await admin.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: flightId, terminal_key: terminal });
		const client = createClient({ baseUrl: f.server!.url, tokenFile: m.token_file });
		await client.agents.registerSession(tower.id, { key: `${tower.id}/${flightId}@${terminal}`, terminal });
		await client.agents.updateSession(tower.id, `${tower.id}/${flightId}@${terminal}`, {
			terminal,
			worktree: `${f.repo}-${flightId}`,
		});
		return { tokenFile: m.token_file, client };
	};
	const a = await mint("a", tA);
	const ab = await mint("ab", tAB);
	const st = await mint("st", tStart);
	return { towerId: tower.id, ctrlTerm, tA, tAB, tStart, admin, a, ab, st };
}

describeCli("airport send and delivery edge cases", target => {
	test("exact id, 60-line text, astral 2000/2001 bounds, blank-only rules, empty HC_TERMINAL_ID, and no hc send", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, tA, tAB, admin, a, ab } = await setupSendFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const flightAEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_FLIGHT: "a",
			AIRPORT_SPACE: towerId,
			AIRPORT_TOKEN_FILE: a.tokenFile,
			HC_TERMINAL_ID: tA,
		};

		// Refusals write zero delivery rows.
		const badAstral = await f.run(target, ["send", "ab", "\u{1F600}".repeat(2001)], { env: flightAEnv });
		expect(badAstral.code).toBe(1);
		expect(badAstral.stderr).toBe(
			"send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab\n",
		);
		const blankFlight = await f.run(target, ["send", "ab", "   "], { env: flightAEnv });
		expect(blankFlight.code).toBe(1);
		expect(blankFlight.stderr).toBe(
			"send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab\n",
		);
		const badRole = await f.run(target, ["send", "a", "hi"], {
			env: { AIRPORT_ROLE: "Controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm },
		});
		expect(badRole.code).toBe(1);
		expect(badRole.stderr).toBe("send runs in a controller's or a flight's session: use the flight tool\n");
		const prefixBad = await f.run(target, ["send", "a-", "hi"], { env: ctrlEnv });
		expect(prefixBad.code).toBe(1);
		expect(prefixBad.stderr).toBe("no flight a-\n");
		const caseBad = await f.run(target, ["send", "A", "hi"], { env: ctrlEnv });
		expect(caseBad.code).toBe(1);
		expect(caseBad.stderr).toBe("no flight A\n");
		const noTermToCtrl = await f.run(target, ["send", "controller", "help"], {
			env: { ...flightAEnv, HC_TERMINAL_ID: "" },
		});
		expect(noTermToCtrl.code).toBe(1);
		expect(noTermToCtrl.stderr).toBe("a message to the controller needs HC_TERMINAL_ID\n");
		expect(await admin.messageBoard.listTopics(towerId)).toEqual([]);
		expect(await a.client.deliveries.list(tA)).toEqual([]);
		expect(await ab.client.deliveries.list(tAB)).toEqual([]);
		const ackA = ackStream(a.client, towerId, tA);
		const ackAB = ackStream(ab.client, towerId, tAB);
		await Promise.all([ackA.ready, ackAB.ready]);
		try {
			// Exact whole-id match + 60-line text delivered whole to "a", never "ab".
			const sixty = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
			const r60 = await f.run(target, ["send", "a", sixty], { env: ctrlEnv });
			expect(r60.code).toBe(0);
			expect(r60.stdout).toBe("sent to a\n");
			expect(ackA.acked).toEqual([{ kind: "direct", sender: "controller", payload: sixty }]);
			expect(ackAB.acked).toEqual([]);

			// Controller blank-only text delivered as given.
			const rBlank = await f.run(target, ["send", "a", "   "], { env: ctrlEnv });
			expect(rBlank.code).toBe(0);
			expect(ackA.acked[1]?.payload).toBe("   ");

			// Flight-to-flight 2000 astral code points accepted and delivered whole.
			const astral2000 = "\u{1F600}".repeat(2000);
			const rAstral = await f.run(target, ["send", "ab", astral2000], { env: flightAEnv });
			expect(rAstral.code).toBe(0);
			expect(rAstral.stdout).toBe("sent to ab\n");
			expect(ackAB.acked).toEqual([{ kind: "direct", sender: "a", payload: astral2000 }]);
		} finally {
			ackA.stop();
			ackAB.stop();
		}
		// No `hc send` ever runs for a message.
		expect(f.world.sent()).toEqual([]);
	}, 30_000);

	test("unreadable hc ls releases nothing, refusals write no row, gone terminal releases on assign, and omp refusal rolls back assign", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, tA, tAB, tStart, admin, a, ab, st } = await setupSendFixture(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };

		const tk = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "work", body: "b" });
		await admin.tickets.postUpdate(tk.id, { state: "ready", text: "" });
		await ab.client.tickets.postUpdate(tk.id, { state: "claimed", text: "mine" });

		// 1. Unreadable hc ls fails and leaves ab's claim untouched (releases nothing, writes no delivery).
		f.world.hcFail.set("ls", { kind: "internal", message: "daemon down" });
		const lsFail = await f.run(target, ["send", "ab", "ping"], { env: ctrlEnv });
		expect(lsFail.code).toBe(1);
		expect(lsFail.stderr).toBe("hc ls failed: daemon down\n");
		expect((await admin.tickets.get(tk.id)).ticket.state).toBe("claimed");
		expect((await admin.tickets.get(tk.id)).ticket.holder).toBe(`${towerId}/ab@${tAB}`);
		expect(await ab.client.deliveries.list(tAB)).toEqual([]);
		f.world.hcFail.delete("ls");

		// 2. Starting flight refusal writes no delivery row.
		const startRef = await f.run(target, ["send", "st", "ping"], { env: ctrlEnv });
		expect(startRef.code).toBe(1);
		expect(startRef.stderr).toBe("flight st is still starting: try again shortly\n");
		expect(await st.client.deliveries.list(tStart)).toEqual([]);

		// 3. Gone terminal (removed from hc ls) on assign releases its holds and refuses, writing no delivery.
		f.world.terminals.delete(tAB);
		const goneAssign = await f.run(target, ["assign", "ab", String(tk.id)], { env: ctrlEnv });
		expect(goneAssign.code).toBe(1);
		expect(goneAssign.stderr).toBe("flight ab's session has ended: start it again, on the user's yes\n");
		expect((await admin.tickets.get(tk.id)).ticket.state).toBe("ready");
		expect((await admin.tickets.get(tk.id)).ticket.holder).toBeNull();
		expect(await ab.client.deliveries.list(tAB)).toEqual([]);

		// 4. When omp refuses an assignment delivery (mode: "failed"), assign fails and rolls back assigned_to.
		const failA = ackStream(a.client, towerId, tA, "failed");
		await failA.ready;
		try {
			const refused = await f.run(target, ["assign", "a", String(tk.id), "try"], { env: ctrlEnv });
			expect(refused.code).toBe(1);
			expect(refused.stderr).toBe(
				"flight a's session could not take the message: not delivered; try again shortly, or bring it to the user\n",
			);
			expect((await admin.tickets.get(tk.id)).ticket.assigned_to).toBeNull();
		} finally {
			failA.stop();
		}
		expect(f.world.sent()).toEqual([]);
	}, 30_000);
});
