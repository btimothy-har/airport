import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type Err = components["schemas"]["ErrorResponse"];
type AnswerRes = components["schemas"]["AnswerPlanResponse"];
type Plan = components["schemas"]["Plan"];
type Deliveries = components["schemas"]["DeliveryListResponse"];

afterEach(cleanupTestServers);

async function api<T>(srv: RunningServer, token: string | null, method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
	const res = await fetch(`${srv.url}${p}`, {
		method,
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, body: (await res.json()) as T };
}

async function ackNext(
	srv: RunningServer,
	token: string,
	term: string,
	mode: "idle_started" | "failed",
): Promise<{ id: number; sender: string; payload: unknown }> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?terminal_key=${term}&state=pending`)).body.deliveries ?? [];
		if (rows.length > 0) {
			const row = rows[0]!;
			await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/claim`);
			await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/ack`, { mode });
			return { id: row.id, sender: row.sender, payload: row.payload };
		}
		await Bun.sleep(20); // polling real server binary delivery queue
	}
	throw new Error("no pending delivery appeared");
}

async function setupWithHeldPlan(holdKind: "request" | "failed") {
	const home = mkHome();
	const srv = await startServer(home); // Herdr intentionally disconnected
	const place = fs.mkdtempSync(path.join(home, "repo-"));
	const towerRes = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", { place_key: place, folder: place });
	expect(towerRes.status).toBe(201);
	const towerId = towerRes.body.id;
	const mint = (role: "controller" | "pilot", tower_id: string, flight_id: string | null, terminal_key: string) =>
		mintTokenFile(srv, { role, tower_id, flight_id, terminal_key }).then(r => r.token);
	const [ctrl, pilot] = await Promise.all([
		mint("controller", towerId, null, `controller:${towerId}`),
		mint("pilot", towerId, "owl-1", "t1"),
	]);
	const wt = path.join(place, "wt-owl-1");
	fs.mkdirSync(wt, { recursive: true });
	expect((await api(srv, ctrl, "PUT", `/api/v1/towers/${towerId}/flights/owl-1`, {
		id: "owl-1", callsign: "owl-1", title: "owl-1", charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
		effort: "med", terminal: "t1", launched: Date.now(),
		copy: { kind: "full", path: wt, branch: "wt/owl-1", base: "origin/main" },
	})).status).toBe(200);
	expect((await api(srv, pilot, "POST", `/api/v1/towers/${towerId}/sessions`, {
		key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: wt, omp_session_id: "omp-owl-1",
	})).status).toBe(201);
	const created = await api<Plan>(srv, pilot, "POST", "/api/v1/plans/flight", {
		flight_id: "owl-1",
		base: "main",
		objectives: ["Ship feature"],
		tickets: [],
		steps: [
			{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
			{ id: "build-2", kind: "build", goal: "Polish it", criteria: ["tests pass"] },
		],
	});
	expect(created.status).toBe(201);
	const planId = created.body.id;
	expect((await api(srv, pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {})).status).toBe(200);
	if (holdKind === "request") {
		expect((await api(srv, pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot",
			act: { op: "criteria", id: "build", criteria: ["new criterion"], reason: "scope tightened" },
		})).status).toBe(200);
	} else {
		const db = new Database(path.join(home, "airport.db"));
		try {
			const row = db.query("SELECT doc FROM flight_plans WHERE id = ?").get(planId) as { doc: string };
			const doc = JSON.parse(row.doc) as Record<string, unknown>;
			doc.state = "held";
			doc.holds = 1;
			doc.hold = { reason: "checker_failed", step: "build", text: "try 1: checker crashed; try 2: checker crashed", since: Date.now() };
			const steps = doc.steps as Array<Record<string, unknown>>;
			steps[0]!.state = "held";
			db.query("UPDATE flight_plans SET state = 'held', holds = 1, doc = ? WHERE id = ?").run(JSON.stringify(doc), planId);
		} finally {
			db.close();
		}
	}
	return { srv, towerId, place, ctrl, pilot, mint, planId };
}

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/plan-answer", () => {
	test("approve, refuse, and continue work while Herdr is disconnected and handle failed delivery as 200 delivered:false", async () => {
		const { srv, towerId, ctrl, pilot } = await setupWithHeldPlan("request");
		const p1 = ackNext(srv, pilot, "t1", "idle_started");
		const r1 = await api<AnswerRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/plan-answer`, {
			action: "approve",
			holds: 1,
		});
		const d1 = await p1;
		expect(r1.status).toBe(200);
		expect(r1.body.delivered).toBe(true);
		expect(r1.body.outcome).toBe("idle_started");
		expect(r1.body.text).toBe("answered");
		expect(r1.body.plan.state).toBe("active");
		expect(d1.sender).toBe("controller");
		expect(String(d1.payload)).toStartWith("The controller approved your request, so the plan is now as you asked\nNext: ");

		// Human token answering refuse (PlanActor::Person) delivers as "human" / "The person …"
		const refused = await setupWithHeldPlan("request");
		const pRef = ackNext(refused.srv, refused.pilot, "t1", "idle_started");
		const rRef = await api<AnswerRes>(refused.srv, refused.srv.humanToken, "POST", `/api/v1/machine/towers/${refused.towerId}/flights/owl-1/plan-answer`, {
			action: "refuse",
			holds: 1,
			words: "keep original criteria",
		});
		const dRef = await pRef;
		expect(rRef.status).toBe(200);
		expect(rRef.body.delivered).toBe(true);
		expect(rRef.body.text).toBe("answered");
		expect(rRef.body.plan.state).toBe("active");
		expect(dRef.sender).toBe("human");
		expect(String(dRef.payload)).toStartWith("The person refused your request, so the plan stays as it was: keep original criteria\nNext: ");

		// Failed delivery on continue still returns 200 with delivered:false and continue guidance
		const failed = await setupWithHeldPlan("failed");
		const p2 = ackNext(failed.srv, failed.pilot, "t1", "failed");
		const r2 = await api<AnswerRes>(failed.srv, failed.ctrl, "POST", `/api/v1/machine/towers/${failed.towerId}/flights/owl-1/plan-answer`, {
			action: "continue",
			holds: 1,
			words: "fix the parser directly",
		});
		const d2 = await p2;
		expect(r2.status).toBe(200);
		expect(r2.body.delivered).toBe(false);
		expect(r2.body.outcome).toBe("failed");
		expect(r2.body.text).toContain("answered, but flight owl-1 did not take the message: tell it with flight send");
		expect(r2.body.text).toContain("Step build has now been continued 1 time.");
		expect(d2.sender).toBe("controller");
		expect(String(d2.payload)).toStartWith("The controller let the held step of your flight plan continue: fix the parser directly\nNext: ");
	});

	test("authorization, validation, refusal order, no-plan, stale hold, and closed-plan rules", async () => {
		const { srv, towerId, place, ctrl, pilot, mint, planId } = await setupWithHeldPlan("request");
		const otherCtrl = await mint("controller", "tw_2", null, "controller:tw_2");
		expect((await api(srv, ctrl, "PUT", `/api/v1/towers/${towerId}/flights/wren-2`, {
			id: "wren-2", callsign: "wren-2", title: "wren-2", charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: path.join(place, "wt-wren-2"), branch: "wt/wren-2", base: "origin/main" },
		})).status).toBe(200);

		const cases: Array<[string, string | null, string, Record<string, unknown>, number, string]> = [
			["unauth", null, "owl-1", { action: "approve", holds: 1 }, 401, "authentication required"],
			["pilot refused", pilot, "owl-1", { action: "approve", holds: 1 }, 403, "pilot"],
			["other controller", otherCtrl, "owl-1", { action: "approve", holds: 1 }, 403, "tower"],
			["unknown flight before check_text", ctrl, "ghost-9", { action: "refuse", holds: 1, words: "   " }, 404, "no flight ghost-9"],
			["flight with no plan", ctrl, "wren-2", { action: "refuse", holds: 1, words: "   " }, 404, "flight wren-2 has no flight plan"],
			["zero holds", ctrl, "owl-1", { action: "approve", holds: 0 }, 400, "holds must be a positive integer"],
			["refuse blank words", ctrl, "owl-1", { action: "refuse", holds: 1, words: "   " }, 400, "not all blank"],
			["stale holds", ctrl, "owl-1", { action: "approve", holds: 99 }, 409, "the hold changed"],
			["continue on request hold", ctrl, "owl-1", { action: "continue", holds: 1, words: "go" }, 409, "answer approve or refuse"],
		];
		for (const [label, tok, flight, payload, status, needle] of cases) {
			const res = await api<Err>(srv, tok, "POST", `/api/v1/machine/towers/${towerId}/flights/${flight}/plan-answer`, payload);
			expect(res.status, label).toBe(status);
			expect(res.body.message.toLowerCase(), label).toContain(needle.toLowerCase());
		}

		// After Human stops the plan, plan-answer refuses with 409 before check_text
		expect((await api(srv, srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person",
			act: { op: "stop", reason: "stopping" },
		})).status).toBe(200);
		const closed = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/plan-answer`, {
			action: "refuse",
			holds: 1,
			words: "   ",
		});
		expect(closed.status).toBe(409);
		expect(closed.body.message.toLowerCase()).toContain("the plan was ended by person");
	});
});
