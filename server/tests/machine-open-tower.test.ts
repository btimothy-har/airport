import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];

type StandInTerm = {
	address: string;
	state: "live" | "finished";
	labels?: Record<string, string>;
	argv?: string[];
	cwd?: string;
	pid?: number | null;
	status?: { app?: string | null; state: string } | null;
	foreground?: { pid?: number | null; name: string; argv: string[]; cwd: string } | null;
};

type AppSpaceFixture = {
	id: string;
	folder: string;
	machine: string | null;
	active?: boolean;
	tabs: Array<{ id: string; name: string; terminals: Array<{ terminal: string; pane: string }> }>;
};

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const closed = Promise.withResolvers<void>();
		servers.pop()!.close(() => closed.resolve());
		await closed.promise;
	}
});

async function startStandIn(home: string, initialTerms: StandInTerm[]) {
	const sockPath = path.join(home, "herdr.sock");
	const connected = Promise.withResolvers<void>();
	const terms = new Map<string, StandInTerm>();
	for (const t of initialTerms) terms.set(t.address, { labels: {}, argv: [], cwd: "/w", ...t });
	const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
	const subscriberSockets: net.Socket[] = [];

	const wireOf = (t: StandInTerm) => ({
		address: t.address,
		state: t.state,
		labels: t.labels ?? {},
		argv: t.argv ?? [],
		cwd: t.cwd ?? "/w",
		pid: t.pid ?? null,
		status: t.status ?? null,
		foreground: t.foreground ?? null,
	});

	const standIn = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
				const params = req.params ?? {};
				if (req.method === "hello") {
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } })}\n`);
				} else if (req.method === "events.subscribe") {
					subscriberSockets.push(socket);
					const all = [...terms.values()].map(wireOf);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq: 1, terminals: all } })}\n`);
					connected.resolve();
				} else if (req.method === "terminal.get") {
					rpcLog.push({ method: req.method, params });
					const addr = String(params.terminal ?? "");
					const t = terms.get(addr);
					if (t) {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: wireOf(t) })}\n`);
					} else {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "not found", data: { kind: "not_found" } } })}\n`);
					}
				} else if (req.method === "terminal.label") {
					rpcLog.push({ method: req.method, params });
					const addr = String(params.terminal ?? "");
					const existing = terms.get(addr) ?? { address: addr, state: "live", labels: {}, argv: [], cwd: "/w" };
					existing.labels = { ...(existing.labels ?? {}), ...(params.labels as Record<string, string>) };
					terms.set(addr, existing);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: wireOf(existing) })}\n`);
				} else if (req.method === "terminal.send") {
					rpcLog.push({ method: req.method, params });
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { turn: 1, status: null, started: true } })}\n`);
				}
			}
		});
	});
	servers.push(standIn);
	const listening = Promise.withResolvers<void>();
	standIn.once("error", listening.reject);
	standIn.listen(sockPath, listening.resolve);
	await listening.promise;

	let seq = 2;
	return {
		sockPath,
		rpcLog,
		waitConnected: () => connected.promise,
		setTerminal(t: StandInTerm) {
			const merged = { labels: {}, argv: [], cwd: "/w", ...t };
			terms.set(t.address, merged);
			const wire = wireOf(merged);
			for (const s of subscriberSockets) {
				if (s.destroyed) continue;
				const ev =
					merged.state === "finished"
						? { seq: seq++, type: "finished", terminal: merged.address, data: { reason: "exited", exit_code: 0 } }
						: { seq: seq++, type: "created", terminal: merged.address, data: wire };
				s.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: ev })}\n`);
			}
		},
	};
}

function initGitRepo(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir });
	return fs.realpathSync(dir);
}

function makeInstallDir(home: string, withTemplate = true): string {
	const install = path.join(home, "install");
	if (withTemplate) {
		const tpl = path.join(install, "prompts/templates/CONTROLLER_TEMPLATE.md");
		fs.mkdirSync(path.dirname(tpl), { recursive: true });
		fs.writeFileSync(tpl, "controller of {{label}}\n{{scope}}\n");
	} else {
		fs.mkdirSync(install, { recursive: true });
	}
	return install;
}

function makeHerdrAppShim(
	home: string,
	initialSpaces: AppSpaceFixture[],
	opts?: { failTabNew?: boolean; newTabTerminal?: string; newSpaceId?: string },
) {
	const binDir = path.join(home, "bin");
	const statePath = path.join(home, "herdr-state.json");
	const logPath = path.join(home, "herdr-app.log");
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(
		statePath,
		JSON.stringify({
			spaces: initialSpaces,
			failTabNew: opts?.failTabNew ?? false,
			failTabMove: false,
			nextTerm: opts?.newTabTerminal ?? "t10",
			nextSpace: opts?.newSpaceId ?? "sp-new",
			blockOnCmd: null,
			enteredFile: null,
			releaseFile: null,
		}),
	);
	const script = `#!/usr/bin/env bun
import * as fs from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
fs.appendFileSync(logPath, args.join(" ") + "\\n");
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "ls") {
	console.log(JSON.stringify({ spaces: st.spaces }));
	process.exit(0);
}
if (args[0] === "do") {
	const cmd = args[1];
	const payload = args[2] ? JSON.parse(args[2]) : {};
	if (st.blockOnCmd && cmd === st.blockOnCmd && st.enteredFile && st.releaseFile) {
		fs.writeFileSync(st.enteredFile, "entered");
		const sab = new Int32Array(new SharedArrayBuffer(4));
		while (!fs.existsSync(st.releaseFile)) {
			Atomics.wait(sab, 0, 0, 10);
		}
	}
	if (cmd === "space.new") {
		const id = st.nextSpace;
		st.spaces.push({ id, folder: payload.folder, machine: null, active: true, tabs: [] });
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({ space: id }));
		process.exit(0);
	}
	if (cmd === "tab.new") {
		if (st.failTabNew) {
			console.log(JSON.stringify({ error: "tab.new refused" }));
			process.exit(1);
		}
		const tabId = "tb-" + payload.name;
		const term = st.nextTerm;
		const sp = st.spaces.find((s: { id: string }) => s.id === payload.space);
		if (sp) sp.tabs.push({ id: tabId, name: payload.name, terminals: [{ terminal: term, pane: "p-" + term }] });
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({ tab: tabId, terminal: term }));
		process.exit(0);
	}
	if (cmd === "tab.move") {
		if (st.failTabMove) {
			console.log(JSON.stringify({ error: "tab.move refused" }));
			process.exit(1);
		}
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	if (cmd === "pane.split") {
		for (const sp of st.spaces) {
			for (const tb of sp.tabs) {
				if (tb.terminals.some((e: { pane: string }) => e.pane === payload.pane)) {
					tb.terminals.push({ terminal: "t-companion", pane: "p-companion" });
				}
			}
		}
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	console.log(JSON.stringify({}));
	process.exit(0);
}
console.log(JSON.stringify({ error: "unknown" }));
process.exit(1);
`;
	fs.writeFileSync(path.join(binDir, "herdr-app"), script, { mode: 0o755 });
	return {
		binDir,
		statePath,
		setSpaces(spaces: AppSpaceFixture[]) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.spaces = spaces;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setFailTabNew(fail: boolean) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.failTabNew = fail;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setFailTabMove(fail: boolean) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.failTabMove = fail;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setNextSpace(spaceId: string) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.nextSpace = spaceId;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setBlock(cmd: string | null, enteredFile: string | null, releaseFile: string | null) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.blockOnCmd = cmd;
			st.enteredFile = enteredFile;
			st.releaseFile = releaseFile;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setNextTerm(term: string) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.nextTerm = term;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		readLog: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : []),
		clearLog: () => {
			if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
		},
	};
}

const post = (url: string, tok: string, body: unknown = {}) =>
	fetch(url, {
		method: "POST",
		headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

describe("POST /api/v1/machine/towers/open", () => {
	test("enforces human-only auth, fails closed with 503 when Herdr is disconnected, and rejects missing or remote workspaces", async () => {
		const home = mkHome();
		const airportHome = path.join(home, "airport-state");
		const installDir = makeInstallDir(home);
		const shim = makeHerdrAppShim(home, []);
		const srv = await startServer(home, {
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: installDir,
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		const place = initGitRepo(path.join(home, "auth-repo"));
		expect((await post(`${srv.url}/api/v1/towers`, srv.humanToken, { id: "tw_auth", place_key: place, place_path: place })).status).toBe(201);
		const ctrlTok = (await mintTokenFile(srv, { role: "controller", tower_id: "tw_auth", flight_id: null, terminal_key: "controller:tw_auth" })).token;
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: "tw_auth", flight_id: "hawk-1", terminal_key: "t1" })).token;
		const url = `${srv.url}/api/v1/machine/towers/open`;

		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		for (const tok of [ctrlTok, pilotTok]) {
			const res = await post(url, tok, {});
			expect(res.status).toBe(403);
			expect(await readJson<{ error: string; message: string }>(res)).toEqual({ error: "forbidden", message: "human token required" });
		}
		const disc = await post(url, srv.humanToken, {});
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect(shim.readLog()).toEqual([]);

		// Connected Herdr: test invalid JSON, no active workspace, and remote workspace.
		const home2 = mkHome();
		const standIn = await startStandIn(home2, []);
		const shim2 = makeHerdrAppShim(home2, []);
		const srv2 = await startServer(home2, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home2, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home2),
			PATH: `${shim2.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const url2 = `${srv2.url}/api/v1/machine/towers/open`;

		const badJson = await fetch(url2, {
			method: "POST",
			headers: { authorization: `Bearer ${srv2.humanToken}`, "content-type": "application/json" },
			body: "{not-json",
		});
		expect(badJson.status).toBe(400);

		const noWs = await post(url2, srv2.humanToken, {});
		expect(noWs.status).toBe(400);
		expect((await readJson<{ message: string }>(noWs)).message).toBe("open tower needs a workspace");

		shim2.setSpaces([{ id: "sp-remote", folder: "/remote", machine: "box-2", active: true, tabs: [] }]);
		const remote = await post(url2, srv2.humanToken, {});
		expect(remote.status).toBe(400);
		expect((await readJson<{ message: string }>(remote)).message).toBe("a workspace on another machine gets no tower");

		const both = await post(url2, srv2.humanToken, { folder: "/tmp/a", workspace_id: "sp1" });
		expect(both.status).toBe(400);
		expect((await readJson<{ message: string }>(both)).message).toBe("give folder or workspace_id, not both");

		const rel = await post(url2, srv2.humanToken, { folder: "relative/repo" });
		expect(rel.status).toBe(400);
		expect((await readJson<{ message: string }>(rel)).message).toBe("folder must be an absolute path");
	});

	test("opens a plain omp tab for a non-git folder without creating a tower or claim, and skips tab.new when already open", async () => {
		const home = mkHome();
		const plain = fs.realpathSync(fs.mkdtempSync(path.join(home, "plain-")));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: plain, machine: null, active: true, tabs: [] }]);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const res1 = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res1.status).toBe(200);
		expect(await readJson<OpenTowerResponse>(res1)).toEqual({
			workspace_id: "sp1",
			created: false,
			plain_omp: true,
			text: `${plain} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one. A plain omp session is open there.`,
		});
		const tabNewLine = shim.readLog().find(l => l.startsWith("do tab.new "));
		expect(tabNewLine).toBeDefined();
		expect(JSON.parse(tabNewLine!.slice("do tab.new ".length)).argv).toEqual(["omp"]);
		const towers = await readJson<{ towers: unknown[] }>(await fetch(`${srv.url}/api/v1/towers`, { headers: { authorization: `Bearer ${srv.humanToken}` } }));
		expect(towers.towers).toEqual([]);

		// Second call when "omp" tab already exists skips tab.new.
		shim.clearLog();
		const res2 = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res2.status).toBe(200);
		expect((await readJson<OpenTowerResponse>(res2)).plain_omp).toBe(true);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);

		// Plain workspace at HOME passes --allow-home in argv.
		const realHome = fs.realpathSync(home);
		shim.setSpaces([{ id: "sp-home", folder: realHome, machine: null, active: true, tabs: [] }]);
		shim.clearLog();
		const atHome = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(atHome.status).toBe(200);
		const homeTabNew = shim.readLog().find(l => l.startsWith("do tab.new "));
		expect(JSON.parse(homeTabNew!.slice("do tab.new ".length)).argv).toEqual(["omp", "--allow-home"]);
	});

	test("opens a fresh git repo tower, writes role and token symlink, stamps labels, splits panes, and focuses", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const res = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body.created).toBe(true);
		expect(body.plain_omp).toBe(false);
		expect(body.workspace_id).toBe("sp1");
		expect(body.terminal).toBe("t10");
		expect(body.text).toBe("");
		expect(body.tower_id).toMatch(/^tw_/);

		const twId = body.tower_id!;
		expect(fs.existsSync(path.join(airportHome, "spaces", twId, "controller.md"))).toBe(true);
		expect(fs.lstatSync(path.join(airportHome, "spaces", twId, "controller.token")).isSymbolicLink()).toBe(true);

		const log = shim.readLog();
		const tabNewIdx = log.findIndex(l => l.startsWith("do tab.new"));
		const tabMoveIdx = log.findIndex(l => l.startsWith("do tab.move"));
		const splitIdx = log.findIndex(l => l.startsWith("do pane.split"));
		const focusIdx = log.findIndex(l => l.startsWith("do pane.focus"));
		expect(tabNewIdx).toBeGreaterThanOrEqual(0);
		expect(tabMoveIdx).toBeGreaterThan(tabNewIdx);
		expect(splitIdx).toBeGreaterThan(tabMoveIdx);
		expect(focusIdx).toBeGreaterThan(splitIdx);

		const labelCall = standIn.rpcLog.find(c => c.method === "terminal.label");
		expect(labelCall?.params).toEqual({ terminal: "t10", labels: { "airport.tower": twId, "airport.role": "controller" } });
	});

	test("refuses a second workspace while live and reattaches the same permanent tower once the claim is stale", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const first = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = first.tower_id!;
		standIn.setTerminal({ address: "t10", state: "live" });

		// Second workspace sp2 while sp1/t10 is live -> 409 folder_claimed.
		shim.setSpaces([
			{ id: "sp1", folder: repo, machine: null, active: false, tabs: [{ id: "tb-tower", name: "tower", terminals: [{ terminal: "t10", pane: "p-t10" }] }] },
			{ id: "sp2", folder: repo, machine: null, active: true, tabs: [] },
		]);
		shim.clearLog();
		const refused = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(refused.status).toBe(409);
		const refBody = await readJson<{ error: string; message: string }>(refused);
		expect(refBody.error).toBe("folder_claimed");
		expect(refBody.message).toBe(
			`this folder's tower is already open in workspace sp1 (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run \`airport tower release ${repo}\` in a plain terminal)`,
		);
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);

		// Terminal finishes and sp1 is unlisted -> sp2 reattaches the same permanent tower id.
		standIn.setTerminal({ address: "t10", state: "finished" });
		shim.setSpaces([{ id: "sp2", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t20");
		let reopened: Response | undefined;
		for (let i = 0; i < 40; i++) {
			reopened = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
			if (reopened.status === 200) break;
		}
		expect(reopened?.status).toBe(200);
		const reBody = await readJson<OpenTowerResponse>(reopened!);
		expect(reBody.tower_id).toBe(twId);
		expect(reBody.workspace_id).toBe("sp2");
		expect(reBody.terminal).toBe("t20");
		expect(reBody.created).toBe(true);

		// In-flight claim without recorded controller: refused within 30s, released once >= 30s old.
		const repoInFlight = initGitRepo(path.join(home, "repo-inflight"));
		expect((await post(`${srv.url}/api/v1/towers`, srv.humanToken, { id: "tw_inflight", place_key: repoInFlight, place_path: repoInFlight })).status).toBe(201);
		const inflightTok = (await mintTokenFile(srv, { role: "controller", tower_id: "tw_inflight", flight_id: null, terminal_key: "controller:tw_inflight" })).token;
		expect((await post(`${srv.url}/api/v1/towers/tw_inflight/claim`, inflightTok, {})).status).toBe(200);
		shim.setSpaces([{ id: "sp3", folder: repoInFlight, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t30");
		const heldInFlight = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(heldInFlight.status).toBe(409);
		expect((await readJson<{ message: string }>(heldInFlight)).message).toBe(
			`this folder's tower is already held by tower tw_inflight (if its session ended, close its tower terminal in Herdr and open a new tower, or run \`airport tower release ${repoInFlight}\` in a plain terminal)`,
		);
		const db = new Database(path.join(home, "airport.db"));
		db.run("UPDATE folder_claims SET claimed_at = ? WHERE tower_id = 'tw_inflight'", [Date.now() - 31_000]);
		db.close();
		const afterWindow = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(afterWindow.status).toBe(200);
		expect((await readJson<OpenTowerResponse>(afterWindow)).tower_id).toBe("tw_inflight");
	});

	test("choose mode pre-checks folder availability before space.new and appends recovery advice on post-space.new failures", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const repo2 = initGitRepo(path.join(home, "repo2"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], {
			newTabTerminal: "t10",
			newSpaceId: "sp-chosen",
		});
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		standIn.setTerminal({ address: "t10", state: "live" });

		// Folder already claimed -> 409 without calling space.new.
		shim.clearLog();
		const blocked = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repo, restore: false });
		expect(blocked.status).toBe(409);
		expect(shim.readLog().some(l => l.startsWith("do space.new"))).toBe(false);

		// Unclaimed folder succeeds via space.new + 200.
		const repoOk = initGitRepo(path.join(home, "repo-ok"));
		shim.setNextSpace("sp-ok");
		shim.setNextTerm("t11");
		const okChoose = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repoOk, restore: false });
		expect(okChoose.status).toBe(200);
		const okBody = await readJson<OpenTowerResponse>(okChoose);
		expect(okBody.workspace_id).toBe("sp-ok");
		expect(okBody.created).toBe(true);

		// Unclaimed folder where tab.new fails after space.new -> "made without its tower".
		shim.setNextSpace("sp-chosen");
		shim.setFailTabNew(true);
		const failed = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repo2, restore: false });
		expect(failed.status).toBe(502);
		const failBody = await readJson<{ message: string }>(failed);
		expect(failBody.message).toContain("; the workspace sp-chosen was made without its tower: run airport open tower in it");

		// Unclaimed folder where tab.move fails after save_controller -> "made with an incomplete tower layout" and controller already persisted.
		const repoIncomplete = initGitRepo(path.join(home, "repo-incomplete"));
		shim.setNextSpace("sp-incomplete");
		shim.setNextTerm("t12");
		shim.setFailTabNew(false);
		shim.setFailTabMove(true);
		const incomplete = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { folder: repoIncomplete, restore: false });
		expect(incomplete.status).toBe(502);
		expect((await readJson<{ message: string }>(incomplete)).message).toContain(
			"; the workspace sp-incomplete was made with an incomplete tower layout: run airport open tower in it",
		);
		const towersAfter = await readJson<{ towers: Array<{ workspace_id?: string | null; label?: string | null; controller?: { terminal: string } | null }> }>(
			await fetch(`${srv.url}/api/v1/towers?workspace_id=sp-incomplete`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		);
		expect(towersAfter.towers[0]?.controller?.terminal).toBe("t12");
		expect(towersAfter.towers[0]?.label).toBe("repo-incomplete");
	});

	test("adopts an unrecorded controller tab matching the tower role template without opening a second tab", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const rolePath = path.join(airportHome, "spaces", "tw_adopt", "controller.md");
		const standIn = await startStandIn(home, [
			{ address: "t5", state: "live", argv: ["omp", `--system-prompt-template=${rolePath}`], cwd: repo },
		]);
		const shim = makeHerdrAppShim(home, [
			{ id: "sp1", folder: repo, machine: null, active: true, tabs: [{ id: "tb-existing", name: "tower", terminals: [{ terminal: "t5", pane: "p5" }] }] },
		]);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		expect((await post(`${srv.url}/api/v1/towers`, srv.humanToken, { id: "tw_adopt", place_key: repo, place_path: repo })).status).toBe(201);
		const res = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body).toEqual({
			tower_id: "tw_adopt",
			workspace_id: "sp1",
			terminal: "t5",
			created: false,
			plain_omp: false,
			text: "",
		});
		expect(shim.readLog().some(l => l.startsWith("do tab.new"))).toBe(false);
	});

	test("relaunches an own-shell controller only when restore is true and past CONTROLLER_STARTING_MS, never typing into running or nested shells", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const opened = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;

		// Own shell right after launch (< 10s) -> Starting message, no terminal.send.
		standIn.setTerminal({
			address: "t10",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});
		const starting = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		expect(starting.text).toBe("the controller is still starting: try again in a few seconds");
		expect(standIn.rpcLog.some(c => c.method === "terminal.send")).toBe(false);

		// Backdate controller.launched by 20s so it is past CONTROLLER_STARTING_MS.
		const backdated = Date.now() - 20_000;
		const patchRes = await fetch(`${srv.url}/api/v1/towers/${twId}`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t10", tab: "tb-tower", since: backdated, launched: backdated } }),
		});
		expect(patchRes.status).toBe(200);

		// Non-own-shell cases and restore=false never send text.
		const noSendCases: Array<[string, StandInTerm, boolean]> = [
			["restore=false on own shell", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, false],
			["non-null status", { address: "t10", state: "live", pid: 42, status: { app: "omp", state: "idle" }, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
			["non-shell foreground", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 42, name: "vim", argv: ["vim"], cwd: repo } }, true],
			["nested shell pid mismatch", { address: "t10", state: "live", pid: 42, status: null, foreground: { pid: 99, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
			["missing terminal pid", { address: "t10", state: "live", pid: null, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }, true],
		];
		for (const [label, termState, restore] of noSendCases) {
			standIn.setTerminal(termState);
			const r = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore }));
			expect(r.text, label).toBe("");
			expect(standIn.rpcLog.some(c => c.method === "terminal.send"), label).toBe(false);
		}

		// Own shell with restore=true past 10s -> sends controller launch command.
		standIn.setTerminal({
			address: "t10",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});
		const relaunched = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true }));
		expect(relaunched.text).toBe("");
		const sendCall = standIn.rpcLog.find(c => c.method === "terminal.send");
		expect(sendCall?.params.terminal).toBe("t10");
		expect(String(sendCall?.params.text)).toContain("omp-session/controller/controller.sh");
	});

	test("rolls back newly minted, reused, and pre-held claims accurately and serializes with end_tower", async () => {
		const home = mkHome();
		const repo = initGitRepo(path.join(home, "repo"));
		const airportHome = path.join(home, "ap");
		const standIn = await startStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { failTabNew: true });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: airportHome,
			AIRPORT_INSTALL_DIR: makeInstallDir(home, false),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const listClaims = async () =>
			(await readJson<{ claims: Array<{ tower_id: string; token_id: string }> }>(
				await fetch(`${srv.url}/api/v1/folder-claims`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
			)).claims;
		const listCtrlTokens = async (twId: string) =>
			(await readJson<{ tokens: Array<{ role: string; tower_id?: string | null; token_id: string }> }>(
				await fetch(`${srv.url}/api/v1/tokens`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
			)).tokens.filter(t => t.role === "controller" && t.tower_id === twId);

		// 1. Missing template -> write_role fails -> newly minted token revoked, symlink removed, folder claim cleared.
		const failRole = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(failRole.status).toBe(500);
		const createdTowers = (await readJson<{ towers: Array<{ id: string }> }>(
			await fetch(`${srv.url}/api/v1/towers`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
		)).towers;
		const twId = createdTowers[0]!.id;
		const tokenLink = path.join(airportHome, "spaces", twId, "controller.token");
		expect(await listClaims()).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		expect(await listCtrlTokens(twId)).toEqual([]);

		// 2. Install template, keep tab.new failing -> newly minted token revoked, symlink removed, claim cleared.
		makeInstallDir(home, true);
		const failTab = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(failTab.status).toBe(502);
		expect(await listClaims()).toEqual([]);
		expect(fs.existsSync(tokenLink)).toBe(false);
		expect(await listCtrlTokens(twId)).toEqual([]);

		// 3. Reused existing controller token whose claim is taken in this call: tab.new fails -> claim released, symlink & token kept.
		const reused = await mintTokenFile(srv, { role: "controller", tower_id: twId, flight_id: null, terminal_key: `controller:${twId}` });
		fs.mkdirSync(path.dirname(tokenLink), { recursive: true });
		fs.symlinkSync(reused.tokenFile, tokenLink);
		const failReused = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(failReused.status).toBe(502);
		expect(await listClaims()).toEqual([]);
		expect(fs.lstatSync(tokenLink).isSymbolicLink()).toBe(true);
		expect((await listCtrlTokens(twId)).some(t => t.token_id === reused.tokenId)).toBe(true);

		// 4. Prove claim exists before tab.new and open_tower serializes with end_tower via open_tower_lock.
		shim.setFailTabNew(false);
		const entered = path.join(home, "tab-new.entered");
		const release = path.join(home, "tab-new.release");
		shim.setBlock("tab.new", entered, release);

		const openPromise = post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		const sab = new Int32Array(new SharedArrayBuffer(4));
		for (let i = 0; i < 200 && !fs.existsSync(entered); i++) Atomics.wait(sab, 0, 0, 10);
		expect(fs.existsSync(entered)).toBe(true);

		// While tab.new is blocked inside open_tower: folder claim is already present.
		expect((await listClaims()).some(c => c.tower_id === twId)).toBe(true);

		// Concurrent end_tower must wait on open_tower_lock until open_tower finishes.
		let endResolved = false;
		const endPromise = post(`${srv.url}/api/v1/towers/${twId}/end`, srv.humanToken, {}).then(r => {
			endResolved = true;
			return r;
		});
		Atomics.wait(sab, 0, 0, 80);
		expect(endResolved).toBe(false);

		fs.writeFileSync(release, "go");
		const [openRes, endRes] = await Promise.all([openPromise, endPromise]);
		expect(openRes.status).toBe(200);
		expect(endRes.status).toBe(200);
		expect(await listClaims()).toEqual([]);

		// 5. Already-held claim preserved when ownShell relaunch fails at write_role.
		shim.setBlock(null, null, null);
		shim.setSpaces([{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }]);
		shim.setNextTerm("t40");
		const opened2 = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const tw2 = opened2.tower_id!;
		const backdated = Date.now() - 20_000;
		await fetch(`${srv.url}/api/v1/towers/${tw2}`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ controller: { terminal: "t40", tab: "tb-tower", since: backdated, launched: backdated } }),
		});
		standIn.setTerminal({
			address: "t40",
			state: "live",
			pid: 42,
			status: null,
			foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo },
		});
		fs.unlinkSync(path.join(home, "install", "prompts/templates/CONTROLLER_TEMPLATE.md"));
		const failHeld = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(failHeld.status).toBe(500);
		expect((await listClaims()).some(c => c.tower_id === tw2)).toBe(true);
		expect(fs.lstatSync(path.join(airportHome, "spaces", tw2, "controller.token")).isSymbolicLink()).toBe(true);
	});
});
