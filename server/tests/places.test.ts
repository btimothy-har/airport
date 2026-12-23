import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

afterEach(cleanupTestServers);

interface PlaceSettingsBody {
	folder: string;
	worktree_folder: string | null;
	extra_paths: string[];
	setup_command: string | null;
	updated_at: number;
}

const api = (url: string, token: string | null, method: string, route: string, body?: unknown) =>
	fetch(`${url}${route}`, {
		method,
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});

async function mintToken(url: string, human: string, role: "controller" | "pilot", towerId: string, terminalKey: string, flightId?: string): Promise<string> {
	let resolvedFlightId: string | null = flightId ?? null;
	if (role === "pilot" && flightId) {
		const fl = await api(url, human, "PUT", `/api/v1/towers/${towerId}/flights/${flightId}`, {
			callsign: flightId, title: flightId, charter: "c", terminal: terminalKey, launched: 1000,
			repo: { key: `/work/${towerId}`, label: "repo", main: `/work/${towerId}` },
			copy: { kind: "full", path: `/work/${towerId}/wt-${flightId}`, branch: `wt/${flightId}`, base: "main" },
		});
		expect(fl.status).toBe(200);
		const flBody = (await fl.json()) as { id: string };
		resolvedFlightId = flBody.id;
	}
	const res = await api(url, human, "POST", "/api/v1/tokens", { role, tower_id: towerId, flight_id: resolvedFlightId });
	expect(res.status).toBe(201);
	const body = (await res.json()) as { token_file: string };
	return fs.readFileSync(body.token_file, "utf8").trim();
}

describe("server place settings", () => {
	test("CRUD, longest path-boundary prefix resolution, and persistence across restart", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		const putRoot = await api(srv.url, srv.humanToken, "PUT", "/api/v1/places", {
			folder: "/repos/alpha/",
			worktree_folder: "/wt/alpha/",
			extra_paths: ["tools/meta/", "tools/meta", "docs/shared"],
			setup_command: "bin/setup",
		});
		expect(putRoot.status).toBe(200);
		expect(await putRoot.json()).toMatchObject({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta", "docs/shared"],
			setup_command: "bin/setup",
		});

		expect((await api(srv.url, srv.humanToken, "PUT", "/api/v1/places", { folder: "/repos/alpha/areas/team-a", setup_command: "bin/team-a-setup" })).status).toBe(200);

		const listed = await api(srv.url, srv.humanToken, "GET", "/api/v1/places");
		expect(listed.status).toBe(200);
		expect(((await listed.json()) as { places: PlaceSettingsBody[] }).places.map(p => p.folder)).toEqual(["/repos/alpha", "/repos/alpha/areas/team-a"]);

		for (const [query, expectedFolder, expectedWt] of [
			["/repos/alpha", "/repos/alpha", "/wt/alpha"],
			["/repos/alpha/areas/team-b", "/repos/alpha", "/wt/alpha"],
			["/repos/alpha/areas/team-a/sub", "/repos/alpha/areas/team-a", null],
			["/repos/alpha-other/sub", null, null],
		] as const) {
			const res = await api(srv.url, srv.humanToken, "GET", `/api/v1/places/resolve?folder=${encodeURIComponent(query)}`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { place: PlaceSettingsBody | null };
			expect([body.place?.folder ?? null, body.place?.worktree_folder ?? null]).toEqual([expectedFolder, expectedWt]);
		}

		// A place stored on "/" matches every path as a fallback while longer prefixes still win.
		expect((await api(srv.url, srv.humanToken, "PUT", "/api/v1/places", { folder: "/", setup_command: "root-setup" })).status).toBe(200);
		for (const [query, expectedFolder] of [
			["/repos/alpha-other/sub", "/"],
			["/", "/"],
			["/repos/alpha/areas/team-b", "/repos/alpha"],
		] as const) {
			const res = await api(srv.url, srv.humanToken, "GET", `/api/v1/places/resolve?folder=${encodeURIComponent(query)}`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as { place: PlaceSettingsBody | null };
			expect(body.place?.folder ?? null).toBe(expectedFolder);
		}
		expect((await api(srv.url, srv.humanToken, "DELETE", `/api/v1/places?folder=${encodeURIComponent("/")}`)).status).toBe(204);

		await srv.stop();
		const srv2 = await startServer(home);
		const afterRestart = await api(srv2.url, srv2.humanToken, "GET", "/api/v1/places");
		expect(((await afterRestart.json()) as { places: PlaceSettingsBody[] }).places.map(p => p.folder)).toEqual(["/repos/alpha", "/repos/alpha/areas/team-a"]);

		const delUrl = `/api/v1/places?folder=${encodeURIComponent("/repos/alpha/areas/team-a")}`;
		expect((await api(srv2.url, srv2.humanToken, "DELETE", delUrl)).status).toBe(204);
		expect((await api(srv2.url, srv2.humanToken, "DELETE", delUrl)).status).toBe(404);
	});

	test("authorization enforces human-only writes/list, controller own-folder resolve only, and pilot 403", async () => {
		const srv = await startServer(mkHome());
		const towerRes = await api(srv.url, srv.humanToken, "POST", "/api/v1/towers", { place_key: "/repos/alpha/areas/team-a", folder: "/repos/alpha/areas/team-a" });
		expect(towerRes.status).toBe(201);
		const { id: sp1 } = (await towerRes.json()) as { id: string };
		const ctrl = await mintToken(srv.url, srv.humanToken, "controller", sp1, `controller:${sp1}`);
		const pilot = await mintToken(srv.url, srv.humanToken, "pilot", sp1, "t1", "heron-10");
		expect((await api(srv.url, srv.humanToken, "PUT", "/api/v1/places", { folder: "/repos/alpha", extra_paths: ["tools/meta"] })).status).toBe(200);

		expect((await api(srv.url, null, "GET", "/api/v1/places")).status).toBe(401);

		const ownUrl = `/api/v1/places/resolve?folder=${encodeURIComponent("/repos/alpha/areas/team-a")}`;
		for (const [query, expectedStatus] of [
			["/repos/alpha/areas/team-a", 200],
			["/repos/alpha/areas/team-a/", 200],
			["/repos/alpha", 403],
			["/repos/alpha/areas/team-a/sub", 403],
			["/repos/alpha/areas/team-b", 403],
			["/repos/alpha/areas/../areas/team-a", 400],
		] as const) {
			const res = await api(srv.url, ctrl, "GET", `/api/v1/places/resolve?folder=${encodeURIComponent(query)}`);
			expect(res.status).toBe(expectedStatus);
			if (expectedStatus === 200) {
				const body = (await res.json()) as { place: PlaceSettingsBody | null };
				expect(body.place?.folder).toBe("/repos/alpha");
			}
		}

		for (const [token, method, route, body] of [
			[ctrl, "GET", "/api/v1/places", undefined],
			[ctrl, "PUT", "/api/v1/places", { folder: "/repos/alpha", setup_command: "evil" }],
			[ctrl, "PATCH", "/api/v1/places", { folder: "/repos/alpha", setup_command: "evil" }],
			[ctrl, "DELETE", `/api/v1/places?folder=${encodeURIComponent("/repos/alpha")}`, undefined],
			[pilot, "GET", "/api/v1/places", undefined],
			[pilot, "GET", ownUrl, undefined],
			[pilot, "PUT", "/api/v1/places", { folder: "/repos/alpha", setup_command: "evil" }],
			[pilot, "PATCH", "/api/v1/places", { folder: "/repos/alpha", setup_command: "evil" }],
			[pilot, "DELETE", `/api/v1/places?folder=${encodeURIComponent("/repos/alpha")}`, undefined],
		] as const) {
			expect((await api(srv.url, token, method, route, body)).status).toBe(403);
		}
	});

	test.each([
		["relative folder", { folder: "repos/alpha", setup_command: "ok" }],
		["folder with ..", { folder: "/repos/../alpha", setup_command: "ok" }],
		["relative worktree_folder", { folder: "/repos/alpha", worktree_folder: "wt/alpha" }],
		["root worktree_folder", { folder: "/repos/alpha", worktree_folder: "/" }],
		["absolute extra_path", { folder: "/repos/alpha", extra_paths: ["/etc"] }],
		["extra_path with ..", { folder: "/repos/alpha", extra_paths: ["../secret"] }],
		["blank setup_command", { folder: "/repos/alpha", setup_command: "   " }],
		["all settings empty", { folder: "/repos/alpha" }],
	])("PUT /api/v1/places rejects %s with 400", async (_label, body) => {
		const srv = await startServer(mkHome());
		expect((await api(srv.url, srv.humanToken, "PUT", "/api/v1/places", body)).status).toBe(400);
	});

	test("PATCH /api/v1/places merges partial fields atomically and rejects conflicting or empty-remaining changes", async () => {
		const srv = await startServer(mkHome());
		const created = await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", {
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta"],
			setup_command: "bin/setup",
		});
		expect(created.status).toBe(200);
		expect(await created.json()).toMatchObject({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta"],
			setup_command: "bin/setup",
		});

		const updated = await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", {
			folder: "/repos/alpha",
			setup_command: "bin/new-setup",
		});
		expect(updated.status).toBe(200);
		expect(await updated.json()).toMatchObject({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: ["tools/meta"],
			setup_command: "bin/new-setup",
		});

		const cleared = await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", {
			folder: "/repos/alpha",
			extra_paths: [],
			clear_setup_command: true,
		});
		expect(cleared.status).toBe(200);
		expect(await cleared.json()).toMatchObject({
			folder: "/repos/alpha",
			worktree_folder: "/wt/alpha",
			extra_paths: [],
			setup_command: null,
		});

		const lastCleared = await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", {
			folder: "/repos/alpha",
			clear_worktree_folder: true,
		});
		expect(lastCleared.status).toBe(400);
		expect(await lastCleared.json()).toMatchObject({
			message: "no place settings would remain for /repos/alpha; use `airport place remove /repos/alpha` to remove them",
		});

		const unconfiguredCleared = await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", {
			folder: "/repos/unconfigured",
			clear_setup_command: true,
		});
		expect(unconfiguredCleared.status).toBe(400);
		expect(await unconfiguredCleared.json()).toMatchObject({
			message: "no place settings exist for /repos/unconfigured; give at least one setting to save",
		});

		for (const bad of [
			{ folder: "/repos/alpha" },
			{ folder: "/repos/alpha", worktree_folder: "/wt/a", clear_worktree_folder: true },
			{ folder: "/repos/alpha", setup_command: "ok", clear_setup_command: true },
		]) {
			expect((await api(srv.url, srv.humanToken, "PATCH", "/api/v1/places", bad)).status).toBe(400);
		}
	});

	test("WorkingCopyRecord round-trips kind and subfolder and reads legacy rows without kind as full", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const towerRes = await api(srv.url, srv.humanToken, "POST", "/api/v1/towers", { place_key: "/repos/alpha/areas/team-a", folder: "/repos/alpha/areas/team-a" });
		expect(towerRes.status).toBe(201);
		const { id: sp1 } = (await towerRes.json()) as { id: string };

		const baseFlight = {
			title: "Partial copy flight",
			charter: "Work in team-a",
			repo: { key: "/repos/alpha/.git", label: "alpha", main: "/repos/alpha" },
			launched: 1000,
		};
		const put = await api(srv.url, srv.humanToken, "PUT", `/api/v1/towers/${sp1}/flights/heron-10`, {
			...baseFlight,
			callsign: "heron-10",
			terminal: "t1",
			copy: { kind: "partial", path: "/wt/alpha/stamp-1", branch: "wt/stamp-1", base: "refs/remotes/origin/main", subfolder: "areas/team-a" },
		});
		expect(put.status).toBe(200);
		expect(await put.json()).toMatchObject({ copy: { kind: "partial", subfolder: "areas/team-a" } });

		const badSub = await api(srv.url, srv.humanToken, "PUT", `/api/v1/towers/${sp1}/flights/heron-11`, {
			...baseFlight,
			callsign: "heron-11",
			terminal: "t2",
			copy: { kind: "partial", path: "/wt/alpha/stamp-2", branch: "wt/stamp-2", base: "refs/remotes/origin/main", subfolder: "../escape" },
		});
		expect(badSub.status).toBe(400);

		const db = new Database(path.join(home, "airport.db"));
		db.run(
			"INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
			["fl_0000000000000012", sp1, "heron-12", "Second", "Second", JSON.stringify(baseFlight.repo), 1002],
		);
		db.run(
			"INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at) VALUES (?, 'open', ?, ?, NULL)",
			["fl_0000000000000012", JSON.stringify({ path: "/wt/second", branch: "wt/second", base: "refs/heads/main" }), 1002],
		);
		db.run(
			"INSERT INTO agents (id, tower_id, flight_id, kind, created_at) VALUES (?, ?, ?, 'pilot', ?)",
			["ag_0000000000000012", sp1, "fl_0000000000000012", 1002],
		);
		db.run(
			"INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab) VALUES (?, 0, ?, NULL, ?, NULL)",
			["ag_0000000000000012", 1002, "t3"],
		);
		db.close();

		const list = await api(srv.url, srv.humanToken, "GET", `/api/v1/towers/${sp1}/flights`);
		expect(list.status).toBe(200);
		const flights = ((await list.json()) as { flights: { id: string; callsign: string; copy: { kind: string; subfolder?: string } }[] }).flights;
		expect(flights.find(f => f.callsign === "heron-10")?.copy).toMatchObject({ kind: "partial", subfolder: "areas/team-a" });
		expect(flights.find(f => f.callsign === "heron-12")?.copy).toMatchObject({ kind: "full" });
		expect(flights.find(f => f.callsign === "heron-12")?.copy.subfolder).toBeUndefined();
	});
});
