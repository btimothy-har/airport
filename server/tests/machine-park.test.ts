import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type ParkFlightResponse = components["schemas"]["ParkFlightResponse"];
type StandInTerm = { address: string; state: "live" | "finished"; labels?: Record<string, string> };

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
	const wire = initialTerms.map(t => ({ labels: {}, argv: [], cwd: "/w", ...t }));
	let active: net.Socket | null = null;
	let seq = 1;
	const standIn = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string };
				if (req.method === "hello") {
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } })}\n`);
				} else if (req.method === "events.subscribe") {
					active = socket;
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq, terminals: wire } })}\n`);
					connected.resolve();
				}
			}
		});
	});
	servers.push(standIn);
	const listening = Promise.withResolvers<void>();
	standIn.once("error", listening.reject);
	standIn.listen(sockPath, listening.resolve);
	await listening.promise;
	return {
		sockPath,
		waitConnected: () => connected.promise,
		sendLabels: (terminal: string, labels: Record<string, string>) => {
			active?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "labels", data: { labels } } })}\n`);
		},
	};
}

function writeShim(home: string, body: string) {
	const binDir = path.join(home, "bin");
	const logPath = path.join(home, "herdr-app.log");
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(binDir, "herdr-app"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return {
		binDir,
		readLog: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : []),
	};
}

const post = (url: string, tok: string, body: unknown = {}) =>
	fetch(url, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) });
async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

async function setupTower(srv: RunningServer, flights: Array<[string, string]>): Promise<{ tw1: string; flightIds: Record<string, string> }> {
	const place = fs.mkdtempSync(path.join(srv.home, "repo-"));
	const towerRes = await post(`${srv.url}/api/v1/towers`, srv.humanToken, { place_key: place, folder: place });
	expect(towerRes.status).toBe(201);
	const tw1 = (await readJson<{ id: string }>(towerRes)).id;
	const flightIds: Record<string, string> = {};
	for (const [id, terminal] of flights) {
		const res = await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: id,
				title: id,
				charter: "work",
				repo: { key: place, label: "repo", main: place, folder: null },
				effort: "med",
				terminal,
				launched: Date.now(),
				copy: { kind: "full", path: path.join(place, `wt-${id}`), branch: `wt/${id}`, base: "origin/main" },
			}),
		});
		expect(res.status).toBe(201);
		flightIds[id] = (await readJson<{ id: string }>(res)).id;
	}
	return { tw1, flightIds };
}

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/park", () => {
	test("enforces auth, preconditions, and 503 when Herdr is disconnected", async () => {
		const home = mkHome();
		const shim = writeShim(home, `printf '%s\\n' "$*" >> "${home}/herdr-app.log"\nprintf '{}'\n`);
		const srv = await startServer(home, { PATH: `${shim.binDir}:${process.env.PATH ?? ""}` });
		const human = srv.humanToken;
		const { tw1, flightIds } = await setupTower(srv, [["hawk-1", "t1"], ["owl-2", "t2"]]);
		const ctrlTok = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;
		const otherTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: flightIds["owl-2"]! })).token;
		const hawkId = flightIds["hawk-1"]!;
		const url = `${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/park`;
		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		expect((await post(url, ctrlTok)).status).toBe(403);
		expect((await post(url, otherTok)).status).toBe(403);
		const disc = await post(url, human);
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/hawk-1/park`, human)).status).toBe(400);
		expect((await post(`${srv.url}/api/v1/machine/towers/missing/flights/${hawkId}/park`, human)).status).toBe(404);
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/fl_0000000000000000/park`, human)).status).toBe(404);
		expect(shim.readLog()).toEqual([]);
	});

	test("rejects ended terminal, missing herdr.tab, and ended tower without invoking herdr-app", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "t1", state: "live", labels: {} },
			{ address: "t2", state: "finished", labels: { "herdr.tab": "tab-2" } },
			{ address: "t3", state: "live", labels: { "herdr.tab": "" } },
		]);
		const shim = writeShim(home, `printf '%s\\n' "$*" >> "${home}/herdr-app.log"\nprintf '{}'\n`);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath, PATH: `${shim.binDir}:${process.env.PATH ?? ""}` });
		await standIn.waitConnected();
		const human = srv.humanToken;
		const { tw1, flightIds } = await setupTower(srv, [["hawk-1", "t1"], ["owl-2", "t2"], ["jay-3", "t3"], ["wren-4", "t9"]]);
		standIn.sendLabels("t1", { "airport.tower": tw1, "airport.flight": "hawk-1" });
		standIn.sendLabels("t2", { "herdr.tab": "tab-2", "airport.tower": tw1, "airport.flight": "owl-2" });
		standIn.sendLabels("t3", { "herdr.tab": "", "airport.tower": tw1, "airport.flight": "jay-3" });

		const noTab = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${flightIds["hawk-1"]!}/park`, human);
		expect(noTab.status).toBe(409);
		expect((await readJson<{ message: string }>(noTab)).message).toBe("t1 is in no tab: nothing to park");
		const emptyTab = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${flightIds["jay-3"]!}/park`, human);
		expect(emptyTab.status).toBe(409);
		expect((await readJson<{ message: string }>(emptyTab)).message).toBe("t3 is in no tab: nothing to park");
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${flightIds["owl-2"]!}/park`, human)).status).toBe(409);
		expect((await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${flightIds["wren-4"]!}/park`, human)).status).toBe(409);
		const emptyPlace = fs.mkdtempSync(path.join(srv.home, "ended-"));
		const tw2Res = await post(`${srv.url}/api/v1/towers`, human, { place_key: emptyPlace, folder: emptyPlace });
		expect(tw2Res.status).toBe(201);
		const tw2 = (await readJson<{ id: string }>(tw2Res)).id;
		expect((await post(`${srv.url}/api/v1/towers/${tw2}/end`, human, {})).status).toBe(200);
		const endedTower = await post(`${srv.url}/api/v1/machine/towers/${tw2}/flights/${flightIds["hawk-1"]!}/park`, human);
		expect(endedTower.status).toBe(409);
		expect((await readJson<{ message: string }>(endedTower)).message).toBe(`tower '${tw2}' has ended`);
		expect(shim.readLog()).toEqual([]);
	});

	test("parks a tabbed live flight for Human and own Pilot, serializes per tower, and maps herdr-app errors", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [{ address: "t1", state: "live", labels: { "herdr.tab": "tab-1" } }]);
		const failFlag = path.join(home, "fail");
		const shim = writeShim(
			home,
			[
				`printf 'start %s %s\\n' "$*" "$HERDR_APP_HOME" >> "${home}/herdr-app.log"`,
				`sleep 0.15`,
				`printf 'end %s\\n' "$*" >> "${home}/herdr-app.log"`,
				`if [ -f "${failFlag}" ]; then printf '{"error":"no such tab"}'; exit 1; fi`,
				`printf '{}'`,
			].join("\n"),
		);
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			HERDR_APP_HOME: "/tmp/test-herdr-home",
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const human = srv.humanToken;
		const { tw1, flightIds } = await setupTower(srv, [["hawk-1", "t1"]]);
		standIn.sendLabels("t1", { "herdr.tab": "tab-1", "airport.tower": tw1, "airport.flight": "hawk-1" });
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: flightIds["hawk-1"]! })).token;

		const url = `${srv.url}/api/v1/machine/towers/${tw1}/flights/${flightIds["hawk-1"]!}/park`;
		const [r1, r2] = await Promise.all([post(url, human), post(url, pilotTok)]);
		expect(r1.status).toBe(200);
		expect(r2.status).toBe(200);
		expect(await readJson<ParkFlightResponse>(r1)).toEqual({
			terminal: "t1",
			text: "parked t1: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again",
		});
		expect(shim.readLog()).toEqual([
			'start do terminal.park {"terminal":"t1"} /tmp/test-herdr-home',
			'end do terminal.park {"terminal":"t1"}',
			'start do terminal.park {"terminal":"t1"} /tmp/test-herdr-home',
			'end do terminal.park {"terminal":"t1"}',
		]);

		fs.writeFileSync(failFlag, "1");
		const failed = await post(url, human);
		expect(failed.status).toBe(502);
		const errBody = await readJson<{ error: string; message: string }>(failed);
		expect(errBody.error).toBe("herdr_app_error");
		expect(errBody.message).toContain("no such tab");
	});
});
