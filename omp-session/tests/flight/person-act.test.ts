import { afterEach, describe, expect, mock, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";

// Host server tests run without `@oh-my-pi/*` view packages installed; stand in the two TUI view imports before loading the entry module.
mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));

const { default: flightplanEntry, createPersonPlanAct } = await import("../../flight/index.ts");
afterEach(cleanupTestServers);

function makeFakePi() {
	const commands = new Map<string, (args: string, ctx: { ui: { notify: (msg: string, level?: string) => void } }) => Promise<void>>();
	const tools = new Map<string, (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>>();
	const pi = {
		zod: {
			object: () => ({ passthrough: () => ({}) }),
			string: () => ({}),
			enum: () => ({}),
			array: () => ({}),
			number: () => ({}),
		},
		registerCommand: (name: string, def: { handler: (args: string, ctx: { ui: { notify: (msg: string, level?: string) => void } }) => Promise<void> }) => {
			commands.set(name, def.handler);
		},
		registerTool: (def: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> }) => {
			tools.set(def.name, def.execute);
		},
		on: () => {},
		sendUserMessage: () => {},
	} as unknown as ExtensionAPI;
	return { pi, commands, tools };
}

describe("person /flightplan resume and stop against a real airport-server", () => {
	test("person resume and stop succeed on a held flight when AIRPORT_FLIGHT_ID is set, and a session without AIRPORT_FLIGHT_ID refuses plainly", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo", folder: "/work/repo", label: "repo" });
		const flight = await human.agents.upsertFlight(tower.id, "owl-1", {
			callsign: "owl-1",
			title: "Plan ops",
			charter: "c",
			repo: { key: "/work/repo", label: "repo", main: "/work/repo" },
			terminal: "t1",
			launched: 1_000,
			copy: { kind: "full", path: "/work/wt-owl", branch: "wt/owl-1", base: "main" },
		});
		const pilotMint = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: flight.id });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotMint.tokenFile });

		// File a plan, start its step, and ask to drop the open step so the plan enters `held`.
		const filed = await pilot.plans.createFlight({
			flight_id: flight.id,
			base: "origin/main",
			objectives: ["Verify person resume and stop"],
			tickets: [],
			steps: [
				{ id: "build", kind: "build", goal: "g1", criteria: ["c1"] },
				{ id: "research", kind: "research", goal: "g2", criteria: ["c2"] },
			],
		});
		await pilot.plans.startStep(filed.id, "build");
		const held = await pilot.plans.act(filed.id, {
			by: "pilot",
			act: { op: "drop", id: "build", reason: "need person decision" },
		});
		expect(held.state).toBe("held");
		expect(held.holds).toBe(1);

		const personAct = createPersonPlanAct({
			[SERVER_URL_FILE_ENV]: srv.urlFile,
			[ADMIN_TOKEN_FILE_ENV]: srv.humanTokenFile,
		});

		// Person resume (refuse the drop request on a held flight) succeeds via opaque flight.id.
		const resumed = await personAct({
			op: "resume",
			flightId: flight.id,
			holds: held.holds,
			words: "keep the build step",
		});
		expect("why" in resumed).toBe(false);
		const afterResume = await human.plans.getByFlight(flight.id);
		expect(afterResume?.state).toBe("active");

		// Person stop succeeds via opaque flight.id.
		const stopped = await personAct({
			op: "stop",
			flightId: flight.id,
			reason: "done testing",
		});
		expect("why" in stopped).toBe(false);
		const afterStop = await human.plans.getByFlight(flight.id);
		expect(afterStop?.state).toBe("ended");

		// A session without AIRPORT_FLIGHT_ID registers a plain refusal with no fallback to AIRPORT_FLIGHT.
		const savedEnv = { ...process.env };
		try {
			delete process.env.AIRPORT_PID;
			delete process.env.AIRPORT_FLIGHT_ID;
			process.env.AIRPORT_ROLE = "flight";
			process.env.AIRPORT_HOME = home;
			process.env.AIRPORT_SPACE = tower.id;
			process.env.AIRPORT_FLIGHT = "owl-1";
			process.env.HC_TERMINAL_ID = "t1";
			process.env[SERVER_URL_FILE_ENV] = srv.urlFile;
			process.env[TOKEN_FILE_ENV] = pilotMint.tokenFile;

			const fake = makeFakePi();
			flightplanEntry(fake.pi);

			const notices: string[] = [];
			await fake.commands.get("flightplan")!("status", {
				ui: { notify: msg => notices.push(msg) },
			});
			expect(notices).toEqual(["this session has no flight id (AIRPORT_FLIGHT_ID is not set): start the flight again"]);

			const toolRes = await fake.tools.get("flightplan")!("tc1", { op: "status" });
			expect(toolRes.isError).toBe(true);
			expect(toolRes.content[0]!.text).toContain("start the flight again");
		} finally {
			for (const k of Object.keys(process.env)) {
				if (!(k in savedEnv)) delete process.env[k];
			}
			Object.assign(process.env, savedEnv);
		}
	});
});
