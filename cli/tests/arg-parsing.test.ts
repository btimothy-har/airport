import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport CLI argument parsing edge cases", target => {
	test("new refuses empty id and plain folder repo, and treats empty repo as tower repo", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const ctrlTerm = sp.tabs[0].terminals[0];
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });

		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		// Empty id passes shape check and gets the operation's id refusal.
		const emptyId = await f.run(target, ["new"], {
			env: ctrlEnv,
			stdin: JSON.stringify({ id: "", title: "Checkout flow", charter: "Build it" }),
		});
		expect(emptyId.code).toBe(1);
		expect(emptyId.stderr).toBe('flight id "" must match ^[a-z][a-z0-9-]{0,23}$\n');

		// Foreign folder gets the tower's own-folder refusal with no flight launched.
		const plainDir = path.join(path.dirname(f.repo), "plain-folder");
		fs.mkdirSync(plainDir, { recursive: true });
		const foreignRes = await f.run(target, ["new"], {
			env: ctrlEnv,
			stdin: JSON.stringify({ id: "owl-1", title: "Checkout flow", charter: "Build it", repo: plainDir }),
		});
		expect(foreignRes.code).toBe(1);
		expect(foreignRes.stderr).toBe("flight owl-1: a tower works in its own folder (alpha) only, not plain-folder\n");
		expect(await admin.agents.listFlights("sp1")).toEqual([]);

		// A tower whose own folder is a plain non-git folder gets the plain-omp refusal.
		const sp2 = f.world.space("sp2", plainDir);
		const ctrlTerm2 = sp2.tabs[0].terminals[0];
		await admin.agents.createTower({ id: "sp2", place_key: plainDir, place_path: plainDir, repo_label: "plain-folder" });
		const plainRes = await f.run(target, ["new"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp2", HC_TERMINAL_ID: ctrlTerm2 },
			stdin: JSON.stringify({ id: "owl-1", title: "Checkout flow", charter: "Build it", repo: "" }),
		});
		expect(plainRes.code).toBe(1);
		expect(plainRes.stderr).toContain(`flight owl-1: ${plainDir} is plain omp, not an airport`);
		expect(await admin.agents.listFlights("sp2")).toEqual([]);
	}, 30_000);

	test("start and close treat single-dash -x as flight id, ignore extra args after first non-flag, and send with empty arg ignores stdin", async () => {
		const f = await createCliFixture({ server: true });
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

		const ctrlEnv = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };

		// Single-dash -x is taken as flight id for both start and close; no terminal killed.
		for (const op of ["start", "close"]) {
			f.world.calls.length = 0;
			const res = await f.run(target, [op, "-x", "owl-1"], { env: ctrlEnv });
			expect(res.code, op).toBe(1);
			expect(res.stderr, op).toBe("no flight -x\n");
			expect(f.world.ran("hc", "kill"), op).toEqual([]);
		}

		// start takes first non-flag argument and ignores extra args.
		const startExtra = await f.run(target, ["start", "--flag", "owl-1", "owl-2"], { env: ctrlEnv });
		expect(startExtra.code).toBe(1);
		expect(startExtra.stderr).toBe(`flight owl-1 is already running as ${tA}\n`);

		// close takes first non-flag argument and ignores extra args, leaving owl-2 untouched.
		const closeExtra = await f.run(target, ["close", "--flag", "owl-1", "owl-2", "--other"], { env: ctrlEnv });
		expect(closeExtra.code).toBe(0);
		expect(closeExtra.stdout).toContain("closed owl-1");
		expect((await admin.agents.listFlights("sp1")).map(fl => fl.id)).toEqual(["owl-2"]);

		// send with an empty text argument does not fall back to stdin.
		const emptySend = await f.run(target, ["send", "owl-2", ""], { env: ctrlEnv, stdin: "from stdin" });
		expect(emptySend.code).toBe(1);
		expect(emptySend.stderr).toBe("send needs flight, text\n");
		expect(await admin.deliveries.list(tB)).toEqual([]);

		// status --JSON (wrong case) prints human text, not JSON.
		const statusWrongCase = await f.run(target, ["status", "--JSON"], { env: ctrlEnv });
		expect(statusWrongCase.code).toBe(0);
		expect(statusWrongCase.stdout.startsWith("Tower alpha:")).toBe(true);
	}, 30_000);
});
