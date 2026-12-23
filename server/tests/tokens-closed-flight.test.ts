import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanHostEnv, cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

afterEach(async () => {
	await cleanupTestServers();
});

async function putFlight(url: string, tok: string, towerId: string, callsign: string, terminal: string, repoPath: string) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Flight ${callsign}`,
			charter: "Work",
			terminal,
			launched: 1000,
			repo: { key: repoPath, label: "repo", main: repoPath },
			copy: { kind: "full", path: repoPath, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: string; pilot_agent_id: string; callsign: string };
}

async function mintPilot(url: string, tok: string, towerId: string, flightId: string) {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({ role: "pilot", tower_id: towerId, flight_id: flightId }),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return { data, secret: fs.readFileSync(data.token_file, "utf8").trim() };
}

describe("closed flight pilot tokens cannot act as a new flight reusing the callsign", () => {
	test("plain DELETE revokes the closed flight's token and refuses it even after a new flight reuses the callsign", async () => {
		const srv = await startServer(mkHome());
		const twRes = await fetch(`${srv.url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/closed-del", folder: "/work/closed-del", label: "del" }),
		});
		expect(twRes.status).toBe(201);
		const tower = (await twRes.json()) as { id: string };

		const first = await putFlight(srv.url, srv.humanToken, tower.id, "plover-8", "term-a", "/work/closed-del");
		const oldTok = await mintPilot(srv.url, srv.humanToken, tower.id, first.id);
		expect((await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(oldTok.secret) })).status).toBe(200);

		const del = await fetch(`${srv.url}/api/v1/towers/${tower.id}/flights/${first.id}`, {
			method: "DELETE",
			headers: bearer(srv.humanToken),
		});
		expect(del.status).toBe(204);
		expect(fs.existsSync(oldTok.data.token_file)).toBe(false);

		// A new flight reuses the exact same callsign and terminal.
		const second = await putFlight(srv.url, srv.humanToken, tower.id, "plover-8", "term-a", "/work/closed-del");
		expect(second.id).not.toBe(first.id);
		expect(second.pilot_agent_id).not.toBe(first.pilot_agent_id);

		// The old token is refused on auth/me and cannot file tickets or register sessions as the new flight.
		expect((await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(oldTok.secret) })).status).toBe(401);
		const ticketRes = await fetch(`${srv.url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(oldTok.secret), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/closed-del", place_label: "del", title: "Spoof", body: "x" }),
		});
		expect(ticketRes.status).toBe(401);
	});

	test("machine close revokes the closed flight's token and refuses it even after a new flight reuses the callsign", async () => {
		const home = mkHome();
		const repo = path.join(home, "repo");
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
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
				}
			});
		});
		const listened = Promise.withResolvers<void>();
		herdr.listen(sockPath, () => listened.resolve());
		await listened.promise;
		try {
			const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: sockPath });
			const twRes = await fetch(`${srv.url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
				body: JSON.stringify({
					place_key: realRepo, folder: realRepo, label: "close",
					repo: { key: realRepo, label: "close", main: realRepo },
				}),
			});
			expect(twRes.status).toBe(201);
			const tower = (await twRes.json()) as { id: string };

			const first = await putFlight(srv.url, srv.humanToken, tower.id, "curlew-9", "term-b", realRepo);
			const oldTok = await mintPilot(srv.url, srv.humanToken, tower.id, first.id);
			expect((await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(oldTok.secret) })).status).toBe(200);

			const closeRes = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/flights/${first.id}/close`, {
				method: "POST",
				headers: bearer(srv.humanToken),
			});
			expect(closeRes.status).toBe(200);
			expect(fs.existsSync(oldTok.data.token_file)).toBe(false);

			// New flight reuses the exact same callsign and terminal.
			const second = await putFlight(srv.url, srv.humanToken, tower.id, "curlew-9", "term-b", realRepo);
			expect(second.id).not.toBe(first.id);
			expect((await fetch(`${srv.url}/api/v1/auth/me`, { headers: bearer(oldTok.secret) })).status).toBe(401);
			const msgRes = await fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/messages`, {
				method: "POST",
				headers: { ...bearer(oldTok.secret), "content-type": "application/json" },
				body: JSON.stringify({ to: "controller", text: "Spoof message" }),
			});
			expect(msgRes.status).toBe(401);
		} finally {
			for (const s of sockets) s.destroy();
			const closed = Promise.withResolvers<void>();
			herdr.close(() => closed.resolve());
			await closed.promise;
		}
	});
});
