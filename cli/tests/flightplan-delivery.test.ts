import { afterEach, expect, test } from "bun:test";
import { type AirportClient, createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function ackPlanHold(client: AirportClient, terminalKey: string) {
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
	return { acked, ready: stream.ready, stop: () => stream.close() };
}

describeCli("airport flightplan delivery payloads", target => {
	test("delivers exact PlanHold payloads to pilot for approve, continue, second continue, refuse, and completion with declined findings", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		await admin.agents.upsertFlight("sp1", "owl-1", {
			id: "owl-1",
			title: "Plan flight",
			charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: "t9",
			launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "feat/x", base: "main" },
		});
		const pilotMint = await admin.http.mintToken({
			role: "pilot",
			tower_id: "sp1",
			flight_id: "owl-1",
			terminal_key: "t9",
		});
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotMint.token_file });
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		// Earlier session of the SAME flight holds a plan; current session t9 has no omp_session_id yet.
		const oldMint = await admin.http.mintToken({
			role: "pilot",
			tower_id: "sp1",
			flight_id: "owl-1",
			terminal_key: "t90",
		});
		const oldPilot = createClient({ baseUrl: f.server!.url, tokenFile: oldMint.token_file });
		await oldPilot.agents.registerSession("sp1", { key: "sp1/owl-1@t90", terminal: "t90" });
		await oldPilot.agents.updateSession("sp1", "sp1/owl-1@t90", { terminal: "t90", omp_session_id: "omp-old" });
		const oldPlan = await oldPilot.plans.create({
			omp_session_id: "omp-old",
			base: "main",
			objectives: ["Earlier work"],
			tickets: [99998],
			steps: [
				{ id: "build", kind: "build", goal: "Old build", criteria: ["ok"] },
				{ id: "review", kind: "review", goal: "Old review", criteria: [] },
			],
		});
		await pilot.agents.registerSession("sp1", { key: "sp1/owl-1@t9", terminal: "t9" });
		for (const argv of [
			["flightplan", "show", "owl-1"],
			["flightplan", "continue", "owl-1", "1", "go"],
		]) {
			const miss = await f.run(target, argv, { env: ctrlEnv });
			expect(miss.code).toBe(1);
			expect(miss.stderr).toBe("flight owl-1 has no flight plan\n");
		}
		expect((await oldPilot.plans.getBySession("omp-old"))?.id).toBe(oldPlan.id);
		expect((await oldPilot.plans.getBySession("omp-old"))?.holds).toBe(0);

		await pilot.agents.updateSession("sp1", "sp1/owl-1@t9", { terminal: "t9", omp_session_id: "omp-1" });
		const filed = await pilot.plans.create({
			omp_session_id: "omp-1",
			base: "main",
			objectives: ["Ship parser"],
			tickets: [99999],
			steps: [
				{ id: "build", kind: "build", goal: "Write parser", criteria: ["tests pass"] },
				{ id: "r1", kind: "review", goal: "First review", criteria: [] },
				{ id: "r2", kind: "review", goal: "Final review", criteria: [] },
			],
		});
		await pilot.plans.act(filed.id, { by: "pilot", act: { op: "start", id: "build" } });
		const ack = ackPlanHold(pilot, "t9");
		await ack.ready;
		try {
			// 1. Approve criteria request -> exact PlanHold payload and "answered" stdout.
			await pilot.plans.act(filed.id, {
				by: "pilot",
				act: { op: "criteria", id: "build", criteria: ["tests pass", "fmt clean"], reason: "add fmt" },
			});
			const approved = await f.run(target, ["flightplan", "approve", "owl-1", "1", "looks", "good"], { env: ctrlEnv });
			expect(approved.code).toBe(0);
			expect(approved.stdout).toBe("answered\n");
			expect(ack.acked[0]).toEqual({
				kind: "plan_hold",
				sender: "controller",
				payload: "The controller approved your request, so the plan is now as you asked: looks good\nNext: end build",
			});

			// 2. First continue after 2 failed checks -> exact PlanHold payload + 1-time continued text.
			for (const [n, commit] of [
				[1, "aaa1111"],
				[2, "bbb2222"],
			] as const) {
				await pilot.plans.act(filed.id, {
					by: "pilot",
					act: {
						op: "end",
						id: "build",
						result: `r${n}`,
						commits: [commit],
						...(n === 2 ? { answers: [{ disposition: "declined", reason: "out of scope" }] } : {}),
					},
				});
				await pilot.plans.act(filed.id, {
					by: "checker",
					act: {
						op: "verdict",
						id: "build",
						n,
						verdict: "fail",
						explanation: `gap ${n}`,
						checker: `chk-${n}`,
						findings: n === 1 ? [{ priority: "P1", title: "minor edge", evidence: "line 4" }] : [],
					},
				});
			}
			// Blank words on continue refused with exact message; plan stays held, nothing acked.
			const blankCont = await f.run(target, ["flightplan", "continue", "owl-1", "2", " "], { env: ctrlEnv });
			expect(blankCont.code).toBe(1);
			expect(blankCont.stderr).toBe(
				"flightplan continue needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab\n",
			);
			expect((await pilot.plans.getBySession("omp-1"))?.state).toBe("held");
			expect(ack.acked.length).toBe(1);

			// Stale hold count (409) changes nothing and writes no PlanHold delivery row.
			const beforeStale = await pilot.plans.getBySession("omp-1");
			const rowsBeforeStale = (await pilot.deliveries.list("t9")).length;
			const stale = await f.run(target, ["flightplan", "continue", "owl-1", "99", "go"], { env: ctrlEnv });
			expect(stale.code).toBe(1);
			expect(stale.stderr).toBe(
				"the hold changed: this answer is for hold 99, the plan is now on hold 2; read its status and answer again\n",
			);
			expect(ack.acked.length).toBe(1);
			expect((await pilot.deliveries.list("t9")).length).toBe(rowsBeforeStale);
			expect(await pilot.plans.getBySession("omp-1")).toEqual(beforeStale);

			const cont1 = await f.run(target, ["flightplan", "continue", "owl-1", "2", "cover", "empty", "input"], { env: ctrlEnv });
			expect(cont1.stderr).toBe("");
			expect(cont1.code).toBe(0);
			expect(cont1.stdout).toBe(
				"answered\nStep build has now been continued 1 time. Its next failed check holds the plan again; when it does, bring the step to the user instead of continuing it again.\n",
			);
			expect(ack.acked[1]).toEqual({
				kind: "plan_hold",
				sender: "controller",
				payload: "The controller let the held step of your flight plan continue: cover empty input\nNext: end build",
			});

			// 3. Second continue after 3rd failed check -> 2-times stop text + exact PlanHold payload.
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "end", id: "build", result: "r3", commits: ["ccc3333"] } });
			await pilot.plans.act(filed.id, {
				by: "checker",
				act: { op: "verdict", id: "build", n: 3, verdict: "fail", explanation: "gap 3", checker: "chk-3" },
			});
			const cont2 = await f.run(target, ["flightplan", "continue", "owl-1", "3", "split", "parser"], { env: ctrlEnv });
			expect(cont2.code).toBe(0);
			expect(cont2.stdout).toBe(
				"answered\nStep build has now been continued 2 times and keeps failing: stop. Bring it to the user now with what failed on each try and what you would do; do not continue it again.\n",
			);
			expect(ack.acked[2]).toEqual({
				kind: "plan_hold",
				sender: "controller",
				payload: "The controller let the held step of your flight plan continue: split parser\nNext: end build",
			});

			// 4. Blank words on refuse rejected; then valid refuse leaves plan unchanged + exact PlanHold payload.
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "drop", id: "build", reason: "skip it" } });
			const blankRef = await f.run(target, ["flightplan", "refuse", "owl-1", "4", ""], { env: ctrlEnv });
			expect(blankRef.code).toBe(1);
			expect(blankRef.stderr).toBe(
				"flightplan refuse needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab\n",
			);
			expect((await pilot.plans.getBySession("omp-1"))?.state).toBe("held");
			expect(ack.acked.length).toBe(3);
			const refused = await f.run(target, ["flightplan", "refuse", "owl-1", "4", "keep", "build"], { env: ctrlEnv });
			expect(refused.code).toBe(0);
			expect(refused.stdout).toBe("answered\n");
			expect(ack.acked[3]).toEqual({
				kind: "plan_hold",
				sender: "controller",
				payload: "The controller refused your request, so the plan stays as it was: keep build\nNext: end build",
			});
			expect((await pilot.plans.getBySession("omp-1"))?.steps[0]?.state).toBe("open");

			// 5. Approve a drop that completes the plan -> PlanHold payload lists declined findings.
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "end", id: "build", result: "r4", commits: ["ddd4444"] } });
			await pilot.plans.act(filed.id, {
				by: "checker",
				act: { op: "verdict", id: "build", n: 4, verdict: "pass", explanation: "ok", checker: "chk-4" },
			});
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "start", id: "r1" } });
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "end", id: "r1", result: "reviewed", commits: [] } });
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "start", id: "r2" } });
			await pilot.plans.act(filed.id, { by: "pilot", act: { op: "drop", id: "r2", reason: "covered in r1" } });
			const done = await f.run(target, ["flightplan", "approve", "owl-1", "5", "agreed"], { env: ctrlEnv });
			expect(done.code).toBe(0);
			expect(done.stdout).toBe("answered\n");
			expect((await pilot.plans.getBySession("omp-1"))?.state).toBe("complete");
			expect(ack.acked[4]).toEqual({
				kind: "plan_hold",
				sender: "controller",
				payload:
					"The controller approved your request, so the plan is now as you asked: agreed\nNext: the plan is complete\nDeclined findings (include in your done report):\n- build#1 P1 minor edge — out of scope",
			});
		} finally {
			ack.stop();
		}
	}, 30_000);
});
