import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanupTestServers, mkHome, startServer, testServerEnv } from "../../testing/server.ts";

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
	expect(tower).not.toHaveProperty("taken_from");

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

test("serve refuses a v16 database without changing its bytes", () => {
	const home = mkHome();
	const dbPath = join(home, "airport.db");
	const db = new Database(dbPath);
	try {
		db.exec("CREATE TABLE towers (id TEXT PRIMARY KEY); INSERT INTO towers VALUES ('old-tower'); PRAGMA user_version = 16;");
	} finally {
		db.close();
	}
	const before = readFileSync(dbPath);

	const result = Bun.spawnSync([BIN, "serve"], { env: testServerEnv(home), timeout: 2000 });

	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toBe(
		"airport-server serve: database schema version 16 uses the old per-workspace tower layout and is not supported by this build (requires version 17); move the old database and human-token aside to start fresh\n",
	);
	expect(readFileSync(dbPath)).toEqual(before);
});
