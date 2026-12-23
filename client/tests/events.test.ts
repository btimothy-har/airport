import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ClientError, createClient, readUrlFile, type ResyncData, type ServerEvent } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

function makeQueue<T>() {
	const items: T[] = [];
	const waiters: Array<(item: T) => void> = [];
	return {
		push(item: T) {
			const waiter = waiters.shift();
			if (waiter) waiter(item);
			else items.push(item);
		},
		next(timeoutMs = 4000): Promise<T> {
			if (items.length > 0) return Promise.resolve(items.shift()!);
			const { promise, resolve, reject } = Promise.withResolvers<T>();
			const onItem = (item: T) => {
				clearTimeout(timer);
				resolve(item);
			};
			// Bound test wait against the live server process so a stalled stream fails promptly.
			const timer = setTimeout(() => {
				const idx = waiters.indexOf(onItem);
				if (idx !== -1) waiters.splice(idx, 1);
				reject(new Error(`timed out after ${timeoutMs}ms waiting for SSE item`));
			}, timeoutMs);
			waiters.push(onItem);
			return promise;
		},
		count: () => items.length,
	};
}

describe("events stream", () => {
	test("delivers live events filtered by both tower and scope and tracks lastEventId", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const t1 = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });
		const t2 = await human.agents.createTower({ place_key: "/work/repo-t2", folder: "/tmp/t2" });
		const upsertPilot = async (towerId: string, tag: string): Promise<string> =>
			(
				await human.agents.upsertFlight(towerId, "f1", {
					callsign: "f1",
					title: "Flight 1",
					charter: "work",
					repo: { key: `/work/repo-${tag}`, label: `repo-${tag}`, main: `/tmp/${tag}` },
					terminal: "p1",
					launched: Date.now(),
					copy: { kind: "full", path: `/tmp/wt-${tag}-f1`, branch: "wt/f1", base: "main" },
				})
			).pilot_agent_id;
		const pilot1 = await upsertPilot(t1.id, "t1");
		const pilot2 = await upsertPilot(t2.id, "t2");
		const controllerAgentIdOf = async (towerId: string): Promise<string> => {
			const res = await fetch(`${srv.url}/api/v1/towers/${encodeURIComponent(towerId)}/agents?kind=controller`, {
				headers: { authorization: `Bearer ${srv.humanToken}` },
			});
			if (!res.ok) throw new Error(`list controller agent failed: ${res.status}`);
			const { agents } = (await res.json()) as { agents: Array<{ id: string }> };
			return agents[0]!.id;
		};
		const ctrl1AgentId = await controllerAgentIdOf(t1.id);
		const ctrl2AgentId = await controllerAgentIdOf(t2.id);
		const ctrl1 = await mintTokenFile(srv, { role: "controller", tower_id: t1.id, flight_id: null });
		const ctrl2 = await mintTokenFile(srv, { role: "controller", tower_id: t2.id, flight_id: null });
		const ctrl1Client = createClient({ baseUrl: srv.url, tokenFile: ctrl1.tokenFile });
		const ctrl2Client = createClient({ baseUrl: srv.url, tokenFile: ctrl2.tokenFile });

		const queue = makeQueue<ServerEvent>();
		const stream = human.events({
			towerId: t1.id,
			scope: ["delivery_created"],
			onEvent: ev => queue.push(ev),
		});
		try {
			await stream.ready;
			// Emits delivery_created on t2 (wrong tower), scratchpad_updated on t1 (wrong scope), then delivery_created on t1 (matches both).
			await ctrl2Client.deliveries.create({
				tower_id: t2.id,
				recipient_agent_id: pilot2,
				kind: "direct",
				sender_kind: "controller",
				sender_agent_id: ctrl2AgentId,
				payload: "filtered by tower",
			});
			await ctrl1Client.scratchpad.create(t1.id, { text: "filtered by scope", standing_rule: false });
			await ctrl1Client.deliveries.create({
				tower_id: t1.id,
				recipient_agent_id: pilot1,
				kind: "direct",
				sender_kind: "controller",
				sender_agent_id: ctrl1AgentId,
				payload: "matches both",
			});

			const ev = await queue.next();
			expect(ev.type).toBe("delivery_created");
			expect(ev.tower_id).toBe(t1.id);
			expect(stream.lastEventId).toBe(String(ev.id));
			expect(queue.count()).toBe(0);
		} finally {
			stream.close();
			await stream.closed;
		}
	});

	test("invokes onResync on invalid cursor and updates lastEventId to latest_id", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await client.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });

		const resyncs = makeQueue<ResyncData>();
		const stream = client.events({
			lastEventId: "not-a-number",
			onEvent: () => {},
			onResync: data => resyncs.push(data),
		});
		try {
			await stream.ready;
			const resync = await resyncs.next();
			expect(resync.reason).toBe("invalid_cursor");
			expect(resync.latest_id).toBeGreaterThanOrEqual(1);
			expect(stream.lastEventId).toBe(String(resync.latest_id));
		} finally {
			stream.close();
			await stream.closed;
		}
	});

	test("reconnects deterministically after server restart and replays missed events via Last-Event-ID", async () => {
		const home = mkHome();
		const srv1 = await startServer(home);
		const readUrl = readUrlFile(srv1.urlFile);
		let allowReconnect = true;
		const client = createClient({
			baseUrl: () => {
				if (!allowReconnect) throw new Error("reconnect gated");
				return readUrl();
			},
			tokenFile: srv1.humanTokenFile,
		});

		const queue = makeQueue<ServerEvent>();
		const stream = client.events({
			initialRetryMs: 25,
			maxRetryMs: 100,
			onEvent: ev => queue.push(ev),
		});
		try {
			await stream.ready;
			const t1 = await client.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });
			const first = await queue.next();
			expect(first.tower_id).toBe(t1.id);
			expect(stream.lastEventId).toBe(String(first.id));

			// Gate reconnect while restarting server and committing t2 so t2 can only arrive through Last-Event-ID replay.
			allowReconnect = false;
			await srv1.stop("SIGTERM");
			const srv2 = await startServer(home);
			const client2 = createClient({ baseUrl: srv2.url, tokenFile: srv2.humanTokenFile });
			const t2 = await client2.agents.createTower({ place_key: "/work/repo-t2", folder: "/tmp/t2" });

			allowReconnect = true;
			const second = await queue.next();
			expect(second.type).toBe("tower_created");
			expect(second.tower_id).toBe(t2.id);
			expect(second.id).toBeGreaterThan(first.id);
			expect(queue.count()).toBe(0);
		} finally {
			stream.close();
			await stream.closed;
		}
	});

	test("forces resync on reconnect when the stream dropped before receiving any event", async () => {
		const home = mkHome();
		const srv1 = await startServer(home);
		const readUrl = readUrlFile(srv1.urlFile);
		let allowReconnect = true;
		const client = createClient({
			baseUrl: () => {
				if (!allowReconnect) throw new Error("reconnect gated");
				return readUrl();
			},
			tokenFile: srv1.humanTokenFile,
		});

		const t1 = await client.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });
		const resyncs = makeQueue<ResyncData>();
		const stream = client.events({
			towerId: t1.id,
			initialRetryMs: 25,
			maxRetryMs: 100,
			onEvent: () => {},
			onResync: data => resyncs.push(data),
		});
		try {
			await stream.ready;
			expect(stream.lastEventId).toBeUndefined();

			allowReconnect = false;
			await srv1.stop("SIGTERM");
			const srv2 = await startServer(home);
			const client2 = createClient({ baseUrl: srv2.url, tokenFile: srv2.humanTokenFile });
			await client2.agents.createTower({ place_key: "/work/repo-t2", folder: "/tmp/t2" });

			allowReconnect = true;
			const resync = await resyncs.next();
			expect(resync.reason).toBe("invalid_cursor");
			expect(resync.latest_id).toBeGreaterThanOrEqual(1);
			expect(stream.lastEventId).toBe(String(resync.latest_id));
		} finally {
			stream.close();
			await stream.closed;
		}
	});

	test("stops dispatching buffered frames after close(), does not advance cursor on handler throw, and aborts leaked stream", async () => {
		const enc = new TextEncoder();
		const frame = (id: number) =>
			`id: ${id}\nevent: tower_created\ndata: ${JSON.stringify({ id, type: "tower_created", tower_id: "t1", at: 1000, data: { id: "t1" } })}\n\n`;

		let attempt = 0;
		const aborted: boolean[] = [];
		const client = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async (_input, init) => {
				const idx = attempt++;
				aborted[idx] = false;
				init?.signal?.addEventListener("abort", () => {
					aborted[idx] = true;
				});
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(enc.encode(frame(1) + frame(2)));
					},
				});
				return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
			},
		});

		const seen: number[] = [];
		let threwOnce = false;
		const stream = client.events({
			initialRetryMs: 10,
			maxRetryMs: 20,
			onEvent: ev => {
				if (!threwOnce) {
					threwOnce = true;
					throw new Error("handler boom");
				}
				seen.push(ev.id);
				stream.close();
			},
		});

		await stream.closed;
		// First attempt threw before cursor advanced -> stream aborted, reconnected, replayed id 1, then stopped before id 2.
		expect(aborted[0]).toBe(true);
		expect(seen).toEqual([1]);
		expect(stream.lastEventId).toBe("1");
	});

	test("stops reconnecting on 403, isolates throwing onError, and prevents unhandled ready rejections", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/work/repo-t1" });
		const flight = await human.agents.upsertFlight(tower.id, "f1", {
			callsign: "f1",
			title: "f1",
			charter: "work",
			repo: { key: "/work/repo-t1", label: "t1", main: "/work/repo-t1", folder: null },
			effort: "med",
			terminal: "p1",
			launched: Date.now(),
			copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
		});
		const pilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: tower.id,
			flight_id: flight.id,
		});
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		const errors: Error[] = [];
		const stream = pilotClient.events({
			towerId: "t2",
			onEvent: () => {},
			onError: err => {
				errors.push(err);
				throw new Error("consumer onError threw");
			},
		});
		// Await closed BEFORE inspecting ready so any missing ready.catch guard would surface as an unhandled rejection.
		await stream.closed;
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(ClientError);
		await expect(stream.ready).rejects.toMatchObject({ status: 403, code: "forbidden" });
	});

	test("binds run_id on the event stream and stops reconnecting immediately on 409 for a stale run", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/work/repo-t1" });
		const flight = await human.agents.upsertFlight(tower.id, "f1", {
			callsign: "f1",
			title: "F1",
			charter: "Work",
			terminal: "p1",
			launched: 1,
			repo: { key: "/work/repo-t1", label: "repo-t1", main: "/work/repo-t1" },
			copy: { kind: "full", path: "/tmp/wt-f1", branch: "wt/f1", base: "main" },
		});
		const pilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: tower.id,
			flight_id: flight.id,
		});
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });
		await pilotClient.agents.registerSession(tower.id, { key: `${tower.id}/f1@p1`, terminal: "p1", run_id: "run_0000000000000011" });

		const live = pilotClient.events({
			towerId: tower.id,
			runId: "run_0000000000000011",
			scope: ["delivery_created"],
			onEvent: () => {},
		});
		try {
			await live.ready;
			const rows = await human.agents.listSessions(tower.id, `${tower.id}/f1@p1`);
			expect(rows[0]).toMatchObject({ run_id: "run_0000000000000011", presence: "live" });
		} finally {
			live.close();
			await live.closed;
		}

		await pilotClient.agents.registerSession(tower.id, { key: `${tower.id}/f1@p1`, terminal: "p1", run_id: "run_0000000000000022" });

		const errors: Error[] = [];
		const stale = pilotClient.events({
			towerId: tower.id,
			runId: "run_0000000000000011",
			scope: ["delivery_created"],
			initialRetryMs: 25,
			maxRetryMs: 50,
			onEvent: () => {},
			onError: err => errors.push(err),
		});
		await stale.closed;
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(ClientError);
		await expect(stale.ready).rejects.toMatchObject({ status: 409, code: "conflict" });
	});

	test("reports unreachable server errors immediately via its own reconnect loop without the HTTP retry delay", async () => {
		const home = mkHome();
		const readUrl = readUrlFile(path.join(home, "server.url"));
		let urlReads = 0;
		const client = createClient({
			baseUrl: () => {
				urlReads++;
				return readUrl();
			},
		});

		const started = Date.now();
		const firstError = Promise.withResolvers<{ err: Error; readsAtError: number; elapsed: number }>();
		const stream = client.events({
			initialRetryMs: 25,
			maxRetryMs: 50,
			onEvent: () => {},
			onError: err => {
				firstError.resolve({ err, readsAtError: urlReads, elapsed: Date.now() - started });
			},
		});
		try {
			const observed = await firstError.promise;
			expect(observed.err).toBeInstanceOf(ClientError);
			expect(observed.err).toMatchObject({ status: 0, code: "network_error" });
			expect(observed.readsAtError).toBe(1);
			expect(observed.elapsed).toBeLessThan(500);
		} finally {
			stream.close();
			await stream.closed;
		}
	});
});
