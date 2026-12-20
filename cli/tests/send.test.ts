import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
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
	const tStart = f.world.shell(f.repo);
	f.world.terminal(tA).status = { app: "omp", state: "idle" };
	f.world.terminal(tB).status = { app: "omp", state: "idle" };

	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	for (const [id, terminal] of [
		["owl-1", tA],
		["owl-2", tB],
		["owl-s", tStart],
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
	return { ctrlTerm, tA, tB, admin, pilotA, clientA, clientB };
}

function startAckStream(client: AirportClient, terminalKey: string, mode: "idle_started" | "failed" = "idle_started") {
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
				await client.deliveries.ack(d.id, mode);
			}
		},
	});
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

describeCli("airport send", target => {
	test("refuses guards, bad args, forged AIRPORT_FLIGHT, tags, control chars, starting, and flight tails", async () => {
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
			["flight id with --", ["send", "--a", "hi"], ctrlEnv, "no flight --a"],
			["controller to controller", ["send", "controller", "hi"], ctrlEnv, "no flight controller"],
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
			["starting controller tail", ["send", "owl-s", "hi"], ctrlEnv, "flight owl-s is still starting: try again shortly"],
			["starting flight tail", ["send", "owl-s", "hi"], flightEnv, "flight owl-s is still starting: send it to the controller instead"],
		];

		for (const [label, argv, env, expected] of cases) {
			const res = await f.run(target, argv, { env });
			expect(res.code, label).toBe(1);
			expect(res.stdout, label).toBe("");
			expect(res.stderr, label).toBe(`${expected}\n`);
		}
	}, 30_000);

	test("delivers controller, flight, stdin, and topic messages; handles SIGTERM/SIGINT, 5 s withdraw, worktree, and ended flights", async () => {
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

		// 1. Live controller send (>2000 chars, blanks preserved, arg wins over stdin, lossy UTF-8 stdin).
		const ackA = startAckStream(clientA, tA);
		await ackA.ready;
		try {
			const longText = "x".repeat(2100);
			const res = await f.run(target, ["send", "owl-1", longText], { env: ctrlEnv });
			expect(res.stderr).toBe("");
			expect(res.code).toBe(0);
			expect(res.stdout).toBe("sent to owl-1\n");
			expect(ackA.acked[0]).toEqual({ kind: "direct", sender: "controller", payload: longText });

			const spaced = await f.run(target, ["send", "owl-1", "  hi  ", "x "], { env: ctrlEnv });
			expect(spaced.code).toBe(0);
			expect(ackA.acked[1]?.payload).toBe("  hi   x ");

			const argWins = await f.run(
				{ name: `${target.name}-arg-stdin`, cmd: ["/bin/sh", "-c", `printf 'ignored' | ${cmdString(target, ["send", "owl-1", "arg-wins"])}`] },
				[],
				{ env: ctrlEnv },
			);
			expect(argWins.code).toBe(0);
			expect(ackA.acked[2]?.payload).toBe("arg-wins");

			const lossyStdin = await f.run(
				{ name: `${target.name}-lossy`, cmd: ["/bin/sh", "-c", `printf '\\377from stdin\\n' | ${cmdString(target, ["send", "owl-1"])}`] },
				[],
				{ env: ctrlEnv },
			);
			expect(lossyStdin.code).toBe(0);
			expect(ackA.acked[3]?.payload).toBe("\uFFFDfrom stdin");
		} finally {
			ackA.stop();
		}

		// 2. Flight-to-flight trims text; failed ack uses flight tail; flight-to-controller creates topic.
		const ackB = startAckStream(clientB, tB);
		await ackB.ready;
		try {
			const f2f = await f.run(target, ["send", "owl-2", "  ready to merge  "], { env: flightEnv });
			expect(f2f.code).toBe(0);
			expect(f2f.stdout).toBe("sent to owl-2\n");
			expect(ackB.acked[0]).toEqual({ kind: "direct", sender: "owl-1", payload: "ready to merge" });
		} finally {
			ackB.stop();
		}

		const failB = startAckStream(clientB, tB, "failed");
		await failB.ready;
		try {
			const failed = await f.run(target, ["send", "owl-2", "will fail"], { env: flightEnv });
			expect(failed.code).toBe(1);
			expect(failed.stderr).toBe("flight owl-2's session could not take the message: not delivered; send it to the controller instead\n");
		} finally {
			failB.stop();
		}

		const toCtrl = await f.run(target, ["send", "controller", "blocked on schema"], { env: flightEnv });
		expect(toCtrl.code).toBe(0);
		expect(toCtrl.stdout).toBe("sent to the controller: it reads it with its updates\n");
		expect((await admin.messageBoard.listTopics("sp1")).some(t => t.title === "flight owl-1")).toBe(true);

		// 3. Event-driven SIGTERM and SIGINT withdrawal (no fixed sleep).
		for (const sig of ["SIGTERM", "SIGINT"] as const) {
			const pidFile = path.join(f.repo, `.pid-${sig}`);
			const payload = `abort-${sig}`;
			const watcher = clientA.events({
				towerId: "sp1",
				scope: ["delivery_created"],
				onEvent: async () => {
					const pending = (await clientA.deliveries.list(tA)).find(d => d.payload === payload && d.state === "pending");
					if (pending && fs.existsSync(pidFile)) {
						const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
						if (pid > 0) process.kill(pid, sig);
					}
				},
			});
			await watcher.ready;
			try {
				const res = await f.run(
					{ name: `${target.name}-${sig}`, cmd: ["/bin/sh", "-c", `echo $$ > ${cmdString({ name: "", cmd: [pidFile] }, [])}; exec ${cmdString(target, ["send", "owl-1", payload])}`] },
					[],
					{ env: ctrlEnv },
				);
				expect(res.code, sig).toBe(1);
				expect(res.stderr, sig).toBe("the send was stopped: nothing was delivered\n");
				const row = (await clientA.deliveries.list(tA)).find(d => d.payload === payload);
				expect(row?.state, sig).toBe("withdrawn");
			} finally {
				watcher.close();
				fs.rmSync(pidFile, { force: true });
			}
		}

		// Claimed-before-stop and flight-sender-stop both report "may have arrived", never "nothing was delivered".
		for (const [label, senderEnv, toId, watchClient, watchTerm, claimFirst] of [
			["claimed-before-stop", ctrlEnv, "owl-1", clientA, tA, true],
			["flight-sender-stop", flightEnv, "owl-2", clientB, tB, false],
		] as const) {
			const pidFile = path.join(f.repo, `.pid-${label}`);
			const payload = `stop-${label}`;
			const watcher = watchClient.events({
				towerId: "sp1",
				scope: ["delivery_created"],
				onEvent: async () => {
					const pending = (await watchClient.deliveries.list(watchTerm)).find(d => d.payload === payload && d.state === "pending");
					if (!pending || !fs.existsSync(pidFile)) return;
					if (claimFirst) await watchClient.deliveries.claim(pending.id);
					const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
					if (pid > 0) process.kill(pid, "SIGTERM");
				},
			});
			await watcher.ready;
			try {
				const res = await f.run(
					{ name: `${target.name}-${label}`, cmd: ["/bin/sh", "-c", `echo $$ > ${cmdString({ name: "", cmd: [pidFile] }, [])}; exec ${cmdString(target, ["send", toId, payload])}`] },
					[],
					{ env: senderEnv },
				);
				expect(res.code, label).toBe(1);
				expect(res.stderr, label).toBe(
					`flight ${toId} took the message but did not confirm it: it may have arrived; check its status before you send it again\n`,
				);
			} finally {
				watcher.close();
				fs.rmSync(pidFile, { force: true });
			}
		}

		// 4. Shared worktree refuses with both controller and flight tails.
		const sharedWt = `${f.repo}-shared`;
		await clientA.agents.registerSession("sp1", { key: `sp1/owl-1@${tA}`, terminal: tA });
		await clientA.agents.updateSession("sp1", `sp1/owl-1@${tA}`, { terminal: tA, worktree: sharedWt });
		await clientB.agents.registerSession("sp1", { key: `sp1/owl-2@${tB}`, terminal: tB });
		await clientB.agents.updateSession("sp1", `sp1/owl-2@${tB}`, { terminal: tB, worktree: sharedWt });
		expect((await f.run(target, ["send", "owl-1", "hi"], { env: ctrlEnv })).stderr).toBe(
			`flight owl-1 shares its worktree ${sharedWt} with owl-2 (${tB}): bring it to the user\n`,
		);
		expect((await f.run(target, ["send", "owl-2", "hi"], { env: flightEnv })).stderr).toBe(
			`flight owl-2 shares its worktree ${sharedWt} with owl-1 (${tA}): send it to the controller instead\n`,
		);

		// 5. Flight to ended flight refuses and releases nothing; controller to ended flight releases ticket.
		const created = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "held", body: "work" });
		await admin.tickets.postUpdate(created.id, { state: "ready", text: "" });
		await clientB.tickets.postUpdate(created.id, { state: "claimed", text: "starting" });
		f.world.terminal(tB).state = "finished";

		const flightEnded = await f.run(target, ["send", "owl-2", "ping"], { env: flightEnv });
		expect(flightEnded.code).toBe(1);
		expect(flightEnded.stderr).toBe("flight owl-2's session has ended: send it to the controller instead\n");
		expect((await admin.tickets.get(created.id)).ticket.state).toBe("claimed");

		const ctrlEnded = await f.run(target, ["send", "owl-2", "ping"], { env: ctrlEnv });
		expect(ctrlEnded.code).toBe(1);
		expect(ctrlEnded.stderr).toBe("flight owl-2's session has ended: start it again, on the user's yes\n");
		expect((await admin.tickets.get(created.id)).ticket.state).toBe("ready");

		// 6. Unacknowledged delivery withdraws after 5 s with exact wording.
		const timedOut = await f.run(target, ["send", "owl-1", "nobody listening"], { env: ctrlEnv });
		expect(timedOut.code).toBe(1);
		expect(timedOut.stderr).toBe(
			"flight owl-1 did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user\n",
		);
	}, 30_000);

	test("refuses send in a workspace with no tower yet", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const t = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const res = await f.run(target, ["send", "kestrel-10", "hi"], { env: { AIRPORT_ROLE: "controller", HC_TERMINAL_ID: t } });
		expect(res.code).toBe(1);
		expect(res.stderr).toBe("this workspace has no tower yet\n");
		expect(f.world.did("tab.new")).toEqual([]);
		expect(f.world.calls.filter(c => c[0] === "hc" && c[1] === "send")).toEqual([]);
		expect(await admin.agents.listTowers()).toEqual([]);
	}, 20_000);
});
