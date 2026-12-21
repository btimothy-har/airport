import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, testServerEnv } from "../../testing/server.ts";

const BIN = process.env.AIRPORT_SERVER_BIN ?? resolve(import.meta.dir, "../../target/debug/airport-server");

afterEach(cleanupTestServers);

test("creating a tower without an ID mints one and enforces unique active places", async () => {
	const { url, humanToken } = await startServer(mkHome());
	const create = (place: string, fields: { id?: string; controller_terminal_key?: string } = {}) =>
		fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { authorization: `Bearer ${humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ place_key: place, place_path: place, ...fields }),
		});

	const created = await create("/work/project");
	expect(created.status).toBe(201);
	const tower = (await created.json()) as { id: string; controller_terminal_key: string; ended_at: number | null };
	expect(tower.id).toMatch(/^tw_[0-9a-f]{16}$/);
	expect(tower.controller_terminal_key).toBe(`controller:${tower.id}`);
	expect(tower.ended_at).toBeNull();

	const samePlace = await create("/work/project");
	expect(samePlace.status).toBe(409);
	expect(await samePlace.json()).toHaveProperty("message", "an active tower already exists for place '/work/project'");
	const sameId = await create("/work/another", { id: tower.id });
	expect(sameId.status).toBe(409);
	expect(await sameId.json()).toHaveProperty("message", `tower '${tower.id}' already exists`);

	for (const id of ["bad/id", " "]) {
		const invalid = await create("/work/another", { id });
		expect(invalid.status).toBe(400);
	}

	const explicitNoKey = await create("/work/explicit", { id: "sp-explicit" });
	expect(explicitNoKey.status).toBe(201);
	expect(await explicitNoKey.json()).toMatchObject({ id: "sp-explicit", controller_terminal_key: null });

	const withKey = await create("/work/another", { controller_terminal_key: "custom-key" });
	expect(withKey.status).toBe(201);
	expect(await withKey.json()).toHaveProperty("controller_terminal_key", "custom-key");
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
		create: (id: string, workspace_id?: string | null, place = `/work/${id}`) =>
			request("/towers", "POST", { id, place_key: place, place_path: place, workspace_id }),
		patch: (id: string, body: object, token?: string) => request(`/towers/${id}`, "PATCH", body, token),
		mint: (role: "controller" | "pilot", tower_id: string) => mintTokenFile(server, {
			role, tower_id, terminal_key: "terminal", flight_id: role === "pilot" ? "flight" : null,
		}),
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
	expect((await create("first")).status).toBe(201);
	expect((await patch("first", { workspace_id })).status).toBe(400);
});

test("tower list filters intersect and omit ended towers, which do not reserve their workspace", async () => {
	const { server, create, request } = await workspaceFixture();
	expect((await create("ended", "ws-one", "/work/shared")).status).toBe(201);
	using db = new Database(join(server.home, "airport.db"));
	db.run("UPDATE towers SET ended_at = 1 WHERE id = 'ended'");
	expect((await create("first", "ws-one", "/work/shared")).status).toBe(201);
	expect((await create("second", "ws-two")).status).toBe(201);
	for (const [query, ids] of [
		["?place_key=%2Fwork%2Fshared", ["first"]],
		["?workspace_id=ws-one", ["first"]],
		["?place_key=%2Fwork%2Fshared&workspace_id=ws-two", []],
	] as const) {
		const response = await request(`/towers${query}`);
		expect(response.status).toBe(200);
		expect((await response.json()).towers.map((tower: { id: string }) => tower.id)).toEqual(ids);
	}
});

test.each(["controller", "pilot"] as const)("a %s can only list its own tower and cannot patch workspace attachment", async (role) => {
	const { create, mint, patch, request } = await workspaceFixture();
	expect((await create("own", "ws-own")).status).toBe(201);
	expect((await create("other", "ws-other")).status).toBe(201);
	const { token } = await mint(role, "own");
	for (const [workspace, ids] of [["ws-own", ["own"]], ["ws-other", []]] as const) {
		const response = await request(`/towers?workspace_id=${workspace}`, "GET", undefined, token);
		expect(response.status).toBe(200);
		expect((await response.json()).towers.map((tower: { id: string }) => tower.id)).toEqual(ids);
	}
	if (role === "controller") {
		for (const body of [{ workspace_id: "new" }, { workspace_id: null }]) {
			const res = await patch("own", body, token);
			expect(res.status).toBe(403);
			expect(await res.json()).toHaveProperty("message", "only human tokens can change workspace_id");
		}
	}
});

test("human patches set, replace, and clear a workspace, leaving it alone when omitted", async () => {
	const { create, patch } = await workspaceFixture();
	expect((await create("first", null)).status).toBe(201);
	for (const [body, expected] of [
		[{ workspace_id: "one" }, "one"],
		[{ label: "First" }, "one"],
		[{ workspace_id: " two " }, "two"],
		[{ workspace_id: null }, null],
	] as const) {
		const response = await patch("first", body);
		expect(response.status).toBe(200);
		expect(await response.json()).toHaveProperty("workspace_id", expected);
	}
});

test("patching to another active tower's workspace returns a conflict", async () => {
	const { create, patch } = await workspaceFixture();
	expect((await create("first", "ws-one")).status).toBe(201);
	expect((await create("second", "ws-two")).status).toBe(201);
	const response = await patch("second", { workspace_id: "ws-one" });
	expect(response.status).toBe(409);
	expect(await response.json()).toHaveProperty("message", "an active tower is already attached to workspace 'ws-one'");
});

test.each(["release", "unconditional release", "revoke"])("claim %s detaches the workspace and makes it available to another tower", async (action) => {
	const { create, mint, request } = await workspaceFixture();
	expect((await create("holder", "ws-one")).status).toBe(201);
	const holder = await mint("controller", "holder");
	const other = await mint("controller", "holder");
	const claimPath = "/towers/holder/claim";
	expect((await request(claimPath, "POST", undefined, holder.token)).status).toBe(200);
	const conflict = await request(claimPath, "POST", undefined, other.token);
	expect(conflict.status).toBe(409);
	const conflictBody = await conflict.json();
	expect(conflictBody).toHaveProperty("claim", { place_key: "/work/holder", tower_id: "holder", workspace_id: "ws-one" });
	expect(conflictBody.message).toContain("(workspace ws-one)");
	if (action === "unconditional release") {
		expect((await request(claimPath, "DELETE")).status).toBe(204);
	} else {
		const path = action === "release" ? `${claimPath}?expected_token_id=` : "/tokens/";
		expect((await request(path + other.tokenId, "DELETE")).status).toBe(204);
		expect(await (await request("/towers/holder")).json()).toHaveProperty("workspace_id", "ws-one");
		expect((await request(path + holder.tokenId, "DELETE")).status).toBe(204);
	}
	expect(await (await request("/towers/holder")).json()).toHaveProperty("workspace_id", null);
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
	expect(result.stderr.toString()).toBe(
		"airport-server serve: this database was made by another build of the airport (schema version 18, this build uses 19): move it and its person token aside to start fresh\n",
	);
	expect(readFileSync(dbPath)).toEqual(before);
});
