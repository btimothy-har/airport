import { afterEach, describe, expect, test } from "bun:test";
import {
	type ServerEvent,
	type SessionPresenceEventData,
	type SessionView,
	cleanupEventsTest,
	createTower,
	mkHome,
	openSse,
	putFlight,
	registerSession,
	startServer,
} from "./events-fixture.ts";

afterEach(cleanupEventsTest);

describe("events presence identity payloads", () => {
	test("pilot session_presence_updated carries opaque agent, session, and flight IDs alongside callsign on live and replayed SSE", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const tower = await createTower(first.url, first.auth, "pilot-ev");
		const flight = await putFlight(first.url, first.auth, tower.id, "hawk-7", "t9x2");

		const liveSse = await openSse(
			`${first.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			first.auth,
		);
		let liveEvent: ServerEvent;
		let session: SessionView;
		try {
			session = await registerSession(first.url, first.auth, tower.id, {
				agent_id: flight.pilot_agent_id,
				terminal: "t9x2",
				run_id: "custom_run_7",
			});
			const frame = await liveSse.nextEvent();
			expect(frame.event).toBe("session_presence_updated");
			liveEvent = frame.data!;
			const data = liveEvent.data as SessionPresenceEventData;
			expect(liveEvent.type).toBe("session_presence_updated");
			expect(liveEvent.tower_id).toBe(tower.id);
			expect(data.agent_id).toBe(flight.pilot_agent_id);
			expect(data.agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
			expect(data.session_id).toBe(session.id);
			expect(data.session_id).toMatch(/^run_[0-9a-f]{16}$/);
			expect(data.flight_id).toBe(flight.id);
			expect(data.flight_id).toMatch(/^fl_[0-9a-f]{16}$/);
			expect(data.callsign).toBe("hawk-7");
			expect(data.flight_id).not.toBe(data.callsign);
			expect(data.agent_id).not.toBe(data.terminal);
			expect(data.presence).toBe("live");
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(
			`${second.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			{ ...second.auth, "Last-Event-ID": "0" },
		);
		try {
			const frame = await replay.nextEvent();
			expect(frame.id).toBe(String(liveEvent.id));
			expect(frame.event).toBe("session_presence_updated");
			expect(frame.data).toEqual(liveEvent);
		} finally {
			replay.close();
		}
	});

	test("controller session_presence_updated carries controller agent_id and session_id and omits flight fields", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const tower = await createTower(first.url, first.auth, "ctrl-ev");

		const liveSse = await openSse(
			`${first.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			first.auth,
		);
		let liveEvent: ServerEvent;
		try {
			const ctrlAgentsRes = await fetch(`${first.url}/api/v1/towers/${tower.id}/agents?kind=controller`, { headers: first.auth });
			const ctrlAgents = (await ctrlAgentsRes.json()) as { agents: Array<{ id: string }> };
			const session = await registerSession(first.url, first.auth, tower.id, { agent_id: ctrlAgents.agents[0]!.id, terminal: "t1x1" });
			const frame = await liveSse.nextEvent();
			liveEvent = frame.data!;
			const data = liveEvent.data as SessionPresenceEventData;
			expect(data.agent_id).toBe(session.agent_id);
			expect(data.agent_id).toMatch(/^ag_[0-9a-f]{16}$/);
			expect(data.session_id).toBe(session.id);
			expect(data.session_id).toMatch(/^run_[0-9a-f]{16}$/);
			expect("flight_id" in data).toBe(false);
			expect("callsign" in data).toBe(false);
			expect(data.presence).toBe("live");
		} finally {
			liveSse.close();
		}

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const replay = await openSse(
			`${second.url}/api/v1/events?tower_id=${tower.id}&scope=session_presence_updated`,
			{ ...second.auth, "Last-Event-ID": "0" },
		);
		try {
			const frame = await replay.nextEvent();
			expect(frame.data).toEqual(liveEvent);
		} finally {
			replay.close();
		}
	});
});
