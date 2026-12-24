import * as fs from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type TicketView = components["schemas"]["TicketView"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
type ControllerState = components["schemas"]["ControllerState"];

afterEach(cleanupTestServers);

function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` };
}
describe("identity fields on the wire", () => {
	test("checkpoints carry opaque flight_id and callsign; ticket assign requires flight_id and exposes callsign + flight ids; inbox acks match by flight_id", async () => {
		const home = mkHome();
		const srv = await startServer(home, { AIRPORT_UNREGISTERED_MS: "10" });
		const url = srv.url;
		const human = srv.humanToken;

		const tRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo", label: "repo" }),
		});
		expect(tRes.status).toBe(201);
		const towerId = ((await tRes.json()) as { id: string }).id;
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: towerId })).token;

		const fRes = await fetch(`${url}/api/v1/towers/${towerId}/flights/hawk-3`, {
			method: "PUT",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "hawk-3",
				title: "Identity wire",
				charter: "c",
				repo: { key: "/work/repo", label: "repo", main: "/work/repo" },
				terminal: "t-old",
				launched: 1_000,
				copy: { kind: "full", path: "/work/wt-hawk", branch: "wt/hawk-3", base: "main" },
			}),
		});
		expect(fRes.status).toBe(200);
		const flightId = ((await fRes.json()) as { id: string }).id;
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId })).token;

		// Inbox condition carries flight_id.
		const inboxBefore = await fetch(`${url}/api/v1/towers/${towerId}/inbox`, { headers: bearer(ctrl) });
		expect(inboxBefore.status).toBe(200);
		const beforeBody = (await inboxBefore.json()) as ControllerInboxResponse;
		const unreg = beforeBody.conditions.find(c => c.condition === "unregistered");
		expect(unreg).toBeDefined();
		expect(unreg!.flight_id).toBe(flightId);
		// Invalid flight_id shape on inbox condition ack returns 400; right-shape missing flight returns 404.
		const badCond = await fetch(`${url}/api/v1/towers/${towerId}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ conditions: [{ flight_id: "hawk-3", flight_terminal: "hawk-3@t-old", condition: "unregistered" }] }),
		});
		expect(badCond.status).toBe(400);
		const missingCond = await fetch(`${url}/api/v1/towers/${towerId}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ conditions: [{ flight_id: "fl_0000000000000000", flight_terminal: "hawk-3@t-old", condition: "unregistered" }] }),
		});
		expect(missingCond.status).toBe(404);
		// Acking by flight_id matches even when flight_terminal display text does not match.
		const markRes = await fetch(`${url}/api/v1/towers/${towerId}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ conditions: [{ flight_id: flightId, flight_terminal: "stale@wrong", condition: "unregistered" }] }),
		});
		expect(markRes.status).toBe(200);

		const inboxAfterAck = await fetch(`${url}/api/v1/towers/${towerId}/inbox`, { headers: bearer(ctrl) });
		expect(inboxAfterAck.status).toBe(200);
		expect(((await inboxAfterAck.json()) as ControllerInboxResponse).conditions).toEqual([]);

		const ctrlState = (await (await fetch(`${url}/api/v1/towers/${towerId}/controller`, { headers: bearer(ctrl) })).json()) as ControllerState;
		expect(ctrlState.conditions).toEqual([{ flight_id: flightId, flight_terminal: "hawk-3@t-old", condition: "unregistered" }]);

		// Register pilot session and create a compaction checkpoint; flight_id is fl_... and callsign is hawk-3.
		const regRes = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: { ...bearer(pilot), "content-type": "application/json" },
			body: JSON.stringify({
				key: `${towerId}/hawk-3@t-old`,
				terminal: "t-old",
				worktree: "/work/wt-hawk",
				omp_session_id: "omp-hawk",
				run_id: "run_0000000000000001",
			}),
		});
		expect(regRes.status).toBe(201);

		const cpRes = await fetch(`${url}/api/v1/towers/${towerId}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilot), "content-type": "application/json" },
			body: JSON.stringify({
				session_key: `${towerId}/hawk-3@t-old`,
				omp_session_id: "omp-hawk",
				compaction_entry_id: "entry-1",
				first_kept_entry_id: "entry-2",
				reason: "threshold",
				tokens_before: 1000,
				tokens_after: 400,
				short_summary: "short",
				summary: "full summary",
				summary_truncated: false,
			}),
		});
		expect(cpRes.status).toBe(201);
		const cp = (await cpRes.json()) as CompactionCheckpoint;
		expect(cp.flight_id).toBe(flightId);
		expect(cp.callsign).toBe("hawk-3");

		const cpListRes = await fetch(`${url}/api/v1/towers/${towerId}/checkpoints?flight_id=${flightId}`, { headers: bearer(ctrl) });
		expect(cpListRes.status).toBe(200);
		const cpList = (await cpListRes.json()) as CompactionCheckpointListResponse;
		expect(cpList.checkpoints).toHaveLength(1);
		expect(cpList.checkpoints[0]!.flight_id).toBe(flightId);
		expect(cpList.checkpoints[0]!.callsign).toBe("hawk-3");

		// Ticket creation rejects removed place_label with 400; ticket read derives place_label from place_key.
		const badTk = await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo", place_label: "repo", title: "Bad", body: "b" }),
		});
		expect(badTk.status).toBe(400);
		const tkRes = await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/repo", title: "Wire check", body: "b" }),
		});
		expect(tkRes.status).toBe(201);
		const tkBody = (await tkRes.json()) as { id: number; place_label: string };
		expect(tkBody.place_label).toBe("repo");
		const tkId = tkBody.id;
		expect((await fetch(`${url}/api/v1/tickets/${tkId}/updates`, {
			method: "POST",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ state: "ready", text: "go" }),
		})).status).toBe(201);

		const badAssign = await fetch(`${url}/api/v1/tickets/${tkId}/assignment`, {
			method: "PUT",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ terminal_key: "t-new" }),
		});
		expect(badAssign.status).toBe(400);

		const okAssign = await fetch(`${url}/api/v1/tickets/${tkId}/assignment`, {
			method: "PUT",
			headers: { ...bearer(ctrl), "content-type": "application/json" },
			body: JSON.stringify({ flight_id: flightId }),
		});
		expect(okAssign.status).toBe(200);
		const assigned = (await okAssign.json()) as AssignTicketResponse;
		expect(assigned.ticket.assigned_to).toBe("hawk-3");
		expect(assigned.ticket.assigned_flight_id).toBe(flightId);
		expect(assigned.ticket.holding_flight_id ?? null).toBeNull();

		const claimRes = await fetch(`${url}/api/v1/tickets/${tkId}/updates`, {
			method: "POST",
			headers: { ...bearer(pilot), "content-type": "application/json" },
			body: JSON.stringify({ state: "claimed", text: "starting" }),
		});
		expect(claimRes.status).toBe(201);
		const view = (await (await fetch(`${url}/api/v1/tickets/${tkId}`, { headers: bearer(ctrl) })).json()) as TicketView;
		expect(view.ticket.holding_flight_id).toBe(flightId);

		// Tower creation rejects removed folder field with 400, and Tower JSON omits folder.
		const badTower = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/dup", folder: "/work/dup" }),
		});
		expect(badTower.status).toBe(400);
		const gotTower = (await (await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(human) })).json()) as Record<string, unknown>;
		expect(gotTower.place_key).toBe("/work/repo");
		expect("folder" in gotTower).toBe(false);
	});

	test("ticket place_label derives from newest tower label (active or ended), ~ for user home, else last path segment", async () => {
		const home = mkHome();
		const userHome = fs.realpathSync(home);
		const srv = await startServer(home, { HOME: userHome });
		const { url, humanToken: human } = srv;

		const customTower = (await (await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/custom-dir", label: "Custom Label" }),
		})).json()) as { id: string };
		const customTk = (await (await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/custom-dir", title: "Custom", body: "b" }),
		})).json()) as { id: number; place_label: string };
		expect(customTk.place_label).toBe("Custom Label");
		expect((await fetch(`${url}/api/v1/towers/${customTower.id}/end`, { method: "POST", headers: bearer(human) })).status).toBe(200);
		const afterEnd = (await (await fetch(`${url}/api/v1/tickets/${customTk.id}`, { headers: bearer(human) })).json()) as TicketView;
		expect(afterEnd.ticket.place_label).toBe("Custom Label");

		await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/mono/packages/app", label: "mono" }),
		});
		const subTk = (await (await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/work/mono/packages/app", title: "Sub", body: "b" }),
		})).json()) as { place_label: string };
		expect(subTk.place_label).toBe("mono");

		const homeTk = (await (await fetch(`${url}/api/v1/tickets`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: userHome, title: "Home", body: "b" }),
		})).json()) as { place_label: string };
		expect(homeTk.place_label).toBe("~");

		const places = (await (await fetch(`${url}/api/v1/tickets/places`, { headers: bearer(human) })).json()) as {
			places: Array<{ key: string; label: string }>;
		};
		expect(places.places).toContainEqual({ key: "/work/custom-dir", label: "Custom Label" });
		expect(places.places).toContainEqual({ key: "/work/mono/packages/app", label: "mono" });
		expect(places.places).toContainEqual({ key: userHome, label: "~" });
	});
});
