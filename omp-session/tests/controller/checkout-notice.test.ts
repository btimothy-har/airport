/**
 * The controller's moved-branch and failed-fetch checkout notices (`checkout-notice.ts` + `register.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient, type ControllerCheckoutUpdatedData, type FetchLike } from "../../../client/index.ts";
import { boot, closeRigs, CONTROLLER_ENV, type Rig } from "../../../testing/extension-rig.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { AFTER_TURN_MS, ASIDE_CUSTOM_DELIVERY } from "../../shared/turns.ts";
import { activeTimers } from "./look-helpers.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

const customCheckout = (content: string) => [
	{ customType: "airport.controller.checkout", content, display: true, attribution: "agent" },
	ASIDE_CUSTOM_DELIVERY,
];

const drain = async (): Promise<void> => {
	for (let i = 0; i < 4; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
};

const eventData = (towerId: string, over: Partial<ControllerCheckoutUpdatedData> = {}): ControllerCheckoutUpdatedData => ({
	tower_id: towerId,
	checkout_path: "/wt/controller-sp1",
	branch: "main",
	head: "aaaa111",
	target: "bbbb222",
	behind: 3,
	error: null,
	...over,
});

async function withCheckoutSse(
	controller: Rig,
	body: (io: { scope: string | null; push: (data: ControllerCheckoutUpdatedData) => Promise<void> }) => Promise<void>,
): Promise<void> {
	const realFetch = globalThis.fetch;
	const encoder = new TextEncoder();
	const streamReady = Promise.withResolvers<void>();
	let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	let capturedScope: string | null = null;
	let intercepted = false;
	const resetSuffix = `/api/v1/machine/towers/${controller.space}/checkout/reset`;

	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("/api/v1/events") && !intercepted) {
			intercepted = true;
			capturedScope = new URL(url).searchParams.get("scope");
			return new Response(
				new ReadableStream<Uint8Array>({
					start(ctrl) {
						stream = ctrl;
						streamReady.resolve();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		}
		if (url.endsWith(resetSuffix)) {
			return new Response(JSON.stringify({ text: "reset controller checkout to main (bbbb222)" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return realFetch(input, init);
	}) as typeof fetch;

	try {
		await controller.fire("session_start");
		await streamReady.promise;
		await drain();
		await body({
			scope: capturedScope,
			push: async data => {
				const frame = `data: ${JSON.stringify({ id: 0, type: "controller_checkout_updated", tower_id: data.tower_id, at: 1000, data })}\n\n`;
				stream!.enqueue(encoder.encode(frame));
				await drain();
			},
		});
	} finally {
		try { stream?.close(); } catch { /* closed */ }
		globalThis.fetch = realFetch;
	}
}

describe("controller checkout moved-branch and failed-fetch notice", () => {
	test.each([
		["1 commit singular", { branch: "main", head: "a1", target: "b1", behind: 1 }, 'Your checkout is 1 commit behind main; run `flight { op: "reset" }` when no subagent tasks are running to update it.'],
		["null branch fallback", { branch: null, head: "a2", target: "b2", behind: 2 }, 'Your checkout is 2 commits behind the default branch; run `flight { op: "reset" }` when no subagent tasks are running to update it.'],
		["whitespace branch fallback", { branch: "   ", head: "a3", target: "b3", behind: 2 }, 'Your checkout is 2 commits behind the default branch; run `flight { op: "reset" }` when no subagent tasks are running to update it.'],
		["scrubbed branch with null head/target", { branch: "rel\u0007main", head: null, target: null, behind: 5 }, 'Your checkout is 5 commits behind rel\uFFFDmain; run `flight { op: "reset" }` when no subagent tasks are running to update it.'],
		["scrubbed fetch error", { target: null, behind: 0, error: "network timeout\u0007" }, "Could not fetch updates for your checkout: network timeout\uFFFD."],
		["empty fetch error detail", { target: null, behind: 0, error: "   " }, "Could not fetch updates for your checkout."],
	])("formats %s as a custom aside and never as user input", async (_label, over, expected) => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ scope, push }) => {
			expect(scope?.split(",")).toContain("controller_checkout_updated");
			await push(eventData(controller.space, over));
			expect(controller.messages).toEqual([customCheckout(expected)]);
			expect(controller.sent).toEqual([]);
		});
	});

	test("deduplicates moved notices per (head, target), failed fetches per run, ignores foreign towers, stays active when watch=0, and resets on recovery, flight reset, or session_switch", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			expect((await controller.run("flight", { op: "watch", seconds: 0 })).isError).toBeUndefined();
			await push(eventData("other-tower", { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toEqual([]);

			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "ccc", behind: 4 }));
			expect(controller.messages).toHaveLength(2);

			// Failed-fetch run notified once, re-armed by recovery and by flight reset.
			await push(eventData(controller.space, { target: null, behind: 0, error: "err1" }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "err2" }));
			expect(controller.messages).toHaveLength(3);
			await push(eventData(controller.space, { target: "ccc", behind: 0, error: null }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "err3" }));
			expect(controller.messages).toHaveLength(4);
			expect((await controller.run("flight", { op: "reset" })).isError).toBeUndefined();
			await push(eventData(controller.space, { target: null, behind: 0, error: "err4" }));
			expect(controller.messages).toHaveLength(5);

			// session_switch clears dedup state so the same failure/move notifies again.
			await controller.fire("session_switch", { reason: "new" });
			await push(eventData(controller.space, { target: null, behind: 0, error: "err5" }));
			expect(controller.messages).toHaveLength(6);
		});
	});

	test("delivers mid-turn as an aside, defers post-turn with arrival-time dedup and latest-wins slot, re-arms when timer fires busy, flushes on idle or before_agent_start, and discards on recovery or reset", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await controller.fire("before_agent_start", { systemPrompt: [] });
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 1 }));
			expect(controller.messages).toHaveLength(1);

			// Post-turn while !isIdle: latest-wins slot; replay of already-delivered (aaa, bbb) dropped at arrival.
			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { head: "aaa", target: "ccc", behind: 2 }));
			await push(eventData(controller.space, { head: "aaa", target: "ddd", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 1 }));
			expect(controller.messages).toHaveLength(1);

			// Timer firing while still busy sends nothing and re-arms AFTER_TURN_MS.
			const busyTimer = activeTimers(controller, AFTER_TURN_MS)[0]!;
			busyTimer.cleared = true;
			busyTimer.run();
			expect(controller.messages).toHaveLength(1);
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(1);

			// Once idle, re-armed timer delivers the latest non-duplicate (aaa -> ddd).
			controller.idle = () => true;
			const idleTimer = activeTimers(controller, AFTER_TURN_MS)[0]!;
			idleTimer.cleared = true;
			idleTimer.run();
			expect(controller.messages).toHaveLength(2);
			expect(controller.messages[1]).toEqual(
				customCheckout('Your checkout is 3 commits behind main; run `flight { op: "reset" }` when no subagent tasks are running to update it.'),
			);

			// New turn starting before timer fires flushes deferred failed notice immediately as an aside.
			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { target: null, behind: 0, error: "offline" }));
			await controller.fire("before_agent_start", { systemPrompt: [] });
			expect(controller.messages).toHaveLength(3);
			expect(controller.messages[2]).toEqual(customCheckout("Could not fetch updates for your checkout: offline."));

			// With failedNotified === true, duplicate failed event in post-turn does not overwrite deferred moved notice.
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { head: "h1", target: "t2", behind: 2 }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "still-offline" }));
			controller.idle = () => true;
			for (const t of activeTimers(controller, AFTER_TURN_MS)) {
				t.cleared = true;
				t.run();
			}
			expect(controller.messages).toHaveLength(4);
			expect(controller.messages[3]).toEqual(
				customCheckout('Your checkout is 2 commits behind main; run `flight { op: "reset" }` when no subagent tasks are running to update it.'),
			);

			// Recovery and successful flight reset each cancel the deferred timer and discard pending notices.
			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { head: "h1", target: "t3", behind: 4 }));
			await push(eventData(controller.space, { head: "t3", target: "t3", behind: 0, error: null }));
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(0);

			await push(eventData(controller.space, { head: "t3", target: "t4", behind: 1 }));
			expect((await controller.run("flight", { op: "reset" })).isError).toBeUndefined();
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(0);
			expect(controller.messages).toHaveLength(4);
		});
	});

	test("live-only controller_checkout_updated events with id 0 do not advance EventStream lastEventId", async () => {
		const encoder = new TextEncoder();
		const received: string[] = [];
		const done = Promise.withResolvers<void>();
		const stubFetch: FetchLike = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(ctrl) {
						ctrl.enqueue(encoder.encode(`id: 42\ndata: ${JSON.stringify({ id: 42, type: "ticket_updated", tower_id: "sp1", at: 1000, data: {} })}\n\n`));
						ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 0, type: "controller_checkout_updated", tower_id: "sp1", at: 1001, data: eventData("sp1") })}\n\n`));
						ctrl.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		const client = createClient({ baseUrl: "http://127.0.0.1:7420", token: "tok", fetch: stubFetch });
		const stream = client.events({
			towerId: "sp1",
			scope: ["ticket_updated", "controller_checkout_updated"],
			onEvent: event => {
				received.push(event.type);
				if (received.length === 2) done.resolve();
			},
		});
		try {
			await done.promise;
			await drain();
			expect(received).toEqual(["ticket_updated", "controller_checkout_updated"]);
			expect(stream.lastEventId).toBe("42");
		} finally {
			stream.close();
		}
	});
});
