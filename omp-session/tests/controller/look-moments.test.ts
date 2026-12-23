/**
 * Deterministic arrival-moment table for the controller's pushed-inbox notifier (`look.ts` + `updates.ts`).
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { unreadLine } from "../../controller/updates.ts";
import { CONTROLLER_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";
import { pilotClient, waitFor, waitForLive } from "./look-helpers.ts";

afterEach(closeRigs);
afterAll(closeRigs);

describe("the controller's pushed inbox notifier", () => {
	test.each([
		["just before a read", "before_read", 0],
		["between fetch and mark", "between_fetch_and_mark", 1],
		["just after mark, before the read response returns", "after_mark_before_response", 1],
		["just after mark, when server coalescing emits no SSE", "after_mark_coalesced", 1],
		["during the reply after the read", "during_reply", 1],
		["just after agent_end, before the session becomes idle", "after_agent_end_before_idle", 1],
		["just after the turn ends and the session is idle", "after_idle", 1],
	] as const)("delivers unread count when a pilot message arrives %s", async (_label, moment, expectedAfterTurn) => {
		const controller = await boot(CONTROLLER_ENV);
		// Real omp resolves pi.sendUserMessage at agent_end of the turn it starts.
		const pendingTurnResolvers: (() => void)[] = [];
		controller.deliver = () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			pendingTurnResolvers.push(resolve);
			return promise;
		};
		const finishTurn = async () => {
			await controller.fire("agent_end", { willContinue: false });
			while (pendingTurnResolvers.length) pendingTurnResolvers.shift()!();
			await Promise.resolve();
			await Promise.resolve();
		};

		const realFetch = globalThis.fetch;
		let dropSse = false;
		const sseTotals: number[] = [];
		const decoder = new TextDecoder();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const resp = await realFetch(input, init);
			if (!url.includes("/api/v1/events") || !resp.body) return resp;
			const filtered = resp.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, ctrl) {
						if (!dropSse) {
							const text = decoder.decode(chunk, { stream: true });
							for (const m of text.matchAll(/"total":(\d+)/g)) sseTotals.push(Number(m[1]));
							ctrl.enqueue(chunk);
						}
					},
				}),
			);
			return new Response(filtered, { status: resp.status, headers: resp.headers });
		}) as typeof fetch;

		try {
			await controller.fire("session_start");
			await waitForLive(controller);
			const pilot = await pilotClient(controller);
			const postMsg = (body: string) => pilot.messageBoard.createTopic(controller.space, { title: "Update", text: body });
			const waitSseTotal = async (expectedTotal: number, fromIndex: number) => {
				await waitFor(() => sseTotals.slice(fromIndex).includes(expectedTotal));
				// Allow the SSE stream reader loop to parse the enqueued chunk and invoke onUnreadCounts.
				await new Promise(resolve => setImmediate(resolve));
				await new Promise(resolve => setImmediate(resolve));
			};
			const postAndWaitSse = async (body: string, expectedTotal: number) => {
				const from = sseTotals.length;
				await postMsg(body);
				await waitSseTotal(expectedTotal, from);
			};
			const runArmedTimers = async () => {
				for (const timer of controller.delayed.filter(t => !t.cleared)) await timer.run();
			};

			if (moment === "after_agent_end_before_idle") {
				// A turn with no updates read ends: agent_end fires while isIdle() is still false.
				controller.idle = () => false;
				await controller.fire("before_agent_start", { systemPrompt: [] });
				await finishTurn();
				await postAndWaitSse("secret-late-msg", 1);
				expect(controller.sent).toEqual([]);
				controller.idle = () => true;
				await runArmedTimers();
				expect(controller.sent).toEqual([[unreadLine(1), { attribution: "agent" }]]);
				expect(controller.sent[0][0]).not.toContain("secret-late-msg");
				return;
			}

			// Message 1 arrives while idle and starts turn 1.
			await postMsg("secret-first-msg");
			await waitFor(() => controller.sent.length === 1);
			expect(controller.sent[0]).toEqual([unreadLine(1), { attribution: "agent" }]);
			controller.idle = () => false;
			await controller.fire("before_agent_start", { systemPrompt: [] });

			const sseWrappedFetch = globalThis.fetch;
			const interceptMark = (hook: (proceed: () => Promise<Response>) => Promise<Response>) => {
				let intercepted = false;
				globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (!intercepted && url.includes("/inbox/read")) {
						intercepted = true;
						return hook(() => sseWrappedFetch(input, init));
					}
					return sseWrappedFetch(input, init);
				}) as typeof fetch;
			};

			try {
				if (moment === "before_read") {
					await postAndWaitSse("secret-second-msg", 2);
					await controller.run("flight", { op: "updates" });
				} else if (moment === "between_fetch_and_mark") {
					interceptMark(async proceed => {
						await postAndWaitSse("secret-second-msg", 2);
						const from = sseTotals.length;
						const resp = await proceed();
						await waitSseTotal(1, from);
						return resp;
					});
					await controller.run("flight", { op: "updates" });
				} else if (moment === "after_mark_before_response") {
					interceptMark(async proceed => {
						const from0 = sseTotals.length;
						const resp = await proceed();
						await waitSseTotal(0, from0);
						await postAndWaitSse("secret-second-msg", 1);
						return resp;
					});
					await controller.run("flight", { op: "updates" });
				} else if (moment === "after_mark_coalesced") {
					dropSse = true;
					await controller.run("flight", { op: "updates" });
					await postMsg("secret-second-msg");
				} else if (moment === "during_reply") {
					const from0 = sseTotals.length;
					await controller.run("flight", { op: "updates" });
					await waitSseTotal(0, from0);
					await postAndWaitSse("secret-second-msg", 1);
				} else if (moment === "after_idle") {
					await controller.run("flight", { op: "updates" });
				}
			} finally {
				globalThis.fetch = sseWrappedFetch;
			}

			// Nothing delivered mid-turn.
			expect(controller.sent).toHaveLength(1);
			await finishTurn();
			controller.idle = () => true;
			if (moment === "after_idle") {
				await postMsg("secret-second-msg");
				await waitFor(() => controller.sent.length === 2);
				await runArmedTimers();
			} else {
				await runArmedTimers();
				if (expectedAfterTurn > 0) await waitFor(() => controller.sent.length === 2, 500);
			}

			if (expectedAfterTurn === 0) {
				expect(controller.sent).toHaveLength(1);
			} else {
				expect(controller.sent).toHaveLength(2);
				expect(controller.sent[1]).toEqual([unreadLine(expectedAfterTurn), { attribution: "agent" }]);
				expect(controller.sent[1][0]).not.toContain("secret-second-msg");
			}
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
