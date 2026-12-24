import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { cleanHostEnv, cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

afterEach(async () => {
	await cleanupTestServers();
});

function initTempRepo(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const gitEnv = cleanHostEnv({
		GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e",
	});
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, env: gitEnv, stdio: "ignore" });
	fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
	execFileSync("git", ["add", "."], { cwd: dir, env: gitEnv, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env: gitEnv, stdio: "ignore" });
	return fs.realpathSync(dir);
}

describe("launch recording order and failure reporting", () => {
	test("start_flight records new terminal before wait so minted token registers session (201) and lists deliveries (200), and restores old terminal on failed start", async () => {
		const home = mkHome();
		const installDir = path.join(home, "install");
		const airportHome = path.join(home, "airport-home");
		fs.mkdirSync(path.join(installDir, "prompts/templates"), { recursive: true });
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		const realRepo = initTempRepo(path.join(home, "repo"));
		const sockPath = path.join(home, "herdr.sock");

		let mode: "ok" | "probe_start" | "fail_start" = "ok";
		let seq = 0;
		let towerId = "";
		let serverUrl = "";
		let waitRegStatus = 0;
		let waitDeliveriesStatus = 0;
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
					void (async () => {
						let result: Record<string, unknown> = {};
						if (req.method === "hello") result = { generation: 1, core: { id: "c1", name: "standin" } };
						else if (req.method === "events.subscribe") result = { seq: 1, terminals: [] };
						else if (req.method === "terminal.run") {
							seq += 1;
							result = { address: `t_${seq}`, state: "live", labels: {}, cwd: realRepo, pid: 100 + seq };
						} else if (req.method === "terminal.wait") {
							const addr = `t_${seq}`;
							if (mode === "probe_start") {
								const tok = fs.readFileSync(path.join(airportHome, "spaces", towerId, "flight-snipe-4.token"), "utf8").trim();
								const reg = await fetch(`${serverUrl}/api/v1/towers/${towerId}/sessions`, {
									method: "POST",
									headers: { ...bearer(tok), "content-type": "application/json" },
									body: JSON.stringify({ key: `${towerId}/snipe-4@${addr}`, terminal: addr, run_id: "run_0000000000000099" }),
								});
								waitRegStatus = reg.status;
								const regBody = (await reg.json()) as { agent_id: string };
								const deliv = await fetch(
									`${serverUrl}/api/v1/deliveries?recipient_agent_id=${encodeURIComponent(regBody.agent_id)}`,
									{ headers: bearer(tok) },
								);
								waitDeliveriesStatus = deliv.status;
								result = { terminal: addr, ended: false, reason: "timeout", turn: 1 };
							} else if (mode === "fail_start") {
								result = { terminal: addr, ended: true, reason: "exit", exit_code: 1, turn: 1 };
							} else {
								result = { terminal: addr, ended: false, reason: "timeout", turn: 1 };
							}
						} else if (req.method === "terminal.kill") {
							result = { address: `t_${seq}`, state: "finished", labels: {}, cwd: realRepo, pid: 100 + seq };
						} else if (req.method === "terminal.rm") {
							result = { removed: `t_${seq}` };
						}
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result})}\n`);
					})();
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
			serverUrl = srv.url;
			const twRes = await fetch(`${srv.url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({
					place_key: realRepo, label: "alpha",
					repo: { key: realRepo, label: "alpha", main: realRepo },
				}),
			});
			expect(twRes.status).toBe(201);
			const twBody = (await twRes.json()) as { id: string };
			towerId = twBody.id;

			const createdRes = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({ callsign: "snipe-4", title: "Start test", charter: "Work" }),
			});
			expect(createdRes.status).toBe(201);
			const created = (await createdRes.json()) as { flight: { id: string; terminal: string } };
			expect(created.flight.terminal).toBe("t_1");

			// Restart succeeds and during terminal.wait the newly minted token already matches t_2.
			mode = "probe_start";
			const started = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${created.flight.id}/start`, {
				method: "POST",
				headers: bearer(srv.humanToken),
			});
			expect(started.status).toBe(200);
			expect(waitRegStatus).toBe(201);
			expect(waitDeliveriesStatus).toBe(200);

			// A subsequent failed restart restores the flight's terminal back to t_2.
			mode = "fail_start";
			const failedStart = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${created.flight.id}/start`, {
				method: "POST",
				headers: bearer(srv.humanToken),
			});
			expect(failedStart.status).toBe(502);
			const listAfter = (await (await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, { headers: bearer(srv.humanToken) })).json()) as { flights: Array<{ id: string; terminal: string }> };
			expect(listAfter.flights.find((f) => f.id === created.flight.id)?.terminal).toBe("t_2");
		} finally {
			for (const s of sockets) s.destroy();
			const closed = Promise.withResolvers<void>();
			herdr.close(() => closed.resolve());
			await closed.promise;
		}
	}, 20_000);

	test("failed new_flight whose terminal cannot be ended reports that the flight stays open and must be closed", async () => {
		const home = mkHome();
		const installDir = path.join(home, "install");
		const airportHome = path.join(home, "airport-home");
		fs.mkdirSync(path.join(installDir, "prompts/templates"), { recursive: true });
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		const realRepo = initTempRepo(path.join(home, "repo"));
		const sockPath = path.join(home, "herdr.sock");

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
					if (req.method === "terminal.wait" || req.method === "terminal.kill") {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "refused"} })}\n`);
						continue;
					}
					let result: Record<string, unknown> = {};
					if (req.method === "hello") result = { generation: 1, core: { id: "c1", name: "standin" } };
					else if (req.method === "events.subscribe") result = { seq: 1, terminals: [] };
					else if (req.method === "terminal.run") result = { address: "t_stuck", state: "live", labels: {}, cwd: realRepo, pid: 101 };
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result})}\n`);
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
					place_key: realRepo, label: "alpha",
					repo: { key: realRepo, label: "alpha", main: realRepo },
				}),
			});
			const twBody = (await twRes.json()) as { id: string };
			const failed = await fetch(`${srv.url}/api/v1/machine/towers/${twBody.id}/flights`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({ callsign: "gull-5", title: "Stuck launch", charter: "Work" }),
			});
			expect(failed.status).toBe(502);
			const body = (await failed.json()) as { message: string };
			const openList = (await (await fetch(`${srv.url}/api/v1/towers/${twBody.id}/flights`, { headers: bearer(srv.humanToken) })).json()) as { flights: Array<{ id: string; callsign: string; status: string }> };
			expect(openList.flights.map((f) => f.callsign)).toEqual(["gull-5"]);
			expect(body.message).toContain(`flight gull-5 (${openList.flights[0]!.id}) stays open on t_stuck and must be closed`);
		} finally {
			for (const s of sockets) s.destroy();
			const closed = Promise.withResolvers<void>();
			herdr.close(() => closed.resolve());
			await closed.promise;
		}
	}, 20_000);
});
