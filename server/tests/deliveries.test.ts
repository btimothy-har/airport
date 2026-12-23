import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type Delivery = components["schemas"]["Delivery"];
type CreateDeliveryResponse = components["schemas"]["CreateDeliveryResponse"];
type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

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

async function setupWorld() {
	const home = mkHome();
	const srv = await startServer(home);
	const db = new Database(path.join(home, "airport.db"));
	try {
		db.exec(
			`INSERT INTO towers (id, place_key, folder, label, created_at) VALUES ('t1', '/work/t1', '/work/t1', 't1', 1), ('t2', '/work/t2', '/work/t2', 't2', 1);
			 INSERT INTO tower_state (tower_id, ended_at) VALUES ('t1', NULL), ('t2', NULL);
			 INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES ('ag_ctrl_t1', 't1', NULL, 'controller', 1), ('ag_ctrl_t2', 't2', NULL, 'controller', 1);
			 INSERT INTO agent_state (agent_id, present, since, terminal) VALUES ('ag_ctrl_t1', 0, 1, 'controller:t1'), ('ag_ctrl_t2', 0, 1, 'controller:t2');
			 INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at) VALUES
			   ('fl_0000000000000001', 't1', 'f1', 'f1', 'c', '{"key":"/work/t1","label":"t1","main":"/work/t1"}', 'med', 1),
			   ('fl_0000000000000002', 't1', 'f2', 'f2', 'c', '{"key":"/work/t1","label":"t1","main":"/work/t1"}', 'med', 1);
			 INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at) VALUES
			   ('fl_0000000000000001', 'open', '{"kind":"full","path":"/work/t1/wt-f1","branch":"wt/f1","base":"main"}', 1, NULL),
			   ('fl_0000000000000002', 'open', '{"kind":"full","path":"/work/t1/wt-f2","branch":"wt/f2","base":"main"}', 1, NULL);
			 INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES ('ag_p1', 't1', 'fl_0000000000000001', 'pilot', 1), ('ag_p2', 't1', 'fl_0000000000000002', 'pilot', 1);
			 INSERT INTO agent_state (agent_id, present, since, terminal) VALUES ('ag_p1', 0, 1, 'p1'), ('ag_p2', 0, 1, 'p2');`,
		);
	} finally {
		db.close();
	}
	const ctrl1 = await mintRole(srv.url, srv.human, {
		role: "controller",
		tower_id: "t1",
		flight_id: null,
	});
	const ctrl2 = await mintRole(srv.url, srv.human, {
		role: "controller",
		tower_id: "t2",
		flight_id: null,
	});
	const pilot1 = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "fl_0000000000000001",
	});
	const pilot2 = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "fl_0000000000000002",
	});
	return { home, ...srv, ctrl1, ctrl2, pilot1, pilot2 };
}

async function postDelivery(url: string, tok: string, body: Record<string, unknown>, wait = false) {
	const qs = wait ? "?wait=true" : "";
	const res = await fetch(`${url}/api/v1/deliveries${qs}`, {
		method: "POST",
		headers: { ...bearer(tok), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { res, data: (await res.json()) as CreateDeliveryResponse };
}

describe("deliveries queue and CAS protocol", () => {
	test("create, list, get, validation 400/404, and concurrent race of two claims", async () => {
		const { url, ctrl1, pilot1 } = await setupWorld();

		// Validation errors: empty fields, ttl_ms <= 0, wait=true ttl_ms > 60000, unknown id -> 404.
		for (const [body, wait] of [
			[{ tower_id: "", terminal_key: "p1", kind: "direct", sender: "controller", payload: {} }, false],
			[{ tower_id: "t1", terminal_key: "", kind: "direct", sender: "controller", payload: {} }, false],
			[{ tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "", payload: {} }, false],
			[{ tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "controller", payload: {}, ttl_ms: 0 }, false],
			[{ tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "controller", payload: {}, ttl_ms: -5 }, false],
			[{ tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "controller", payload: {}, ttl_ms: 60001 }, true],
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

		const { res, data } = await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: { text: "hi" },
			ttl_ms: 5000,
			expect_report: true,
		});
		expect(res.status).toBe(201);
		expect(data.outcome).toBeNull();
		expect(data.delivery.state).toBe("pending");
		expect(data.delivery.ack_mode).toBeNull();
		expect(data.delivery.nonce).toMatch(/^[0-9a-f]{12}$/);
		expect(data.delivery.expect_report).toBe(true);

		const list = (await (
			await fetch(`${url}/api/v1/deliveries?terminal_key=p1&state=pending`, { headers: bearer(pilot1) })
		).json()) as DeliveryListResponse;
		expect(list.deliveries.map((d) => d.id)).toEqual([data.delivery.id]);

		const got = await fetch(`${url}/api/v1/deliveries/${data.delivery.id}`, { headers: bearer(pilot1) });
		expect(got.status).toBe(200);
		expect(((await got.json()) as Delivery).id).toBe(data.delivery.id);

		// Concurrent race of two claims: exactly one wins 200 and one gets 409.
		const [c1, c2] = await Promise.all([
			fetch(`${url}/api/v1/deliveries/${data.delivery.id}/claim`, { method: "POST", headers: bearer(pilot1) }),
			fetch(`${url}/api/v1/deliveries/${data.delivery.id}/claim`, { method: "POST", headers: bearer(pilot1) }),
		]);
		expect([c1.status, c2.status].sort()).toEqual([200, 409]);
	});

	test("claim/ack/withdraw/expiry enforce mutual exclusion and state machine transitions", async () => {
		const { url, ctrl1, pilot1 } = await setupWorld();

		// Ack modes: idle_started, queued_aside, failed; ack before claim 409; double ack 409; withdraw after claim 409.
		for (const [mode, expectedState] of [
			["idle_started", "delivered"],
			["queued_aside", "delivered"],
			["failed", "failed"],
		] as const) {
			const { data } = await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { mode },
			});
			const id = data.delivery.id;
			// Ack before claim -> 409.
			const earlyAck = await fetch(`${url}/api/v1/deliveries/${id}/ack`, {
				method: "POST",
				headers: { ...bearer(pilot1), "content-type": "application/json" },
				body: JSON.stringify({ mode }),
			});
			expect(earlyAck.status).toBe(409);

			expect(
				(await fetch(`${url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status,
			).toBe(200);
			// Withdraw after claim -> 409.
			expect(
				(await fetch(`${url}/api/v1/deliveries/${id}/withdraw`, { method: "POST", headers: bearer(ctrl1) })).status,
			).toBe(409);

			const ack = await fetch(`${url}/api/v1/deliveries/${id}/ack`, {
				method: "POST",
				headers: { ...bearer(pilot1), "content-type": "application/json" },
				body: JSON.stringify({ mode }),
			});
			expect(ack.status).toBe(200);
			const settled = (await ack.json()) as Delivery;
			expect(settled.state).toBe(expectedState);
			expect(settled.ack_mode).toBe(mode);

			// Double ack -> 409.
			const dupAck = await fetch(`${url}/api/v1/deliveries/${id}/ack`, {
				method: "POST",
				headers: { ...bearer(pilot1), "content-type": "application/json" },
				body: JSON.stringify({ mode }),
			});
			expect(dupAck.status).toBe(409);
		}

		// Withdraw from pending succeeds, and subsequent claim returns 409.
		const w = (await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: { text: "cancel" },
		})).data.delivery;
		const wd = await fetch(`${url}/api/v1/deliveries/${w.id}/withdraw`, { method: "POST", headers: bearer(ctrl1) });
		expect(wd.status).toBe(200);
		expect(((await wd.json()) as Delivery).state).toBe("withdrawn");
		expect((await fetch(`${url}/api/v1/deliveries/${w.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
			409,
		);

		// Expiry blocks claim, omits from state=pending listing, and GET by id stays pending.
		const exp = (await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: { text: "expire" },
			ttl_ms: 80,
		})).data.delivery;
		await Bun.sleep(120); // Real wall-clock expiry test against server binary.
		expect(
			(await fetch(`${url}/api/v1/deliveries/${exp.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status,
		).toBe(409);
		const pending = (await (
			await fetch(`${url}/api/v1/deliveries?terminal_key=p1&state=pending`, { headers: bearer(pilot1) })
		).json()) as DeliveryListResponse;
		expect(pending.deliveries.map((d) => d.id)).not.toContain(exp.id);
		const stillPending = (await (
			await fetch(`${url}/api/v1/deliveries/${exp.id}`, { headers: bearer(pilot1) })
		).json()) as Delivery;
		expect(stillPending.state).toBe("pending");
	});

	test("listing deliveries with omitted optional filters keeps settled history after TTL while state=pending hides expired rows", async () => {
		const { url, human, ctrl1, ctrl2, pilot1 } = await setupWorld();
		const settled = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "done" },
				ttl_ms: 250,
			})
		).data.delivery;
		expect((await fetch(`${url}/api/v1/deliveries/${settled.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(200);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${settled.id}/ack`, {
					method: "POST",
					headers: { ...bearer(pilot1), "content-type": "application/json" },
					body: JSON.stringify({ mode: "idle_started" }),
				})
			).status,
		).toBe(200);
		const expired = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "expired" },
				ttl_ms: 250,
			})
		).data.delivery;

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
			const res = await fetch(`${url}/api/v1/deliveries?terminal_key=p1${stateQs}`, {
				headers: bearer(tok),
			});
			expect(res.status, label).toBe(200);
			const ids = ((await res.json()) as DeliveryListResponse).deliveries.map((d) => d.id);
			expect(ids.includes(settled.id), `${label}: settled`).toBe(wantSettled);
			expect(ids.includes(expired.id), `${label}: expired`).toBe(wantExpired);
		}
	});

	test("synchronous wait=true returns honest outcomes for idle_started, queued_aside, failed, withdrawn, and unconfirmed", async () => {
		const { url, ctrl1, pilot1 } = await setupWorld();

		// idle_started, queued_aside, failed via live SSE pickup.
		for (const mode of ["idle_started", "queued_aside", "failed"] as const) {
			const ac = new AbortController();
			const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
			const reader = sse.body!.getReader();
			const waitReq = postDelivery(
				url,
				ctrl1,
				{
					tower_id: "t1",
					terminal_key: "p1",
					kind: "direct",
					sender: "controller",
					payload: { mode },
					ttl_ms: 1000,
				},
				true,
			);
			const chunk = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
			ac.abort();
			const idMatch = chunk.match(/"delivery_id":(\d+)/);
			expect(idMatch).not.toBeNull();
			const id = Number(idMatch![1]);
			expect((await fetch(`${url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
				200,
			);
			expect(
				(
					await fetch(`${url}/api/v1/deliveries/${id}/ack`, {
						method: "POST",
						headers: { ...bearer(pilot1), "content-type": "application/json" },
						body: JSON.stringify({ mode }),
					})
				).status,
			).toBe(200);
			const { res, data } = await waitReq;
			expect(res.status).toBe(200);
			expect(data.outcome).toBe(mode);
		}

		// Timeout with no claim -> server withdraws and returns withdrawn; late claim gets 409.
		const timedOut = await postDelivery(
			url,
			ctrl1,
			{
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "nobody" },
				ttl_ms: 120,
			},
			true,
		);
		expect(timedOut.res.status).toBe(200);
		expect(timedOut.data.outcome).toBe("withdrawn");
		expect(timedOut.data.delivery.state).toBe("withdrawn");
		expect(
			(await fetch(`${url}/api/v1/deliveries/${timedOut.data.delivery.id}/claim`, { method: "POST", headers: bearer(pilot1) }))
				.status,
		).toBe(409);

		// Claimed but never acked within grace -> returns unconfirmed and leaves row claimed.
		const ac = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
		const reader = sse.body!.getReader();
		const unconfReq = postDelivery(
			url,
			ctrl1,
			{
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "hang" },
				ttl_ms: 250,
			},
			true,
		);
		const chunk = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
		ac.abort();
		const id = Number(chunk.match(/"delivery_id":(\d+)/)![1]);
		expect((await fetch(`${url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
			200,
		);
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
			body: JSON.stringify({
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "abort-me" },
				ttl_ms: 10000,
			}),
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
		expect((await fetch(`${url}/api/v1/deliveries/${abortedId}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(409);
	});

	test("SIGTERM during open wait=true withdraws pending delivery cleanly", async () => {
		const { home, url, proc, ctrl1, pilot1 } = await setupWorld();
		const sseAbort = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: sseAbort.signal });
		const reader = sse.body!.getReader();
		const waitReq = postDelivery(
			url,
			ctrl1,
			{
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "shutdown" },
				ttl_ms: 10000,
			},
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
		expect((await fetch(`${restarted.url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(409);
	});

	test("SIGKILL restart and SSE Last-Event-ID replay never double-deliver", async () => {
		const { home, url, proc, ctrl1, pilot1 } = await setupWorld();

		const { data } = await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: { text: "once" },
		});
		const id = data.delivery.id;
		expect((await fetch(`${url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
			200,
		);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${id}/ack`, {
					method: "POST",
					headers: { ...bearer(pilot1), "content-type": "application/json" },
					body: JSON.stringify({ mode: "idle_started" }),
				})
			).status,
		).toBe(200);
		// Also create a second delivery left mid-flight (claimed, not acked) before SIGKILL.
		const claimedMid = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "mid-flight" },
			})
		).data.delivery;
		expect(
			(await fetch(`${url}/api/v1/deliveries/${claimedMid.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status,
		).toBe(200);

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

		// Attempting to claim the replayed delivery returns 409; row stays delivered.
		expect(
			(await fetch(`${restarted.url}/api/v1/deliveries/${id}/claim`, { method: "POST", headers: bearer(pilot1) })).status,
		).toBe(409);
		const after = (await (
			await fetch(`${restarted.url}/api/v1/deliveries/${id}`, { headers: bearer(pilot1) })
		).json()) as Delivery;
		expect(after.state).toBe("delivered");
		expect(after.ack_mode).toBe("idle_started");

		// Mid-flight claimed row also rejects replay claim with 409 and stays claimed.
		expect(
			(await fetch(`${restarted.url}/api/v1/deliveries/${claimedMid.id}/claim`, { method: "POST", headers: bearer(pilot1) }))
				.status,
		).toBe(409);
		const claimedAfter = (await (
			await fetch(`${restarted.url}/api/v1/deliveries/${claimedMid.id}`, { headers: bearer(pilot1) })
		).json()) as Delivery;
		expect(claimedAfter.state).toBe("claimed");
	});

	test("delivery role matrix and Pilot SSE terminal_key isolation enforce 403 boundaries", async () => {
		const { url, human, ctrl1, ctrl2, pilot1, pilot2 } = await setupWorld();

		// Human may create workspace_send_now (sender=human) and withdraw it, but not direct/assignment.
		const ws = await postDelivery(url, human, {
			tower_id: "t1",
			terminal_key: "controller:t1",
			kind: "workspace_send_now",
			sender: "human",
			payload: { channel_id: 1, message_ids: [10] },
		});
		expect(ws.res.status).toBe(201);
		expect((await fetch(`${url}/api/v1/deliveries/${ws.data.delivery.id}/claim`, { method: "POST", headers: bearer(human) })).status).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${ws.data.delivery.id}/ack`, {
					method: "POST",
					headers: { ...bearer(human), "content-type": "application/json" },
					body: JSON.stringify({ mode: "idle_started" }),
				})
			).status,
		).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${ws.data.delivery.id}/withdraw`, { method: "POST", headers: bearer(human) })).status).toBe(200);

		// Refused POST /api/v1/deliveries cases across roles.
		for (const [tok, body] of [
			[human, { tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "human", payload: {} }],
			[human, { tower_id: "t1", terminal_key: "controller:t1", kind: "workspace_send_now", sender: "controller", payload: {} }],
			[ctrl1, { tower_id: "t2", terminal_key: "t2/f1@p1", kind: "direct", sender: "controller", payload: {} }],
			[ctrl1, { tower_id: "t1", terminal_key: "p1", kind: "workspace_send_now", sender: "controller", payload: {} }],
			[ctrl1, { tower_id: "t1", terminal_key: "p1", kind: "direct", sender: "human", payload: {} }],
			[pilot1, { tower_id: "t1", terminal_key: "p2", kind: "assignment", sender: "f1", payload: {} }],
			[pilot1, { tower_id: "t2", terminal_key: "t2/f2@p2", kind: "direct", sender: "f1", payload: {} }],
			[pilot1, { tower_id: "t1", terminal_key: "p2", kind: "direct", sender: "controller", payload: {} }],
		] as const) {
			const { res } = await postDelivery(url, tok, body);
			expect(res.status, JSON.stringify(body)).toBe(403);
		}

		// Pilot SSE sees only its own terminal_key DeliveryCreated, never another pilot's.
		const ac = new AbortController();
		const sse = await fetch(`${url}/api/v1/events`, { headers: bearer(pilot1), signal: ac.signal });
		const reader = sse.body!.getReader();
		const dOther = (await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p2",
			kind: "direct",
			sender: "controller",
			payload: {},
		})).data.delivery;
		const dOwn = (await postDelivery(url, ctrl1, {
			tower_id: "t1",
			terminal_key: "p1",
			kind: "direct",
			sender: "controller",
			payload: {},
		})).data.delivery;
		const sseText = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
		ac.abort();
		expect(sseText).toContain(`"delivery_id":${dOwn.id}`);
		expect(sseText).not.toContain(`"delivery_id":${dOther.id}`);

		// Pilot and cross-tower Controller isolation on list, get, claim, ack, withdraw.
		expect((await fetch(`${url}/api/v1/deliveries?terminal_key=p2`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries?terminal_key=`, { headers: bearer(ctrl1) })).status).toBe(400);
		const ctrl2List = (await (
			await fetch(`${url}/api/v1/deliveries?terminal_key=p2`, { headers: bearer(ctrl2) })
		).json()) as DeliveryListResponse;
		expect(ctrl2List.deliveries).toEqual([]);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}`, { headers: bearer(pilot1) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}`, { headers: bearer(ctrl2) })).status).toBe(403);
		for (const wrongCaller of [pilot1, ctrl1]) {
			expect(
				(await fetch(`${url}/api/v1/deliveries/${dOther.id}/claim`, { method: "POST", headers: bearer(wrongCaller) }))
					.status,
			).toBe(403);
			expect(
				(
					await fetch(`${url}/api/v1/deliveries/${dOther.id}/ack`, {
						method: "POST",
						headers: { ...bearer(wrongCaller), "content-type": "application/json" },
						body: JSON.stringify({ mode: "idle_started" }),
					})
				).status,
			).toBe(403);
		}
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}/withdraw`, { method: "POST", headers: bearer(human) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}/withdraw`, { method: "POST", headers: bearer(ctrl2) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${dOther.id}/withdraw`, { method: "POST", headers: bearer(pilot1) })).status).toBe(403);

		// Pilot CAN create direct delivery (sender=f1) and withdraw its own sent delivery, but pilot2 cannot withdraw it.
		const pSent = await postDelivery(url, pilot1, {
			tower_id: "t1",
			terminal_key: "p2",
			kind: "direct",
			sender: "f1",
			payload: { text: "ping" },
		});
		expect(pSent.res.status).toBe(201);
		expect((await fetch(`${url}/api/v1/deliveries/${pSent.data.delivery.id}/withdraw`, { method: "POST", headers: bearer(pilot2) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${pSent.data.delivery.id}/withdraw`, { method: "POST", headers: bearer(pilot1) })).status).toBe(200);

		// Cross-tower recipient isolation: a t1 sender addressing t2's terminal_key cannot be read/claimed/acked by a t2 pilot.
		const putF9 = await fetch(`${url}/api/v1/towers/t2/flights/f9`, {
			method: "PUT",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "f9", title: "f9", charter: "c", terminal: "p9", launched: 1000,
				repo: { key: "/work/t2", label: "t2", main: "/work/t2" },
				copy: { kind: "full", path: "/work/t2/wt-f9", branch: "wt/f9", base: "main" },
			}),
		});
		expect(putF9.status).toBe(200);
		const f9 = (await putF9.json()) as { id: string };
		const pilotT2 = await mintRole(url, human, {
			role: "pilot",
			tower_id: "t2",
			flight_id: f9.id,
		});
		const crossTower = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p9",
				kind: "assignment",
				sender: "controller",
				payload: { text: "spoofed-cross-tower" },
			})
		).data.delivery;
		const t2List = (await (
			await fetch(`${url}/api/v1/deliveries?terminal_key=p9`, { headers: bearer(pilotT2) })
		).json()) as DeliveryListResponse;
		expect(t2List.deliveries).toEqual([]);
		expect((await fetch(`${url}/api/v1/deliveries/${crossTower.id}`, { headers: bearer(pilotT2) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/deliveries/${crossTower.id}/claim`, { method: "POST", headers: bearer(pilotT2) })).status).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${crossTower.id}/ack`, {
					method: "POST",
					headers: { ...bearer(pilotT2), "content-type": "application/json" },
					body: JSON.stringify({ mode: "idle_started" }),
				})
			).status,
		).toBe(403);
	});

	test("successive posts generate distinct 12-hex nonces", async () => {
		const { url, ctrl1 } = await setupWorld();
		const nonces: string[] = [];
		for (let i = 0; i < 6; i++) {
			const { res, data } = await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { seq: i },
			});
			expect(res.status).toBe(201);
			expect(data.delivery.nonce).toMatch(/^[0-9a-f]{12}$/);
			nonces.push(data.delivery.nonce);
		}
		expect(new Set(nonces).size).toBe(nonces.length);
	});

	test("wrong-mode ack on a failed delivery returns 409 and re-read stays failed", async () => {
		const { url, ctrl1, pilot1 } = await setupWorld();
		const created = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "fail-first" },
			})
		).data.delivery;
		expect((await fetch(`${url}/api/v1/deliveries/${created.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
			200,
		);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${created.id}/ack`, {
					method: "POST",
					headers: { ...bearer(pilot1), "content-type": "application/json" },
					body: JSON.stringify({ mode: "failed" }),
				})
			).status,
		).toBe(200);

		const wrongMode = await fetch(`${url}/api/v1/deliveries/${created.id}/ack`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({ mode: "idle_started" }),
		});
		expect(wrongMode.status).toBe(409);

		const reread = (await (
			await fetch(`${url}/api/v1/deliveries/${created.id}`, { headers: bearer(pilot1) })
		).json()) as Delivery;
		expect(reread.state).toBe("failed");
		expect(reread.ack_mode).toBe("failed");
	});

	test("repeat withdraw and withdraw after delivered return 409 without changing stored state", async () => {
		const { url, ctrl1, pilot1 } = await setupWorld();

		const withdrawn = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "withdraw-twice" },
			})
		).data.delivery;
		expect((await fetch(`${url}/api/v1/deliveries/${withdrawn.id}/withdraw`, { method: "POST", headers: bearer(ctrl1) })).status).toBe(
			200,
		);
		expect((await fetch(`${url}/api/v1/deliveries/${withdrawn.id}/withdraw`, { method: "POST", headers: bearer(ctrl1) })).status).toBe(
			409,
		);
		const withdrawnReread = (await (
			await fetch(`${url}/api/v1/deliveries/${withdrawn.id}`, { headers: bearer(ctrl1) })
		).json()) as Delivery;
		expect(withdrawnReread.state).toBe("withdrawn");
		expect(withdrawnReread.ack_mode).toBeNull();

		const delivered = (
			await postDelivery(url, ctrl1, {
				tower_id: "t1",
				terminal_key: "p1",
				kind: "direct",
				sender: "controller",
				payload: { text: "delivered-then-withdraw" },
			})
		).data.delivery;
		expect((await fetch(`${url}/api/v1/deliveries/${delivered.id}/claim`, { method: "POST", headers: bearer(pilot1) })).status).toBe(
			200,
		);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${delivered.id}/ack`, {
					method: "POST",
					headers: { ...bearer(pilot1), "content-type": "application/json" },
					body: JSON.stringify({ mode: "queued_aside" }),
				})
			).status,
		).toBe(200);
		expect((await fetch(`${url}/api/v1/deliveries/${delivered.id}/withdraw`, { method: "POST", headers: bearer(ctrl1) })).status).toBe(
			409,
		);
		const deliveredReread = (await (
			await fetch(`${url}/api/v1/deliveries/${delivered.id}`, { headers: bearer(ctrl1) })
		).json()) as Delivery;
		expect(deliveredReread.state).toBe("delivered");
		expect(deliveredReread.ack_mode).toBe("queued_aside");
	});
});
