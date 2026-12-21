import { afterEach, expect, test } from "bun:test";
import { createClient } from "../../client/index.ts";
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
	await clientA.agents.registerSession("sp1", { key: `sp1/owl-1@${tA}`, terminal: tA });
	await clientA.agents.updateSession("sp1", `sp1/owl-1@${tA}`, { terminal: tA, worktree: `${f.repo}-owl-1` });
	await clientB.agents.registerSession("sp1", { key: `sp1/owl-2@${tB}`, terminal: tB });
	await clientB.agents.updateSession("sp1", `sp1/owl-2@${tB}`, { terminal: tB, worktree: `${f.repo}-owl-2` });
	return { ctrlTerm, tA, tB, admin, pilotA, clientA, clientB };
}

describeCli("airport safety guards", target => {
	test("flight-session guard refuses normal and whitespace AIRPORT_FLIGHT with zero hc calls or mutations, while allowing status, open, and install", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, tA, admin, pilotA } = await setupTower(f);
		const flightsBefore = await admin.agents.listFlights("sp1");

		const blockedArgvs: Array<[string[], string]> = [
			[["new"], "flights do not change the tower"],
			[["start"], "flights do not change the tower"],
			[["start", "owl-1"], "flights do not change the tower"],
			[["close"], "flights do not change the tower"],
			[["close", "owl-1"], "flights do not change the tower"],
		];

		for (const flightVal of ["owl-1", " ", "\t", "\n"]) {
			f.world.calls.length = 0;
			const env = {
				AIRPORT_ROLE: "flight",
				AIRPORT_FLIGHT: flightVal,
				AIRPORT_SPACE: "sp1",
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

		// Flights remain untouched.
		expect(await admin.agents.listFlights("sp1")).toEqual(flightsBefore);
		// open and install are not flight-restricted commands.
		const flightEnv = { AIRPORT_FLIGHT: "owl-1", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
		const openRes = await f.run(target, ["open", "finder"], { env: flightEnv });
		expect(openRes.code).toBe(1);
		expect(openRes.stderr).toBe("open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower\n");

		const installRes = await f.run(target, ["install"], { env: flightEnv });
		expect(installRes.code).toBe(1);
		expect(installRes.stderr).toBe("install needs <herdr home>\n");
	}, 30_000);

	test("agent-shell guard refuses bare flight-changing commands with no side effects, while status and empty OMPCODE stay allowed", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm, admin } = await setupTower(f);
		const flightsBefore = await admin.agents.listFlights("sp1");

		const ctrlOmpEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm, OMPCODE: "1" };

		f.world.calls.length = 0;
		const blocked: Array<[string[], Record<string, string>, string]> = [
			[["new"], ctrlOmpEnv, "new is refused in an agent's shell: use the flight tool"],
			[["start", "owl-1"], ctrlOmpEnv, "start is refused in an agent's shell: use the flight tool"],
			[["close", "owl-1"], ctrlOmpEnv, "close is refused in an agent's shell: use the flight tool"],
		];

		for (const [argv, env, expected] of blocked) {
			const res = await f.run(target, argv, { env, stdin: "piped stdin" });
			expect(res.code, argv.join(" ")).toBe(1);
			expect(res.stdout, argv.join(" ")).toBe("");
			expect(res.stderr, argv.join(" ")).toBe(`${expected}\n`);
		}

		expect(f.world.calls).toEqual([]);
		expect(await admin.agents.listFlights("sp1")).toEqual(flightsBefore);

		// status still works when OMPCODE is set.
		const statusOmp = await f.run(target, ["status"], { env: ctrlOmpEnv });
		expect(statusOmp.code).toBe(0);
		expect(statusOmp.stdout).toContain("owl-1");

		// Empty OMPCODE does not trigger the agent-shell refusal.
		const closeEmptyOmp = await f.run(target, ["close", "owl-2"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm, OMPCODE: "" },
		});
		expect(closeEmptyOmp.stderr).toBe("");
		expect(closeEmptyOmp.code).toBe(0);
		expect(closeEmptyOmp.stdout).toContain("closed owl-2");
	}, 30_000);
});
