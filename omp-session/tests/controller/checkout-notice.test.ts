/**
 * The controller's moved-branch and failed-fetch checkout notices (`checkout-notice.ts` + `register.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { ControllerCheckoutUpdatedData } from "../../../client/index.ts";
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
	body: (io: {
		scope: string | null;
		push: (data: ControllerCheckoutUpdatedData) => Promise<void>;
		failReset: (fail: boolean) => void;
	}) => Promise<void>,
): Promise<void> {
	const realFetch = globalThis.fetch;
	const encoder = new TextEncoder();
	const streamReady = Promise.withResolvers<void>();
	let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	let capturedScope: string | null = null;
	let intercepted = false;
	let resetShouldFail = false;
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
			if (resetShouldFail) {
				return new Response(JSON.stringify({ error: "fetch_failed", message: "git fetch failed: offline" }), {
					status: 502,
					headers: { "content-type": "application/json" },
				});
			}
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
			failReset: fail => { resetShouldFail = fail; },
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

	test("delivers moved-branch notices once per distinct (head, target) and ignores foreign towers", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(eventData("other-tower", { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toEqual([]);

			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "ccc", behind: 4 }));
			expect(controller.messages).toHaveLength(2);
		});
	});

	test("a failed fetch between two identical moved events does not announce the same move twice", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "offline" }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(2);
		});
	});

	test("delivers failed-fetch notices once per consecutive run and re-arms after recovery or successful reset", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(eventData(controller.space, { target: null, behind: 0, error: "err1" }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "err2" }));
			expect(controller.messages).toHaveLength(1);

			await push(eventData(controller.space, { target: "aaa", behind: 0, error: null }));
			await push(eventData(controller.space, { target: null, behind: 0, error: "err3" }));
			expect(controller.messages).toHaveLength(2);

			expect((await controller.run("flight", { op: "reset" })).isError).toBeUndefined();
			await push(eventData(controller.space, { target: null, behind: 0, error: "err4" }));
			expect(controller.messages).toHaveLength(3);
		});
	});

	test("a failed reset leaves checkout notice dedup and pending state unchanged", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push, failReset }) => {
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			failReset(true);
			expect((await controller.run("flight", { op: "reset" })).isError).toBe(true);
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(1);
		});
	});

	test("stays active when flight watch is muted (0) and resets dedup on session_switch", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			expect((await controller.run("flight", { op: "watch", seconds: 0 })).isError).toBeUndefined();
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(1);

			await controller.fire("session_switch", { reason: "new" });
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(2);
		});
	});

	test("defers post-turn notices in a latest-wins slot, re-arms when timer fires busy, and flushes on idle or before_agent_start", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await controller.fire("before_agent_start", { systemPrompt: [] });
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 1 }));
			expect(controller.messages).toHaveLength(1);

			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { head: "aaa", target: "ccc", behind: 2 }));
			await push(eventData(controller.space, { head: "aaa", target: "ddd", behind: 3 }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 1 }));
			expect(controller.messages).toHaveLength(1);

			const busyTimer = activeTimers(controller, AFTER_TURN_MS)[0]!;
			busyTimer.cleared = true;
			busyTimer.run();
			expect(controller.messages).toHaveLength(1);
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(1);

			controller.idle = () => true;
			const idleTimer = activeTimers(controller, AFTER_TURN_MS)[0]!;
			idleTimer.cleared = true;
			idleTimer.run();
			expect(controller.messages).toHaveLength(2);
			expect(controller.messages[1]).toEqual(
				customCheckout('Your checkout is 3 commits behind main; run `flight { op: "reset" }` when no subagent tasks are running to update it.'),
			);

			// New turn starting before timer fires flushes deferred notice immediately as an aside.
			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { target: null, behind: 0, error: "offline" }));
			await controller.fire("before_agent_start", { systemPrompt: [] });
			expect(controller.messages).toHaveLength(3);
			expect(controller.messages[2]).toEqual(customCheckout("Could not fetch updates for your checkout: offline."));
		});
	});

	test("a pending post-turn failure notice is discarded when a good event with the same moved key arrives before flush", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(1);

			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { target: null, behind: 0, error: "offline" }));
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2, error: null }));

			controller.idle = () => true;
			for (const t of activeTimers(controller, AFTER_TURN_MS)) {
				t.cleared = true;
				t.run();
			}
			expect(controller.messages).toHaveLength(1);
		});
	});

	test("recovery and successful reset cancel pending post-turn timers and discard deferred notices", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			controller.idle = () => false;
			await controller.fire("agent_end", { willContinue: false });
			await push(eventData(controller.space, { head: "h1", target: "t3", behind: 4 }));
			await push(eventData(controller.space, { head: "t3", target: "t3", behind: 0, error: null }));
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(0);

			await push(eventData(controller.space, { head: "t3", target: "t4", behind: 1 }));
			expect((await controller.run("flight", { op: "reset" })).isError).toBeUndefined();
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(0);
			expect(controller.messages).toHaveLength(0);
		});
	});

	test("a throw from sendMessage does not tear down the SSE stream and keeps the notice pending without a retry loop", async () => {
		const controller = await boot(CONTROLLER_ENV);
		let shouldThrow = true;
		controller.messages.push = (...items) => {
			if (shouldThrow) {
				shouldThrow = false;
				throw new Error("tui closed");
			}
			return Array.prototype.push.apply(controller.messages, items);
		};
		await withCheckoutSse(controller, async ({ push }) => {
			await push(eventData(controller.space, { head: "aaa", target: "bbb", behind: 2 }));
			expect(controller.messages).toHaveLength(0);
			expect(activeTimers(controller, AFTER_TURN_MS)).toHaveLength(0);

			// Pending notice is delivered on the next turn start and stream stayed alive for subsequent events.
			await controller.fire("before_agent_start", { systemPrompt: [] });
			expect(controller.messages).toHaveLength(1);
			await push(eventData(controller.space, { head: "aaa", target: "ccc", behind: 3 }));
			expect(controller.messages).toHaveLength(2);
		});
	});
});
