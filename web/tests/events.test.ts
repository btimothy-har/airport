import { describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { createEventBus, type BroadcastLike, type ConnectionStatus } from "../src/events";

type ServerEvent = components["schemas"]["ServerEvent"];
const TIMERS = { electionMs: 15, heartbeatMs: 40, leaderTimeoutMs: 120, baseBackoffMs: 10, maxBackoffMs: 40 };

function createHub() {
	const rooms = new Map<string, Set<(e: { data: unknown }) => void>>();
	return (name: string): BroadcastLike => {
		const listeners = rooms.get(name) ?? new Set();
		rooms.set(name, listeners);
		const mine = new Set<(e: { data: unknown }) => void>();
		return {
			postMessage: (data) => { for (const fn of [...listeners]) if (!mine.has(fn)) fn({ data }); },
			addEventListener: (_t, fn) => { mine.add(fn); listeners.add(fn); },
			removeEventListener: (_t, fn) => { mine.delete(fn); listeners.delete(fn); },
			close: () => { for (const fn of mine) listeners.delete(fn); mine.clear(); },
		};
	};
}

function sseStream() {
	const enc = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } });
	return {
		response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
		push: (chunk: string) => ctrl.enqueue(enc.encode(chunk)),
		close: () => ctrl.close(),
	};
}

const sampleEvent = (id: number): ServerEvent => ({
	id, at: 1700000000 + id, type: "workspace_unread", tower_id: "atlas",
	data: { tower_id: "atlas", unread_channels: 1, unread_messages: id, waiting_channels: 0 },
});
const frame = (e: ServerEvent) => `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 1000) {
	const deadline = Date.now() + ms;
	while (!cond()) { if (Date.now() > deadline) throw new Error("timed out"); await delay(5); }
}

describe("createEventBus", () => {
	test("two tabs share one stream, receive live events, and hand off with Last-Event-ID on leader stop", async () => {
		const hub = createHub();
		const streams = [sseStream(), sseStream()];
		const lastIds: Array<string | null> = [];
		const fetchImpl = (async (_url: string, init?: RequestInit) => {
			lastIds.push(new Headers(init?.headers).get("Last-Event-ID"));
			return streams[lastIds.length - 1]!.response;
		}) as unknown as typeof fetch;
		const seenA: ServerEvent[] = [], seenB: ServerEvent[] = [];
		const a = createEventBus({ ...TIMERS, tabId: "tab-a", createChannel: hub, fetchImpl, onEvent: (e) => seenA.push(e), onStatus: () => {}, onResync: () => {} });
		const b = createEventBus({ ...TIMERS, tabId: "tab-b", createChannel: hub, fetchImpl, onEvent: (e) => seenB.push(e), onStatus: () => {}, onResync: () => {} });

		a.start(); b.start();
		await waitFor(() => lastIds.length === 1);
		streams[0]!.push("data: {bad json\n\n" + frame(sampleEvent(12)));
		await waitFor(() => seenA.length === 1 && seenB.length === 1);
		expect(Number(a.isLeader()) + Number(b.isLeader())).toBe(1);
		expect(lastIds).toEqual([null]);
		expect(seenA[0]?.id).toBe(12);
		expect(seenB[0]?.id).toBe(12);

		const leader = a.isLeader() ? a : b;
		const follower = a.isLeader() ? b : a;
		leader.stop();
		await waitFor(() => follower.isLeader() && lastIds.length === 2);
		expect(lastIds).toEqual([null, "12"]);
		follower.stop();
	});

	test("server disconnect and restart transitions reconnecting to connected, triggers resync, and delivers live events", async () => {
		const first = sseStream(), second = sseStream();
		const lastIds: Array<string | null> = [];
		let attempt = 0;
		const fetchImpl = (async (_url: string, init?: RequestInit) => {
			attempt++;
			lastIds.push(new Headers(init?.headers).get("Last-Event-ID"));
			if (attempt === 1) return first.response;
			if (attempt === 2) throw new Error("connection refused");
			return second.response;
		}) as unknown as typeof fetch;
		const statuses: ConnectionStatus[] = [], events: ServerEvent[] = [];
		let resyncs = 0;
		const bus = createEventBus({ ...TIMERS, createChannel: () => null, fetchImpl, onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), onResync: () => resyncs++ });

		bus.start();
		await waitFor(() => statuses.includes("connected"));
		const raw3 = frame(sampleEvent(3)).replace(/\n/g, "\r\n");
		first.push(raw3.slice(0, 15));
		first.push(raw3.slice(15));
		await waitFor(() => events.length === 1);
		first.close();
		await waitFor(() => resyncs === 1 && statuses.at(-1) === "connected");
		second.push(frame(sampleEvent(4)));
		await waitFor(() => events.length === 2);
		expect(statuses).toEqual(["connecting", "connected", "reconnecting", "connected"]);
		expect(lastIds).toEqual([null, "3", "3"]);
		expect(events.map((e) => e.id)).toEqual([3, 4]);
		bus.stop();
	});

	test("401 response sets unauthorized status and stops reconnecting", async () => {
		let fetches = 0;
		const fetchImpl = (async () => { fetches++; return new Response(null, { status: 401 }); }) as unknown as typeof fetch;
		const statuses: ConnectionStatus[] = [];
		const bus = createEventBus({ ...TIMERS, createChannel: () => null, fetchImpl, onEvent: () => {}, onStatus: (s) => statuses.push(s), onResync: () => {} });

		bus.start();
		await waitFor(() => statuses.includes("unauthorized"));
		await delay(60);
		expect(statuses).toEqual(["connecting", "unauthorized"]);
		expect(fetches).toBe(1);
		expect(bus.isLeader()).toBe(false);
		bus.stop();
	});

	test("resync SSE frame triggers onResync on both leader and follower", async () => {
		const hub = createHub(), stream = sseStream();
		let resyncA = 0, resyncB = 0;
		const events: ServerEvent[] = [];
		const fetchImpl = (async () => stream.response) as unknown as typeof fetch;
		const a = createEventBus({ ...TIMERS, tabId: "tab-a", createChannel: hub, fetchImpl, onEvent: (e) => events.push(e), onStatus: () => {}, onResync: () => resyncA++ });
		const b = createEventBus({ ...TIMERS, tabId: "tab-b", createChannel: hub, fetchImpl, onEvent: (e) => events.push(e), onStatus: () => {}, onResync: () => resyncB++ });
		a.start(); b.start();
		await waitFor(() => a.isLeader() || b.isLeader());
		const resyncEv: ServerEvent = { id: 20, at: 1700000020, type: "resync", tower_id: null, data: { reason: "history_pruned", latest_id: 20 } };
		stream.push(frame(resyncEv));
		await waitFor(() => resyncA === 1 && resyncB === 1);
		expect(events).toEqual([]);
		a.stop(); b.stop();
	});

	test("default reconnect backoff starts at 500ms, doubles, and caps at 4000ms", async () => {
		const delays: number[] = [];
		const origSetTimeout = globalThis.setTimeout;
		const done = Promise.withResolvers<void>();
		let attempts = 0;
		const bus = createEventBus({
			createChannel: () => null,
			fetchImpl: (async () => {
				if (++attempts <= 5) throw new Error("offline");
				done.resolve();
				return sseStream().response;
			}) as unknown as typeof fetch,
			onEvent: () => {}, onStatus: () => {}, onResync: () => {},
		});
		globalThis.setTimeout = ((fn: () => void, ms?: number) => {
			delays.push(ms ?? 0);
			return origSetTimeout(fn, 0);
		}) as typeof setTimeout;
		try {
			bus.start();
			await done.promise;
			expect(delays).toEqual([500, 1000, 2000, 4000, 4000]);
		} finally {
			bus.stop();
			globalThis.setTimeout = origSetTimeout;
		}
	});
});
