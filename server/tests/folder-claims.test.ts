import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

afterEach(cleanupTestServers);

interface ClaimBody {
	place_key: string;
	tower_id: string;
	token_id: string;
	claimed_at: number;
}

interface ConflictBody {
	error: string;
	message: string;
	claim: { place_key: string; tower_id: string; workspace_id: string | null };
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function createTower(url: string, humanToken: string, placeKey: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(humanToken), "content-type": "application/json" },
		body: JSON.stringify({ place_key: placeKey, folder: placeKey }),
	});
	expect(res.status).toBe(201);
	const { id } = (await res.json()) as { id: string };
	return id;
}

async function createFlight(url: string, humanToken: string, towerId: string, callsign: string, terminal: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(humanToken), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Flight ${callsign}`,
			charter: "Work",
			terminal,
			launched: 1000,
			repo: { key: `/work/${towerId}`, label: "repo", main: `/work/${towerId}` },
			copy: { kind: "full", path: `/work/${towerId}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	const body = (await res.json()) as { id: string };
	return body.id;
}

async function mintToken(
	url: string,
	humanToken: string,
	role: "controller" | "pilot",
	towerId: string,
	flightId?: string,
): Promise<{ tokenId: string; token: string }> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(humanToken), "content-type": "application/json" },
		body: JSON.stringify({
			role,
			tower_id: towerId,
			flight_id: flightId ?? null,
		}),
	});
	expect(res.status).toBe(201);
	const body = (await res.json()) as { token_id: string; token_file: string };
	return { tokenId: body.token_id, token: fs.readFileSync(body.token_file, "utf8").trim() };
}

async function listClaims(url: string, humanToken: string, placeKey?: string): Promise<ClaimBody[]> {
	const qs = placeKey === undefined ? "" : `?place_key=${encodeURIComponent(placeKey)}`;
	const res = await fetch(`${url}/api/v1/folder-claims${qs}`, { headers: bearer(humanToken) });
	expect(res.status).toBe(200);
	const body = (await res.json()) as { claims: ClaimBody[] };
	return body.claims;
}

describe("server folder claims", () => {
	test("two concurrent claims for the same folder race atomically: one wins 200 and the other gets 409 naming the holder", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const ctrl2 = await mintToken(srv.url, srv.humanToken, "controller", sp1);

		const [r1, r2] = await Promise.all([
			fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) }),
			fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl2.token) }),
		]);
		const statuses = [r1.status, r2.status].sort((a, b) => a - b);
		expect(statuses).toEqual([200, 409]);
		const winnerRes = r1.status === 200 ? r1 : r2;
		const loserRes = r1.status === 409 ? r1 : r2;
		const winner = (await winnerRes.json()) as ClaimBody;
		const loser = (await loserRes.json()) as ConflictBody;

		expect(winner.place_key).toBe("/work/repo");
		expect(winner.tower_id).toBe(sp1);
		expect([ctrl1.tokenId, ctrl2.tokenId]).toContain(winner.token_id);
		expect(loser.error).toBe("folder_claimed");
		expect(loser.message).toContain(winner.tower_id);
		expect(loser.message).not.toContain("(workspace ");
		expect(loser.claim).toEqual({ place_key: winner.place_key, tower_id: winner.tower_id, workspace_id: null });
		expect("token_id" in loser.claim).toBe(false);
		expect(await listClaims(srv.url, srv.humanToken, "/work/repo")).toEqual([winner]);
	});

	test("re-claiming with the same tower and controller token is idempotent and preserves claimed_at", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);

		const first = await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) });
		expect(first.status).toBe(200);
		const claim1 = (await first.json()) as ClaimBody;

		const second = await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) });
		expect(second.status).toBe(200);
		expect((await second.json()) as ClaimBody).toEqual(claim1);
	});

	test("claim enforces controller-only role, tower ownership, and 404 for unknown tower", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const sp2 = await createTower(srv.url, srv.humanToken, "/work/other");
		const f1Id = await createFlight(srv.url, srv.humanToken, sp1, "f1", "p1");
		const ctrl2 = await mintToken(srv.url, srv.humanToken, "controller", sp2);
		const pilot1 = await mintToken(srv.url, srv.humanToken, "pilot", sp1, f1Id);

		for (const [label, tok, tower] of [
			["human token", srv.humanToken, sp1],
			["pilot token", pilot1.token, sp1],
			["other tower controller", ctrl2.token, sp1],
		] as const) {
			const res = await fetch(`${srv.url}/api/v1/towers/${tower}/claim`, { method: "POST", headers: bearer(tok) });
			expect([label, res.status]).toEqual([label, 403]);
		}

		const missing = await fetch(`${srv.url}/api/v1/tokens`, {
			method: "POST",
			headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
			body: JSON.stringify({ role: "controller", tower_id: "sp-missing" }),
		});
		expect(missing.status).toBe(404);
	});

	test("listing folder claims is human-only and rejects an empty place_key query", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const f1Id = await createFlight(srv.url, srv.humanToken, sp1, "f1", "p1");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const pilot1 = await mintToken(srv.url, srv.humanToken, "pilot", sp1, f1Id);

		expect((await fetch(`${srv.url}/api/v1/folder-claims`, { headers: bearer(ctrl1.token) })).status).toBe(403);
		expect((await fetch(`${srv.url}/api/v1/folder-claims`, { headers: bearer(pilot1.token) })).status).toBe(403);
		expect((await fetch(`${srv.url}/api/v1/folder-claims?place_key=`, { headers: bearer(srv.humanToken) })).status).toBe(
			400,
		);
	});

	test("revoking a controller token atomically clears its folder claim and refuses subsequent claims with 401", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);

		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) })).status).toBe(
			200,
		);
		expect((await fetch(`${srv.url}/api/v1/tokens/${ctrl1.tokenId}`, { method: "DELETE", headers: bearer(srv.humanToken) })).status).toBe(
			204,
		);

		expect(await listClaims(srv.url, srv.humanToken, "/work/repo")).toEqual([]);

		const retry = await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) });
		expect(retry.status).toBe(401);
	});

	test("folder claims persist across a server restart on the same AIRPORT_SERVER_HOME", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const sp1 = await createTower(first.url, first.humanToken, "/work/repo");
		const ctrl1 = await mintToken(first.url, first.humanToken, "controller", sp1);
		const claimed = (await (
			await fetch(`${first.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) })
		).json()) as ClaimBody;

		await first.stop();
		const second = await startServer(home);
		expect(await listClaims(second.url, second.humanToken, "/work/repo")).toEqual([claimed]);
	});

	test("DELETE claim enforces CAS on expected_token_id, rejects empty expected_token_id, and allows controller self-release", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const sp2 = await createTower(srv.url, srv.humanToken, "/work/other");
		const f1Id = await createFlight(srv.url, srv.humanToken, sp1, "f1", "p1");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const ctrl1b = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const ctrl2 = await mintToken(srv.url, srv.humanToken, "controller", sp2);
		const pilot1 = await mintToken(srv.url, srv.humanToken, "pilot", sp1, f1Id);

		await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) });

		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "DELETE", headers: bearer(pilot1.token) })).status).toBe(
			403,
		);
		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "DELETE", headers: bearer(ctrl2.token) })).status).toBe(
			403,
		);
		expect(
			(
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim?expected_token_id=`, {
					method: "DELETE",
					headers: bearer(srv.humanToken),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim?expected_token_id=tok-other`, {
					method: "DELETE",
					headers: bearer(srv.humanToken),
				})
			).status,
		).toBe(204);
		expect(await listClaims(srv.url, srv.humanToken)).toHaveLength(1);

		expect(
			(
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim?expected_token_id=${encodeURIComponent(ctrl1.tokenId)}`, {
					method: "DELETE",
					headers: bearer(srv.humanToken),
				})
			).status,
		).toBe(204);
		expect(await listClaims(srv.url, srv.humanToken)).toEqual([]);

		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) })).status).toBe(
			200,
		);
		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "DELETE", headers: bearer(ctrl1.token) })).status).toBe(
			204,
		);
		expect((await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1b.token) })).status).toBe(
			200,
		);
	});

	test("POST /api/v1/towers refuses controller and pilot tokens with 403", async () => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const f1Id = await createFlight(srv.url, srv.humanToken, sp1, "f1", "p1");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const pilot1 = await mintToken(srv.url, srv.humanToken, "pilot", sp1, f1Id);

		for (const tok of [ctrl1.token, pilot1.token]) {
			const res = await fetch(`${srv.url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(tok), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/work/repo", folder: "/work/repo" }),
			});
			expect(res.status).toBe(403);
		}
	});

	test.each([
		["claim -> release -> second token claims", ["claim1", "release1", "claim2"], "ctrl2"],
		["claim -> revoke -> second token claims", ["claim1", "revoke1", "claim2"], "ctrl2"],
		["claim -> wrong CAS -> second token refused", ["claim1", "casWrong", "claim2"], "ctrl1"],
		["claim -> right CAS -> second token claims", ["claim1", "casRight", "claim2"], "ctrl2"],
	] as const)("lifecycle order maintains single-holder and CAS invariants: %s", async (_name, steps, expectedHolder) => {
		const srv = await startServer(mkHome());
		const sp1 = await createTower(srv.url, srv.humanToken, "/work/repo");
		const ctrl1 = await mintToken(srv.url, srv.humanToken, "controller", sp1);
		const ctrl2 = await mintToken(srv.url, srv.humanToken, "controller", sp1);

		for (const step of steps) {
			if (step === "claim1") {
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl1.token) });
			} else if (step === "claim2") {
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "POST", headers: bearer(ctrl2.token) });
			} else if (step === "release1") {
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim`, { method: "DELETE", headers: bearer(ctrl1.token) });
			} else if (step === "revoke1") {
				await fetch(`${srv.url}/api/v1/tokens/${ctrl1.tokenId}`, { method: "DELETE", headers: bearer(srv.humanToken) });
			} else if (step === "casWrong") {
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim?expected_token_id=tok-stale`, {
					method: "DELETE",
					headers: bearer(srv.humanToken),
				});
			} else if (step === "casRight") {
				await fetch(`${srv.url}/api/v1/towers/${sp1}/claim?expected_token_id=${encodeURIComponent(ctrl1.tokenId)}`, {
					method: "DELETE",
					headers: bearer(srv.humanToken),
				});
			}
		}

		const claims = await listClaims(srv.url, srv.humanToken);
		expect(claims).toHaveLength(1);
		expect(claims[0].token_id).toBe(expectedHolder === "ctrl1" ? ctrl1.tokenId : ctrl2.tokenId);
	});
});
