import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type Plan = components["schemas"]["Plan"];
type ErrorResponse = components["schemas"]["ErrorResponse"];

afterEach(cleanupTestServers);

function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` };
}

async function openSse(url: string, headers: Record<string, string>) {
	const ctrl = new AbortController();
	const res = await fetch(url, { headers, signal: ctrl.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	const nextEvent = async (timeoutMs = 2000): Promise<{ event: string; data: Record<string, unknown> } | null> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const idx = buf.indexOf("\n\n");
			if (idx !== -1) {
				const frame = buf.slice(0, idx);
				buf = buf.slice(idx + 2);
				let ev = "message";
				let raw = "";
				for (const line of frame.split("\n")) {
					if (line.startsWith("event:")) ev = line.slice(6).trim();
					else if (line.startsWith("data:")) raw += line.slice(5).trim();
				}
				if (raw) return { event: ev, data: JSON.parse(raw) as Record<string, unknown> };
				continue;
			}
			const rem = Math.max(10, deadline - Date.now());
			const chunk = await Promise.race([
				reader.read(),
				new Promise<null>(r => setTimeout(() => r(null), rem)),
			]);
			if (!chunk || chunk.done) return null;
			buf += dec.decode(chunk.value, { stream: true });
		}
		return null;
	};
	return {
		nextEvent,
		close: () => {
			ctrl.abort();
			reader.cancel().catch(() => {});
		},
	};
}

async function setupWorld() {
	const home = mkHome();
	const srv = await startServer(home);
	const url = srv.url;
	const human = srv.humanToken;

	const mkTower = async (place: string) => {
		const res = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: place, folder: place }),
		});
		expect(res.status).toBe(201);
		return ((await res.json()) as { id: string }).id;
	};
	const t1 = await mkTower("/repo/one");
	const t2 = await mkTower("/repo/two");

	const mint = (opts: { role: "controller" | "pilot"; tower_id: string; flight_id?: string | null; terminal_key?: string }) =>
		mintTokenFile(srv, { role: opts.role, tower_id: opts.tower_id, flight_id: opts.flight_id ?? null }).then(r => r.token);

	const ctrl1 = await mint({ role: "controller", tower_id: t1 });
	const ctrl2 = await mint({ role: "controller", tower_id: t2 });

	const putFlight = async (tower: string, tok: string, id: string, terminal: string, wt: string, flightId?: string) => {
		const res = await fetch(
			flightId ? `${url}/api/v1/towers/${tower}/flights/${flightId}` : `${url}/api/v1/towers/${tower}/flights`,
			{
				method: flightId ? "PUT" : "POST",
				headers: { ...bearer(tok), "content-type": "application/json" },
				body: JSON.stringify({
					callsign: id, title: id, charter: "work",
					repo: { key: "/repo/one", label: "repo", main: "/repo/one", folder: null },
					effort: "med", terminal, launched: 1000,
					copy: { kind: "full", path: wt, branch: `wt/${id}`, base: "main" },
				}),
			},
		);
		expect(res.status).toBe(flightId ? 200 : 201);
		const body = (await res.json()) as { id: string };
		return body.id;
	};
	const f1Id = await putFlight(t1, ctrl1, "f1", "term-f1", "/wt/f1");
	const f2Id = await putFlight(t1, ctrl1, "f2", "term-f2", "/wt/f2");
	const otherF1Id = await putFlight(t2, ctrl2, "f1", "term-t2-f1", "/wt/t2-f1");
	const pilot1 = await mint({ role: "pilot", tower_id: t1, flight_id: f1Id });
	const pilot2 = await mint({ role: "pilot", tower_id: t1, flight_id: f2Id });
	const pilotOtherTower = await mint({ role: "pilot", tower_id: t2, flight_id: otherF1Id });
	const regSess = async (tok: string, tower: string, key: string, terminal: string, omp_session_id: string, worktree: string) => {
		const res = await fetch(`${url}/api/v1/towers/${tower}/sessions`, {
			method: "POST",
			headers: { ...bearer(tok), "content-type": "application/json" },
			body: JSON.stringify({ key, terminal, omp_session_id, worktree }),
		});
		expect(res.status).toBe(201);
	};
	await regSess(pilot1, t1, `${t1}/f1@term-f1`, "term-f1", "sess-f1", "/wt/f1");
	await regSess(pilot2, t1, `${t1}/f2@term-f2`, "term-f2", "sess-f2", "/wt/f2");
	await regSess(pilotOtherTower, t2, `${t2}/f1@term-t2-f1`, "term-t2-f1", "sess-t2-f1", "/wt/t2-f1");

	return { srv, url, human, t1, t2, f1Id, ctrl1, ctrl2, pilot1, pilot2, pilotOtherTower, mint, putFlight, regSess };
}

describe("plan access, session ownership, and SSE isolation", () => {
	test("a pilot cannot PATCH its own session to another flight's or tower's omp_session_id, and re-registering keeps the claim", async () => {
		const { url, human, t1, t2, f1Id, ctrl1, pilot1, pilot2, pilotOtherTower, mint, putFlight } = await setupWorld();
		for (const [label, tok, tower, key, terminal] of [
			["same-tower other flight", pilot2, t1, `${t1}/f2@term-f2`, "term-f2"],
			["other-tower pilot", pilotOtherTower, t2, `${t2}/f1@term-t2-f1`, "term-t2-f1"],
		] as const) {
			const patch = await fetch(`${url}/api/v1/towers/${tower}/sessions/${encodeURIComponent(key)}`, {
				method: "PATCH",
				headers: { ...bearer(tok), "content-type": "application/json" },
				body: JSON.stringify({ terminal, omp_session_id: "sess-f1" }),
			});
			expect(patch.status, `PATCH: ${label}`).toBe(409);
			const patchBody = (await patch.json()) as ErrorResponse;
			expect(patchBody.message).toBe("omp_session_id is already registered to flight f1");
		}

		const rereg = await fetch(`${url}/api/v1/towers/${t1}/sessions`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({ key: `${t1}/f1@term-f1`, terminal: "term-f1" }),
		});
		expect(rereg.status).toBe(201);
		expect(await rereg.json()).toMatchObject({
			key: `${t1}/f1@term-f1`, terminal: "term-f1", worktree: "/wt/f1", omp_session_id: "sess-f1",
		});

		const pilot1Restarted = await mint({ role: "pilot", tower_id: t1, flight_id: f1Id, terminal_key: "term-f1b" });
		await putFlight(t1, ctrl1, "f1", "term-f1b", "/wt/f1", f1Id);
		const restarted = await fetch(`${url}/api/v1/towers/${t1}/sessions`, {
			method: "POST",
			headers: { ...bearer(pilot1Restarted), "content-type": "application/json" },
			body: JSON.stringify({ key: `${t1}/f1@term-f1b`, terminal: "term-f1b", run_id: "r-restarted", omp_session_id: "sess-f1", worktree: "/wt/f1" }),
		});
		expect(restarted.status).toBe(201);
		const listed = (await (await fetch(`${url}/api/v1/towers/${t1}/sessions?prefix=${encodeURIComponent(`${t1}/f1@`)}`, { headers: bearer(human) })).json()) as {
			sessions: { key: string; presence: string; ended_reason: string | null; omp_session_id: string | null }[];
		};
		expect(listed.sessions.find(s => s.key === `${t1}/f1@term-f1`)).toMatchObject({ presence: "ended", ended_reason: "replaced" });
		expect(listed.sessions.find(s => s.key === `${t1}/f1@term-f1b`)).toMatchObject({ presence: "live", omp_session_id: "sess-f1" });
	});

	test("plan_updated SSE events reach human and same-tower controller, never another tower", async () => {
		const { url, human, t1, f1Id, pilot1, ctrl1, ctrl2 } = await setupWorld();
		const sseHuman = await openSse(`${url}/api/v1/events`, bearer(human));
		const sseCtrl1 = await openSse(`${url}/api/v1/events`, bearer(ctrl1));
		const sseCtrl2 = await openSse(`${url}/api/v1/events`, bearer(ctrl2));
		try {
			const res = await fetch(`${url}/api/v1/plans/flight`, {
				method: "POST",
				headers: { ...bearer(pilot1), "content-type": "application/json" },
				body: JSON.stringify({
					flight_id: f1Id, base: "main", objectives: ["Ship"], tickets: [],
					steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
				}),
			});
			expect(res.status).toBe(201);
			const plan = (await res.json()) as Plan;
			const update = { plan_id: plan.id, flight_id: f1Id, callsign: "f1", state: "active", holds: 0 };
			const hEv = await sseHuman.nextEvent();
			const c1Ev = await sseCtrl1.nextEvent();
			const c2Ev = await sseCtrl2.nextEvent(250);

			expect(hEv?.event).toBe("plan_updated");
			expect(hEv?.data?.tower_id).toBe(t1);
			expect(hEv?.data?.data).toEqual(update);
			expect(c1Ev?.event).toBe("plan_updated");
			expect(c1Ev?.data?.tower_id).toBe(t1);
			expect(c1Ev?.data?.data).toEqual(update);
			expect(c2Ev).toBeNull();
		} finally {
			sseHuman.close();
			sseCtrl1.close();
			sseCtrl2.close();
		}
	});
});
