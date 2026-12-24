import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { testServerEnv } from "../../testing/server.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (standIns.length) await standIns.pop()!.close();
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
const jsonBearer = (tok: string) => ({ ...bearer(tok), "content-type": "application/json" });

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], { env: testServerEnv(home, extraEnv), stdout: "pipe", stderr: "pipe" });
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, humanToken };
					}
				} catch {
					// Server not accepting yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Real subprocess startup poll until /health responds.
	}
	throw new Error("server failed to start");
}

async function waitForEndedControllerSession(url: string, tok: string, towerId: string) {
	const key = `controller:${towerId}`;
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(key)}`, {
			headers: bearer(tok),
		});
		expect(res.status).toBe(200);
		const data = (await res.json()) as { sessions: Array<{ key: string; presence: string }> };
		const latest = data.sessions.filter(s => s.key === key).at(-1);
		if (latest?.presence === "ended") return;
		await Bun.sleep(25); // Real server subprocess poll until Herdr finish event reconciles.
	}
	throw new Error(`controller session ${key} did not end within timeout`);
}

describe("ended controller session presence", () => {
	test("ended controller session reads as ended on tower view and status and leaves controller since unchanged on tower end", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-ctrl-ended-"));
		temps.push(home);
		const standIn = await startHerdrStandIn(home, [{ address: "ctrl-1", state: "live" }]);
		standIns.push(standIn);
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();

		const createRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: jsonBearer(humanToken),
			body: JSON.stringify({
				place_key: "/work/ctrl-ended",
				controller: { terminal: "ctrl-1", tab: "tab-1", since: 1000, launched: 1000 },
			}),
		});
		expect(createRes.status).toBe(201);
		const { id: towerId } = (await createRes.json()) as { id: string };

		const mintRes = await fetch(`${url}/api/v1/tokens`, {
			method: "POST",
			headers: jsonBearer(humanToken),
			body: JSON.stringify({ role: "controller", tower_id: towerId, flight_id: null }),
		});
		expect(mintRes.status).toBe(201);
		const mintData = (await mintRes.json()) as { token_file: string };
		const ctrlToken = fs.readFileSync(mintData.token_file, "utf8").trim();

		const regRes = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: jsonBearer(ctrlToken),
			body: JSON.stringify({ terminal: "ctrl-1", run_id: "run-ctrl-1" }),
		});
		expect(regRes.status).toBe(201);

		standIn.sendFinished("ctrl-1");
		await waitForEndedControllerSession(url, humanToken, towerId);

		const towerViewRes = await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(humanToken) });
		expect(towerViewRes.status).toBe(200);
		const towerView = (await towerViewRes.json()) as { controller_presence?: string };
		expect(towerView.controller_presence).toBe("ended");

		const statusRes = await fetch(`${url}/api/v1/towers/${towerId}/status`, { headers: bearer(humanToken) });
		expect(statusRes.status).toBe(200);
		const status = (await statusRes.json()) as { controller_presence?: string };
		expect(status.controller_presence).toBe("ended");

		const endRes = await fetch(`${url}/api/v1/towers/${towerId}/end`, {
			method: "POST",
			headers: bearer(humanToken),
		});
		expect(endRes.status).toBe(200);
		const agentsRes = await fetch(`${url}/api/v1/towers/${towerId}/agents`, { headers: bearer(humanToken) });
		expect(agentsRes.status).toBe(200);
		const agents = (await agentsRes.json()) as {
			agents: Array<{ kind: string; present: boolean; current_session_id: string | null; since: number }>;
		};
		const ctrlAgent = agents.agents.find(a => a.kind === "controller")!;
		expect(ctrlAgent.present).toBe(false);
		expect(ctrlAgent.current_session_id).toBeNull();
		expect(ctrlAgent.since).toBe(1000);
	});
});
