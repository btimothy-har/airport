/**
 * Controller checkout notice tests (`omp-session/controller/checkout-notice.ts`):
 * exercises the controller extension's `controller_checkout_updated` SSE pipeline end to end.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ControllerCheckoutUpdatedData, ResetControllerCheckoutResponse } from "../../../client/index.ts";
import { boot, closeRigs, CONTROLLER_ENV, type Rig } from "../../../testing/extension-rig.ts";
import { ASIDE_CUSTOM_DELIVERY } from "../../shared/turns.ts";
import { activeTimers, waitFor } from "./look-helpers.ts";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);

const checkoutNotices = (rig: Rig) =>
	rig.messages.filter(m => (m[0] as { customType?: string }).customType === "airport.controller.checkout");

function makeEvent(
	towerId: string,
	overrides: Partial<ControllerCheckoutUpdatedData> & { seq: number },
): ControllerCheckoutUpdatedData {
	return {
		tower_id: towerId,
		checkout_path: "/work/controller-checkout",
		branch: "remote-branch-name",
		head: HEAD_A,
		target: HEAD_B,
		behind: 0,
		ahead: 0,
		error_kind: null,
		...overrides,
	} satisfies ControllerCheckoutUpdatedData;
}

async function withCheckoutSse(
	controller: Rig,
	body: (ctx: {
		push: (data: ControllerCheckoutUpdatedData) => Promise<void>;
		pushInbox: (updates: number) => Promise<void>;
	}) => Promise<void>,
	resetResponse?: ResetControllerCheckoutResponse,
): Promise<void> {
	const realFetch = globalThis.fetch;
	const encoder = new TextEncoder();
	let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("/api/v1/events") && stream === undefined) {
			return new Response(new ReadableStream<Uint8Array>({ start(ctrl) { stream = ctrl; } }), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}
		if (resetResponse && url.includes("/checkout/reset")) {
			return new Response(JSON.stringify(resetResponse), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return realFetch(input, init);
	}) as typeof fetch;

	try {
		await controller.fire("session_start");
		await waitFor(() => stream !== undefined);
		const enqueue = async (type: string, data: unknown) => {
			const frame = `event: ${type}\ndata: ${JSON.stringify({ type, data })}\n\n`;
			stream!.enqueue(encoder.encode(frame));
			await Bun.sleep(20);
		};
		await body({
			push: data => enqueue("controller_checkout_updated", data),
			pushInbox: updates => enqueue("inbox_unread_updated", { tower_id: controller.space, total: updates, updates, messages: 0, conditions: 0 }),
		});
	} finally {
		try { stream?.close(); } catch { /* already closed */ }
		globalThis.fetch = realFetch;
	}
}

afterEach(closeRigs);

describe("controller checkout notice", () => {
	test.each([
		{
			name: "1 commit behind",
			overrides: { behind: 1, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: `The default branch has moved: your checkout is 1 commit behind it. To update it, run \`flight { op: "reset" }\` once no subagent task is running; a reset permanently discards uncommitted changes and any commits in your checkout.`,
		},
		{
			name: "multiple commits behind",
			overrides: { behind: 3, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: `The default branch has moved: your checkout is 3 commits behind it. To update it, run \`flight { op: "reset" }\` once no subagent task is running; a reset permanently discards uncommitted changes and any commits in your checkout.`,
		},
		{
			name: "1 commit ahead only",
			overrides: { behind: 0, ahead: 1, head: HEAD_B, target: HEAD_A },
			expected: `Your checkout has 1 commit that is not on the default branch. A reset (\`flight { op: "reset" }\`) would permanently discard them along with any uncommitted changes.`,
		},
		{
			name: "multiple commits ahead only",
			overrides: { behind: 0, ahead: 2, head: HEAD_B, target: HEAD_A },
			expected: `Your checkout has 2 commits that are not on the default branch. A reset (\`flight { op: "reset" }\`) would permanently discard them along with any uncommitted changes.`,
		},
		{
			name: "ahead and behind",
			overrides: { behind: 2, ahead: 1, head: HEAD_A, target: HEAD_B },
			expected: `Your checkout has 1 commit that is not on the default branch and is 2 behind it. A reset (\`flight { op: "reset" }\`) would permanently discard them along with any uncommitted changes.`,
		},
		{
			name: "fetch_failed",
			overrides: { behind: 0, ahead: 0, head: HEAD_A, target: null, error_kind: "fetch_failed" as const },
			expected: "Could not fetch updates for your controller checkout.",
		},
		{
			name: "no_default_branch",
			overrides: { behind: 0, ahead: 0, head: HEAD_A, target: null, error_kind: "no_default_branch" as const },
			expected: "Could not determine the default branch for your controller checkout.",
		},
		{
			name: "checkout_unreadable",
			overrides: { behind: 0, ahead: 0, head: null, target: HEAD_B, error_kind: "checkout_unreadable" as const },
			expected: "Could not read your controller checkout.",
		},
		{
			name: "up-to-date sends no notice",
			overrides: { behind: 0, ahead: 0, head: HEAD_A, target: HEAD_A },
			expected: undefined,
		},
		{
			name: "foreign tower is ignored",
			overrides: { tower_id: "tw_0000000000000000", behind: 2, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: undefined,
		},
	])("notice text: $name", async ({ overrides, expected }) => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(makeEvent(controller.space, { seq: 1, ...overrides }));
			const notices = checkoutNotices(controller);
			if (expected === undefined) {
				expect(notices).toEqual([]);
			} else {
				expect(notices).toEqual([
					[{ customType: "airport.controller.checkout", content: expected, display: true, attribution: "agent" }, ASIDE_CUSTOM_DELIVERY],
				]);
			}
			expect(controller.sent).toEqual([]);
		});
	});

	test("one notice per run of failures, recovery to same move does not re-announce, new move or failure run announces", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(makeEvent(controller.space, { seq: 1, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Consecutive failures produce one notice without clearing last move.
			await push(makeEvent(controller.space, { seq: 2, head: HEAD_A, target: null, error_kind: "fetch_failed" }));
			await push(makeEvent(controller.space, { seq: 3, head: null, target: HEAD_B, error_kind: "checkout_unreadable" }));
			expect(checkoutNotices(controller)).toHaveLength(2);

			// Recovering to the same (head, target) ends the failure run without re-announcing the move.
			await push(makeEvent(controller.space, { seq: 4, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(2);

			// Next failure run and next distinct move each announce once.
			await push(makeEvent(controller.space, { seq: 5, head: HEAD_A, target: null, error_kind: "no_default_branch" }));
			expect(checkoutNotices(controller)).toHaveLength(3);
			await push(makeEvent(controller.space, { seq: 6, behind: 3, head: HEAD_A, target: HEAD_C }));
			expect(checkoutNotices(controller)).toHaveLength(4);
		});
	});

	test("same state restated sends nothing; after a server restart (equal or lower seq) a changed state announces; reset clears dedup", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const resetResp = {
			checkout_path: "/work/controller-checkout",
			launch_dir: "/work/repo",
			branch: "main",
			previous_head: HEAD_A,
			head: HEAD_B,
			discarded_tracked: 0,
			discarded_untracked: 0,
			discarded_commits: 0,
			text: "Controller checkout reset to main.",
		} satisfies ResetControllerCheckoutResponse;

		await withCheckoutSse(controller, async ({ push }) => {
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Same state restated (reconnect/resync/restart) sends nothing.
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			await push(makeEvent(controller.space, { seq: 2, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// After a server restart (equal or lower seq), a changed state is announced.
			await push(makeEvent(controller.space, { seq: 1, behind: 2, head: HEAD_A, target: HEAD_C }));
			expect(checkoutNotices(controller)).toHaveLength(2);

			// Reset clears moved dedup so a subsequent move announces again.
			const res = await controller.run("flight", { op: "reset" });
			expect(res.isError).toBeFalsy();
			await push(makeEvent(controller.space, { seq: 1, behind: 2, head: HEAD_A, target: HEAD_C }));
			expect(checkoutNotices(controller)).toHaveLength(3);
		}, resetResp);
	});

	test("/new (session_switch) re-announces the last known state once", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(makeEvent(controller.space, { seq: 5, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			await controller.fire("session_switch");
			expect(checkoutNotices(controller)).toHaveLength(2);

			// Same state restated after switch still sends nothing.
			await push(makeEvent(controller.space, { seq: 5, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(2);
		});
	});

	test("event during a turn is sent at once as an aside", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			controller.idle = () => false;
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);
			expect(activeTimers(controller)).toHaveLength(0);
		});
	});

	test("a sendMessage throw while idle retries once after AFTER_TURN_MS without tearing down the stream", async () => {
		const controller = await boot(CONTROLLER_ENV);
		let throwsLeft = 1;
		controller.onSendMessage = () => {
			if (throwsLeft-- > 0) throw new Error("host busy");
		};
		await withCheckoutSse(controller, async ({ push, pushInbox }) => {
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(0);
			expect(activeTimers(controller)).toHaveLength(1);

			// Single retry delivers once the timer fires while idle.
			activeTimers(controller)[0]!.run();
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Shared SSE stream remains alive for inbox events.
			await pushInbox(1);
			expect(controller.messages.some(m => (m[0] as { customType?: string }).customType === "airport.controller.unread")).toBe(true);
		});
	});

	test("a notice left pending by a throw during a turn re-arms while busy and delivers once idle after turn end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		let shouldThrow = true;
		controller.onSendMessage = () => {
			if (shouldThrow) throw new Error("host busy");
		};
		await withCheckoutSse(controller, async ({ push }) => {
			controller.idle = () => false;
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(0);

			// Timer fires while still busy -> re-arms without sending.
			shouldThrow = false;
			expect(activeTimers(controller)).toHaveLength(1);
			activeTimers(controller)[0]!.run();
			expect(checkoutNotices(controller)).toHaveLength(0);
			expect(activeTimers(controller)).toHaveLength(2);

			// Turn ends and session becomes idle -> re-armed timer fires and delivers.
			await controller.fire("agent_end", { messages: [] });
			controller.idle = () => true;
			activeTimers(controller).at(-1)!.run();
			expect(checkoutNotices(controller)).toHaveLength(1);
		});
	});

	test("session_shutdown with a notice pending clears timers and sends nothing later", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			controller.idle = () => false;
			await controller.fire("agent_end", { messages: [] });
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(activeTimers(controller)).toHaveLength(1);

			await controller.fire("session_shutdown");
			expect(activeTimers(controller)).toHaveLength(0);
			expect(checkoutNotices(controller)).toHaveLength(0);
		});
	});

	test("independent of flight watch 0, latest replaces pending, and error-free event drops deferred failure", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			const watchRes = await controller.run("flight", { op: "watch", seconds: 0 });
			expect(watchRes.isError).toBeFalsy();
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// During postTurn unwinding, latest notice replaces pending and error-free clears deferred failure.
			controller.idle = () => false;
			await controller.fire("agent_end", { messages: [] });
			await push(makeEvent(controller.space, { seq: 2, head: HEAD_A, target: null, error_kind: "fetch_failed" }));
			await push(makeEvent(controller.space, { seq: 3, behind: 0, ahead: 0, head: HEAD_B, target: HEAD_B }));
			controller.idle = () => true;
			for (const t of activeTimers(controller)) t.run();
			expect(checkoutNotices(controller)).toHaveLength(1);
		});
	});

	test("an up-to-date event after restart clears stale behind and failed state so /new stays quiet and a later failure run announces", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			await push(makeEvent(controller.space, { seq: 4, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// First observation after a server restart emits up-to-date (seq resets to 1).
			await push(makeEvent(controller.space, { seq: 1, behind: 0, ahead: 0, head: HEAD_B, target: HEAD_B }));
			await controller.fire("session_switch");
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Same for a remembered failure: up-to-date clears it so /new is silent and the next failure announces.
			await push(makeEvent(controller.space, { seq: 2, head: HEAD_B, target: null, error_kind: "fetch_failed" }));
			expect(checkoutNotices(controller)).toHaveLength(2);
			await push(makeEvent(controller.space, { seq: 1, behind: 0, ahead: 0, head: HEAD_B, target: HEAD_B }));
			await controller.fire("session_switch");
			expect(checkoutNotices(controller)).toHaveLength(2);
			await push(makeEvent(controller.space, { seq: 2, head: HEAD_B, target: null, error_kind: "fetch_failed" }));
			expect(checkoutNotices(controller)).toHaveLength(3);
		});
	});
});
