import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SERVER_OLDER_MESSAGE } from "../../../core/format/text.ts";
import { cleanTempDirs, harness } from "../../../testing/cli.ts";
import { main } from "../../cli/cli.ts";
import { ADMIN_TOKEN_FILE_ENV, type PlaceSettings, SERVER_URL_ENV } from "../../store.ts";

const servers: { stop(close?: boolean): void }[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true);
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
afterAll(cleanTempDirs);

function startPlaceStandIn(older = false) {
	const places = new Map<string, PlaceSettings>();
	const srv = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (older) return new Response("not found", { status: 404 });
			if (url.pathname === "/api/v1/places" && req.method === "GET") {
				const list = [...places.values()].sort((a, b) => a.folder.localeCompare(b.folder));
				return Response.json({ places: list });
			}
			if (url.pathname === "/api/v1/places/resolve" && req.method === "GET") {
				const target = url.searchParams.get("folder") ?? "";
				const match = [...places.values()]
					.filter(p => target === p.folder || p.folder === "/" || target.startsWith(`${p.folder}/`))
					.sort((a, b) => b.folder.length - a.folder.length)[0] ?? null;
				return Response.json({ place: match });
			}
			if (url.pathname === "/api/v1/places" && req.method === "PUT") {
				const body = (await req.json()) as Omit<PlaceSettings, "updated_at">;
				const saved: PlaceSettings = {
					folder: body.folder,
					worktree_folder: body.worktree_folder ?? null,
					extra_paths: body.extra_paths ?? [],
					setup_command: body.setup_command ?? null,
					updated_at: 1000,
				};
				places.set(saved.folder, saved);
				return Response.json(saved);
			}
			if (url.pathname === "/api/v1/places" && req.method === "DELETE") {
				const folder = url.searchParams.get("folder") ?? "";
				if (!places.delete(folder)) {
					return Response.json({ error: "not_found", message: `no place settings for '${folder}'` }, { status: 404 });
				}
				return new Response(null, { status: 204 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	servers.push(srv);
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "airport-place-cli-"));
	dirs.push(tmp);
	const tokenFile = path.join(tmp, "human-token");
	fs.writeFileSync(tokenFile, "tok-human\n", { mode: 0o600 });
	return {
		tmp: fs.realpathSync(tmp),
		env: { [SERVER_URL_ENV]: `http://127.0.0.1:${srv.port}`, [ADMIN_TOKEN_FILE_ENV]: tokenFile },
	};
}

describe("airport place CLI", () => {
	test("set, partial updates, --clear-* flags, missing worktree_folder warning, list, show, and remove", async () => {
		const { tmp, env } = startPlaceStandIn();
		const repo = path.join(tmp, "repo");
		const sub = path.join(repo, "areas", "team-a");
		const missingWt = path.join(tmp, "wt-missing");
		fs.mkdirSync(sub, { recursive: true });

		const run = async (argv: string[], extraEnv: Record<string, string> = {}) => {
			const h = harness(() => ({}));
			h.io.cwd = repo;
			h.io.env = { ...h.io.env, ...env, ...extraEnv };
			const code = await main(argv, h.io);
			return { code, out: h.out.join("\n"), err: h.err.join("\n") };
		};

		expect(await run(["place", "list"])).toEqual({ code: 0, out: "No place settings configured.", err: "" });
		expect(await run(["place", "show", sub])).toEqual({ code: 0, out: `No place settings apply to ${sub}.`, err: "" });

		// Initial set with non-existent worktree_folder prints warning.
		const first = await run([
			"place", "set", repo,
			"--worktree-folder", missingWt,
			"--extra-path", "tools/meta",
			"--extra-path", "docs/shared",
			"--setup-command", "bin/setup",
		]);
		expect(first.code).toBe(0);
		expect(first.out).toContain(`Saved place settings for ${repo}:`);
		expect(first.out).toContain(`worktree folder: ${missingWt}`);
		expect(first.out).toContain("extra paths: tools/meta, docs/shared");
		expect(first.out).toContain("setup command: bin/setup");
		expect(first.out).toContain(`Warning: worktree folder ${missingWt} does not exist yet.`);

		// Partial update preserves existing worktree_folder and extra_paths; creating the dir clears the warning.
		fs.mkdirSync(missingWt);
		const updated = await run(["place", "set", repo, "--setup-command", "bin/new-setup"]);
		expect(updated.code).toBe(0);
		expect(updated.out).toContain(`worktree folder: ${missingWt}`);
		expect(updated.out).toContain("extra paths: tools/meta, docs/shared");
		expect(updated.out).toContain("setup command: bin/new-setup");
		expect(updated.out).not.toContain("Warning:");

		// Show from a nested subfolder reports the inherited ancestor folder.
		const shown = await run(["place", "show", sub]);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain(`Place settings for ${sub} (from ${repo}):`);
		expect(shown.out).toContain("setup command: bin/new-setup");

		// --clear-extra-paths and --clear-setup-command clear only those fields.
		const cleared = await run(["place", "set", repo, "--clear-extra-paths", "--clear-setup-command"]);
		expect(cleared.code).toBe(0);
		expect(cleared.out).toContain(`worktree folder: ${missingWt}`);
		expect(cleared.out).not.toContain("extra paths:");
		expect(cleared.out).not.toContain("setup command:");

		const listed = await run(["place", "list"]);
		expect(listed.code).toBe(0);
		expect(listed.out).toContain(repo);

		expect(await run(["place", "remove", repo])).toEqual({ code: 0, out: `Removed place settings for ${repo}.`, err: "" });
		const removeMissing = await run(["place", "remove", repo]);
		expect(removeMissing.code).toBe(1);
		expect(removeMissing.err).toContain("no place settings");
	});

	test("refuses local mode, refuses set/remove in agent shells, and maps older-server 404 to server_older", async () => {
		const hLocal = harness(() => ({}));
		expect(await main(["place", "list"], hLocal.io)).toBe(1);
		expect(hLocal.err).toEqual(["place settings are only available in server mode"]);

		const { env } = startPlaceStandIn();
		for (const [sub, agentEnv] of [
			["set", { AIRPORT_ROLE: "controller" }],
			["set", { OMPCODE: "1" }],
			["remove", { AIRPORT_ROLE: "flight" }],
			["remove", { OMPCODE: "1" }],
			["list", { AIRPORT_ROLE: "flight" }],
			["list", { AIRPORT_ROLE: "controller" }],
		] as const) {
			const h = harness(() => ({}));
			h.io.env = { ...h.io.env, ...env, ...agentEnv };
			expect(await main(["place", sub, "--setup-command", "x"], h.io)).toBe(1);
			expect(h.err).toEqual([`airport place ${sub} runs in a terminal of yours, not in a controller's or flight's session`]);
		}
		for (const flightEnv of [{ AIRPORT_FLIGHT: "f1" }, { AIRPORT_ROLE: "flight" }]) {
			const h = harness(() => ({}));
			h.io.env = { ...h.io.env, ...env, ...flightEnv };
			expect(await main(["place", "show"], h.io)).toBe(1);
			expect(h.err).toEqual(["airport place show runs in a terminal of yours or a controller's session, not in a flight's session"]);
		}

		// Older server returning 404 on /api/v1/places reports SERVER_OLDER_MESSAGE.
		const older = startPlaceStandIn(true);
		const hOlder = harness(() => ({}));
		hOlder.io.env = { ...hOlder.io.env, ...older.env };
		expect(await main(["place", "list"], hOlder.io)).toBe(1);
		expect(hOlder.err).toEqual([SERVER_OLDER_MESSAGE]);
	});
});
