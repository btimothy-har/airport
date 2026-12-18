import { describe, expect, test } from "bun:test";
import { ClientError, createClient, readUrlFile, type ResyncData, type ServerEvent } from "../index.ts";
import { mintTokenFile, mkHome, startServer } from "./helpers.ts";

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
	test("delivers live events filtered by tower and scope and tracks lastEventId", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const queue = makeQueue<ServerEvent>();
		const stream = client.events({
			towerId: "t1",
			scope: ["tower_created"],
			onEvent: ev => queue.push(ev),
		});
		try {
			await stream.ready;
			await client.agents.createTower({ id: "t2", place_key: "repo-t2", place_path: "/tmp/t2" });
			await client.agents.createTower({ id: "t1", place_key: "repo-t1", place_path: "/tmp/t1" });

			const ev = await queue.next();
			expect(ev.type).toBe("tower_created");
			expect(ev.tower_id).toBe("t1");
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
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await client.agents.createTower({ id: "t1", place_key: "repo-t1", place_path: "/tmp/t1" });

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

	test("reconnects automatically after server restart and replays missed events via Last-Event-ID", async () => {
		const home = mkHome();
		const srv1 = await startServer(home);
		const client = createClient({ baseUrl: readUrlFile(srv1.urlFile), tokenFile: srv1.humanTokenFile });

		const queue = makeQueue<ServerEvent>();
		const stream = client.events({
			initialRetryMs: 25,
			maxRetryMs: 100,
			onEvent: ev => queue.push(ev),
		});
		try {
			await stream.ready;
			await client.agents.createTower({ id: "t1", place_key: "repo-t1", place_path: "/tmp/t1" });
			const first = await queue.next();
			expect(first.tower_id).toBe("t1");
			expect(stream.lastEventId).toBe(String(first.id));

			// Restart the server on a fresh ephemeral port in the same home directory.
			await srv1.stop("SIGTERM");
			const srv2 = await startServer(home);
			const client2 = createClient({ baseUrl: srv2.url, token: srv2.humanToken });
			await client2.agents.createTower({ id: "t2", place_key: "repo-t2", place_path: "/tmp/t2" });

			const second = await queue.next();
			expect(second.type).toBe("tower_created");
			expect(second.tower_id).toBe("t2");
			expect(second.id).toBeGreaterThan(first.id);
			expect(queue.count()).toBe(0);
		} finally {
			stream.close();
			await stream.closed;
		}
	});

	test("stops reconnecting and surfaces ClientError on 403 cross-tower subscription", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const pilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "t1/f1@p1",
		});
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		const errors: Error[] = [];
		const stream = pilotClient.events({
			towerId: "t2",
			onEvent: () => {},
			onError: err => {
				errors.push(err);
			},
		});
		await expect(stream.ready).rejects.toMatchObject({ status: 403, code: "forbidden" });
		await stream.closed;
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(ClientError);
	});
});
