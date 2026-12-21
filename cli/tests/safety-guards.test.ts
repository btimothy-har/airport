import { afterEach, expect, test } from "bun:test";
import { type AirportClient, createClient } from "../../client/index.ts";
import { type CliFixture, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

async function setupTower(f: CliFixture) {
	const sp = f.world.space("sp1", f.repo);
	const ctrlTerm = sp.tabs[0].terminals[0];
	const tA = f.world.shell(f.repo);
	const tB = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tB).status = { app: "omp", state: "idle" };

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["owl-1", tA],
		["owl-2", tB],
	] as const) {
		await admin.agents.upsertFlight(tower.id, id, {
			id,
			title: `flight ${id}`,
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal,
			launched: Date.now() - 10_000,
			copy: { path: `${f.repo}-${id}`, branch: `wt/${id}`, base: "main" },
		});
	}
	const pilotA = await admin.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: "owl-1", terminal_key: tA });
	const pilotB = await admin.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: "owl-2", terminal_key: tB });
	const clientA = createClient({ baseUrl: f.server!.url, tokenFile: pilotA.token_file });
	const clientB = createClient({ baseUrl: f.server!.url, tokenFile: pilotB.token_file });
	await clientA.agents.registerSession(tower.id, { key: `${tower.id}/owl-1@${tA}`, terminal: tA });
	await clientA.agents.updateSession(tower.id, `${tower.id}/owl-1@${tA}`, { terminal: tA, worktree: `${f.repo}-owl-1` });
	await clientB.agents.registerSession(tower.id, { key: `${tower.id}/owl-2@${tB}`, terminal: tB });
	await clientB.agents.updateSession(tower.id, `${tower.id}/owl-2@${tB}`, { terminal: tB, worktree: `${f.repo}-owl-2` });
	return { towerId: tower.id, ctrlTerm, tA, tB, admin, pilotA, clientA, clientB };
}

function startAckStream(client: AirportClient, towerId: string, terminalKey: string) {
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
				await client.deliveries.ack(d.id, "idle_started");
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

describeCli("airport safety guards", target => {
	test("flight-session guard refuses normal and whitespace AIRPORT_FLIGHT with zero hc calls or mutations, while allowing status, open, and install", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, tA, admin, pilotA } = await setupTower(f);
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "ready task", body: "work" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
		const flightsBefore = await admin.agents.listFlights(towerId);

		const blockedArgvs: Array<[string[], string]> = [
			[["new"], "flights do not change the tower"],
			[["start"], "flights do not change the tower"],
			[["start", "owl-1"], "flights do not change the tower"],
			[["close"], "flights do not change the tower"],
			[["close", "owl-1"], "flights do not change the tower"],
			[["assign"], "flights do not change the tower"],
			[["assign", "owl-1", "x"], "flights do not change the tower"],
			[["assign", "owl-1", String(ticket.id)], "flights do not change the tower"],
			[["sessions"], "only the controller lists earlier sessions"],
		];

		for (const flightVal of ["owl-1", " ", "\t", "\n"]) {
			f.world.calls.length = 0;
			const env = {
				AIRPORT_ROLE: "flight",
				AIRPORT_FLIGHT: flightVal,
				AIRPORT_SPACE: towerId,
				AIRPORT_TOKEN_FILE: pilotA.token_file,
				HC_TERMINAL_ID: tA,
			};
			for (const [argv, expected] of blockedArgvs) {
				const res = await f.run(target, argv, { env, stdin: "not valid json" });
				expect(res.code, `${JSON.stringify(flightVal)} ${argv.join(" ")}`).toBe(1);
				expect(res.stdout, `${JSON.stringify(flightVal)} ${argv.join(" ")}`).toBe("");
				expect(res.stderr, `${JSON.stringify(flightVal)} ${argv.join(" ")}`).toBe(`${expected}\n`);
			}
			expect(f.world.calls, `zero hc calls for AIRPORT_FLIGHT=${JSON.stringify(flightVal)}`).toEqual([]);

			const statusRes = await f.run(target, ["status"], { env });
			expect(statusRes.code, `status works for ${JSON.stringify(flightVal)}`).toBe(0);
			expect(statusRes.stdout).toContain("owl-1");
		}

		// Ticket and flights remain untouched.
		expect(await admin.agents.listFlights(towerId)).toEqual(flightsBefore);
		const afterTicket = await admin.tickets.get(ticket.id);
		expect(afterTicket.ticket.state).toBe("ready");
		expect(afterTicket.ticket.assigned_to).toBeNull();
		expect(await admin.deliveries.list(tA)).toEqual([]);
		// open and install are not flight-restricted commands.
		const flightEnv = { AIRPORT_FLIGHT: "owl-1", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };
		const openRes = await f.run(target, ["open", "finder"], { env: flightEnv });
		expect(openRes.code).toBe(1);
		expect(openRes.stderr).toBe("open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower\n");

		const installRes = await f.run(target, ["install"], { env: flightEnv });
		expect(installRes.code).toBe(1);
		expect(installRes.stderr).toBe("install needs <herdr home>\n");
	}, 30_000);

	test("send with forged AIRPORT_FLIGHT refuses to both a flight and controller and posts no delivery or topic", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, tA, tB, admin, pilotA } = await setupTower(f);
		const baseFlightEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_SPACE: towerId,
			AIRPORT_TOKEN_FILE: pilotA.token_file,
			HC_TERMINAL_ID: tA,
		};

		const cases: Array<[string, string, string]> = [
			["ghost-9", "owl-2", "send needs AIRPORT_FLIGHT to name a flight of this tower"],
			["ghost-9", "controller", "send needs AIRPORT_FLIGHT to name a flight of this tower"],
			["a\nb", "owl-2", "send needs AIRPORT_FLIGHT to name a flight of this tower"],
			["a\nb", "controller", "send needs AIRPORT_FLIGHT to name a flight of this tower"],
			["controller", "owl-2", "a flight cannot send as the controller"],
			["controller", "controller", "a flight cannot send as the controller"],
		];

		for (const [forged, recipient, expected] of cases) {
			const res = await f.run(target, ["send", recipient, "forged text"], {
				env: { ...baseFlightEnv, AIRPORT_FLIGHT: forged },
			});
			expect(res.code, `forged=${JSON.stringify(forged)} to=${recipient}`).toBe(1);
			expect(res.stdout, `forged=${JSON.stringify(forged)} to=${recipient}`).toBe("");
			expect(res.stderr, `forged=${JSON.stringify(forged)} to=${recipient}`).toBe(`${expected}\n`);
		}

		expect(await admin.deliveries.list(tA)).toEqual([]);
		expect(await admin.deliveries.list(tB)).toEqual([]);
		expect(await admin.messageBoard.listTopics(towerId)).toEqual([]);
	}, 30_000);

	test("agent-shell guard refuses bare and flight-to-controller commands with no side effects, while empty OMPCODE allows send and status", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, tA, tB, admin, pilotA, clientB } = await setupTower(f);
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "agent shell task", body: "work" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "" });

		const ctrlOmpEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm, OMPCODE: "1" };
		const flightOmpEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_FLIGHT: "owl-1",
			AIRPORT_SPACE: towerId,
			AIRPORT_TOKEN_FILE: pilotA.token_file,
			HC_TERMINAL_ID: tA,
			OMPCODE: "1",
		};

		f.world.calls.length = 0;
		const blocked: Array<[string[], Record<string, string>, string]> = [
			[["new"], ctrlOmpEnv, "new is refused in an agent's shell: use the flight tool"],
			[["start", "owl-1"], ctrlOmpEnv, "start is refused in an agent's shell: use the flight tool"],
			[["assign"], ctrlOmpEnv, "assign is refused in an agent's shell: use the flight tool"],
			[["assign", "owl-1", String(ticket.id)], ctrlOmpEnv, "assign is refused in an agent's shell: use the flight tool"],
			[["send"], ctrlOmpEnv, "send is refused in an agent's shell: use the flight tool"],
			[["send", "owl-2", "hi"], ctrlOmpEnv, "send is refused in an agent's shell: use the flight tool"],
			[["close", "owl-1"], ctrlOmpEnv, "close is refused in an agent's shell: use the flight tool"],
			[["send", "controller", "hello"], flightOmpEnv, "send is refused in an agent's shell: use the flight tool"],
		];

		for (const [argv, env, expected] of blocked) {
			const res = await f.run(target, argv, { env, stdin: "piped stdin" });
			expect(res.code, argv.join(" ")).toBe(1);
			expect(res.stdout, argv.join(" ")).toBe("");
			expect(res.stderr, argv.join(" ")).toBe(`${expected}\n`);
		}

		expect(f.world.calls).toEqual([]);
		expect(await admin.deliveries.list(tA)).toEqual([]);
		expect(await admin.deliveries.list(tB)).toEqual([]);
		expect(await admin.messageBoard.listTopics(towerId)).toEqual([]);
		const ticketAfter = await admin.tickets.get(ticket.id);
		expect(ticketAfter.ticket.state).toBe("ready");
		expect(ticketAfter.ticket.assigned_to).toBeNull();

		// status still works when OMPCODE is set.
		const statusOmp = await f.run(target, ["status"], { env: ctrlOmpEnv });
		expect(statusOmp.code).toBe(0);
		expect(statusOmp.stdout).toContain("owl-1");

		// Empty OMPCODE allows send to deliver normally.
		const ackB = startAckStream(clientB, towerId, tB);
		await ackB.ready;
		try {
			const sent = await f.run(target, ["send", "owl-2", "allowed with empty ompcode"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm, OMPCODE: "" },
			});
			expect(sent.stderr).toBe("");
			expect(sent.code).toBe(0);
			expect(sent.stdout).toBe("sent to owl-2\n");
			expect(ackB.acked).toEqual([{ kind: "direct", sender: "controller", payload: "allowed with empty ompcode" }]);
		} finally {
			ackB.stop();
		}
	}, 30_000);

	test("assign refuses unknown flights, -- ids, non-controller roles, and overlong text with no delivery or ticket change", async () => {
		const f = await createCliFixture({ server: true });
		const { towerId, ctrlTerm, tA, tB, admin } = await setupTower(f);
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "assign refusal task", body: "work" });
		await admin.tickets.postUpdate(ticket.id, { state: "ready", text: "" });
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };

		for (const [label, argv, env, expected] of [
			["unknown flight", ["assign", "ghost-9", String(ticket.id)], ctrlEnv, "no flight ghost-9"],
			["dash-dash flight id", ["assign", "--bad", String(ticket.id)], ctrlEnv, "no flight --bad"],
			["overlong text", ["assign", "owl-1", String(ticket.id), "a".repeat(2001)], ctrlEnv, "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab"],
			["empty role bare assign", ["assign"], { AIRPORT_ROLE: "", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm }, "assign runs in a controller's session: use the flight tool"],
			["flight role bare assign", ["assign"], { AIRPORT_ROLE: "flight", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm }, "assign runs in a controller's session: use the flight tool"],
			["capitalized Controller role", ["assign", "owl-1", String(ticket.id)], { AIRPORT_ROLE: "Controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm }, "assign runs in a controller's session: use the flight tool"],
		] as Array<[string, string[], Record<string, string>, string]>) {
			const res = await f.run(target, argv, { env });
			expect(res.code, label).toBe(1);
			expect(res.stdout, label).toBe("");
			expect(res.stderr, label).toBe(`${expected}\n`);
		}

		expect(await admin.deliveries.list(tA)).toEqual([]);
		expect(await admin.deliveries.list(tB)).toEqual([]);
		const ticketAfter = await admin.tickets.get(ticket.id);
		expect(ticketAfter.ticket.state).toBe("ready");
		expect(ticketAfter.ticket.assigned_to).toBeNull();
	}, 30_000);
});
