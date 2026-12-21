import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type NewFlightResponse = components["schemas"]["NewFlightResponse"];
type ErrorBody = { error: string; message: string };

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const closed = Promise.withResolvers<void>();
		servers.pop()!.close(() => closed.resolve());
		await closed.promise;
	}
	while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	execFileSync("git", args, {
		cwd,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "T",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "T",
			GIT_COMMITTER_EMAIL: "t@e",
		},
	});
}

function initRepo(dir: string, withCommit = true) {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-b", "main");
	if (withCommit) {
		fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
		git(dir, "add", ".");
		git(dir, "commit", "-m", "init");
	}
	return fs.realpathSync(dir);
}

async function startHerdr(
	sockPath: string,
	handler: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
) {
	const srv = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
				void (async () => {
					const res =
						req.method === "hello"
							? { result: { generation: 1, core: { id: "c1", name: "standin" } } }
							: req.method === "events.subscribe"
								? { result: { seq: 1, terminals: [] } }
								: await handler(req.method, req.params ?? {});
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...res })}\n`);
				})();
			}
		});
	});
	servers.push(srv);
	const listening = Promise.withResolvers<void>();
	srv.once("error", listening.reject);
	srv.listen(sockPath, listening.resolve);
	await listening.promise;
}

describe("POST /api/v1/machine/towers/{tower_id}/flights", () => {
	test("creates worktree, launches flight, picks callsign, validates inputs, enforces conflicts, and rolls back on failure", async () => {
		const home = mkHome();
		dirs.push(home);
		const fakeUserHome = path.join(home, "userhome");
		const installDir = path.join(home, "install");
		fs.mkdirSync(path.join(installDir, "prompts/templates"), { recursive: true });
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		fs.mkdirSync(fakeUserHome, { recursive: true });

		const repoA = initRepo(path.join(home, "repo-a"));
		const repoASub = path.join(repoA, "sub");
		fs.mkdirSync(repoASub, { recursive: true });
		const repoB = initRepo(path.join(home, "repo-b"));
		const repoEmpty = initRepo(path.join(home, "repo-empty"), false);

		const sockPath = path.join(home, "herdr.sock");
		let mode: "ok" | "exit" | "still" | "slow" | "race" = "ok";
		let seq = 0;
		let activeRuns = 0;
		let sawRunOverlap = false;
		let raceHook: (() => Promise<void>) | null = null;
		const runParams: Record<string, unknown>[] = [];
		await startHerdr(sockPath, async (method, params) => {
			if (method === "terminal.run") {
				seq += 1;
				activeRuns += 1;
				if (activeRuns > 1) sawRunOverlap = true;
				runParams.push(params);
				if (mode === "slow") await Bun.sleep(150);
				activeRuns -= 1;
				return { result: { address: `t_${seq}`, state: "live", labels: {}, cwd: repoA, pid: 100 + seq } };
			}
			if (method === "terminal.wait") {
				if (mode === "exit") {
					return { result: { terminal: `t_${seq}`, ended: true, reason: "exit", exit_code: 1, turn: 1 } };
				}
				if (mode === "still") {
					return { error: { code: -32000, message: "wait failed" } };
				}
				if (mode === "race" && raceHook) {
					const hook = raceHook;
					raceHook = null;
					await hook();
				}
				return { result: { terminal: `t_${seq}`, ended: false, reason: "timeout", turn: 1 } };
			}
			if (method === "terminal.read") return { result: { text: "boom", complete: true, how: "tail" } };
			if (method === "terminal.kill") {
				if (mode === "still") return { error: { code: -32000, message: "kill failed" } };
				return { result: { address: `t_${seq}`, state: "finished", labels: {}, cwd: repoA, pid: 100 + seq } };
			}
			if (method === "terminal.rm") return { result: { removed: `t_${seq}` } };
			return { result: {} };
		});

		const srv = await startServer(home, {
			HOME: fakeUserHome,
			AIRPORT_INSTALL_DIR: installDir,
			AIRPORT_HERDR_SOCKET: sockPath,
			AIRPORT_LAUNCH_WAIT_MS: "20",
			AIRPORT_LAUNCH_GAP_MS: "0",
		});
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await human.agents.createTower({ place_key: repoA, place_path: repoA, repo_label: "repo-a" });
		await human.agents.updateTower(tower.id, { repo: { key: repoA, label: "repo-a", main: repoA } });
		const emptyTower = await human.agents.createTower({ place_key: repoEmpty, place_path: repoEmpty, repo_label: "repo-empty" });
		await human.agents.updateTower(emptyTower.id, { repo: { key: repoEmpty, label: "repo-empty", main: repoEmpty } });
		const endedTower = await human.agents.createTower({ place_key: repoB, place_path: repoB, repo_label: "repo-b" });
		await human.agents.updateTower(endedTower.id, { repo: { key: repoB, label: "repo-b", main: repoB } });
		await human.agents.endTower(endedTower.id);

		await human.agents.registerSession(tower.id, { key: `${tower.id}/falcon-10@t_old`, terminal: "t_old" });

		const postNew = (tid: string, body: Record<string, unknown>, token = srv.humanToken) =>
			fetch(`${srv.url}/api/v1/machine/towers/${tid}/flights`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const listWts = () => {
			const wtRoot = path.join(fakeUserHome, ".airport/wt");
			return fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot, { recursive: true }) : [];
		};

		// Happy path: explicit id, worktree launch cwd, stored charter/effort/repo, 201 Created.
		const createdRes = await postNew(tower.id, { id: "falcon-10", title: "  Fix\nbug  ", charter: "Do it", effort: "lo" });
		expect(createdRes.status).toBe(201);
		const created: NewFlightResponse = await createdRes.json();
		expect(created.flight.id).toBe("falcon-10");
		expect(created.flight.title).toBe("Fix bug");
		expect(created.flight.charter).toBe("Do it");
		expect(created.flight.effort).toBe("lo");
		expect(created.flight.repo.main).toBe(repoA);
		expect(created.flight.terminal).toBe("t_1");
		expect(created.flight.launched).toBeGreaterThan(0);
		expect(created.flight.copy.path).not.toBe(repoA);
		expect(fs.existsSync(created.flight.copy.path)).toBe(true);
		expect(runParams[0].cwd).toBe(created.flight.copy.path);
		expect(runParams[0].labels).toEqual({
			"airport.tower": tower.id,
			"airport.role": "flight",
			"airport.flight": "falcon-10",
		});
		expect(created.text).toBe("started falcon-10 · Fix bug as t_1");
		const listed = await human.agents.listFlights(tower.id);
		expect(listed.map(f => f.id)).toContain("falcon-10");
		const staleRows = await human.agents.listSessions(tower.id, `${tower.id}/falcon-10@`);
		expect(staleRows.some(s => s.terminal === "t_old")).toBe(false);

		// Own-tower controller is also permitted (201 Created).
		const ownCtrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
		const ctrlRes = await postNew(tower.id, { id: "ctrl-1", title: "Ctrl", charter: "From ctrl" }, ownCtrl.token);
		expect(ctrlRes.status).toBe(201);

		// Auto-picked callsign avoids existing flights and open-ticket holder.
		const pilotHeron = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: "heron-13", terminal_key: "t0" });
		const pilotHeronClient = createClient({ baseUrl: srv.url, token: pilotHeron.token });
		const tk = await human.tickets.create({ place_key: repoA, place_label: "repo-a", title: "Held", body: "b" });
		await human.tickets.postUpdate(tk.id, { state: "ready", text: "r" });
		await pilotHeronClient.tickets.postUpdate(tk.id, { state: "claimed", text: "c" });

		const auto = await human.machine.newFlight(tower.id, { title: "Auto", charter: "Go" });
		expect(auto.flight.id).toMatch(/^[a-z]+-[0-9]{2}$/);
		expect(auto.flight.id).not.toBe("falcon-10");
		expect(auto.flight.id).not.toBe("heron-13");
		expect(fs.existsSync(auto.flight.copy.path)).toBe(true);

		// Validation (400) and conflict (409) errors create no flight row or worktree.
		const flightsBeforeErrors = (await human.agents.listFlights(tower.id)).map(f => f.id);
		const wtsBeforeErrors = listWts();
		for (const [tid, body, substr] of [
			[tower.id, { id: "BAD_ID", title: "T", charter: "C" }, "must match"],
			[tower.id, { id: "9lives", title: "T", charter: "C" }, "must match"],
			[tower.id, { id: "a".repeat(25), title: "T", charter: "C" }, "must match"],
			[tower.id, { id: "tower", title: "T", charter: "C" }, "is a word of the airport"],
			[tower.id, { title: "   ", charter: "C" }, "title must be one line of 1-80 characters"],
			[tower.id, { title: "a".repeat(81), charter: "C" }, "title must be one line of 1-80 characters"],
			[tower.id, { title: "T", charter: "   " }, "charter must be 1-8000 characters"],
			[tower.id, { title: "T", charter: "a".repeat(8001) }, "charter must be 1-8000 characters"],
			[tower.id, { title: "T", charter: "C", effort: "bogus" }, "unknown variant"],
			[tower.id, { title: "T", charter: "C", repo: path.join(home, "missing") }, "names no folder, or a bare repository"],
			[tower.id, { title: "T", charter: "C", repo: repoB }, "a tower works in its own folder"],
			[tower.id, { title: "T", charter: "C", repo: repoASub }, "a tower works in its own folder"],
			[emptyTower.id, { id: "wren-2", title: "T", charter: "C" }, "has no commit to start from"],
		] as const) {
			const r = await postNew(tid, body);
			expect(r.status).toBe(400);
			const errBody: ErrorBody = await r.json();
			expect(errBody.error).toBe("bad_request");
			expect(errBody.message).toContain(substr);
		}
		for (const [tid, body, substr] of [
			[tower.id, { id: "falcon-10", title: "T", charter: "C" }, "flight falcon-10 exists already"],
			[tower.id, { id: "heron-13", title: "T", charter: "C" }, "a closed flight of this tower had that name and still holds open tickets"],
			[endedTower.id, { id: "wren-1", title: "T", charter: "C" }, "has ended"],
		] as const) {
			const r = await postNew(tid, body);
			expect(r.status).toBe(409);
			const errBody: ErrorBody = await r.json();
			expect(errBody.message).toContain(substr);
		}
		expect((await human.agents.listFlights(tower.id)).map(f => f.id)).toEqual(flightsBeforeErrors);
		expect(listWts()).toEqual(wtsBeforeErrors);

		// Unknown tower returns 404 not_found.
		const r404 = await postNew("tw_missing", { title: "T", charter: "C" });
		expect(r404.status).toBe(404);
		const notFoundBody: ErrorBody = await r404.json();
		expect(notFoundBody.error).toBe("not_found");

		// Concurrent POSTs for the same id serialize under tower_lock: one 201, one 409, single terminal.run.
		mode = "slow";
		const seqBeforeConc = seq;
		const [c1, c2] = await Promise.all([
			postNew(tower.id, { id: "conc-1", title: "Concurrent", charter: "Go" }),
			postNew(tower.id, { id: "conc-1", title: "Concurrent", charter: "Go" }),
		]);
		expect([c1.status, c2.status].sort()).toEqual([201, 409]);
		expect(sawRunOverlap).toBe(false);
		expect(seq - seqBeforeConc).toBe(1);

		// Mid-launch race on upsert_flight(expected_terminal="none") returns 409 and removes fresh worktree.
		const wtsBeforeRace = listWts();
		mode = "race";
		raceHook = async () => {
			const putRes = await fetch(`${srv.url}/api/v1/towers/${tower.id}/flights/race-1`, {
				method: "PUT",
				headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
				body: JSON.stringify({
					id: "race-1",
					title: "Other",
					charter: "Other",
					repo: { key: repoA, label: "repo-a", main: repoA },
					terminal: "t_other",
					launched: 1000,
					copy: { kind: "full", path: repoA, branch: "b", base: "main" },
				}),
			});
			expect(putRes.ok).toBe(true);
		};
		const rRace = await postNew(tower.id, { id: "race-1", title: "Race", charter: "Go" });
		expect(rRace.status).toBe(409);
		const raceBody: ErrorBody = await rRace.json();
		expect(raceBody.message).toContain("flight race-1 exists already");
		expect(listWts()).toEqual(wtsBeforeRace);

		// Launch exit returns 503, removes fresh worktree via drop_fresh, and leaves no flight row.
		mode = "exit";
		const beforeWts = listWts();
		const rExit = await postNew(tower.id, { id: "falcon-99", title: "Boom", charter: "Go" });
		expect(rExit.status).toBe(503);
		const exitBody: ErrorBody = await rExit.json();
		expect(exitBody.message).toContain("flight falcon-99 did not start (exit 1): boom");
		expect((await human.agents.listFlights(tower.id)).map(f => f.id)).not.toContain("falcon-99");
		expect(listWts()).toEqual(beforeWts);

		// When terminal.kill fails after launch exit, fresh worktree is preserved.
		mode = "still";
		const rStill = await postNew(tower.id, { id: "falcon-98", title: "Still", charter: "Go" });
		expect(rStill.status).toBe(503);
		const stillBody: ErrorBody = await rStill.json();
		expect(stillBody.message).toContain("may still run");
		expect(listWts().length).toBeGreaterThan(beforeWts.length);

		// Authorization matrix (including malformed body rejected with 403 before JSON parse).
		const otherCtrl = await mintTokenFile(srv, { role: "controller", tower_id: "tw_other", flight_id: null, terminal_key: "controller:tw_other" });
		for (const [hdrs, rawBody, want] of [
			[{ "content-type": "application/json" }, JSON.stringify({ title: "T", charter: "C" }), 401],
			[{ authorization: `Bearer ${pilotHeron.token}`, "content-type": "application/json" }, "not-json", 403],
			[{ authorization: `Bearer ${otherCtrl.token}`, "content-type": "application/json" }, JSON.stringify({ title: "T", charter: "C" }), 403],
		] as const) {
			const r = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/flights`, {
				method: "POST",
				headers: hdrs,
				body: rawBody,
			});
			expect(r.status).toBe(want);
		}
	}, 20_000);
});
