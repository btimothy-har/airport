import { afterEach, describe, expect, test } from "bun:test";
import {
	attachHerdr,
	bearer,
	cleanupPresence,
	jsonBearer,
	mint,
	mkHome,
	registerSession,
	startServer,
} from "./presence-fixture.ts";

afterEach(cleanupPresence);

async function waitForTowerControllerEnded(url: string, tok: string, towerId: string) {
	const deadline = Date.now() + 4000;
	let last: string | undefined;
	while (Date.now() < deadline) {
		const res = await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(tok) });
		expect(res.status).toBe(200);
		const towerView = (await res.json()) as { controller_presence?: string };
		last = towerView.controller_presence;
		if (last === "ended") return;
		await Bun.sleep(20); // Poll subprocess HTTP state until async Herdr terminal finish reconciles.
	}
	throw new Error(`timed out waiting for controller_presence=ended on ${towerId}; last=${JSON.stringify(last)}`);
}

describe("ended controller session presence", () => {
	test("ended controller session reads as ended on tower view and status and leaves controller since unchanged on tower end", async () => {
		const home = mkHome("airport-ctrl-ended-");
		const standIn = await attachHerdr(home, "ctrl-1");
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

		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: towerId,
			flight_id: null,
		});
		const regRes = await registerSession(url, ctrl.raw, towerId, {
			terminal: "ctrl-1",
			run_id: "run-ctrl-1",
		});
		expect(regRes.status).toBe(201);

		standIn.sendFinished("ctrl-1");
		await waitForTowerControllerEnded(url, humanToken, towerId);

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
