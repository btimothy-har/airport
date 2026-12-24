import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import type { components } from "../../client/schema.d.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type NewFlightResponse = components["schemas"]["NewFlightResponse"];
type ErrorBody = { error: string; message: string };
type InitialTerm = { address: string; state: "live" | "finished" };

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
		env: cleanHostEnv({
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "T",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "T",
			GIT_COMMITTER_EMAIL: "t@e",
		}),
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
	initialTerms: InitialTerm[],
	handler: (
		method: string,
		params: Record<string, unknown>,
		socket: net.Socket,
	) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null,
) {
	const connected = Promise.withResolvers<void>();
	let active: net.Socket | null = null;
	let evSeq = 1;
	const wire = initialTerms.map(t => ({ labels: {}, argv: [], cwd: "/w", ...t }));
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
					if (req.method === "hello") {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin"} } })}\n`);
						return;
					}
					if (req.method === "events.subscribe") {
						active = socket;
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq: evSeq, terminals: wire} })}\n`);
						connected.resolve();
						return;
					}
					const res = await handler(req.method, req.params ?? {}, socket);
					if (res !== null) {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...res})}\n`);
					}
				})();
			}
		});
	});
	servers.push(srv);
	const listening = Promise.withResolvers<void>();
	srv.once("error", listening.reject);
	srv.listen(sockPath, listening.resolve);
	await listening.promise;
	return {
		waitConnected: () => connected.promise,
		sendLabels: (terminal: string, labels: Record<string, string>) => {
			active?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: ++evSeq, terminal, type: "labels", data: { labels} } })}\n`);
		},
	};
}

describe("POST /api/v1/machine/towers/{tower_id}/flights", () => {
	test("nests under live controller, validates inputs, guards patched repo, enforces conflicts, and rolls back on failure", async () => {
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
		fs.writeFileSync(path.join(repoASub, "keep.txt"), "ok\n");
		git(repoA, "add", ".");
		git(repoA, "commit", "-m", "add sub");
		const repoB = initRepo(path.join(home, "repo-b"));
		const repoEmpty = initRepo(path.join(home, "repo-empty"), false);
		const plainDir = path.join(home, "plain-dir");
		fs.mkdirSync(plainDir, { recursive: true });
		const plainReal = fs.realpathSync(plainDir);

		const sockPath = path.join(home, "herdr.sock");
		let mode: "ok" | "exit" | "still" | "drop_run" | "slow" | "race" = "ok";
		let seq = 0;
		let activeRuns = 0;
		let sawRunOverlap = false;
		let raceHook: (() => Promise<void>) | null = null;
		const runParams: Record<string, unknown>[] = [];
		const herdr = await startHerdr(
			sockPath,
			[
				{ address: "t_ctrl_live", state: "live" },
				{ address: "t_ctrl_done", state: "finished" },
			],
			async (method, params, socket) => {
				if (method === "terminal.run") {
					if (mode === "drop_run") {
						socket.destroy();
						return null;
					}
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
			},
		);

		const srv = await startServer(home, {
			HOME: fakeUserHome,
			AIRPORT_INSTALL_DIR: installDir,
			AIRPORT_HERDR_SOCKET: sockPath,
			AIRPORT_LAUNCH_GAP_MS: "0",
		});
		await herdr.waitConnected();
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await human.agents.createTower({ place_key: repoA, label: "repo-a" });
		await human.agents.updateTower(tower.id, {
			repo: { key: repoA, label: "repo-a", main: repoA },
			controller: { terminal: "t_ctrl_live", tab: "tab_1", since: 1000, launched: 1000 },
		});
		herdr.sendLabels("t_ctrl_live", { "airport.tower": tower.id, "airport.role": "controller" });
		const endedTower = await human.agents.createTower({ place_key: repoB, label: "repo-b" });
		await human.agents.endTower(endedTower.id);
		const finishedCtrlTower = await human.agents.createTower({ place_key: repoB, label: "repo-b" });
		await human.agents.updateTower(finishedCtrlTower.id, {
			repo: { key: repoB, label: "repo-b", main: repoB },
			controller: { terminal: "t_ctrl_done", tab: "tab_2", since: 1000, launched: 1000 },
		});
		const emptyTower = await human.agents.createTower({ place_key: repoEmpty, label: "repo-empty" });
		await human.agents.updateTower(emptyTower.id, { repo: { key: repoEmpty, label: "repo-empty", main: repoEmpty } });
		const plainTower = await human.agents.createTower({ place_key: plainReal });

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

		// Happy path: explicit id, live controller parent, worktree cwd, stored charter/effort/repo.
		const createdRes = await postNew(tower.id, { callsign: "falcon-10", title: "  Fix\nbug  ", charter: "Do it", effort: "lo" });
		expect(createdRes.status).toBe(201);
		const created: NewFlightResponse = await createdRes.json();
		expect(created.flight.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(created.flight.callsign).toBe("falcon-10");
		expect(created.flight.title).toBe("Fix bug");
		expect(created.flight.charter).toBe("Do it");
		expect(created.flight.effort).toBe("lo");
		expect(created.flight.repo.main).toBe(repoA);
		expect(created.flight.terminal).toBe("t_1");
		expect(created.flight.launched).toBeGreaterThan(0);
		expect(created.flight.copy.path).not.toBe(repoA);
		expect(fs.existsSync(created.flight.copy.path)).toBe(true);
		expect(runParams[0].parent).toBe("t_ctrl_live");
		expect(runParams[0].cwd).toBe(created.flight.copy.path);
		expect(runParams[0].labels).toEqual({ "airport.tower": tower.id, "airport.role": "flight", "airport.flight": "falcon-10" });
		expect(created.text).toBe(`started falcon-10 (${created.flight.id}) · Fix bug as t_1`);
		expect((await human.agents.listFlights(tower.id)).map(f => f.callsign)).toContain("falcon-10");
		expect(fs.existsSync(path.join(fakeUserHome, ".local/state/airport-launch.lock"))).toBe(false);
		expect(fs.existsSync(path.join(fakeUserHome, ".local/state/airport-launch-settled"))).toBe(false);

		// Finished controller terminal is NOT passed as parent.
		const finRes = await postNew(finishedCtrlTower.id, { callsign: "finch-11", title: "No parent", charter: "Go" });
		expect(finRes.status).toBe(201);
		expect(runParams[1].parent).toBeUndefined();

		// Own-tower controller is permitted (201) and cannot redirect new flights by patching tower.repo.
		const ownCtrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null });
		const ctrlRes = await postNew(tower.id, { callsign: "ctrl-1", title: "Ctrl", charter: "From ctrl" }, ownCtrl.token);
		expect(ctrlRes.status).toBe(201);

		const repoC = initRepo(path.join(home, "repo-c"));
		const patchedTower = await human.agents.createTower({ place_key: repoC, label: "repo-c" });
		const patchedCtrl = await mintTokenFile(srv, { role: "controller", tower_id: patchedTower.id, flight_id: null });
		const patchedCtrlClient = createClient({ baseUrl: srv.url, token: patchedCtrl.token });
		await patchedCtrlClient.agents.updateTower(patchedTower.id, { repo: { key: repoB, label: "repo-b", main: repoB } });
		const patchedNewRes = await postNew(patchedTower.id, { callsign: "escape-1", title: "Escape", charter: "Go" }, patchedCtrl.token);
		expect(patchedNewRes.status).toBe(400);
		expect(((await patchedNewRes.json()) as ErrorBody).message).toContain("a tower works in its own folder");

		const subTower = await human.agents.createTower({
			place_key: repoASub,
			label: "repo-a",
			repo: { key: repoA, label: "repo-a", main: repoA },
		});
		const subFlRes = await postNew(subTower.id, { callsign: "sub-1", title: "Subfolder", charter: "Go" });
		expect(subFlRes.status).toBe(201);
		const subFl: NewFlightResponse = await subFlRes.json();
		expect(subFl.flight.copy.subfolder).toBe("sub");

		// Client newFlight smoke (auto callsign pick).
		const auto = await human.machine.newFlight(tower.id, { title: "Auto", charter: "Go" });
		expect(auto.flight.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(auto.flight.callsign).toMatch(/^[a-z]+-[0-9]{2}$/);
		expect(fs.existsSync(auto.flight.copy.path)).toBe(true);

		// Seed a retained closed flight heron-13 AND an open ticket held by it (E19).
		const oldHeronRes = await fetch(`${srv.url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "heron-13",
				title: "Prior heron",
				charter: "Prior work",
				repo: { key: repoA, label: "repo-a", main: repoA },
				terminal: "t0",
				launched: 100,
				copy: { kind: "full", path: path.join(home, "old-wt-heron"), branch: "wt/old-heron", base: "main" },
			}),
		});
		expect(oldHeronRes.status).toBe(201);
		const oldHeron = (await oldHeronRes.json()) as { id: string };
		const pilotHeron = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: oldHeron.id });
		const pilotHeronClient = createClient({ baseUrl: srv.url, token: pilotHeron.token });
		const tk = await human.tickets.create({ place_key: repoA, title: "Held", body: "b" });
		await human.tickets.postUpdate(tk.id, { state: "ready", text: "r" });
		await pilotHeronClient.tickets.postUpdate(tk.id, { state: "claimed", text: "c" });
		await human.agents.deleteFlight(tower.id, oldHeron.id);
		// Validation (400) and conflict (409) errors create no flight row or worktree.
		const flightsBeforeErrors = (await human.agents.listFlights(tower.id)).map(f => f.id);
		const wtsBeforeErrors = listWts();
		for (const [tid, body, substr] of [
			[tower.id, { id: "old-field", title: "T", charter: "C" }, "unknown field"],
			[tower.id, { callsign: "", title: "T", charter: "C" }, "must match"],
			[tower.id, { callsign: "BAD_ID", title: "T", charter: "C" }, "must match"],
			[tower.id, { callsign: "9lives", title: "T", charter: "C" }, "must match"],
			[tower.id, { callsign: "a".repeat(25), title: "T", charter: "C" }, "must match"],
			[tower.id, { callsign: "tower", title: "T", charter: "C" }, "is a word of the airport"],
			[tower.id, { title: "   ", charter: "C" }, "title must be one line of 1-80 characters"],
			[tower.id, { title: "a".repeat(81), charter: "C" }, "title must be one line of 1-80 characters"],
			[tower.id, { title: "T", charter: "   " }, "charter must be 1-8000 characters"],
			[tower.id, { title: "T", charter: "\u0085" }, "charter must be 1-8000 characters"],
			[tower.id, { title: "T", charter: "a".repeat(8001) }, "charter must be 1-8000 characters"],
			[tower.id, { title: "T", charter: "C", effort: "bogus" }, "unknown variant"],
			[tower.id, { title: "T", charter: "C", repo: path.join(home, "missing") }, "names no folder, or a bare repository"],
			[tower.id, { title: "T", charter: "C", repo: repoB }, "a tower works in its own folder"],
			[tower.id, { title: "T", charter: "C", repo: repoASub }, "a tower works in its own folder"],
			[emptyTower.id, { callsign: "wren-2", title: "T", charter: "C" }, "has no commit to start from"],
			[plainTower.id, { callsign: "wren-3", title: "T", charter: "C" }, "is plain omp, not an airport"],
		] as const) {
			const r = await postNew(tid, body);
			expect(r.status).toBe(400);
			const errBody: ErrorBody = await r.json();
			expect(errBody.error).toBe("bad_request");
			expect(errBody.message).toContain(substr);
		}
		for (const [tid, body, substr] of [
			[tower.id, { callsign: "falcon-10", title: "T", charter: "C" }, `flight falcon-10 (${created.flight.id}) exists already`],
			[tower.id, { callsign: "heron-13", title: "T", charter: "C" }, "a closed flight of this tower had that name and still holds open tickets"],
			[endedTower.id, { callsign: "wren-1", title: "T", charter: "C" }, "has ended"],
		] as const) {
			const r = await postNew(tid, body);
			expect(r.status).toBe(409);
			const errBody: ErrorBody = await r.json();
			expect(errBody.message).toContain(substr);
		}
		expect((await human.agents.listFlights(tower.id)).map(f => f.id)).toEqual(flightsBeforeErrors);
		expect(listWts()).toEqual(wtsBeforeErrors);

		// E19: pilot of jay-19 reports ticket done, jay-19 is closed; recreate returns 409 while ticket is done,
		// then closing the ticket allows recreate with 201 and a new fl_ id while the prior closed row stays retained.
		const oldJayRes = await fetch(`${srv.url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "jay-19",
				title: "Prior jay",
				charter: "Prior work",
				repo: { key: repoA, label: "repo-a", main: repoA },
				terminal: "t0",
				launched: 100,
				copy: { kind: "full", path: path.join(home, "old-wt-jay"), branch: "wt/old-jay", base: "main" },
			}),
		});
		expect(oldJayRes.status).toBe(201);
		const oldJay = (await oldJayRes.json()) as { id: string };
		const pilotJay = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: oldJay.id });
		const pilotJayClient = createClient({ baseUrl: srv.url, token: pilotJay.token });
		const tkJay = await human.tickets.create({ place_key: repoA, title: "Jay work", body: "b" });
		await human.tickets.postUpdate(tkJay.id, { state: "ready", text: "r" });
		await pilotJayClient.tickets.postUpdate(tkJay.id, { state: "claimed", text: "c" });
		await pilotJayClient.tickets.postUpdate(tkJay.id, { state: "done", text: "finished" });
		await human.agents.deleteFlight(tower.id, oldJay.id);
		expect((await postNew(tower.id, { callsign: "jay-19", title: "Blocked", charter: "While done ticket open" })).status).toBe(409);
		await human.tickets.postUpdate(tkJay.id, { state: "closed", closed_as: "completed", text: "merged" });
		const reusedJayRes = await postNew(tower.id, { callsign: "jay-19", title: "Reused", charter: "After close" });
		expect(reusedJayRes.status).toBe(201);
		const reusedJay = (await reusedJayRes.json()) as { flight: { id: string; callsign: string; status: string } };
		expect(reusedJay.flight.callsign).toBe("jay-19");
		expect(reusedJay.flight.id).not.toBe(oldJay.id);
		const allJays = (await human.agents.listFlights(tower.id, { includeClosed: true })).filter(f => f.callsign === "jay-19");
		expect(allJays).toHaveLength(2);
		expect(allJays.find(f => f.id === oldJay.id)?.status).toBe("closed");
		expect(allJays.find(f => f.id === reusedJay.flight.id)?.status).toBe("open");
		const r404 = await postNew("tw_missing", { title: "T", charter: "C" });
		expect(r404.status).toBe(404);
		expect(((await r404.json()) as ErrorBody).error).toBe("not_found");

		// Concurrent POSTs serialize under tower_lock: one 201, one 409, single terminal.run.
		mode = "slow";
		const seqBeforeConc = seq;
		const [c1, c2] = await Promise.all([
			postNew(tower.id, { callsign: "conc-1", title: "Concurrent", charter: "Go" }),
			postNew(tower.id, { callsign: "conc-1", title: "Concurrent", charter: "Go" }),
		]);
		expect([c1.status, c2.status].sort()).toEqual([201, 409]);
		expect(sawRunOverlap).toBe(false);
		expect(seq - seqBeforeConc).toBe(1);

		// A concurrent POST while the launch waits gets 409 and names the already recorded flight.
		const wtsBeforeRace = listWts();
		let raceConflict: ErrorBody | undefined;
		mode = "race";
		raceHook = async () => {
			const putRes = await fetch(`${srv.url}/api/v1/towers/${tower.id}/flights`, {
				method: "POST",
				headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
				body: JSON.stringify({
					callsign: "race-1", title: "Other", charter: "Other",
					repo: { key: repoA, label: "repo-a", main: repoA },
					terminal: "t_other", launched: 1000,
					copy: { kind: "full", path: repoA, branch: "b", base: "main" },
				}),
			});
			expect(putRes.status).toBe(409);
			raceConflict = await putRes.json() as ErrorBody;
		};
		const rRace = await postNew(tower.id, { callsign: "race-1", title: "Race", charter: "Go" });
		expect(rRace.status).toBe(201);
		const recordedRace = (await rRace.json()) as { flight: { id: string } };
		expect(raceConflict?.message).toContain(`flight race-1 (${recordedRace.flight.id}) already exists on terminal`);
		expect(listWts().length).toBeGreaterThan(wtsBeforeRace.length);

		// Launch exit returns 502 launch_failed, removes fresh worktree, leaves no flight row.
		mode = "exit";
		const beforeWts = listWts();
		const rExit = await postNew(tower.id, { callsign: "falcon-99", title: "Boom", charter: "Go" });
		expect(rExit.status).toBe(502);
		const exitBody: ErrorBody = await rExit.json();
		expect(exitBody.error).toBe("launch_failed");
		expect(exitBody.message).toMatch(/^flight falcon-99 \(fl_[0-9a-f]{16}\) did not start \(exit 1\)$/);
		expect(exitBody.message).not.toContain("boom");
		const logText = fs.readdirSync(home).filter(f => f.startsWith("requests.log")).map(f => fs.readFileSync(path.join(home, f), "utf8")).join("\n");
		expect(logText).toContain('reason="launch_failed"');
		expect(logText).not.toContain("boom");
		expect((await human.agents.listFlights(tower.id)).map(f => f.callsign)).not.toContain("falcon-99");
		expect(listWts()).toEqual(beforeWts);

		// Kill failure (still_running): 502, worktree and flight row kept, held tickets stay claimed.
		mode = "still";
		const rStill = await postNew(tower.id, { callsign: "falcon-98", title: "Still", charter: "Go" });
		expect(rStill.status).toBe(502);
		expect(((await rStill.json()) as ErrorBody).message).toContain("may still run");
		expect((await human.agents.listFlights(tower.id)).map(f => f.callsign)).toContain("falcon-98");
		expect(listWts().length).toBeGreaterThan(beforeWts.length);
		expect((await human.tickets.get(tk.id)).ticket.state).toBe("claimed");

		// Dropped terminal.run connection: treated as still_running (worktree kept, no flight row).
		const wtsBeforeDrop = listWts();
		mode = "drop_run";
		const rDrop = await postNew(tower.id, { callsign: "falcon-97", title: "Drop", charter: "Go" });
		expect(rDrop.status).toBe(502);
		expect(((await rDrop.json()) as ErrorBody).message).toContain("may still run");
		expect((await human.agents.listFlights(tower.id)).map(f => f.callsign)).not.toContain("falcon-97");
		expect(listWts().length).toBeGreaterThan(wtsBeforeDrop.length);

		// Missing role template (LaunchErrorKind::Internal): returns 500 internal_error and drops worktree.
		const wtsBeforeInternal = listWts();
		fs.rmSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"));
		const rInternal = await postNew(tower.id, { callsign: "falcon-96", title: "NoTpl", charter: "Go" });
		expect(rInternal.status).toBe(500);
		expect(((await rInternal.json()) as ErrorBody).error).toBe("internal_error");
		expect(listWts()).toEqual(wtsBeforeInternal);

		// Authorization matrix (including malformed body rejected with 403 before JSON parse).
		const livePilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: created.flight.id });
		for (const [hdrs, rawBody, want] of [
			[{ "content-type": "application/json" }, JSON.stringify({ title: "T", charter: "C" }), 401],
			[{ authorization: `Bearer ${livePilot.token}`, "content-type": "application/json" }, "not-json", 403],
			[{ authorization: `Bearer ${patchedCtrl.token}`, "content-type": "application/json" }, JSON.stringify({ title: "T", charter: "C" }), 403],
		] as const) {
			const r = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/flights`, { method: "POST", headers: hdrs, body: rawBody });
			expect(r.status).toBe(want);
		}
	}, 25_000);
});
