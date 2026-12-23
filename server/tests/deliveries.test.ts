import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type Delivery = components["schemas"]["Delivery"];
type CreateDeliveryResponse = components["schemas"]["CreateDeliveryResponse"];
type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type AgentListResponse = components["schemas"]["AgentListResponse"];
type FlightView = components["schemas"]["FlightView"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-deliv-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const human = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, human };
					}
				} catch {
					// Wait for socket and bootstrap token file.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function mintRole(url: string, human: string, body: Record<string, unknown>): Promise<string> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return fs.readFileSync(data.token_file, "utf8").trim();
}

async function createTower(url: string, human: string, place: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({ place_key: place, folder: place }),
	});
	expect(res.status).toBe(201);
	const body: { id: string } = await res.json();
	return body.id;
}

async function seedFlight(url: string, tok: string, towerId: string, place: string, callsign: string, terminal: string): Promise<FlightView> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: callsign,
			charter: "work",
			repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med",
			terminal,
			launched: Date.now(),
			copy: { kind: "full", path: path.join(place, `wt-${callsign}`), branch: `wt/${callsign}`, base: "origin/main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as FlightView;
}

async function controllerAgentId(url: string, tok: string, towerId: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/agents?kind=controller`, { headers: bearer(tok) });
	expect(res.status).toBe(200);
	const body: AgentListResponse = await res.json();
	return body.agents[0]!.id;
}

async function setupWorld() {
	const home = mkHome();
	const srv = await startServer(home);
	const place1 = fs.mkdtempSync(path.join(home, "r1-"));
	const place2 = fs.mkdtempSync(path.join(home, "r2-"));
	const [t1, t2] = await Promise.all([createTower(srv.url, srv.human, place1), createTower(srv.url, srv.human, place2)]);
	const [ctrl1, ctrl2, pilot1, pilot2] = await Promise.all([
		mintRole(srv.url, srv.human, { role: "controller", tower_id: t1, flight_id: null, terminal_key: `controller:${t1}` }),
		mintRole(srv.url, srv.human, { role: "controller", tower_id: t2, flight_id: null, terminal_key: `controller:${t2}` }),
		mintRole(srv.url, srv.human, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "p1" }),
		mintRole(srv.url, srv.human, { role: "pilot", tower_id: t1, flight_id: "f2", terminal_key: "p2" }),
	]);
	const [ctrl1Agent, ctrl2Agent, f1, f2] = await Promise.all([
		controllerAgentId(srv.url, ctrl1, t1),
		controllerAgentId(srv.url, ctrl2, t2),
		seedFlight(srv.url, ctrl1, t1, place1, "f1", "p1"),
		seedFlight(srv.url, ctrl1, t1, place1, "f2", "p2"),
	]);
	return {
		home, ...srv, place1, place2, t1, t2, ctrl1, ctrl2, pilot1, pilot2,
		ctrl1Agent, ctrl2Agent, p1Agent: f1.pilot_agent_id, p2Agent: f2.pilot_agent_id,
	};
}

async function postDelivery(url: string, tok: string, body: Record<string, unknown>, wait = false) {
	const res = await fetch(`${url}/api/v1/deliveries${wait ? "?wait=true" : ""}`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { res, data: (await res.json()) as CreateDeliveryResponse };
}

const claimDelivery = (url: string, tok: string, id: number) =>
	fetch(`${url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(tok) });
const ackDelivery = (url: string, tok: string, id: number, mode: string) =>
	fetch(`${url}/api/v1/deliveries/${id}/ack`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify({ mode }),
	});
const withdrawDelivery = (url: string, tok: string, id: number) =>
	fetch(`${url}/api/v1/deliveries/${id}/withdraw`, { method: "POST", headers: bearer(tok) });

describe("deliveries queue and CAS protocol", () => {
	test("create, list, get, validation 400/404, and concurrent race of two claims", async () => {
		const { url, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} };

		// Validation errors: empty fields, unknown field, ttl_ms <= 0, wait=true ttl_ms > 60000, unknown id -> 404.
		for (const [body, wait] of [
			[{ ...base, tower_id: "" }, false],
			[{ ...base, recipient_agent_id: "" }, false],
			[{ ...base, terminal_key: "p1" }, false],
			[{ ...base, ttl_ms: 0 }, false],
			[{ ...base, ttl_ms: -5 }, false],
			[{ ...base, ttl_ms: 60001 }, true],
		] as const) {
			const { res } = await postDelivery(url, ctrl1, body, wait);
			expect(res.status, JSON.stringify(body)).toBe(400);
		}
		for (const [method, p, body] of [
			["GET", "/api/v1/deliveries/999", undefined],
			["POST", "/api/v1/deliveries/999/claim", undefined],
			["POST", "/api/v1/deliveries/999/ack", JSON.stringify({ mode: "idle_started" })],
			["POST", "/api/v1/deliveries/999/withdraw", undefined],
		] as const) {
			const res = await fetch(`${url}${p}`, {
				method,
				headers: { ...bearer(ctrl1), ...(body ? { "content-type": "application/json" } : {}) },
				body,
			});
			expect(res.status, `${method} ${p}`).toBe(404);
		}

		const { res, data } = await postDelivery(url, ctrl1, { ...base, payload: { text: "hi" }, ttl_ms: 5000, expect_report: true });
		expect(res.status).toBe(201);
		expect(data.outcome).toBeNull();
		expect(data.delivery.state).toBe("pending");
		expect(data.delivery.ack_mode).toBeNull();
		expect(data.delivery.nonce).toMatch(/^[0-9a-f]{12}$/);
		expect(data.delivery.expect_report).toBe(true);
		expect(data.delivery.recipient_agent_id).toBe(p1Agent);
		expect(data.delivery.sender_kind).toBe("controller");
		expect(data.delivery.sender_agent_id).toBe(ctrl1Agent);
		expect(data.delivery.sender).toBe("controller");

		const list = (await (
			await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${p1Agent}&state=pending`, { headers: bearer(pilot1) })
		).json()) as DeliveryListResponse;
		expect(list.deliveries.map((d) => d.id)).toEqual([data.delivery.id]);

		const got = await fetch(`${url}/api/v1/deliveries/${data.delivery.id}`, { headers: bearer(pilot1) });
		expect(got.status).toBe(200);
		expect(((await got.json()) as Delivery).id).toBe(data.delivery.id);

		// Concurrent race of two claims: exactly one wins 200 and one gets 409.
		const [c1, c2] = await Promise.all([claimDelivery(url, pilot1, data.delivery.id), claimDelivery(url, pilot1, data.delivery.id)]);
		expect([c1.status, c2.status].sort()).toEqual([200, 409]);
	});

	test("claim/ack/withdraw/expiry enforce mutual exclusion and state machine transitions", async () => {
		const { url, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent };

		// Ack modes: idle_started, queued_aside, failed; ack before claim 409; double ack 409; withdraw after claim 409.
		for (const [mode, expectedState] of [
			["idle_started", "delivered"],
			["queued_aside", "delivered"],
			["failed", "failed"],
		] as const) {
			const id = (await postDelivery(url, ctrl1, { ...base, payload: { mode } })).data.delivery.id;
			expect((await ackDelivery(url, pilot1, id, mode)).status).toBe(409);
			expect((await claimDelivery(url, pilot1, id)).status).toBe(200);
			expect((await withdrawDelivery(url, ctrl1, id)).status).toBe(409);

			const ack = await ackDelivery(url, pilot1, id, mode);
			expect(ack.status).toBe(200);
			const settled = (await ack.json()) as Delivery;
			expect(settled.state).toBe(expectedState);
			expect(settled.ack_mode).toBe(mode);
			expect((await ackDelivery(url, pilot1, id, mode)).status).toBe(409);
		}

		// Withdraw from pending succeeds, and subsequent claim returns 409.
		const w = (await postDelivery(url, ctrl1, { ...base, payload: { text: "cancel" } })).data.delivery;
		const wd = await withdrawDelivery(url, ctrl1, w.id);
		expect(wd.status).toBe(200);
		const wdBody: Delivery = await wd.json();
		expect(wdBody.state).toBe("withdrawn");
		expect((await claimDelivery(url, pilot1, w.id)).status).toBe(409);

		// Expiry blocks claim, omits from state=pending listing, and GET by id stays pending.
		const exp = (await postDelivery(url, ctrl1, { ...base, payload: { text: "expire" }, ttl_ms: 80 })).data.delivery;
		await Bun.sleep(120); // Real wall-clock expiry test against server binary.
		expect((await claimDelivery(url, pilot1, exp.id)).status).toBe(409);
		const pending = (await (
			await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${p1Agent}&state=pending`, { headers: bearer(pilot1) })
		).json()) as DeliveryListResponse;
		expect(pending.deliveries.map((d) => d.id)).not.toContain(exp.id);
		const stillPending = (await (await fetch(`${url}/api/v1/deliveries/${exp.id}`, { headers: bearer(pilot1) })).json()) as Delivery;
		expect(stillPending.state).toBe("pending");
	});

	test("listing deliveries with omitted optional filters keeps settled history after TTL while state=pending hides expired rows", async () => {
		const { url, human, t1, ctrl1, ctrl2, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, ttl_ms: 250 };
		const settled = (await postDelivery(url, ctrl1, { ...base, payload: { text: "done" } })).data.delivery;
		expect((await claimDelivery(url, pilot1, settled.id)).status).toBe(200);
		expect((await ackDelivery(url, pilot1, settled.id, "idle_started")).status).toBe(200);
		const expired = (await postDelivery(url, ctrl1, { ...base, payload: { text: "expired" } })).data.delivery;

		await Bun.sleep(300); // Real wall-clock wait past both rows' 250 ms TTL.

		const cases: Array<[string, string, string, boolean, boolean]> = [
			["human with state omitted (tower_filter=NULL, state=NULL)", human, "", true, true],
			["pilot with state omitted (tower_filter=NULL, state=NULL)", pilot1, "", true, true],
			["same-tower controller with state omitted (state=NULL)", ctrl1, "", true, true],
			["other-tower controller with state omitted (tower_filter=t2)", ctrl2, "", false, false],
			["pilot with state=delivered after TTL", pilot1, "&state=delivered", true, false],
			["pilot with state=pending after TTL", pilot1, "&state=pending", false, false],
		];
		for (const [label, tok, stateQs, wantSettled, wantExpired] of cases) {
			const res = await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${p1Agent}${stateQs}`, { headers: bearer(tok) });
			expect(res.status, label).toBe(200);
			const listBody: DeliveryListResponse = await res.json();
			const ids = listBody.deliveries.map((d) => d.id);
			expect(ids.includes(settled.id), `${label}: settled`).toBe(wantSettled);
			expect(ids.includes(expired.id), `${label}: expired`).toBe(wantExpired);
		}
	});

	test("synchronous wait=true returns honest outcomes for idle_started, queued_aside, failed, withdrawn, and unconfirmed", async () => {
		const { url, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent };

		// idle_started, queued_aside, failed via live SSE pickup.
		for (const mode of ["idle_started", "queued_aside", "failed"] as const) {
			const ac = new AbortController();
			const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
			const reader = sse.body!.getReader();
			const waitReq = postDelivery(url, ctrl1, { ...base, payload: { mode }, ttl_ms: 1000 }, true);
			const chunk = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
			ac.abort();
			expect(chunk).toContain(`"recipient_agent_id":"${p1Agent}"`);
			const id = Number(chunk.match(/"delivery_id":(\d+)/)![1]);
			expect((await claimDelivery(url, pilot1, id)).status).toBe(200);
			expect((await ackDelivery(url, pilot1, id, mode)).status).toBe(200);
			const { res, data } = await waitReq;
			expect(res.status).toBe(200);
			expect(data.outcome).toBe(mode);
		}

		// Timeout with no claim -> server withdraws and returns withdrawn; late claim gets 409.
		const timedOut = await postDelivery(url, ctrl1, { ...base, payload: { text: "nobody" }, ttl_ms: 120 }, true);
		expect(timedOut.res.status).toBe(200);
		expect(timedOut.data.outcome).toBe("withdrawn");
		expect(timedOut.data.delivery.state).toBe("withdrawn");
		expect((await claimDelivery(url, pilot1, timedOut.data.delivery.id)).status).toBe(409);

		// Claimed but never acked within grace -> returns unconfirmed and leaves row claimed.
		const ac = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
		const reader = sse.body!.getReader();
		const unconfReq = postDelivery(url, ctrl1, { ...base, payload: { text: "hang" }, ttl_ms: 250 }, true);
		const chunk = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
		ac.abort();
		const id = Number(chunk.match(/"delivery_id":(\d+)/)![1]);
		expect((await claimDelivery(url, pilot1, id)).status).toBe(200);
		const unconf = await unconfReq;
		expect(unconf.res.status).toBe(200);
		expect(unconf.data.outcome).toBe("unconfirmed");
		expect(unconf.data.delivery.state).toBe("claimed");

		// Aborting a wait=true request mid-flight withdraws its pending row so it cannot be claimed later.
		const abortAc = new AbortController();
		const sseAbort = new AbortController();
		const sse2 = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: sseAbort.signal });
		const reader2 = sse2.body!.getReader();
		const abortedReq = fetch(`${url}/api/v1/deliveries?wait=true`, {
			method: "POST",
			headers: { ...bearer(ctrl1), "content-type": "application/json" },
			body: JSON.stringify({ ...base, payload: { text: "abort-me" }, ttl_ms: 10000 }),
			signal: abortAc.signal,
		});
		const chunk2 = new TextDecoder().decode((await reader2.read()).value ?? new Uint8Array());
		sseAbort.abort();
		const abortedId = Number(chunk2.match(/"delivery_id":(\d+)/)![1]);
		abortAc.abort();
		await expect(abortedReq).rejects.toThrow();
		let stateAfterAbort = "pending";
		for (let i = 0; i < 20; i++) {
			const d = (await (await fetch(`${url}/api/v1/deliveries/${abortedId}`, { headers: bearer(ctrl1) })).json()) as Delivery;
			stateAfterAbort = d.state;
			if (stateAfterAbort === "withdrawn") break;
			await Bun.sleep(15); // Poll until server Drop handler commits withdrawal.
		}
		expect(stateAfterAbort).toBe("withdrawn");
		expect((await claimDelivery(url, pilot1, abortedId)).status).toBe(409);
	});

	test("SIGTERM during open wait=true withdraws pending delivery cleanly", async () => {
		const { home, url, proc, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const sseAbort = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: sseAbort.signal });
		const reader = sse.body!.getReader();
		const waitReq = postDelivery(
			url,
			ctrl1,
			{ tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: { text: "shutdown" }, ttl_ms: 10000 },
			true,
		);
		const chunk = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
		sseAbort.abort();
		const id = Number(chunk.match(/"delivery_id":(\d+)/)![1]);
		proc.kill("SIGTERM");
		const { res, data } = await waitReq;
		expect(res.status).toBe(200);
		expect(data.outcome).toBe("withdrawn");
		expect(data.delivery.state).toBe("withdrawn");
		expect(await proc.exited).toBe(0);

		const restarted = await startServer(home);
		expect((await claimDelivery(restarted.url, pilot1, id)).status).toBe(409);
	});

	test("SIGKILL restart and SSE Last-Event-ID replay never double-deliver", async () => {
		const { home, url, proc, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent };

		const id = (await postDelivery(url, ctrl1, { ...base, payload: { text: "once" } })).data.delivery.id;
		expect((await claimDelivery(url, pilot1, id)).status).toBe(200);
		expect((await ackDelivery(url, pilot1, id, "idle_started")).status).toBe(200);
		// Also create a second delivery left mid-flight (claimed, not acked) before SIGKILL.
		const claimedMid = (await postDelivery(url, ctrl1, { ...base, payload: { text: "mid-flight" } })).data.delivery;
		expect((await claimDelivery(url, pilot1, claimedMid.id)).status).toBe(200);

		proc.kill("SIGKILL");
		await proc.exited;

		const restarted = await startServer(home);
		const ac = new AbortController();
		const sse = await fetch(`${restarted.url}/api/v1/events`, {
			headers: { ...bearer(pilot1), "Last-Event-ID": "0" },
			signal: ac.signal,
		});
		expect(sse.status).toBe(200);
		const replayed = new TextDecoder().decode((await sse.body!.getReader().read()).value ?? new Uint8Array());
		ac.abort();
		expect(replayed).toContain("event: delivery_created");
		expect(replayed).toContain(`"delivery_id":${id}`);
		expect(replayed).toContain(`"recipient_agent_id":"${p1Agent}"`);

		// Attempting to claim the replayed delivery returns 409; row stays delivered.
		expect((await claimDelivery(restarted.url, pilot1, id)).status).toBe(409);
		const after = (await (await fetch(`${restarted.url}/api/v1/deliveries/${id}`, { headers: bearer(pilot1) })).json()) as Delivery;
		expect(after.state).toBe("delivered");
		expect(after.ack_mode).toBe("idle_started");

		// Mid-flight claimed row also rejects replay claim with 409 and stays claimed.
		expect((await claimDelivery(restarted.url, pilot1, claimedMid.id)).status).toBe(409);
		const claimedAfter = (await (await fetch(`${restarted.url}/api/v1/deliveries/${claimedMid.id}`, { headers: bearer(pilot1) })).json()) as Delivery;
		expect(claimedAfter.state).toBe("claimed");
	});

	test("delivery role matrix and Pilot SSE recipient_agent_id isolation enforce 403 boundaries", async () => {
		const { url, human, place2, t1, t2, ctrl1, ctrl2, pilot1, pilot2, ctrl1Agent, ctrl2Agent, p1Agent, p2Agent } = await setupWorld();

		// Human may create workspace_send_now (sender_kind=human) and withdraw it, but not direct/assignment.
		const ws = await postDelivery(url, human, {
			tower_id: t1,
			recipient_agent_id: ctrl1Agent,
			kind: "workspace_send_now",
			sender_kind: "human",
			payload: { channel_id: 1, message_ids: [10] },
		});
		expect(ws.res.status).toBe(201);
		expect(ws.data.delivery.sender).toBe("human");
		expect(ws.data.delivery.sender_agent_id ?? null).toBeNull();
		expect((await claimDelivery(url, human, ws.data.delivery.id)).status).toBe(403);
		expect((await ackDelivery(url, human, ws.data.delivery.id, "idle_started")).status).toBe(403);
		expect((await withdrawDelivery(url, human, ws.data.delivery.id)).status).toBe(200);

		// Refused POST /api/v1/deliveries cases across roles.
		for (const [tok, body] of [
			[human, { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "human", payload: {} }],
			[human, { tower_id: t1, recipient_agent_id: ctrl1Agent, kind: "workspace_send_now", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} }],
			[ctrl1, { tower_id: t2, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} }],
			[ctrl1, { tower_id: t1, recipient_agent_id: p1Agent, kind: "workspace_send_now", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} }],
			[ctrl1, { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "human", payload: {} }],
			[pilot1, { tower_id: t1, recipient_agent_id: p2Agent, kind: "assignment", sender_kind: "pilot", sender_agent_id: p1Agent, payload: {} }],
			[pilot1, { tower_id: t2, recipient_agent_id: p2Agent, kind: "direct", sender_kind: "pilot", sender_agent_id: p1Agent, payload: {} }],
			[pilot1, { tower_id: t1, recipient_agent_id: p2Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} }],
			[pilot1, { tower_id: t1, recipient_agent_id: p2Agent, kind: "direct", sender_kind: "pilot", sender_agent_id: p2Agent, payload: {} }],
		] as const) {
			const { res } = await postDelivery(url, tok, body);
			expect(res.status, JSON.stringify(body)).toBe(403);
		}

		// Pilot SSE sees only its own recipient_agent_id DeliveryCreated, never another pilot's.
		const ac = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
		const reader = sse.body!.getReader();
		const dOther = (await postDelivery(url, ctrl1, { tower_id: t1, recipient_agent_id: p2Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} })).data.delivery;
		const dOwn = (await postDelivery(url, ctrl1, { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: {} })).data.delivery;
		const sseText = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
		ac.abort();
		expect(sseText).toContain(`"delivery_id":${dOwn.id}`);
		expect(sseText).toContain(`"recipient_agent_id":"${p1Agent}"`);
		expect(sseText).not.toContain(`"delivery_id":${dOther.id}`);

		// Pilot and cross-tower Controller isolation on list, get, claim, ack, withdraw.
		expect((await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${p2Agent}`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries?recipient_agent_id=`, { headers: bearer(ctrl1) })).status).toBe(400);
		const ctrl2List = (await (await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${p2Agent}`, { headers: bearer(ctrl2) })).json()) as DeliveryListResponse;
		expect(ctrl2List.deliveries).toEqual([]);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}`, { headers: bearer(ctrl2) })).status).toBe(403);
		for (const wrongCaller of [pilot1, ctrl1]) {
			expect((await claimDelivery(url, wrongCaller, dOther.id)).status).toBe(403);
			expect((await ackDelivery(url, wrongCaller, dOther.id, "idle_started")).status).toBe(403);
		}
		expect((await withdrawDelivery(url, human, dOther.id)).status).toBe(403);
		expect((await withdrawDelivery(url, ctrl2, dOther.id)).status).toBe(403);
		expect((await withdrawDelivery(url, pilot1, dOther.id)).status).toBe(403);

		// Pilot CAN create direct delivery (sender_kind=pilot) and withdraw its own sent delivery, but pilot2 cannot withdraw it.
		const pSent = await postDelivery(url, pilot1, {
			tower_id: t1,
			recipient_agent_id: p2Agent,
			kind: "direct",
			sender_kind: "pilot",
			sender_agent_id: p1Agent,
			payload: { text: "ping" },
		});
		expect(pSent.res.status).toBe(201);
		expect(pSent.data.delivery.sender).toBe("f1");
		expect(pSent.data.delivery.sender_agent_id).toBe(p1Agent);
		expect((await withdrawDelivery(url, pilot2, pSent.data.delivery.id)).status).toBe(403);
		expect((await withdrawDelivery(url, pilot1, pSent.data.delivery.id)).status).toBe(200);

		// Cross-tower recipient isolation: t1 controller cannot target t2 agent (404), and t1 callers cannot touch t2 deliveries (403).
		const f9 = await seedFlight(url, ctrl2, t2, place2, "f9", "p9");
		const pilotT2 = await mintRole(url, human, { role: "pilot", tower_id: t2, flight_id: "f9", terminal_key: "p9" });
		expect((await postDelivery(url, ctrl1, {
			tower_id: t1, recipient_agent_id: f9.pilot_agent_id, kind: "assignment", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: { text: "cross" },
		})).res.status).toBe(404);
		const t2Deliv = (await postDelivery(url, ctrl2, {
			tower_id: t2, recipient_agent_id: f9.pilot_agent_id, kind: "assignment", sender_kind: "controller", sender_agent_id: ctrl2Agent, payload: { text: "t2-only" },
		})).data.delivery;
		const ctrl1T2: DeliveryListResponse = await (await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${f9.pilot_agent_id}`, { headers: bearer(ctrl1) })).json();
		expect(ctrl1T2.deliveries).toEqual([]);
		expect((await fetch(`${url}/api/v1/deliveries?recipient_agent_id=${f9.pilot_agent_id}`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${t2Deliv.id}`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await claimDelivery(url, pilot1, t2Deliv.id)).status).toBe(403);
		expect((await ackDelivery(url, pilot1, t2Deliv.id, "idle_started")).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${dOwn.id}`, { headers: bearer(pilotT2) })).status).toBe(403);
	});

	test("successive posts generate distinct 12-hex nonces", async () => {
		const { url, t1, ctrl1, ctrl1Agent, p1Agent } = await setupWorld();
		const nonces: string[] = [];
		for (let i = 0; i < 6; i++) {
			const { res, data } = await postDelivery(url, ctrl1, {
				tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: { seq: i },
			});
			expect(res.status).toBe(201);
			expect(data.delivery.nonce).toMatch(/^[0-9a-f]{12}$/);
			nonces.push(data.delivery.nonce);
		}
		expect(new Set(nonces).size).toBe(nonces.length);
	});

	test("wrong-mode ack on a failed delivery returns 409 and re-read stays failed", async () => {
		const { url, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const created = (await postDelivery(url, ctrl1, {
			tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent, payload: { text: "fail-first" },
		})).data.delivery;
		expect((await claimDelivery(url, pilot1, created.id)).status).toBe(200);
		expect((await ackDelivery(url, pilot1, created.id, "failed")).status).toBe(200);
		expect((await ackDelivery(url, pilot1, created.id, "idle_started")).status).toBe(409);

		const reread = (await (await fetch(`${url}/api/v1/deliveries/${created.id}`, { headers: bearer(pilot1) })).json()) as Delivery;
		expect(reread.state).toBe("failed");
		expect(reread.ack_mode).toBe("failed");
	});

	test("repeat withdraw and withdraw after delivered return 409 without changing stored state", async () => {
		const { url, t1, ctrl1, pilot1, ctrl1Agent, p1Agent } = await setupWorld();
		const base = { tower_id: t1, recipient_agent_id: p1Agent, kind: "direct", sender_kind: "controller", sender_agent_id: ctrl1Agent };

		const withdrawn = (await postDelivery(url, ctrl1, { ...base, payload: { text: "withdraw-twice" } })).data.delivery;
		expect((await withdrawDelivery(url, ctrl1, withdrawn.id)).status).toBe(200);
		expect((await withdrawDelivery(url, ctrl1, withdrawn.id)).status).toBe(409);
		const withdrawnReread = (await (await fetch(`${url}/api/v1/deliveries/${withdrawn.id}`, { headers: bearer(ctrl1) })).json()) as Delivery;
		expect(withdrawnReread.state).toBe("withdrawn");
		expect(withdrawnReread.ack_mode).toBeNull();

		const delivered = (await postDelivery(url, ctrl1, { ...base, payload: { text: "delivered-then-withdraw" } })).data.delivery;
		expect((await claimDelivery(url, pilot1, delivered.id)).status).toBe(200);
		expect((await ackDelivery(url, pilot1, delivered.id, "queued_aside")).status).toBe(200);
		expect((await withdrawDelivery(url, ctrl1, delivered.id)).status).toBe(409);
		const deliveredReread = (await (await fetch(`${url}/api/v1/deliveries/${delivered.id}`, { headers: bearer(ctrl1) })).json()) as Delivery;
		expect(deliveredReread.state).toBe("delivered");
		expect(deliveredReread.ack_mode).toBe("queued_aside");
	});
});
