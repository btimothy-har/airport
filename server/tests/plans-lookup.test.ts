import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type Plan = components["schemas"]["Plan"];
type ErrorResponse = components["schemas"]["ErrorResponse"];

afterEach(cleanupTestServers);

function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` };
}

async function createTowerAndFlight(
	srv: RunningServer,
	place: string,
	callsign: string,
	terminal: string,
): Promise<{ towerId: string; flightId: string; ctrl: string; pilot: string }> {
	const tRes = await fetch(`${srv.url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
		body: JSON.stringify({ place_key: place, folder: place, label: place }),
	});
	expect(tRes.status).toBe(201);
	const towerId = ((await tRes.json()) as { id: string }).id;
	const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: towerId })).token;
	const fRes = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Work ${callsign}`,
			charter: "c",
			repo: { key: place, label: place, main: place },
			terminal,
			launched: 1_000,
			copy: { kind: "full", path: `/work/wt-${callsign}-${terminal}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(fRes.status).toBe(200);
	const flightId = ((await fRes.json()) as { id: string }).id;
	const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId })).token;
	return { towerId, flightId, ctrl, pilot };
}
describe("plan lookup by flight id and callsign", () => {
	test("callsign lookup without tower_id returns 400; with tower_id resolves open flight else newest closed; Plan carries opaque flight_id and callsign", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		const t1 = await createTowerAndFlight(srv, "/work/repo-a", "owl-1", "t1");
		const t2 = await createTowerAndFlight(srv, "/work/repo-b", "owl-1", "t2");

		const filePlan = async (pilot: string, flightId: string, objective: string): Promise<Plan> => {
			const res = await fetch(`${srv.url}/api/v1/plans/flight`, {
				method: "POST",
				headers: { ...bearer(pilot), "content-type": "application/json" },
				body: JSON.stringify({
					flight_id: flightId,
					objectives: [objective],
					steps: [{ id: "research", kind: "research", goal: "g", criteria: ["c"] }],
					base: "origin/main",
				}),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as Plan;
		};

		const p1 = await filePlan(t1.pilot, t1.flightId, "tower one plan");
		const p2 = await filePlan(t2.pilot, t2.flightId, "tower two plan");

		// Plan carries opaque flight_id (`fl_...`) and separate callsign.
		expect(p1.flight_id).toBe(t1.flightId);
		expect(p1.flight_id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(p1.callsign).toBe("owl-1");

		// Human lookup by callsign without tower_id is refused with 400.
		const noTower = await fetch(`${srv.url}/api/v1/plans/by-flight/owl-1`, { headers: bearer(srv.humanToken) });
		expect(noTower.status).toBe(400);
		expect(((await noTower.json()) as ErrorResponse).error).toBe("bad_request");

		// Human lookup by opaque flight_id works without tower_id.
		const byId = await fetch(`${srv.url}/api/v1/plans/by-flight/${t2.flightId}`, { headers: bearer(srv.humanToken) });
		expect(byId.status).toBe(200);
		const byIdBody = (await byId.json()) as Plan;
		expect(byIdBody.id).toBe(p2.id);
		expect(byIdBody.flight_id).toBe(t2.flightId);
		expect(byIdBody.callsign).toBe("owl-1");

		// Human lookup by callsign with tower_id resolves that tower's open flight.
		const byCallsignT1 = await fetch(`${srv.url}/api/v1/plans/by-flight/owl-1?tower_id=${t1.towerId}`, { headers: bearer(srv.humanToken) });
		expect(byCallsignT1.status).toBe(200);
		expect(((await byCallsignT1.json()) as Plan).id).toBe(p1.id);

		// Close t1's flight: callsign lookup with tower_id still resolves the newest closed flight's plan.
		const delRes = await fetch(`${srv.url}/api/v1/towers/${t1.towerId}/flights/owl-1`, {
			method: "DELETE",
			headers: bearer(srv.humanToken),
		});
		expect(delRes.status).toBe(204);
		const afterClose = await fetch(`${srv.url}/api/v1/plans/by-flight/owl-1?tower_id=${t1.towerId}`, { headers: bearer(srv.humanToken) });
		expect(afterClose.status).toBe(200);
		const afterCloseBody = (await afterClose.json()) as Plan;
		expect(afterCloseBody.id).toBe(p1.id);
		expect(afterCloseBody.flight_id).toBe(t1.flightId);
		expect(afterCloseBody.callsign).toBe("owl-1");
	});
});
