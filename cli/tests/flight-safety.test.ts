import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliFixture, type CliTarget } from "../../testing/cli-spec.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

function withTempInstall(target: CliTarget): CliTarget {
	const install = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-safety-install-")));
	tempDirs.push(install);
	fs.mkdirSync(path.join(install, "prompts", "templates"), { recursive: true });
	fs.writeFileSync(path.join(install, "prompts", "templates", "FLIGHT_TEMPLATE.md"), "flight {{flight}} of {{tower}} {{where}}\n");
	if (target.name === "rust") {
		fs.mkdirSync(path.join(install, "bin"), { recursive: true });
		const bin = path.join(install, "bin", "airport");
		fs.copyFileSync(target.cmd[0], bin);
		fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
		return { name: "rust", cmd: [bin] };
	}
	const cliPath = path.resolve(REPO_ROOT, "program/cli/cli.ts");
	const code = `import { main, processIo } from ${JSON.stringify(cliPath)}; process.exitCode = await main(process.argv.slice(1), processIo(${JSON.stringify(install)}));`;
	return { name: "ts", cmd: [process.execPath, "-e", code, "--"] };
}
afterEach(async () => {
	await cleanupCliFixtures();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
	if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
	return res.stdout.toString();
}

function syncHttp(method: string, url: string, token: string, body?: unknown): void {
	const args = ["-fsS", "-X", method, "-H", `Authorization: Bearer ${token}`, "-H", "Content-Type: application/json"];
	if (body !== undefined) args.push("-d", JSON.stringify(body));
	args.push(url);
	const res = Bun.spawnSync(["curl", ...args], { stdout: "pipe", stderr: "pipe" });
	if (res.exitCode !== 0) throw new Error(`curl ${method} ${url}: ${res.stderr.toString()}`);
}

async function seedTower(f: CliFixture, space = "sp1", ctrlTermOverride?: string) {
	const sp = f.world.space(space, f.repo);
	const ctrlTerm = ctrlTermOverride ?? sp.tabs[0].terminals[0];
	const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
	await admin.agents.createTower({ id: space, place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
	await admin.agents.updateTower(space, {
		label: "alpha",
		folder: f.repo,
		space_folder: f.repo,
		repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
		controller: { terminal: ctrlTerm, tab: sp.tabs[0].id, since: 1_000, launched: 1_000 },
	});
	return { sp, ctrlTerm, admin };
}

describeCli("flight safety: read-then-act race, exact matching, and close", target => {
	const raceSessions: ["ended" | "starting" | "live", (f: CliFixture, term: string) => number][] = [
		[
			"ended",
			(f, term) => {
				f.world.setState(term, "finished");
				return 1_000;
			},
		],
		[
			"starting",
			(f, term) => {
				f.world.setState(term, "live", null);
				return Date.now();
			},
		],
		[
			"live",
			(f, term) => {
				f.world.setState(term, "live", "idle");
				return 1_000;
			},
		],
	];

	for (const [sessionKind, arrange] of raceSessions) {
		for (const op of ["status", "start"] as const) {
			test(`${op} acts on flight as first read when another command restarts it mid-command (${sessionKind})`, async () => {
				const f = await createCliFixture({ server: true });
				const { ctrlTerm, admin } = await seedTower(f);
				const oldTerm = f.world.shell(f.repo);
				const launched = arrange(f, oldTerm);
				const wt = path.join(path.dirname(f.repo), `wt-race-${sessionKind}-${op}`);
				tempDirs.push(wt);
				git(f.repo, "worktree", "add", "-q", "-b", `wt/race-${sessionKind}-${op}`, wt);

				await admin.agents.upsertFlight("sp1", "a", {
					id: "a",
					title: "a",
					charter: "work",
					repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
					terminal: oldTerm,
					launched,
					copy: { kind: "full", path: wt, branch: `wt/race-${sessionKind}-${op}`, base: "main", subfolder: null, custom: null },
				});
				const tNew = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "New holder ticket", body: "b" });
				await admin.tickets.postUpdate(tNew.id, { state: "ready", text: "ready" });
				const newPilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: "t900" });
				const adminToken = fs.readFileSync(f.server!.humanTokenFile, "utf8").trim();
				const newPilotToken = fs.readFileSync(newPilotTok.token_file, "utf8").trim();

				let started = false;
				f.world.before = cmd => {
					if (started || cmd[0] !== "hc" || cmd[1] !== "ls") return;
					started = true;
					f.world.terminals.set("t900", {
						state: "live",
						cwd: wt,
						argv: ["omp"],
						labels: { flight: "a" },
						status: { app: "omp", state: "working" },
						foreground: { name: "omp", cwd: wt, argv: ["omp"] },
						parent: null,
						name: "a",
					});
					syncHttp("PUT", `${f.server!.url}/api/v1/towers/sp1/flights/a`, adminToken, {
						id: "a",
						title: "a",
						charter: "work",
						repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
						terminal: "t900",
						launched: Date.now(),
						copy: { kind: "full", path: wt, branch: `wt/race-${sessionKind}-${op}`, base: "main", subfolder: null, custom: null },
					});
					syncHttp("POST", `${f.server!.url}/api/v1/tickets/${tNew.id}/updates`, newPilotToken, {
						state: "claimed",
						text: "new session claimed",
					});
				};

				const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
				const res = await f.run(op === "start" ? withTempInstall(target) : target, op === "status" ? ["status"] : ["start", "a"], { env });
				expect(started).toBe(true);
				if (op === "status") {
					expect(res.code).toBe(0);
					expect(res.stdout).toContain(`- a [${sessionKind}] a\n  repo alpha, terminal ${oldTerm}`);
				} else if (sessionKind === "ended") {
					expect(res.code).toBe(1);
					expect(res.stderr).toContain("flight a was started by another command");
				} else {
					expect(res.code).toBe(1);
					expect(res.stderr).toContain(`flight a is already running as ${oldTerm}`);
				}
				expect((await admin.tickets.get(tNew.id)).ticket).toMatchObject({ state: "claimed", holder: "sp1/a@t900" });
				expect(f.world.calls.filter(call => call.includes("t900"))).toEqual([]);
			}, 30_000);
		}
	}

	test("exact matching separates prefix-colliding flight ids and terminal addresses across status, close, and --parent", async () => {
		const f = await createCliFixture({ server: true });
		const { sp, admin } = await seedTower(f, "sp1", "t1");
		const callerTerm = f.world.shell(f.repo);
		sp.tabs[0].terminals.push(callerTerm);
		f.world.terminals.set("t10", {
			state: "live",
			cwd: f.repo,
			argv: ["omp"],
			labels: { flight: "ab" },
			status: { app: "omp", state: "working" },
			foreground: { name: "omp", cwd: f.repo, argv: ["omp"] },
			parent: null,
			name: "ab",
		});

		const wtA = path.join(path.dirname(f.repo), "wt-exact-a");
		const wtAb = path.join(path.dirname(f.repo), "wt-exact-ab");
		tempDirs.push(wtA, wtAb);
		git(f.repo, "worktree", "add", "-q", "-b", "wt/exact-a", wtA);
		git(f.repo, "worktree", "add", "-q", "-b", "wt/exact-ab", wtAb);

		await admin.agents.upsertFlight("sp1", "a", {
			id: "a",
			title: "a",
			charter: "ca",
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			terminal: "t1",
			launched: 1_000,
			copy: { kind: "full", path: wtA, branch: "wt/exact-a", base: "main", subfolder: null, custom: null },
		});
		await admin.agents.upsertFlight("sp1", "ab", {
			id: "ab",
			title: "ab",
			charter: "cab",
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			terminal: "t10",
			launched: 1_000,
			copy: { kind: "full", path: wtAb, branch: "wt/exact-ab", base: "main", subfolder: null, custom: null },
		});

		const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: callerTerm };

		// 1. status: unlisted t1 is ended while t10 is live.
		const st = await f.run(target, ["status", "--json"], { env });
		expect(st.code).toBe(0);
		const parsed = JSON.parse(st.stdout) as { flights: { id: string; session: string }[] };
		expect(parsed.flights.map(x => [x.id, x.session])).toEqual([
			["a", "ended"],
			["ab", "live"],
		]);

		// 2. new omits --parent when controller terminal t1 is unlisted even though t10 is live.
		const made = await f.run(withTempInstall(target), ["new"], {
			env,
			stdin: JSON.stringify({ id: "c", title: "work c", charter: "charter c" }),
		});
		expect(made.code).toBe(0);
		expect(f.world.runs().at(-1)?.parent).toBeUndefined();

		// 3. close ab ends t10 only and keeps flight a.
		f.world.calls.length = 0;
		const cl = await f.run(target, ["close", "ab"], { env });
		expect(cl.code).toBe(0);
		expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", "t10"]]);
		const remaining = (await admin.agents.listFlights("sp1")).map(x => x.id);
		expect(remaining).toEqual(["a", "c"]);
	}, 30_000);

	test("close handles every session state without hc ls, survives unreadable hc ls, keeps branch on release, orders tickets, and spares other sessions", async () => {
		const states: [string, (f: CliFixture, term: string) => void][] = [
			["working", (f, t) => f.world.setState(t, "live", "working")],
			["idle", (f, t) => f.world.setState(t, "live", "idle")],
			["blocked", (f, t) => f.world.setState(t, "live", "blocked")],
			["starting", (f, t) => f.world.setState(t, "live", null)],
			["finished", (f, t) => f.world.setState(t, "finished")],
			["gone", (f, t) => f.world.setState(t, "gone")],
		];

		for (const [name, arrange] of states) {
			const f = await createCliFixture({ server: true });
			const { ctrlTerm, admin } = await seedTower(f);
			const term = f.world.shell(f.repo);
			arrange(f, term);
			await admin.agents.upsertFlight("sp1", "a", {
				id: "a",
				title: `state ${name}`,
				charter: "work",
				repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
				terminal: term,
				launched: Date.now(),
				copy: { kind: "full", path: path.join(path.dirname(f.repo), "gone-wt"), branch: "wt/a", base: "main", subfolder: null, custom: null },
			});
			const t1 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "First", body: "b" });
			const t2 = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Second", body: "b" });
			const tOther = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Other session", body: "b" });
			const tEarlier = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Earlier session", body: "b" });
			for (const tk of [t1, t2, tOther, tEarlier]) await admin.tickets.postUpdate(tk.id, { state: "ready", text: "ready" });

			const pilotTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: term });
			const pilot = createClient({ baseUrl: f.server!.url, tokenFile: pilotTok.token_file });
			// Claim t2 before t1 to verify id-order output, and record branch b1 on t1.
			await pilot.tickets.postUpdate(t2.id, { state: "claimed", text: "working" });
			await pilot.tickets.postUpdate(t1.id, { state: "claimed", text: "working", branch: "b1" });

			const earlierTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: "t3" });
			const earlierPilot = createClient({ baseUrl: f.server!.url, tokenFile: earlierTok.token_file });
			await earlierPilot.tickets.postUpdate(tEarlier.id, { state: "claimed", text: "earlier" });

			const otherTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "ab", terminal_key: "t99" });
			const otherPilot = createClient({ baseUrl: f.server!.url, tokenFile: otherTok.token_file });
			await otherPilot.tickets.postUpdate(tOther.id, { state: "claimed", text: "other" });
			// Also verify unreadable hc ls does not stop close.
			f.world.failHc("ls", "internal");
			f.world.calls.length = 0;

			const env = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrlTerm };
			const res = await f.run(target, ["close", "a"], { env });
			expect(res.code).toBe(0);
			expect(f.world.ran("hc", "ls")).toEqual([]);
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", term]]);
			expect(f.world.ran("hc", "wait")).toEqual([["hc", "wait", term, "--timeout", "5", "--json"]]);
			expect(f.world.ran("hc", "rm")).toEqual([["hc", "rm", "--json", term]]);
			expect(await admin.agents.listFlights("sp1")).toEqual([]);
			expect(res.stdout).toContain(`closed a\nBack in the queue: #${t1.id}, #${t2.id}\n`);
			const got1 = await admin.tickets.get(t1.id);
			expect(got1.ticket).toMatchObject({ state: "ready", holder: null, branch: "b1" });
			expect(got1.updates.at(-1)).toMatchObject({
				kind: "release_session_end",
				author: "controller:sp1",
				branch: "b1",
				text: "the flight was closed",
			});
			const got2 = await admin.tickets.get(t2.id);
			expect(got2.updates.at(-1)).toMatchObject({
				kind: "release_session_end",
				author: "controller:sp1",
				text: "the flight was closed",
			});
			// Earlier session of the same flight and other flight's claim stay untouched.
			expect((await admin.tickets.get(tEarlier.id)).ticket).toMatchObject({ state: "claimed", holder: "sp1/a@t3" });
			expect((await admin.tickets.get(tOther.id)).ticket).toMatchObject({ state: "claimed", holder: "sp1/ab@t99" });
		}
	}, 60_000);

	test("another tower's live holder stays refused on assign while its done ticket is assignable, and once closed its released ticket is assignable", async () => {
		const f = await createCliFixture({ server: true });
		const { ctrlTerm: ctrl1, admin } = await seedTower(f, "sp1");
		const oldTerm = f.world.shell(f.repo);
		f.world.setState(oldTerm, "live", "idle");
		await admin.agents.upsertFlight("sp1", "a", {
			id: "a",
			title: "old",
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			terminal: oldTerm,
			launched: 1_000,
			copy: { kind: "full", path: path.join(path.dirname(f.repo), "gone-wt"), branch: "wt/a", base: "main", subfolder: null, custom: null },
		});

		const { ctrlTerm: ctrl9 } = await seedTower(f, "sp9");
		const liveN = f.world.shell(f.repo);
		f.world.terminal(liveN).status = { app: "omp", state: "idle" };
		const wtN = path.join(path.dirname(f.repo), "wt-succ-n");
		tempDirs.push(wtN);
		git(f.repo, "worktree", "add", "-q", "-b", "wt/succ-n", wtN);
		await admin.agents.upsertFlight("sp9", "n", {
			id: "n",
			title: "new",
			charter: "work",
			repo: { key: f.placeKey, label: "alpha", main: f.repo, folder: null },
			terminal: liveN,
			launched: 1_000,
			copy: { kind: "full", path: wtN, branch: "wt/succ-n", base: "main", subfolder: null, custom: null },
		});
		const pilotNTok = await admin.http.mintToken({ role: "pilot", tower_id: "sp9", flight_id: "n", terminal_key: liveN });
		const pilotN = createClient({ baseUrl: f.server!.url, tokenFile: pilotNTok.token_file });
		await pilotN.agents.registerSession("sp9", { key: `sp9/n@${liveN}`, terminal: liveN });
		await pilotN.agents.updateSession("sp9", `sp9/n@${liveN}`, { terminal: liveN, worktree: wtN });

		const claimed = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Claimed", body: "b" });
		const done = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Done", body: "b" });
		for (const tk of [claimed, done]) await admin.tickets.postUpdate(tk.id, { state: "ready", text: "ready" });
		const pilotATok = await admin.http.mintToken({ role: "pilot", tower_id: "sp1", flight_id: "a", terminal_key: oldTerm });
		const pilotA = createClient({ baseUrl: f.server!.url, tokenFile: pilotATok.token_file });
		await pilotA.tickets.postUpdate(claimed.id, { state: "claimed", text: "working" });
		await pilotA.tickets.postUpdate(done.id, { state: "claimed", text: "working" });
		await pilotA.tickets.postUpdate(done.id, { state: "done", text: "finished" });

		const stream = pilotN.events({
			towerId: "sp9",
			scope: ["delivery_created"],
			onEvent: async () => {
				for (const d of await pilotN.deliveries.list(liveN)) {
					if (d.state !== "pending") continue;
					await pilotN.deliveries.claim(d.id);
					await pilotN.deliveries.ack(d.id, "idle_started");
				}
			},
		});
		await stream.ready;
		try {
			const env9 = { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp9", HC_TERMINAL_ID: ctrl9 };
			const refused = await f.run(target, ["assign", "n", String(claimed.id), "take it"], { env: env9 });
			expect(refused.code).toBe(1);
			expect(refused.stderr).toBe(`ticket #${claimed.id} is held by sp1/a@${oldTerm}, a flight of another tower: bring it to the user\n`);

			const doneOk = await f.run(target, ["assign", "n", String(done.id), "recheck"], { env: env9 });
			expect(doneOk.code).toBe(0);
			expect(doneOk.stdout).toBe(`assigned #${done.id} to n\n`);

			const closed = await f.run(target, ["close", "a"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp1", HC_TERMINAL_ID: ctrl1 },
			});
			expect(closed.code).toBe(0);

			const nowOk = await f.run(target, ["assign", "n", String(claimed.id), "take it"], { env: env9 });
			expect(nowOk.code).toBe(0);
			expect(nowOk.stdout).toBe(`assigned #${claimed.id} to n\n`);
		} finally {
			stream.close();
		}
	}, 30_000);
});
