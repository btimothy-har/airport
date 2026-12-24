/**
 * Controller checkout notice tests (`omp-session/controller/checkout-notice.ts`):
 * exercises the controller extension's `controller_checkout_updated` SSE pipeline end to end.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ControllerCheckoutErrorKind, ControllerCheckoutUpdatedData, ResetControllerCheckoutResponse } from "../../../client/index.ts";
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
		branch: "main",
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
		capturedScope: () => string;
	}) => Promise<void>,
	resetResponse?: ResetControllerCheckoutResponse,
): Promise<void> {
	const realFetch = globalThis.fetch;
	const encoder = new TextEncoder();
	let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	let scopeParam = "";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.includes("/api/v1/events") && stream === undefined) {
			scopeParam = new URL(url).searchParams.get("scope") ?? "";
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
			capturedScope: () => scopeParam,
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
			expected: `Your checkout is 1 commit behind main; run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`,
		},
		{
			name: "multiple commits behind",
			overrides: { behind: 3, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: `Your checkout is 3 commits behind main; run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`,
		},
		{
			name: "ahead only (force-push backwards)",
			overrides: { behind: 0, ahead: 2, head: HEAD_B, target: HEAD_A },
			expected: `Your checkout is 2 commits ahead of main (default branch moved); run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`,
		},
		{
			name: "diverged (behind and ahead)",
			overrides: { behind: 2, ahead: 1, head: HEAD_A, target: HEAD_B },
			expected: `Your checkout has diverged from main (2 behind, 1 ahead); run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`,
		},
		{
			name: "missing branch falls back to default branch label",
			overrides: { branch: null, behind: 1, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: `Your checkout is 1 commit behind the default branch; run \`flight { op: "reset" }\` when no subagent tasks are running to update it.`,
		},
		{
			name: "up-to-date event sends no notice",
			overrides: { behind: 0, ahead: 0, head: HEAD_A, target: HEAD_A },
			expected: undefined,
		},
		{
			name: "event for another tower is ignored",
			overrides: { tower_id: "tw_0000000000000000", behind: 2, ahead: 0, head: HEAD_A, target: HEAD_B },
			expected: undefined,
		},
	])("moved-branch notice: $name", async ({ overrides, expected }) => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push, capturedScope }) => {
			expect(capturedScope().split(",")).toContain("controller_checkout_updated");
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

	test.each<{ kind: ControllerCheckoutErrorKind; expected: string }>([
		{ kind: "fetch_failed", expected: "Could not fetch updates for your controller checkout." },
		{ kind: "no_default_branch", expected: "Could not determine the default branch for your controller checkout." },
		{ kind: "checkout_unreadable", expected: "Could not read your controller checkout." },
	])("failure kind $kind sends one fixed notice per run without clearing last move", async ({ kind, expected }) => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			// Initial move announced once.
			await push(makeEvent(controller.space, { seq: 1, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Two consecutive failures produce only one notice.
			await push(makeEvent(controller.space, { seq: 2, behind: 0, head: kind === "checkout_unreadable" ? null : HEAD_A, target: kind === "checkout_unreadable" ? HEAD_B : null, error_kind: kind }));
			await push(makeEvent(controller.space, { seq: 3, behind: 0, head: null, target: null, error_kind: "fetch_failed" }));
			expect(checkoutNotices(controller)).toHaveLength(2);
			expect((checkoutNotices(controller)[1]![0] as { content: string }).content).toBe(expected);

			// Recovering to the exact same (head, target) ends the failure run without re-announcing the move.
			await push(makeEvent(controller.space, { seq: 4, behind: 2, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(2);

			// A later failure run announces again; a new target announces the new move.
			await push(makeEvent(controller.space, { seq: 5, behind: 0, head: HEAD_A, target: null, error_kind: kind }));
			expect(checkoutNotices(controller)).toHaveLength(3);
			await push(makeEvent(controller.space, { seq: 6, behind: 3, head: HEAD_A, target: HEAD_C }));
			expect(checkoutNotices(controller)).toHaveLength(4);
		});
	});

	test("drops restated events with seq <= lastSeq, keeps lastSeq across reset, and resets on session_switch", async () => {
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
			await push(makeEvent(controller.space, { seq: 10, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Restated snapshot with same or lower seq is ignored even with a different target.
			await push(makeEvent(controller.space, { seq: 10, behind: 2, head: HEAD_A, target: HEAD_C }));
			await push(makeEvent(controller.space, { seq: 9, behind: 2, head: HEAD_A, target: HEAD_C }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Successful flight reset clears moved dedup but keeps lastSeq so stale pre-reset events stay dropped.
			const res = await controller.run("flight", { op: "reset" });
			expect(res.isError).toBeFalsy();
			await push(makeEvent(controller.space, { seq: 10, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// A newer seq after reset announces even if (head, target) matches pre-reset state.
			await push(makeEvent(controller.space, { seq: 11, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(2);

			// session_switch resets lastSeq so a fresh stream snapshot starting at seq 1 announces.
			await controller.fire("session_switch");
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(3);
		}, resetResp);
	});

	test("a sendMessage throw keeps the notice pending without tearing down the SSE stream and delivers on next turn start", async () => {
		const controller = await boot(CONTROLLER_ENV);
		let shouldThrow = true;
		controller.onSendMessage = () => {
			if (shouldThrow) throw new Error("host busy");
		};
		await withCheckoutSse(controller, async ({ push, pushInbox }) => {
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(0);

			// Stream stays alive and delivers pending notice on next turn start once sendMessage succeeds.
			shouldThrow = false;
			await controller.fire("before_agent_start", { systemPrompt: [] });
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Subsequent inbox events on the same SSE stream still arrive.
			await pushInbox(2);
			expect(controller.messages.some(m => (m[0] as { customType?: string }).customType === "airport.controller.unread")).toBe(true);
		});
	});

	test("independent of flight watch 0 muting, defers during postTurn unwinding, and error-free event drops deferred failure", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withCheckoutSse(controller, async ({ push }) => {
			// Muting inbox notices via watch 0 does NOT mute checkout notices.
			const watchRes = await controller.run("flight", { op: "watch", seconds: 0 });
			expect(watchRes.isError).toBeFalsy();
			await push(makeEvent(controller.space, { seq: 1, behind: 1, head: HEAD_A, target: HEAD_B }));
			expect(checkoutNotices(controller)).toHaveLength(1);

			// Enter postTurn unwinding gap (agent_end fired, ctx.isIdle() still false).
			controller.idle = () => false;
			await controller.fire("agent_end", { messages: [] });
			await push(makeEvent(controller.space, { seq: 2, behind: 0, head: HEAD_A, target: null, error_kind: "fetch_failed" }));
			expect(checkoutNotices(controller)).toHaveLength(1);
			expect(activeTimers(controller).length).toBeGreaterThan(0);

			// An error-free up-to-date event during deferral drops the pending failure before timer fires.
			await push(makeEvent(controller.space, { seq: 3, behind: 0, ahead: 0, head: HEAD_B, target: HEAD_B }));
			controller.idle = () => true;
			for (const t of activeTimers(controller)) t.run();
			expect(checkoutNotices(controller)).toHaveLength(1);
		});
	});
});
