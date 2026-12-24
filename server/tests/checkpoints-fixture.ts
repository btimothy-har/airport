import { expect } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { mintTokenFile, mkHome, type RunningServer, startServer } from "../../testing/server.ts";

export type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
export type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
export type ErrorResponse = components["schemas"]["ErrorResponse"];

export const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

export async function postJson<T = unknown>(
	url: string,
	endpoint: string,
	tok: string | null,
	body: Record<string, unknown>,
): Promise<{ res: Response; body: T }> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (tok !== null) headers.authorization = `Bearer ${tok}`;
	const res = await fetch(`${url}${endpoint}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	return { res, body: (await res.json()) as T };
}

export async function getJson<T = unknown>(
	url: string,
	endpoint: string,
	tok: string | null,
): Promise<{ res: Response; body: T }> {
	const res = await fetch(`${url}${endpoint}`, {
		headers: tok === null ? {} : bearer(tok),
	});
	return { res, body: (await res.json()) as T };
}

export function postCheckpoint<T = CompactionCheckpoint>(
	srv: RunningServer,
	towerId: string,
	tok: string | null,
	body: Record<string, unknown>,
) {
	return postJson<T>(srv.url, `/api/v1/towers/${towerId}/checkpoints`, tok, body);
}

export function getCheckpoints<T = CompactionCheckpointListResponse>(
	srv: RunningServer,
	towerId: string,
	tok: string | null,
	suffix = "",
) {
	return getJson<T>(srv.url, `/api/v1/towers/${towerId}/checkpoints${suffix}`, tok);
}

export async function createTower(srv: RunningServer, placeKey: string): Promise<string> {
	const { res, body } = await postJson<{ id: string }>(srv.url, "/api/v1/towers", srv.humanToken, {
		place_key: placeKey,
	});
	expect(res.status).toBe(201);
	return body.id;
}

export async function registerSession(
	srv: RunningServer,
	towerId: string,
	tok: string,
	key: string,
	terminal: string,
	ompSessionId: string | null = null,
	runId?: string,
) {
	const { res } = await postJson(srv.url, `/api/v1/towers/${towerId}/sessions`, tok, {
		key,
		terminal,
		omp_session_id: ompSessionId,
		...(runId ? { run_id: runId } : {}),
	});
	expect(res.status).toBe(201);
}

export async function mintPilot(
	srv: RunningServer,
	towerId: string,
	callsign: string,
	terminalKey: string,
	register = true,
	ompSessionId: string | null = null,
): Promise<{ token: string; key: string; flightId: string; agentId: string; sessionId: string | null }> {
	const key = `${towerId}/${callsign}@${terminalKey}`;
	const putFlight = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, {
		method: "POST",
		headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: callsign,
			charter: "Work",
			terminal: terminalKey,
			launched: 1,
			repo: { key: "/work/project-a", label: "project-a", main: "/work/project-a" },
			copy: { kind: "full", path: `/tmp/wt-${callsign}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(putFlight.status).toBe(201);
	const fl = (await putFlight.json()) as { id: string; pilot_agent_id: string };
	const minted = await mintTokenFile(srv, {
		role: "pilot",
		tower_id: towerId,
		flight_id: fl.id,
	});
	let sessionId: string | null = null;
	if (register) {
		const { res, body } = await postJson<{ id: string }>(srv.url, `/api/v1/towers/${towerId}/sessions`, minted.token, {
			key,
			terminal: terminalKey,
			omp_session_id: ompSessionId,
		});
		expect(res.status).toBe(201);
		sessionId = body.id;
	}
	return { token: minted.token, key, flightId: fl.id, agentId: fl.pilot_agent_id, sessionId };
}

export function checkpointPayload(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		compaction_entry_id: "entry-1",
		reason: "threshold",
		tokens_before: 25000,
		summary: "Detailed summary",
		...overrides,
	};
}

export async function setupTower(placeKey = "/work/project-a") {
	const home = mkHome();
	const srv = await startServer(home);
	const towerId = await createTower(srv, placeKey);
	const ctrlKey = `controller:${towerId}`;
	const ctrlTerminal = `controller:${towerId}`;
	const ctrl = await mintTokenFile(srv, {
		role: "controller",
		tower_id: towerId,
		flight_id: null,
	});
	const { res: regRes, body: sess } = await postJson<{ id: string; agent_id: string }>(
		srv.url,
		`/api/v1/towers/${towerId}/sessions`,
		ctrl.token,
		{
			key: ctrlKey,
			terminal: ctrlTerminal,
			omp_session_id: "omp-row-initial",
		},
	);
	expect(regRes.status).toBe(201);
	return { home, srv, towerId, ctrlKey, ctrl: ctrl.token, ctrlAgentId: sess.agent_id, ctrlSessionId: sess.id };
}
