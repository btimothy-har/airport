import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../../client/index.ts";
import { mintTokenFile } from "../../../testing/server.ts";
import { gitSandbox } from "../../../testing/world.ts";
import { ALPHA, FLIGHT_ENV, boot, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

async function until(what: string, holds: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	for (const end = Date.now() + timeoutMs; !(await holds()); await Bun.sleep(25)) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
	}
}

describe("flight registration retry on tick", () => {
	test("if registration fails once at session_start, the next footer tick registers and drains pending deliveries with no turn in between", async () => {
		const flight = await boot(FLIGHT_ENV);
		const srv = flight.server!.running;
		const alpha = await flight.server!.admin.agents.upsertFlight(flight.space, "a", {
			callsign: "a",
			title: "Alpha flight",
			charter: "work",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			terminal: "t7",
			launched: 1_000,
			copy: { path: flight.dir, branch: "wt/a", base: "main" },
		});
		const agentsRes = await fetch(`${srv.url}/api/v1/towers/${encodeURIComponent(flight.space)}/agents?kind=controller`, {
			headers: { authorization: `Bearer ${srv.humanToken}` },
		});
		const ctrlAgentId = ((await agentsRes.json()) as { agents: Array<{ id: string }> }).agents[0]!.id;
		const ctrlTok = await mintTokenFile(srv, { role: "controller", tower_id: flight.space, terminal_key: `controller:${flight.space}` });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrlTok.tokenFile });

		const realFetch = globalThis.fetch;
		let failedOnce = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (!failedOnce && init?.method === "POST" && url.endsWith(`/api/v1/towers/${flight.space}/sessions`)) {
				failedOnce = true;
				return new Response(JSON.stringify({ error: "internal", message: "transient" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				});
			}
			return realFetch(input, init);
		}) as typeof fetch;

		try {
			await flight.fire("session_start", {}, flight.ctx({ mode: "tui" }));
			expect(failedOnce).toBe(true);
		} finally {
			globalThis.fetch = realFetch;
		}

		// Post a delivery while the flight still has no registered agentId.
		const created = await ctrlClient.deliveries.create({
			tower_id: flight.space,
			recipient_agent_id: alpha.pilot_agent_id,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: ctrlAgentId,
			payload: "wake on tick",
			ttl_ms: 10_000,
		});
		expect(flight.sent).toEqual([]);

		// Fire the 60s footer tick with NO turn (no before_agent_start) in between.
		flight.footer[0]!.run();
		await until("delivery claimed and handed to omp after tick retry", () => flight.sent.length === 1);
		const row = await flight.server!.admin.deliveries.get(created.delivery.id);
		expect(row.state).toBe("claimed");
		expect(flight.sent[0]![0]).toContain("wake on tick");
	});
});
