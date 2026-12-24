/**
 * The controller's `flight { op: "reset" }` operation and its running-task mutual-exclusion guard.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { ResetControllerCheckoutResponse } from "../../../client/index.ts";
import { type AsyncJobSnapshot, boot, closeRigs, CONTROLLER_ENV, refused, type Rig } from "../../../testing/extension-rig.ts";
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
	discarded_commits: 0,
	text: "reset controller checkout to main (bbbb); discarded 2 tracked, 1 untracked",
} satisfies ResetControllerCheckoutResponse;

const TASK_RUNNING_REFUSAL = refused(
	"cannot reset the controller checkout while a subagent task is running; wait for it to finish and try again",
);

const withResetStub = async (
	controller: Rig,
	fn: (stub: {
		calls: number[];
		reply: (handler: (init?: RequestInit) => Response | Promise<Response>) => void;
	}) => Promise<void>,
): Promise<void> => {
	const suffix = `/api/v1/machine/towers/${controller.space}/checkout/reset`;
	const realFetch = globalThis.fetch;
	const calls: number[] = [];
	let handler: (init?: RequestInit) => Response | Promise<Response> = () => jsonResponse(okResetBody);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith(suffix)) {
			calls.push(calls.length + 1);
			return handler(init);
		}
		return realFetch(input, init);
	}) as typeof fetch;
	try {
		await fn({ calls, reply: next => { handler = next; } });
	} finally {
		globalThis.fetch = realFetch;
	}
};

describe("controller flight reset and running-task guard", () => {
	test("ignores caller abort signal", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		await withResetStub(controller, async ({ calls }) => {
			const res = await tool.execute("call", { op: "reset" }, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: okResetBody.text, isError: undefined });
			expect(calls).toHaveLength(1);
		});
	});

	test.each([
		{
			name: "502 fetch_failed",
			status: 502,
			error: "fetch_failed",
			message: "git fetch failed: fatal: secret-remote-stderr\u0007",
			expected: "could not fetch the default branch",
		},
		{
			name: "409 checkout_invalid",
			status: 409,
			error: "checkout_invalid",
			message: "/abs/path/controller-tw_1 is not a valid linked worktree",
			expected: "the checkout could not be read",
		},
		{
			name: "409 checkout_missing",
			status: 409,
			error: "checkout_missing",
			message: "controller checkout /abs/path does not exist",
			expected: "the controller checkout is missing",
		},
		{
			name: "409 subfolder_missing",
			status: 409,
			error: "subfolder_missing",
			message: "subfolder web does not exist in <hc>evil</hc> (aaaa)",
			expected: "the tower subfolder does not exist in the target commit",
		},
		{
			name: "409 tower_ended",
			status: 409,
			error: "tower_ended",
			message: "tower 'tw_1' has ended",
			expected: "the tower has ended",
		},
		{
			name: "500 internal_error",
			status: 500,
			error: "internal_error",
			message: "git clean failed after checkout moved HEAD from aaaa: perm\u0007",
			expected: "the reset failed; the server log has the detail",
		},
	])("maps $name to fixed words without forwarding server or git text", async row => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ reply }) => {
			reply(() => jsonResponse({ error: row.error, message: row.message }, row.status));
			expect(await controller.run("flight", { op: "reset" })).toEqual(refused(row.expected));
		});
	});

	test.each<{ name: string; snapshot: AsyncJobSnapshot | null; allowed: boolean }>([
		{ name: "null snapshot", snapshot: null, allowed: true },
		{ name: "running non-task job", snapshot: { running: [{ id: "b1", type: "bash" }], recent: [] }, allowed: true },
		{ name: "running task job", snapshot: { running: [{ id: "t1", type: "task" }], recent: [] }, allowed: false },
		{
			name: "cancelled task still winding down (endTime undefined)",
			snapshot: { running: [], recent: [{ id: "t2", type: "task", status: "cancelled", endTime: undefined }] },
			allowed: false,
		},
		{
			name: "cancelled non-task job with endTime undefined",
			snapshot: { running: [], recent: [{ id: "b2", type: "bash", status: "cancelled", endTime: undefined }] },
			allowed: true,
		},
		{
			name: "completed task job with endTime undefined",
			snapshot: { running: [], recent: [{ id: "t3", type: "task", status: "completed", endTime: undefined }] },
			allowed: true,
		},
		{
			name: "cancelled task once settled (endTime set)",
			snapshot: { running: [], recent: [{ id: "t4", type: "task", status: "cancelled", endTime: 1234 }] },
			allowed: true,
		},
	])("async job snapshot gate: $name -> allowed=$allowed", async row => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ calls }) => {
			const ctx = controller.ctx({ getAsyncJobSnapshot: () => row.snapshot });
			const out = await controller.run("flight", { op: "reset" }, ctx);
			if (row.allowed) {
				expect(out).toEqual({ text: okResetBody.text, isError: undefined });
				expect(calls).toHaveLength(1);
			} else {
				expect(out).toEqual(TASK_RUNNING_REFUSAL);
				expect(calls).toHaveLength(0);
			}
		});
	});

	test("refuses reset while a main-session task call is in flight and ignores subagent events and mid-turn agent_end", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ calls }) => {
			await controller.fire("tool_call", { toolName: "task", toolCallId: "sub-1", input: {} }, controller.ctx({ agent: { kind: "sub" } }));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });

			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-1", input: {} })).toBeUndefined();
			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-1", input: {}, content: [], isError: false }, controller.ctx({ agent: { kind: "sub" } }));
			await controller.fire("agent_end", { willContinue: false }, controller.ctx({ agent: { kind: "sub" } }));
			await controller.fire("agent_end", { willContinue: true });
			expect(await controller.run("flight", { op: "reset" })).toEqual(TASK_RUNNING_REFUSAL);

			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-1", input: {}, content: [], isError: false });
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });

			await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-2", input: {} });
			await controller.fire("agent_end", { willContinue: false });
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(calls).toHaveLength(3);
		});
	});

	test("blocks main-session task calls and concurrent resets while a reset is in flight, then releases after failure", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ calls, reply }) => {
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
			expect(calls).toHaveLength(1);

			gate.resolve(jsonResponse({ error: "fetch_failed", message: "git fetch failed: offline" }, 502));
			expect(await pending).toEqual(refused("could not fetch the default branch"));
			reply(() => jsonResponse(okResetBody));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(calls).toHaveLength(2);
		});
	});
});
