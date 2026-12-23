import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanHostEnv, cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";
type AuthIdentity = components["schemas"]["AuthIdentity"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type TokenListResponse = components["schemas"]["TokenListResponse"];

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

afterEach(async () => {
	await cleanupTestServers();
});

async function createTower(url: string, tok: string, slug: string) {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({ place_key: `/work/tok-${slug}`, folder: `/work/tok-${slug}`, label: slug }),
	});
	expect(res.status).toBe(201);
	const tower = (await res.json()) as { id: string };
	const agentsRes = await fetch(`${url}/api/v1/towers/${tower.id}/agents?kind=controller`, {
		headers: bearer(tok),
	});
	expect(agentsRes.status).toBe(200);
	const listed = (await agentsRes.json()) as { agents: Array<{ id: string }> };
	expect(listed.agents.length).toBe(1);
	return { id: tower.id, controller_agent_id: listed.agents[0]!.id };
}

async function createFlight(url: string, tok: string, towerId: string, callsign: string, terminal: string) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Flight ${callsign}`,
			charter: "Work",
			terminal,
			launched: 1000,
			repo: { key: `/work/tok-${towerId}`, label: "repo", main: `/work/tok-${towerId}` },
			copy: { kind: "full", path: `/work/tok-${towerId}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: string; pilot_agent_id: string; callsign: string; terminal: string };
}

async function mintRaw(url: string, tok: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { res, body: await res.json() };
}

describe("tokens point at agents(id)", () => {
	test("mints controller and pilot tokens by agent_id, opaque flight_id, or callsign and populates full AuthIdentity", async () => {
		const srv = await startServer(mkHome());
		const tower = await createTower(srv.url, srv.humanToken, "alpha");
		const fl = await createFlight(srv.url, srv.humanToken, tower.id, "merlin-21", "term-42");

		// Ensure opaque IDs differ from callsigns and terminals.
		expect(fl.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(fl.pilot_agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
		expect(tower.controller_agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
		expect(fl.id).not.toBe(fl.callsign);
		expect(fl.pilot_agent_id).not.toBe(fl.callsign);

		// Mint controller token by agent_id directly.
		const ctrlByAgent = await mintRaw(srv.url, srv.humanToken, {
			role: "controller",
			agent_id: tower.controller_agent_id,
		});
		expect(ctrlByAgent.res.status).toBe(201);
		const ctrlResp = ctrlByAgent.body as MintTokenResponse;
		expect(ctrlResp.agent_id).toBe(tower.controller_agent_id);
		expect(ctrlResp.terminal_key).toBe(`controller:${tower.id}`);
		const ctrlTok = fs.readFileSync(ctrlResp.token_file, "utf8").trim();

		const ctrlMe = await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(ctrlTok) });
		expect(ctrlMe.status).toBe(200);
		expect((await ctrlMe.json()) as AuthIdentity).toEqual({
			role: "controller",
			agent_id: tower.controller_agent_id,
			tower_id: tower.id,
			flight_id: null,
			flight_callsign: null,
			terminal_key: `controller:${tower.id}`,
		});

		// Mint pilot token by agent_id and by opaque flight_id (callsign is rejected with 400).
		for (const req of [
			{ role: "pilot", agent_id: fl.pilot_agent_id },
			{ role: "pilot", tower_id: tower.id, flight_id: fl.id },
		]) {
			const minted = await mintRaw(srv.url, srv.humanToken, req);
			expect(minted.res.status, JSON.stringify(req)).toBe(201);
			const resp = minted.body as MintTokenResponse;
			expect(resp.agent_id).toBe(fl.pilot_agent_id);
			expect(resp.terminal_key).toBe("term-42");
			const raw = fs.readFileSync(resp.token_file, "utf8").trim();
			const me = await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(raw) });
			expect(me.status).toBe(200);
			expect((await me.json()) as AuthIdentity).toEqual({
				role: "pilot",
				agent_id: fl.pilot_agent_id,
				tower_id: tower.id,
				flight_id: fl.id,
				flight_callsign: "merlin-21",
				terminal_key: "term-42",
			});
		}

		// GET /api/v1/tokens exposes the same agent-derived fields.
		const listRes = await fetch(`${srv.url}/api/v1/tokens`, { headers: bearer(srv.humanToken) });
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as TokenListResponse;
		const ctrlRec = listed.tokens.find((t) => t.token_id === ctrlResp.token_id)!;
		expect(ctrlRec.agent_id).toBe(tower.controller_agent_id);
		expect(ctrlRec.tower_id).toBe(tower.id);
		expect(ctrlRec.terminal_key).toBe(`controller:${tower.id}`);
	});

	test("refuses terminal_key, unknown agents/towers/flights, mismatched scopes, closed flights, and cross-tower agent_id mints", async () => {
		const srv = await startServer(mkHome());
		const t1 = await createTower(srv.url, srv.humanToken, "one");
		const t2 = await createTower(srv.url, srv.humanToken, "two");
		const fl1 = await createFlight(srv.url, srv.humanToken, t1.id, "osprey-31", "term-1");
		const fl2 = await createFlight(srv.url, srv.humanToken, t2.id, "falcon-32", "term-2");

		const ctrl1 = await mintRaw(srv.url, srv.humanToken, { role: "controller", tower_id: t1.id });
		const ctrl1Tok = fs.readFileSync((ctrl1.body as MintTokenResponse).token_file, "utf8").trim();

		// Close fl1 so closed-flight mint is refused with 409.
		const closedRes = await fetch(`${srv.url}/api/v1/towers/${t1.id}/flights/${fl1.id}`, {
			method: "DELETE",
			headers: bearer(srv.humanToken),
		});
		expect(closedRes.status).toBe(204);

		const cases: Array<[string, string, Record<string, unknown>, number]> = [
			["terminal_key rejected on controller", srv.humanToken, { role: "controller", tower_id: t1.id, terminal_key: "x" }, 400],
			["terminal_key rejected on pilot", srv.humanToken, { role: "pilot", tower_id: t2.id, flight_id: fl2.id, terminal_key: "term-2" }, 400],
			["callsign rejected in flight_id -> 400", srv.humanToken, { role: "pilot", tower_id: t2.id, flight_id: fl2.callsign }, 400],
			["unknown agent_id -> 404", srv.humanToken, { role: "pilot", agent_id: "ag_000000000000dead" }, 404],
			["controller minting unknown agent_id -> 404", ctrl1Tok, { role: "pilot", agent_id: "ag_000000000000dead" }, 404],
			["missing tower -> 404", srv.humanToken, { role: "controller", tower_id: "tw_000000000000dead" }, 404],
			["missing flight -> 404", srv.humanToken, { role: "pilot", tower_id: t2.id, flight_id: "fl_000000000000dead" }, 404],
			["controller agent for pilot role -> 400", srv.humanToken, { role: "pilot", agent_id: t2.controller_agent_id }, 400],
			["pilot agent for controller role -> 400", srv.humanToken, { role: "controller", agent_id: fl2.pilot_agent_id }, 400],
			["agent_id + mismatched tower_id -> 400", srv.humanToken, { role: "pilot", agent_id: fl2.pilot_agent_id, tower_id: t1.id }, 400],
			["agent_id + mismatched flight_id -> 400", srv.humanToken, { role: "pilot", agent_id: fl2.pilot_agent_id, flight_id: fl1.id }, 400],
			["controller role with flight_id -> 400", srv.humanToken, { role: "controller", tower_id: t2.id, flight_id: fl2.id }, 400],
			["closed flight by agent_id -> 409", srv.humanToken, { role: "pilot", agent_id: fl1.pilot_agent_id }, 409],
			["closed flight by opaque flight_id -> 409", srv.humanToken, { role: "pilot", tower_id: t1.id, flight_id: fl1.id }, 409],
			["controller minting other tower's pilot by agent_id -> 403", ctrl1Tok, { role: "pilot", agent_id: fl2.pilot_agent_id }, 403],
		];

		for (const [label, tok, body, expectedStatus] of cases) {
			const { res } = await mintRaw(srv.url, tok, body);
			expect(res.status, label).toBe(expectedStatus);
		}

		// Controller CAN mint its own tower's pilot by agent_id directly.
		const fl1b = await createFlight(srv.url, srv.humanToken, t1.id, "osprey-31", "term-3");
		const ownByAgent = await mintRaw(srv.url, ctrl1Tok, { role: "pilot", agent_id: fl1b.pilot_agent_id });
		expect(ownByAgent.res.status).toBe(201);
	});

	test("failed machine launch closes the flight, revokes its pilot token, and frees the callsign for reuse", async () => {
		const home = mkHome();
		const installDir = path.join(home, "install");
		const airportHome = path.join(home, "airport-home");
		const repo = path.join(home, "repo");
		fs.mkdirSync(path.join(installDir, "prompts/templates"), { recursive: true });
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		fs.mkdirSync(repo, { recursive: true });
		const gitEnv = cleanHostEnv({
			GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e",
		});
		execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv, stdio: "ignore" });
		fs.writeFileSync(path.join(repo, "README.md"), "hi\n");
		execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd: repo, env: gitEnv, stdio: "ignore" });
		const realRepo = fs.realpathSync(repo);

		const sockPath = path.join(home, "herdr.sock");
		let failNext = true;
		let seq = 0;
		let capturedToken = "";
		let towerId = "";
		const sockets: net.Socket[] = [];
		const herdr = net.createServer((socket) => {
			sockets.push(socket);
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk.toString();
				for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const req = JSON.parse(line) as { id: number; method: string };
					let result: Record<string, unknown> = {};
					if (req.method === "hello") result = { generation: 1, core: { id: "c1", name: "standin" } };
					else if (req.method === "events.subscribe") result = { seq: 1, terminals: [] };
					else if (req.method === "terminal.run") {
						seq += 1;
						result = { address: `t_${seq}`, state: "live", labels: {}, cwd: realRepo, pid: 100 + seq };
					} else if (req.method === "terminal.wait") {
						if (failNext) {
							const link = path.join(airportHome, "spaces", towerId, "flight-petrel-7.token");
							if (fs.existsSync(link)) capturedToken = fs.readFileSync(link, "utf8").trim();
							result = { terminal: `t_${seq}`, ended: true, reason: "exit", exit_code: 1, turn: 1 };
						} else {
							result = { terminal: `t_${seq}`, ended: false, reason: "timeout", turn: 1 };
						}
					} else if (req.method === "terminal.kill") {
						result = { address: `t_${seq}`, state: "finished", labels: {}, cwd: realRepo, pid: 100 + seq };
					} else if (req.method === "terminal.rm") {
						result = { removed: `t_${seq}` };
					}
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
				}
			});
		});
		const listened = Promise.withResolvers<void>();
		herdr.listen(sockPath, () => listened.resolve());
		await listened.promise;
		try {
			const srv = await startServer(home, {
				AIRPORT_HERDR_SOCKET: sockPath,
				AIRPORT_INSTALL_DIR: installDir,
				AIRPORT_HOME: airportHome,
				AIRPORT_LAUNCH_GAP_MS: "0",
			});
			const twRes = await fetch(`${srv.url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({
					place_key: realRepo, folder: realRepo, label: "alpha",
					repo: { key: realRepo, label: "alpha", main: realRepo },
				}),
			});
			expect(twRes.status).toBe(201);
			const twBody = (await twRes.json()) as { id: string };
			towerId = twBody.id;

			const failed = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({ id: "petrel-7", title: "Failed launch", charter: "Work" }),
			});
			expect(failed.status).toBe(502);
			expect(capturedToken).toMatch(/^[0-9a-f]{64}$/);

			// No open flight remains; the failed flight is kept closed; the minted token is revoked.
			const openList = (await (await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, { headers: bearer(srv.humanToken) })).json()) as { flights: Array<{ id: string; callsign: string; status: string }> };
			expect(openList.flights).toEqual([]);
			const allList = (await (await fetch(`${srv.url}/api/v1/towers/${towerId}/flights?include_closed=true`, { headers: bearer(srv.humanToken) })).json()) as { flights: Array<{ id: string; callsign: string; status: string }> };
			expect(allList.flights.length).toBe(1);
			expect(allList.flights[0]!.callsign).toBe("petrel-7");
			expect(allList.flights[0]!.status).toBe("closed");
			expect((await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(capturedToken) })).status).toBe(401);

			// The same callsign can be created again and gets a fresh flight id.
			failNext = false;
			const retried = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({ id: "petrel-7", title: "Retry launch", charter: "Work" }),
			});
			expect(retried.status).toBe(201);
			const created = (await retried.json()) as { flight: { id: string; callsign: string; status: string } };
			expect(created.flight.callsign).toBe("petrel-7");
			expect(created.flight.status).toBe("open");
			expect(created.flight.id).not.toBe(allList.flights[0]!.id);
		} finally {
			for (const s of sockets) s.destroy();
			const closed = Promise.withResolvers<void>();
			herdr.close(() => closed.resolve());
			await closed.promise;
		}
	}, 20_000);
});
