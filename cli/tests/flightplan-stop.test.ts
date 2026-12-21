import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { type CliTarget, cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

function cmdString(target: CliTarget, argv: string[]): string {
	return [...target.cmd, ...argv].map(s => `'${s.replaceAll("'", "'\\''")}'`).join(" ");
}

describeCli("airport flightplan stop handling", target => {
	test("SIGTERM on approve and SIGINT on continue withdraw the pending plan_hold delivery, print the stop lines, and exit 0", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const towerId = tower.id;
		await admin.agents.upsertFlight(towerId, "owl-1", {
			id: "owl-1",
			title: "Test flight",
			charter: "Ship it",
			repo: { key: f.placeKey, label: "alpha", main: f.repo },
			terminal: "t9",
			launched: 1000,
			copy: { kind: "full", path: f.repo, branch: "feat/x", base: "main" },
		});
		const pilotMint = await admin.http.mintToken({
			role: "pilot",
			tower_id: towerId,
			flight_id: "owl-1",
			terminal_key: "t9",
		});
		const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotMint.token_file });
		await pilot.agents.registerSession(towerId, { key: `${towerId}/owl-1@t9`, terminal: "t9" });
		await pilot.agents.updateSession(towerId, `${towerId}/owl-1@t9`, { terminal: "t9", omp_session_id: "omp-1" });
		const filed = await pilot.plans.create({
			omp_session_id: "omp-1",
			base: "main",
			objectives: ["Ship parser"],
			tickets: [99999],
			steps: [
				{ id: "build", kind: "build", goal: "Write parser", criteria: ["tests pass"] },
				{ id: "review", kind: "review", goal: "Review diff", criteria: [] },
			],
		});
		await pilot.plans.act(filed.id, { by: "pilot", act: { op: "start", id: "build" } });
		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: towerId, HC_TERMINAL_ID: ctrlTerm };

		async function runStoppedAnswer(label: string, sig: "SIGTERM" | "SIGINT", argv: string[], expectedStdout: string) {
			const pidFile = path.join(f.repo, `.pid-fp-${label}`);
			let deliveryId: number | undefined;
			const watcher = pilot.events({
				towerId,
				scope: ["delivery_created"],
				onEvent: async () => {
					const pending = (await pilot.deliveries.list("t9")).find(d => d.kind === "plan_hold" && d.state === "pending");
					if (!pending || !fs.existsSync(pidFile)) return;
					deliveryId = pending.id;
					const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
					if (pid > 0) process.kill(pid, sig);
				},
			});
			await watcher.ready;
			try {
				const res = await f.run(
					{
						name: `${target.name}-fp-${label}`,
						cmd: [
							"/bin/sh",
							"-c",
							`echo $$ > ${cmdString({ name: "", cmd: [pidFile] }, [])}; exec ${cmdString(target, argv)}`,
						],
					},
					[],
					{ env: ctrlEnv },
				);
				expect(res.code, label).toBe(0);
				expect(res.stderr, label).toBe("");
				expect(res.stdout, label).toBe(expectedStdout);
				expect(deliveryId, label).toBeDefined();
				const row = (await pilot.deliveries.list("t9")).find(d => d.id === deliveryId);
				expect(row?.state, label).toBe("withdrawn");
			} finally {
				watcher.close();
				fs.rmSync(pidFile, { force: true });
			}
		}

		// 1. SIGTERM during `flightplan approve`
		await pilot.plans.act(filed.id, {
			by: "pilot",
			act: { op: "criteria", id: "build", criteria: ["tests pass", "fmt clean"], reason: "add fmt" },
		});
		await runStoppedAnswer(
			"approve-sigterm",
			"SIGTERM",
			["flightplan", "approve", "owl-1", "1"],
			"answered, but flight owl-1 did not take the message: tell it with flight send\n",
		);
		const planAfterApprove = await pilot.plans.getBySession("omp-1");
		expect(planAfterApprove?.state).toBe("active");
		expect(planAfterApprove?.steps[0]?.criteria).toEqual(["tests pass", "fmt clean"]);

		// 2. SIGINT during `flightplan continue`
		await pilot.plans.act(filed.id, {
			by: "pilot",
			act: { op: "end", id: "build", result: "r1", commits: ["abc1234"] },
		});
		await pilot.plans.act(filed.id, {
			by: "checker",
			act: { op: "verdict", id: "build", n: 1, verdict: "fail", explanation: "gap 1", checker: "chk-1" },
		});
		await pilot.plans.act(filed.id, {
			by: "pilot",
			act: { op: "end", id: "build", result: "r2", commits: ["def5678"] },
		});
		await pilot.plans.act(filed.id, {
			by: "checker",
			act: { op: "verdict", id: "build", n: 2, verdict: "fail", explanation: "gap 2", checker: "chk-2" },
		});
		await runStoppedAnswer(
			"continue-sigint",
			"SIGINT",
			["flightplan", "continue", "owl-1", "2", "cover", "edge", "case"],
			"answered, but flight owl-1 did not take the message: tell it with flight send\n" +
				"Step build has now been continued 1 time. Its next failed check holds the plan again; when it does, bring the step to the user instead of continuing it again.\n",
		);
		const planAfterContinue = await pilot.plans.getBySession("omp-1");
		expect(planAfterContinue?.state).toBe("active");
	}, 30_000);
});
