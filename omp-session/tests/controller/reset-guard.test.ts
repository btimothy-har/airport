/**
 * The controller's `flight { op: "reset" }` operation and its running-task mutual-exclusion guard.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { boot, closeRigs, CONTROLLER_ENV, refused, type Rig } from "../../../testing/extension-rig.ts";
import { gitSandbox } from "../../../testing/world.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

const jsonResponse = (body: object, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const okResetBody = {
	checkout_path: "/wt/controller-sp1",
	launch_dir: "/wt/controller-sp1",
	branch: "main",
	previous_head: "aaaa",
	head: "bbbb",
	discarded_tracked: 2,
	discarded_untracked: 1,
	text: "reset controller checkout to main (bbbb); discarded 2 tracked, 1 untracked",
};

const TASK_RUNNING_REFUSAL = refused(
	"cannot reset the controller checkout while a subagent task is running; wait for it to finish and try again",
);

const withResetStub = async (
	controller: Rig,
	fn: (stub: {
		seen: { url: string; method?: string; body?: BodyInit | null; aborted?: boolean }[];
		reply: (handler: (init?: RequestInit) => Response | Promise<Response>) => void;
	}) => Promise<void>,
): Promise<void> => {
	const suffix = `/api/v1/machine/towers/${controller.space}/checkout/reset`;
	const realFetch = globalThis.fetch;
	const seen: { url: string; method?: string; body?: BodyInit | null; aborted?: boolean }[] = [];
	let handler: (init?: RequestInit) => Response | Promise<Response> = () => jsonResponse(okResetBody);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith(suffix)) {
			seen.push({ url, method: init?.method, body: init?.body, aborted: init?.signal?.aborted });
			return handler(init);
		}
		return realFetch(input, init);
	}) as typeof fetch;
	try {
		await fn({ seen, reply: next => { handler = next; } });
	} finally {
		globalThis.fetch = realFetch;
	}
};

describe("controller flight reset and running-task guard", () => {
	test("posts with empty body, ignores caller abort, allows non-task async jobs, and preserves scrubbed fetch_failed refusal", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		await withResetStub(controller, async ({ seen, reply }) => {
			const bashCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({ running: [{ id: "b1", type: "bash", label: "sleep" }], recent: [] }),
			});
			const res = await tool.execute("call", { op: "reset", flight: "ignored" }, AbortSignal.abort(), undefined, bashCtx);
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toEqual([
				{
					url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/checkout/reset`,
					method: "POST",
					body: undefined,
					aborted: false,
				},
			]);

			reply(() => jsonResponse({ error: "fetch_failed", message: "git fetch failed: offline\u0007" }, 502));
			expect(await controller.run("flight", { op: "reset" })).toEqual(refused("git fetch failed: offline\uFFFD"));
		});
	});

	test("refuses reset while an async task job is running or cancelled and still winding down, and allows once settled", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ seen }) => {
			const runningCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({ running: [{ id: "j1", type: "task", label: "scout" }], recent: [] }),
			});
			expect(await controller.run("flight", { op: "reset" }, runningCtx)).toEqual(TASK_RUNNING_REFUSAL);

			const windingDownCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({
					running: [],
					recent: [{ id: "j2", type: "task", status: "cancelled", label: "scout", endTime: undefined }],
				}),
			});
			expect(await controller.run("flight", { op: "reset" }, windingDownCtx)).toEqual(TASK_RUNNING_REFUSAL);
			expect(seen).toHaveLength(0);

			const settledCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({
					running: [],
					recent: [{ id: "j2", type: "task", status: "cancelled", label: "scout", endTime: 1234 }],
				}),
			});
			expect(await controller.run("flight", { op: "reset" }, settledCtx)).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(1);
		});
	});

	test("refuses reset while a main-session task call is in flight and ignores subagent events and mid-turn agent_end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ seen }) => {
			// Subagent task call does not block main reset.
			await controller.fire("tool_call", { toolName: "task", toolCallId: "sub-1", input: {} }, controller.ctx({ agent: { kind: "sub" } }));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(1);

			// Main-session task call blocks reset; subagent tool_result, subagent agent_end, and mid-turn agent_end do not unblock it.
			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-1", input: {} })).toBeUndefined();
			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-1", input: {}, content: [], isError: false }, controller.ctx({ agent: { kind: "sub" } }));
			await controller.fire("agent_end", { willContinue: false }, controller.ctx({ agent: { kind: "sub" } }));
			await controller.fire("agent_end", { willContinue: true });
			expect(await controller.run("flight", { op: "reset" })).toEqual(TASK_RUNNING_REFUSAL);
			expect(seen).toHaveLength(1);

			// Main tool_result unblocks reset.
			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-1", input: {}, content: [], isError: false });
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(2);

			// Main turn-ending agent_end also clears in-flight task calls.
			await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-2", input: {} });
			await controller.fire("agent_end", { willContinue: false });
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(3);
		});
	});

	test("blocks main-session task calls and concurrent resets while a reset is in flight, then releases after failure", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ seen, reply }) => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<Response>();
			reply(() => {
				entered.resolve();
				return gate.promise;
			});
			const pending = controller.run("flight", { op: "reset" });
			await entered.promise;

			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-blocked", input: {} })).toEqual({
				block: true,
				reason: "cannot start a subagent task while the controller checkout is resetting",
			});
			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "sub-2", input: {} }, controller.ctx({ agent: { kind: "sub" } }))).toBeUndefined();
			expect(await controller.run("flight", { op: "reset" })).toEqual(refused("a controller checkout reset is already in progress"));
			expect(seen).toHaveLength(1);

			gate.resolve(jsonResponse({ error: "fetch_failed", message: "git fetch failed: offline" }, 502));
			expect(await pending).toEqual(refused("git fetch failed: offline"));
			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-after", input: {} })).toBeUndefined();
			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-after", input: {}, content: [], isError: false });
			reply(() => jsonResponse(okResetBody));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(2);
		});
	});
});
