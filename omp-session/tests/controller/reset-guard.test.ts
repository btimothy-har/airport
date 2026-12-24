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

const withResetStub = async (
	controller: Rig,
	fn: (stub: {
		seen: { url: string; method?: string; body?: BodyInit | null }[];
		reply: (handler: (init?: RequestInit) => Response | Promise<Response>) => void;
	}) => Promise<void>,
): Promise<void> => {
	const suffix = `/api/v1/machine/towers/${controller.space}/checkout/reset`;
	const realFetch = globalThis.fetch;
	const seen: { url: string; method?: string; body?: BodyInit | null }[] = [];
	let handler: (init?: RequestInit) => Response | Promise<Response> = () => jsonResponse(okResetBody);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith(suffix)) {
			seen.push({ url, method: init?.method, body: init?.body });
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
	test("posts to the checkout reset route with empty body when idle and allows non-task async jobs", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ seen }) => {
			const bashCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({ running: [{ id: "b1", type: "bash", label: "sleep" }] }),
			});
			const res = await controller.run("flight", { op: "reset", flight: "ignored" }, bashCtx);
			expect(res).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toEqual([
				{
					url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/checkout/reset`,
					method: "POST",
					body: undefined,
				},
			]);
		});
	});

	test("enforces strict mutual exclusion between reset and subagent tasks across async jobs, in-flight calls, concurrent resets, and lifecycle cleanup", async () => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ seen, reply }) => {
			const taskBlocked = refused("cannot reset the controller checkout while a subagent task is running; wait for it to finish and try again");

			// Async task job blocks reset without calling the server.
			const asyncTaskCtx = controller.ctx({
				getAsyncJobSnapshot: () => ({ running: [{ id: "j1", type: "task", label: "scout" }] }),
			});
			expect(await controller.run("flight", { op: "reset" }, asyncTaskCtx)).toEqual(taskBlocked);
			expect(seen).toHaveLength(0);

			// Non-main agent task calls do not block main reset.
			await controller.fire("tool_call", { toolName: "task", toolCallId: "sub-1", input: {} }, controller.ctx({ agent: { kind: "sub" } }));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(1);

			// Main-session task tool_call blocks reset until cleared by tool_result, agent_end, session_switch, or session_shutdown.
			for (const [event, payload] of [
				["tool_result", { toolName: "task", toolCallId: "tc-clear", input: {}, content: [], isError: false }],
				["agent_end", { willContinue: false }],
				["session_switch", { reason: "new" }],
				["session_shutdown", {}],
			] as const) {
				expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-clear", input: {} })).toBeUndefined();
				expect(await controller.run("flight", { op: "reset" })).toEqual(taskBlocked);
				await controller.fire(event, payload);
				expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			}
			expect(seen).toHaveLength(5);

			// While reset is in flight: main task tool_call is blocked (not tracked), subagent task is unaffected, concurrent reset is refused.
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
			expect(seen).toHaveLength(6);

			// Failure releases both the task block and the reset lock.
			gate.resolve(jsonResponse({ error: "fetch_failed", message: "git fetch failed: offline" }, 502));
			expect(await pending).toEqual(refused("git fetch failed: offline"));
			expect(await controller.fire("tool_call", { toolName: "task", toolCallId: "tc-after", input: {} })).toBeUndefined();
			await controller.fire("tool_result", { toolName: "task", toolCallId: "tc-after", input: {}, content: [], isError: false });
			reply(() => jsonResponse(okResetBody));
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
			expect(seen).toHaveLength(7);
		});
	});

	test.each([
		["401 unauthorized", 401, "unauthorized", "bad token", "the airport server refused this session's token"],
		["403 forbidden", 403, "forbidden", "controller token required", "controller token required"],
		["404 not_found", 404, "not_found", "tower sp1 not found", "tower sp1 not found"],
		["409 no_checkout", 409, "no_checkout", "tower has no controller checkout", "tower has no controller checkout"],
		["409 checkout_missing scrubbed", 409, "checkout_missing", "checkout path is missing\u0007", "checkout path is missing\uFFFD"],
		["409 subfolder_missing", 409, "subfolder_missing", "subfolder pkg missing in target", "subfolder pkg missing in target"],
		["502 fetch_failed scrubbed", 502, "fetch_failed", "git fetch failed: offline\u0007", "git fetch failed: offline\uFFFD"],
		["500 internal_error hidden", 500, "internal_error", "SECRET-RAW-500", "the airport server returned an error"],
	])("maps %s refusal with error hygiene", async (_label, status, error, message, expected) => {
		const controller = await boot(CONTROLLER_ENV);
		await withResetStub(controller, async ({ reply }) => {
			reply(() => jsonResponse({ error, message }, status));
			expect(await controller.run("flight", { op: "reset" })).toEqual(refused(expected));
		});
	});

	test("maps caller abort during reset to an explicit warning and releases the guard", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		await withResetStub(controller, async ({ reply }) => {
			reply(() => jsonResponse(okResetBody));
			const res = await tool.execute("call", { op: "reset" }, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({
				text: "the checkout reset was aborted; check your checkout state before trying again",
				isError: true,
			});
			expect(await controller.run("flight", { op: "reset" })).toEqual({ text: okResetBody.text, isError: undefined });
		});
	});
});
