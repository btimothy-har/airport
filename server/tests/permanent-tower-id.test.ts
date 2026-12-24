import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, testServerEnv } from "../../testing/server.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? resolve(import.meta.dir, "../../target/debug/airport-server");

afterEach(cleanupTestServers);

test("creating a tower always mints an ID, refuses requests carrying id, and enforces unique active places", async () => {
	const { url, humanToken } = await startServer(mkHome());
	const hdrs = { authorization: `Bearer ${humanToken}`, "content-type": "application/json" };
	const create = (place: string, fields: Record<string, unknown> = {}) =>
		fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: hdrs,
			body: JSON.stringify({ place_key: place, ...fields }),
		});

	const created = await create("/work/project");
	expect(created.status).toBe(201);
	const tower = (await created.json()) as { id: string; ended_at: number | null };
	expect(tower.id).toMatch(/^tw_[0-9a-f]{16}$/);
	expect(tower.ended_at).toBeNull();

	const samePlace = await create("/work/project");
	expect(samePlace.status).toBe(409);
	expect(await samePlace.json()).toHaveProperty("message", "an active tower already exists for place '/work/project'");

	for (const id of [tower.id, "sp-explicit", null]) {
		const refused = await create("/work/with-id", { id });
		expect(refused.status).toBe(400);
		const err = (await refused.json()) as { error: string; message: string };
		expect(err.error).toBe("bad_request");
		expect(err.message).toContain("unknown field `id`");
	}

	const other = await create("/work/another");
	expect(other.status).toBe(201);
	const otherTower = (await other.json()) as { id: string };
	expect(otherTower.id).toMatch(/^tw_[0-9a-f]{16}$/);
	expect(otherTower.id).not.toBe(tower.id);

	const listed = (await (await fetch(`${url}/api/v1/towers`, { headers: hdrs })).json()) as { towers: Array<{ id: string }> };
	expect(listed.towers.map(t => t.id).sort()).toEqual([tower.id, otherTower.id].sort());
});

test("create tower rejects '.', '..', padded dots, and backslashes in workspace_id while allowing non-traversal dots", async () => {
	const { url, humanToken } = await startServer(mkHome());
	const hdrs = { authorization: `Bearer ${humanToken}`, "content-type": "application/json" };
	const postTower = (body: Record<string, unknown>) =>
		fetch(`${url}/api/v1/towers`, { method: "POST", headers: hdrs, body: JSON.stringify(body) });

	for (const workspace_id of [".", "..", " . ", " .. ", "a\\b", "\\"]) {
		const res = await postTower({ place_key: "/work/bad-ws", workspace_id });
		expect(res.status).toBe(400);
		const err = (await res.json()) as { error: string };
		expect(err.error).toBe("bad_request");
	}
	const before = (await (await fetch(`${url}/api/v1/towers`, { headers: hdrs })).json()) as { towers: unknown[] };
	expect(before.towers).toEqual([]);

	const ok = await postTower({ place_key: "/work/dot-ok", workspace_id: "ws.1" });
	expect(ok.status).toBe(201);
	const after = (await (await fetch(`${url}/api/v1/towers`, { headers: hdrs })).json()) as { towers: Array<{ workspace_id: string | null }> };
	expect(after.towers.map(t => t.workspace_id)).toEqual(["ws.1"]);
});

async function workspaceFixture() {
	const server = await startServer(mkHome());
	function request(path: string, method = "GET", body?: object, token = server.humanToken) {
		return fetch(`${server.url}/api/v1${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}
	return {
		server, request,
		create: (slug: string, workspace_id?: string | null, place = `/work/${slug}`) =>
			request("/towers", "POST", { place_key: place, workspace_id }),
		patch: (id: string, body: object, token?: string) => request(`/towers/${id}`, "PATCH", body, token),
		mint: async (role: "controller" | "pilot", tower_id: string, existingFlightId?: string) => {
			let flightId = existingFlightId ?? "owl-1";
			if (role === "pilot" && !existingFlightId) {
				const r = await request(`/towers/${tower_id}/flights`, "POST", {
					callsign: flightId, title: flightId, charter: "c", terminal: "terminal", launched: 1000,
					repo: { key: `/work/${tower_id}`, label: "repo", main: `/work/${tower_id}` },
					copy: { kind: "full", path: `/work/${tower_id}/wt`, branch: `wt/${flightId}`, base: "main" },
				});
				expect(r.status).toBe(201);
				const body = (await r.json()) as { id: string };
				flightId = body.id;
			}
			return mintTokenFile(server, { role, tower_id, flight_id: role === "pilot" ? flightId : null });
		},
	};
}

test("create trims workspace IDs and rejects an active duplicate", async () => {
	const { create } = await workspaceFixture();
	const created = await create("first", " ws-one ");
	expect(created.status).toBe(201);
	expect(await created.json()).toHaveProperty("workspace_id", "ws-one");
	const duplicate = await create("second", "ws-one");
	expect(duplicate.status).toBe(409);
	expect(await duplicate.json()).toHaveProperty("message", "an active tower is already attached to workspace 'ws-one'");
});

test.each([" ", "bad/id"])("create and patch reject invalid workspace ID %j", async (workspace_id) => {
	const { create, patch } = await workspaceFixture();
	expect((await create("first", workspace_id)).status).toBe(400);
	const firstRes = await create("first");
	expect(firstRes.status).toBe(201);
	const firstId = ((await firstRes.json()) as { id: string }).id;
	expect((await patch(firstId, { workspace_id })).status).toBe(400);
});

test("tower list filters intersect and omit ended towers, which do not reserve their workspace", async () => {
	const { server, create, request } = await workspaceFixture();
	const endedRes = await create("ended", "ws-one", "/work/shared");
	expect(endedRes.status).toBe(201);
	const endedId = ((await endedRes.json()) as { id: string }).id;
	using db = new Database(join(server.home, "airport.db"));
	db.run("UPDATE tower_state SET ended_at = 1 WHERE tower_id = ?", [endedId]);
	const firstRes = await create("first", "ws-one", "/work/shared");
	expect(firstRes.status).toBe(201);
	const firstId = ((await firstRes.json()) as { id: string }).id;
	expect((await create("second", "ws-two")).status).toBe(201);
	for (const [query, ids] of [
		["?place_key=%2Fwork%2Fshared", [firstId]],
		["?workspace_id=ws-one", [firstId]],
		["?place_key=%2Fwork%2Fshared&workspace_id=ws-two", []],
	] as const) {
		const response = await request(`/towers${query}`);
		expect(response.status).toBe(200);
		expect((await response.json()).towers.map((tower: { id: string }) => tower.id)).toEqual(ids);
	}
});

test.each(["controller", "pilot"] as const)("a %s can only list its own tower and cannot patch workspace attachment", async (role) => {
	const { create, mint, patch, request } = await workspaceFixture();
	const ownRes = await create("own", "ws-own");
	expect(ownRes.status).toBe(201);
	const ownId = ((await ownRes.json()) as { id: string }).id;
	expect((await create("other", "ws-other")).status).toBe(201);
	const { token } = await mint(role, ownId);
	for (const [workspace, ids] of [["ws-own", [ownId]], ["ws-other", []]] as const) {
		const response = await request(`/towers?workspace_id=${workspace}`, "GET", undefined, token);
		expect(response.status).toBe(200);
		expect((await response.json()).towers.map((tower: { id: string }) => tower.id)).toEqual(ids);
	}
	if (role === "controller") {
		for (const body of [{ workspace_id: "new" }, { workspace_id: null }]) {
			const res = await patch(ownId, body, token);
			expect(res.status).toBe(403);
			expect(await res.json()).toHaveProperty("message", "only human tokens can change workspace_id");
		}
	}
});

test("human patches set, replace, and clear a workspace, leaving it alone when omitted", async () => {
	const { create, patch } = await workspaceFixture();
	const firstRes = await create("first", null);
	expect(firstRes.status).toBe(201);
	const firstId = ((await firstRes.json()) as { id: string }).id;
	for (const [body, expected] of [
		[{ workspace_id: "one" }, "one"],
		[{ reports_enabled: true }, "one"],
		[{ workspace_id: " two " }, "two"],
		[{ workspace_id: null }, null],
	] as const) {
		const response = await patch(firstId, body);
		expect(response.status).toBe(200);
		expect(await response.json()).toHaveProperty("workspace_id", expected);
	}
});

test("patching to another active tower's workspace returns a conflict", async () => {
	const { create, patch } = await workspaceFixture();
	expect((await create("first", "ws-one")).status).toBe(201);
	const secondRes = await create("second", "ws-two");
	expect(secondRes.status).toBe(201);
	const secondId = ((await secondRes.json()) as { id: string }).id;
	const response = await patch(secondId, { workspace_id: "ws-one" });
	expect(response.status).toBe(409);
	expect(await response.json()).toHaveProperty("message", "an active tower is already attached to workspace 'ws-one'");
});

test.each(["release", "unconditional release", "revoke"])("claim %s detaches the workspace and makes it available to another tower", async (action) => {
	const { create, mint, request } = await workspaceFixture();
	const holderRes = await create("holder", "ws-one");
	expect(holderRes.status).toBe(201);
	const holderId = ((await holderRes.json()) as { id: string }).id;
	const holder = await mint("controller", holderId);
	const other = await mint("controller", holderId);
	const claimPath = `/towers/${holderId}/claim`;
	expect((await request(claimPath, "POST", undefined, holder.token)).status).toBe(200);
	const conflict = await request(claimPath, "POST", undefined, other.token);
	expect(conflict.status).toBe(409);
	const conflictBody = await conflict.json();
	expect(conflictBody).toHaveProperty("claim", { place_key: "/work/holder", tower_id: holderId, workspace_id: "ws-one" });
	expect(conflictBody.message).toContain("(workspace ws-one)");
	if (action === "unconditional release") {
		expect((await request(claimPath, "DELETE")).status).toBe(204);
	} else {
		const path = action === "release" ? `${claimPath}?expected_token_id=` : "/tokens/";
		expect((await request(path + other.tokenId, "DELETE")).status).toBe(204);
		expect(await (await request(`/towers/${holderId}`)).json()).toHaveProperty("workspace_id", "ws-one");
		expect((await request(path + holder.tokenId, "DELETE")).status).toBe(204);
	}
	expect(await (await request(`/towers/${holderId}`)).json()).toHaveProperty("workspace_id", null);
	expect((await create("next", "ws-one")).status).toBe(201);
});

test("serve refuses a database of another schema version without changing its bytes", () => {
	const home = mkHome();
	const dbPath = join(home, "airport.db");
	const db = new Database(dbPath);
	try {
		db.exec("CREATE TABLE towers (id TEXT PRIMARY KEY); INSERT INTO towers VALUES ('other-tower'); PRAGMA user_version = 18;");
	} finally {
		db.close();
	}
	const before = readFileSync(dbPath);

	const result = Bun.spawnSync([BIN, "serve"], { env: testServerEnv(home), timeout: 2000 });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toMatch(
		/^airport-server serve: this database was made by another build of the airport \(schema version 18, this build uses \d+\): move it and its person token aside to start fresh\n$/,
	);
	expect(readFileSync(dbPath)).toEqual(before);
});
