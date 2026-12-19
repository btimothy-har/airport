import { afterEach, describe, expect, test } from "bun:test";
import { AirportError, createClient } from "../index.ts";
import { cleanupTestServers, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("places client", () => {
	test("set, list, resolve, remove, and AirportError mapping work against the real server", async () => {
		const srv = await startServer(mkHome());
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });

		expect(await client.places.list()).toEqual([]);
		expect(await client.places.resolve("/repos/alpha/areas/team-a")).toBeNull();

		const saved = await client.places.set({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta"],
			setup_command: "bin/setup",
		});
		expect(saved).toMatchObject({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta"],
			setup_command: "bin/setup",
		});

		expect((await client.places.list()).map(p => p.folder)).toEqual(["/repos/alpha"]);
		expect(await client.places.resolve("/repos/alpha/areas/team-a")).toEqual(saved);

		await expect(client.places.set({ folder: "relative", setup_command: "x" })).rejects.toThrow(AirportError);
		await expect(client.places.set({ folder: "relative", setup_command: "x" })).rejects.toMatchObject({
			status: 400,
			code: "bad_request",
		});

		await client.places.remove("/repos/alpha");
		expect(await client.places.list()).toEqual([]);
		await expect(client.places.remove("/repos/alpha")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
		});
	});
});
