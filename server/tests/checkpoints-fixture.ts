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
		folder: placeKey,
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
	flightId: string,
	terminalKey: string,
	register = true,
	ompSessionId: string | null = null,
): Promise<{ token: string; key: string; flightId: string }> {
	const key = `${towerId}/${flightId}@${terminalKey}`;
	const putFlight = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${encodeURIComponent(flightId)}`, {
		method: "PUT",
		headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
		body: JSON.stringify({
			callsign: flightId,
			title: flightId,
			charter: "Work",
			terminal: terminalKey,
			launched: 1,
			repo: { key: "/work/project-a", label: "project-a", main: "/work/project-a" },
			copy: { kind: "full", path: `/tmp/wt-${flightId}`, branch: `wt/${flightId}`, base: "main" },
		}),
	});
	expect(putFlight.status).toBe(200);
	const fl = (await putFlight.json()) as { id: string };
	const minted = await mintTokenFile(srv, {
		role: "pilot",
		tower_id: towerId,
		flight_id: fl.id,
	});
	if (register) {
		await registerSession(srv, towerId, minted.token, key, terminalKey, ompSessionId);
	}
	return { token: minted.token, key, flightId: fl.id };
}

export function checkpointPayload(
	sessionKey: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		session_key: sessionKey,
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
	await registerSession(srv, towerId, ctrl.token, ctrlKey, ctrlTerminal, "omp-row-initial");
	return { home, srv, towerId, ctrlKey, ctrl: ctrl.token };
}
