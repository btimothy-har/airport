import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import type { components } from "../../client/schema.d.ts";
import {
	type MintTokenResponse,
	type ServerEvent,
	type SessionView,
	cleanupEventsTest,
	createTower,
	mkHome,
	openSse,
	putFlight,
	registerSession,
	startServer,
} from "./events-fixture.ts";
import { api, cleanupWiringTests, type EndRes, type Plan, setupFlight } from "./plan-wiring-fixture.ts";

type AgentListResponse = components["schemas"]["AgentListResponse"];
type FlightViewListResponse = components["schemas"]["FlightViewListResponse"];
type FolderClaim = components["schemas"]["FolderClaim"];
type FolderClaimListResponse = components["schemas"]["FolderClaimListResponse"];
type SessionViewListResponse = components["schemas"]["SessionViewListResponse"];

afterEach(async () => {
	await cleanupEventsTest();
	await cleanupWiringTests();
});

async function jsonReq<T>(url: string, headers: Record<string, string>, method: string, body?: unknown) {
	const res = await fetch(url, {
		method,
		headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function mintBearer(url: string, auth: Record<string, string>, body: Record<string, unknown>) {
	const res = await jsonReq<MintTokenResponse>(`${url}/api/v1/tokens`, auth, "POST", body);
	expect(res.status).toBe(201);
	return {
		tokenId: res.body.token_id,
		headers: { authorization: `Bearer ${fs.readFileSync(res.body.token_file, "utf8").trim()}` },
	};
}

describe("single-source facts and presence tie order", () => {
	test("tower_created event carries tower_id and at in its header only, not inside data", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const sse = await openSse(`${srv.url}/api/v1/events?scope=tower_created`, srv.auth);
		let live!: ServerEvent;
		let towerId = "";
		let createdAt = 0;
		try {
			const tower = await createTower(srv.url, srv.auth, "header-once");
			towerId = tower.id;
			createdAt = tower.created_at;
			live = (await sse.nextEvent()).data!;
			expect(live.type).toBe("tower_created");
			expect(live.tower_id).toBe(towerId);
			expect(live.at).toBe(createdAt);
			const data = live.data as Record<string, unknown>;
			expect("id" in data).toBe(false);
			expect("created_at" in data).toBe(false);
			expect(data.place_key).toBe(tower.place_key);
			expect(data.label).toBe(tower.label);
		} finally {
			sse.close();
		}

		srv.proc.kill("SIGKILL");
		await srv.proc.exited;

		const restarted = await startServer(home);
		const replay = await openSse(`${restarted.url}/api/v1/events?scope=tower_created`, {
			...restarted.auth,
			"Last-Event-ID": "0",
		});
		try {
			const replayed = (await replay.nextEvent()).data!;
			expect(replayed).toEqual(live);
			expect(replayed.tower_id).toBe(towerId);
			expect(replayed.at).toBe(createdAt);
			expect("id" in (replayed.data as Record<string, unknown>)).toBe(false);
			expect("created_at" in (replayed.data as Record<string, unknown>)).toBe(false);
		} finally {
			replay.close();
		}
	});

	test("ticket_assigned event stores the callsign once without duplicate assigned_to", async () => {
		const srv = await startServer(mkHome());
		const tower = await createTower(srv.url, srv.auth, "ticket-assign");
		const flight = await putFlight(srv.url, srv.auth, tower.id, "plover-1", "t1");
		const ctrl = await mintBearer(srv.url, srv.auth, { role: "controller", tower_id: tower.id });

		const created = await jsonReq<{ id: number }>(`${srv.url}/api/v1/tickets`, ctrl.headers, "POST", {
			place_key: tower.place_key,
			title: "Single callsign",
			body: "check event",
		});
		expect(created.status).toBe(201);
		expect(
			(await jsonReq(`${srv.url}/api/v1/tickets/${created.body.id}/updates`, ctrl.headers, "POST", { state: "ready", text: "ready" })).status,
		).toBe(201);

		const sse = await openSse(`${srv.url}/api/v1/events?tower_id=${tower.id}&scope=ticket_assigned`, ctrl.headers);
		try {
			expect(
				(await jsonReq(`${srv.url}/api/v1/tickets/${created.body.id}/assignment`, ctrl.headers, "PUT", { flight_id: flight.id })).status,
			).toBe(200);
			const assigned = (await sse.nextEvent()).data!;
			expect(assigned.type).toBe("ticket_assigned");
			expect(assigned.data).toEqual({ ticket_id: created.body.id, flight_id: flight.id, callsign: "plover-1" });
			expect("assigned_to" in (assigned.data as Record<string, unknown>)).toBe(false);

			expect((await jsonReq(`${srv.url}/api/v1/tickets/${created.body.id}/assignment`, ctrl.headers, "DELETE")).status).toBe(200);
			const withdrawn = (await sse.nextEvent()).data!;
			expect(withdrawn.type).toBe("ticket_assigned");
			expect(withdrawn.data).toEqual({ ticket_id: created.body.id, flight_id: null, callsign: null });
			expect("assigned_to" in (withdrawn.data as Record<string, unknown>)).toBe(false);
		} finally {
			sse.close();
		}
	});

	test("flight presence picks by insertion order when two sessions started in the same millisecond", async () => {
		const srv = await startServer(mkHome());
		const tower = await createTower(srv.url, srv.auth, "presence-tie");

		let checked = false;
		for (let attempt = 0; attempt < 25 && !checked; attempt++) {
			const callsign = `tie-${attempt}`;
			const terminal = `tt-${attempt}`;
			const flight = await putFlight(srv.url, srv.auth, tower.id, callsign, terminal);
			const key = `${tower.id}/${callsign}@${terminal}`;

			await Promise.all(
				Array.from({ length: 8 }, (_, idx) =>
					registerSession(srv.url, srv.auth, tower.id, {
						key,
						terminal,
						run_id: `run-${attempt}-${idx}`,
						omp_session_id: `omp-${attempt}-${idx}`,
					}),
				),
			);
			expect((await jsonReq(`${srv.url}/api/v1/towers/${tower.id}/flights/${flight.id}`, srv.auth, "DELETE")).status).toBe(204);

			const sessionsRes = await jsonReq<SessionViewListResponse>(
				`${srv.url}/api/v1/towers/${tower.id}/sessions?agent_id=${encodeURIComponent(flight.pilot_agent_id)}`,
				srv.auth,
				"GET",
			);
			expect(sessionsRes.status).toBe(200);
			const { sessions } = sessionsRes.body;
			const last = sessions[sessions.length - 1] as SessionView;
			if (!sessions.slice(0, -1).some(s => s.started_at === last.started_at && s.id > last.id)) continue;

			const flightsRes = await jsonReq<FlightViewListResponse>(
				`${srv.url}/api/v1/towers/${tower.id}/flights?include_closed=true`,
				srv.auth,
				"GET",
			);
			expect(flightsRes.status).toBe(200);
			const view = flightsRes.body.flights.find(f => f.id === flight.id)!;
			expect(view.presence).toBe("ended");
			expect(view.run_id).toBe(last.run_id);
			checked = true;
		}
		expect(checked).toBe(true);
	});

	test("checker terminal is stored on the checker agent only and not on step check_state", async () => {
		let finishChecker!: () => void;
		const ctx = await setupFlight(({ resultFile, finish }) => {
			finishChecker = () => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			};
		});

		const planId = (
			await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
				flight_id: ctx.flightId,
				base: "main",
				objectives: ["Ship"],
				tickets: [],
				steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
			})
		).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const end = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });
		let ended: { status: number; body: EndRes } | undefined;
		try {
			let plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
			const deadline = Date.now() + 5000;
			while (!plan.steps[0]!.check_state?.result_file && Date.now() < deadline) {
				// Polling the live server subprocess until its checker is recorded.
				await Bun.sleep(15);
				plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
			}
			const step = plan.steps[0]!;
			expect(step.check_state?.result_file).toBeTruthy();
			expect("terminal" in (step.check_state as Record<string, unknown>)).toBe(false);
			expect(step.checker_agent_id).toBeTruthy();

			const agents = await api<AgentListResponse>(
				ctx.srv,
				ctx.ctrl,
				"GET",
				`/api/v1/towers/${ctx.towerId}/agents?kind=checker&flight_id=${ctx.flightId}`,
			);
			expect(agents.status).toBe(200);
			expect(agents.body.agents.find(a => a.id === step.checker_agent_id)?.terminal).toBe(ctx.herdr.runs[0]!.address);
		} finally {
			finishChecker?.();
			ended = await end;
		}
		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("completed");
	});

	test("folder claim reads place_key from its tower and enforces one claim per place_key", async () => {
		const srv = await startServer(mkHome());
		const placeKey = "/work/app";
		const created = await jsonReq<{ id: string }>(`${srv.url}/api/v1/towers`, srv.auth, "POST", {
			place_key: placeKey,
			workspace_id: "ws-1",
		});
		expect(created.status).toBe(201);
		const t1 = created.body;
		const tok1 = await mintBearer(srv.url, srv.auth, { role: "controller", tower_id: t1.id });
		const tok2 = await mintBearer(srv.url, srv.auth, { role: "controller", tower_id: t1.id });

		const claimed1 = await jsonReq<FolderClaim>(`${srv.url}/api/v1/towers/${t1.id}/claim`, tok1.headers, "POST");
		expect(claimed1.status).toBe(200);
		expect(claimed1.body).toMatchObject({ place_key: placeKey, tower_id: t1.id, token_id: tok1.tokenId });

		const byPlace = await jsonReq<FolderClaimListResponse>(
			`${srv.url}/api/v1/folder-claims?place_key=${encodeURIComponent(placeKey)}`,
			srv.auth,
			"GET",
		);
		expect(byPlace.status).toBe(200);
		expect(byPlace.body.claims).toEqual([claimed1.body]);

		const allClaims = await jsonReq<FolderClaimListResponse>(`${srv.url}/api/v1/folder-claims`, srv.auth, "GET");
		expect(allClaims.status).toBe(200);
		expect(allClaims.body.claims).toEqual([claimed1.body]);

		const conflict = await jsonReq(`${srv.url}/api/v1/towers/${t1.id}/claim`, tok2.headers, "POST");
		expect(conflict.status).toBe(409);
		expect(conflict.body).toMatchObject({
			error: "folder_claimed",
			claim: { place_key: placeKey, tower_id: t1.id, workspace_id: "ws-1" },
		});

		expect((await jsonReq(`${srv.url}/api/v1/towers/${t1.id}/claim`, tok1.headers, "DELETE")).status).toBe(204);
		const claimed2 = await jsonReq<FolderClaim>(`${srv.url}/api/v1/towers/${t1.id}/claim`, tok2.headers, "POST");
		expect(claimed2.status).toBe(200);
		expect(claimed2.body).toMatchObject({ place_key: placeKey, tower_id: t1.id, token_id: tok2.tokenId });
	});
});
