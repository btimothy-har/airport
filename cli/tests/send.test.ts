import { afterEach, expect, test } from "bun:test";
import { type AirportClient, createClient } from "../../client/index.ts";
import { type CliFixture, type CliTarget, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function cmdString(target: CliTarget, argv: string[]): string {
	return [...target.cmd, ...argv].map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ");
}

async function setupTowerWithFlights(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const tA = f.world.shell(f.repo);
	const tB = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tB).status = { app: "omp", state: "idle" };

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["owl-1", tA],
		["owl-2", tB],
	] as const) {
		await admin.agents.upsertFlight("sp1", id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 10_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const pilotA = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-1", terminal_key: tA });
	const pilotB = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "owl-2", terminal_key: tB });
	const clientA = createClient({ baseUrl: f.server!.url, tokenFile: pilotA.token_file });
	const clientB = createClient({ baseUrl: f.server!.url, tokenFile: pilotB.token_file });
	return { sp, ctrlTerm, tA, tB, admin, pilotA, pilotB, clientA, clientB };
}

function startAckStream(client: AirportClient, terminalKey: string) {
	const acked: Array<{ kind: string; sender: string; payload: unknown }> = [];
	const stream = client.events({
		towerId: "sp1",
		scope: ["delivery_created"],
		onEvent: async () => {
			const list = await client.deliveries.list(terminalKey);
			for (const d of list) {
				if (d.state !== "pending") continue;
				const claimed = await client.deliveries.claim(d.id);
				acked.push({ kind: claimed.kind, sender: claimed.sender, payload: claimed.payload });
				await client.deliveries.ack(d.id, "idle_started");
			}
		},
	});
	return {
		acked,
		ready: stream.ready,
		stop: () => stream.close(),
	};
}

describeCli("airport send", target => {
	test("refuses guards, bad args, forged AIRPORT_FLIGHT, tags, control chars, and blank/overlong text", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, pilotA } = await setupTowerWithFlights(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const flightEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_FLIGHT: "owl-1",
			AIRPORT_SPACE: "sp1",
			AIRPORT_TOKEN_FILE: pilotA.token_file,
			HC_TERMINAL_ID: tA,
		};

		const cases: Array<[string, string[], Record<string, string>, string]> = [
			["outside session", ["send", "owl-1", "hi"], { HC_TERMINAL_ID: ctrlTerm }, "send runs in a controller's or a flight's session: use the flight tool"],
			["agent shell", ["send", "owl-1", "hi"], { ...ctrlEnv, OMPCODE: "1" }, "send is refused in an agent's shell: use the flight tool"],
			["missing text", ["send", "owl-1"], ctrlEnv, "send needs flight, text"],
			["forged controller flight", ["send", "owl-1", "hi"], { ...flightEnv, AIRPORT_FLIGHT: "controller" }, "a flight cannot send as the controller"],
			["forged unknown flight", ["send", "owl-1", "hi"], { ...flightEnv, AIRPORT_FLIGHT: "ghost-9" }, "send needs AIRPORT_FLIGHT to name a flight of this tower"],
			["flight to self", ["send", "owl-1", "hi"], flightEnv, "a flight does not send to itself"],
			["control char", ["send", "owl-1", "a\x1bb"], ctrlEnv, "send needs a text with no control character or line separator but newline and tab"],
			["line separator", ["send", "owl-1", "a\u2028b"], ctrlEnv, "send needs a text with no control character or line separator but newline and tab"],
			["hc tag", ["send", "owl-1", "<hc>hi"], ctrlEnv, "send needs a text with no <hc> or <system-…> tag"],
			["system tag", ["send", "owl-1", "x </SYSTEM-reminder>"], ctrlEnv, "send needs a text with no <hc> or <system-…> tag"],
			["flight blank text", ["send", "owl-2", "   "], flightEnv, "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"],
			["flight overlong text", ["send", "owl-2", "x".repeat(2001)], flightEnv, "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"],
			["flight to controller without terminal", ["send", "controller", "need decision"], { ...flightEnv, HC_TERMINAL_ID: "" }, "a message to the controller needs HC_TERMINAL_ID"],
		];

		for (const [label, argv, env, expected] of cases) {
			const res = await f.run(target, argv, { env });
			expect(res.code, label).toBe(1);
			expect(res.stdout, label).toBe("");
			expect(res.stderr, label).toBe(`${expected}\n`);
		}
	}, 30_000);

	test("delivers controller, flight-to-flight, stdin, and flight-to-controller messages; enforces 5 s withdraw and SIGTERM cleanup", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, tB, admin, pilotA, clientA, clientB } = await setupTowerWithFlights(f);
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const flightEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_FLIGHT: "owl-1",
			AIRPORT_SPACE: "sp1",
			AIRPORT_TOKEN_FILE: pilotA.token_file,
			HC_TERMINAL_ID: tA,
		};

		// 1. Live controller send (including >2000 chars) and stdin send.
		const ackA = startAckStream(clientA, tA);
		await ackA.ready;
		try {
			const longText = "x".repeat(2100);
			const res = await f.run(target, ["send", "owl-1", longText], { env: ctrlEnv });
			expect(res.stderr).toBe("");
			expect(res.code).toBe(0);
			expect(res.stdout).toBe("sent to owl-1\n");
			expect(ackA.acked[0]).toEqual({ kind: "direct", sender: "controller", payload: longText });

			const stdinWrapper: CliTarget = {
				name: `${target.name}-stdin`,
				cmd: ["/bin/sh", "-c", `printf '  from stdin\\n' | ${cmdString(target, ["send", "owl-1"])}`],
			};
			const viaStdin = await f.run(stdinWrapper, [], { env: ctrlEnv });
			expect(viaStdin.code).toBe(0);
			expect(viaStdin.stdout).toBe("sent to owl-1\n");
			expect(ackA.acked[1]).toEqual({ kind: "direct", sender: "controller", payload: "from stdin" });
		} finally {
			ackA.stop();
		}

		// 2. Flight-to-flight send and flight-to-controller topic creation.
		const ackB = startAckStream(clientB, tB);
		await ackB.ready;
		try {
			const f2f = await f.run(target, ["send", "owl-2", "ready", "to", "merge"], { env: flightEnv });
			expect(f2f.code).toBe(0);
			expect(f2f.stdout).toBe("sent to owl-2\n");
			expect(ackB.acked[0]).toEqual({ kind: "direct", sender: "owl-1", payload: "ready to merge" });
		} finally {
			ackB.stop();
		}

		const toCtrl = await f.run(target, ["send", "controller", "blocked on schema"], { env: flightEnv });
		expect(toCtrl.code).toBe(0);
		expect(toCtrl.stdout).toBe("sent to the controller: it reads it with its updates\n");
		const topics = await admin.messageBoard.listTopics("sp1");
		expect(topics.some(t => t.title === "flight owl-1")).toBe(true);

		// 3. SIGTERM while waiting withdraws the pending delivery cleanly.
		const termWrapper: CliTarget = {
			name: `${target.name}-sigterm`,
			cmd: [
				"/bin/sh",
				"-c",
				`${cmdString(target, ["send", "owl-1", "abort-me"])} & pid=$!; sleep 0.3; kill -TERM "$pid"; wait "$pid"`,
			],
		};
		const stopped = await f.run(termWrapper, [], { env: ctrlEnv });
		expect(stopped.code).toBe(1);
		expect(stopped.stderr).toBe("the send was stopped: nothing was delivered\n");
		const afterStop = await clientA.deliveries.list(tA);
		const abortedRow = afterStop.find(d => d.payload === "abort-me");
		expect(abortedRow?.state).toBe("withdrawn");

		// 4. Unacknowledged delivery withdraws after 5 s with exact wording.

		// 5. Shared worktree refuses send; ended session releases held tickets for controller.
		const sharedWt = `${f.repo}-shared`;
		await clientA.agents.registerSession("sp1", { key: `sp1/owl-1@${tA}`, terminal: tA });
		await clientA.agents.updateSession("sp1", `sp1/owl-1@${tA}`, { terminal: tA, worktree: sharedWt });
		await clientB.agents.registerSession("sp1", { key: `sp1/owl-2@${tB}`, terminal: tB });
		await clientB.agents.updateSession("sp1", `sp1/owl-2@${tB}`, { terminal: tB, worktree: sharedWt });
		const shared = await f.run(target, ["send", "owl-1", "hi"], { env: ctrlEnv });
		expect(shared.code).toBe(1);
		expect(shared.stderr).toBe(`flight owl-1 shares its worktree ${sharedWt} with owl-2 (${tB}): bring it to the user\n`);

		const created = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "held", body: "work" });
		await admin.tickets.postUpdate(created.id, { state: "ready", kind: "promote", text: "" });
		await clientB.tickets.postUpdate(created.id, { state: "claimed", kind: "claim", text: "starting" });
		f.world.terminal(tB).state = "finished";
		const ended = await f.run(target, ["send", "owl-2", "ping"], { env: ctrlEnv });
		expect(ended.code).toBe(1);
		expect(ended.stderr).toBe("flight owl-2's session has ended: start it again, on the user's yes\n");
		const afterRelease = await admin.tickets.get(created.id);
		expect(afterRelease.ticket.state).toBe("ready");
		expect(afterRelease.ticket.holder).toBeNull();
		const timedOut = await f.run(target, ["send", "owl-1", "nobody listening"], { env: ctrlEnv });
		expect(timedOut.code).toBe(1);
		expect(timedOut.stderr).toBe(
			"flight owl-1 did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user\n",
		);
	}, 30_000);
});
