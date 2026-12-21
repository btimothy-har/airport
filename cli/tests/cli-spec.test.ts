import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport CLI behaviour specs", target => {
	test("place set, list, show, remove, controller default show, warnings, clears, and role refusals", async () => {
		const f = await createCliFixture({ server: true });
		const sub = path.join(f.repo, "areas", "team-a");
		const missingWt = path.join(path.dirname(f.repo), "wt-missing");
		fs.mkdirSync(sub, { recursive: true });

		expect(await f.run(target, ["place", "list"])).toEqual({ code: 0, stdout: "No place settings configured.\n", stderr: "" });
		expect(await f.run(target, ["place", "show", sub])).toEqual({ code: 0, stdout: `No place settings apply to ${sub}.\n`, stderr: "" });

		const first = await f.run(target, [
			"place", "set", f.repo,
			"--worktree-folder", missingWt,
			"--extra-path", "tools/meta",
			"--setup-command", "bin/setup",
		]);
		expect(first).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/setup\nWarning: worktree folder ${missingWt} does not exist yet.\n`,
			stderr: "",
		});

		fs.mkdirSync(missingWt);
		const updated = await f.run(target, ["place", "set", "--setup-command", "bin/new-setup"]);
		expect(updated).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		const shown = await f.run(target, ["place", "show", sub]);
		expect(shown.code).toBe(0);
		expect(shown.stdout).toContain(`Place settings for ${sub} (from ${f.placeKey}):\n`);
		expect(await f.run(target, ["place", "show", f.repo])).toEqual({
			code: 0,
			stdout: `Place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		// Controller `place show` with no folder defaults to its tower's own folder.
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const nestedTower = await admin.agents.createTower({ place_key: sub, place_path: sub, repo_label: "team-a" });
		const minted = await admin.http.mintToken({ role: "controller", tower_id: nestedTower.id, flight_id: null, terminal_key: `controller:${nestedTower.id}` });
		const ctrlShow = await f.run(target, ["place", "show"], {
			env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: nestedTower.id, AIRPORT_TOKEN_FILE: minted.token_file, AIRPORT_ADMIN_TOKEN_FILE: "" },
		});
		expect(ctrlShow).toEqual({
			code: 0,
			stdout: `Place settings for ${sub} (from ${f.placeKey}):\n  worktree folder: ${missingWt}\n  extra paths: tools/meta\n  setup command: bin/new-setup\n`,
			stderr: "",
		});

		const cleared = await f.run(target, ["place", "set", "--clear-extra-paths", "--clear-setup-command"]);
		expect(cleared).toEqual({
			code: 0,
			stdout: `Saved place settings for ${f.placeKey}:\n  worktree folder: ${missingWt}\n`,
			stderr: "",
		});

		const clearLast = await f.run(target, ["place", "set", "--clear-worktree-folder"]);
		expect(clearLast).toEqual({
			code: 1,
			stdout: "",
			stderr: `no place settings would remain for ${f.placeKey}; use \`airport place remove ${f.placeKey}\` to remove them\n`,
		});

		expect(await f.run(target, ["place", "list"])).toEqual({
			code: 0,
			stdout: `${f.placeKey}\n  worktree folder: ${missingWt}\n`,
			stderr: "",
		});
		expect(await f.run(target, ["place", "remove"])).toEqual({
			code: 0,
			stdout: `Removed place settings for ${f.placeKey}.\n`,
			stderr: "",
		});

		const missingPlace = path.join(path.dirname(f.repo), "place-missing");
		const onMissing = await f.run(target, ["place", "set", missingPlace, "--setup-command", "bin/setup"]);
		expect(onMissing.code).toBe(0);
		expect(onMissing.stdout).toContain(`Warning: place folder ${missingPlace} does not exist yet.\n`);
		expect((await f.run(target, ["place", "remove", missingPlace])).code).toBe(0);

		// Controller `place show` with missing tower falls back to cwd: refused for a controller token of another folder, succeeds with a host token.
		expect(
			await f.run(target, ["place", "show"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-missing", AIRPORT_TOKEN_FILE: minted.token_file, AIRPORT_ADMIN_TOKEN_FILE: "" },
			}),
		).toEqual({
			code: 1,
			stdout: "",
			stderr: "controllers can only resolve place settings for their own tower's folder\n",
		});
		expect(
			await f.run(target, ["place", "show"], {
				env: { AIRPORT_ROLE: "controller", AIRPORT_SPACE: "sp-missing", AIRPORT_TOKEN_FILE: f.server!.humanTokenFile, AIRPORT_ADMIN_TOKEN_FILE: "" },
			}),
		).toEqual({
			code: 0,
			stdout: `No place settings apply to ${f.placeKey}.\n`,
			stderr: "",
		});

		expect(await f.run(target, ["place", "set", "--setup-command", "x"], { env: { AIRPORT_ROLE: "controller" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place set runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "remove"], { env: { AIRPORT_ROLE: "controller" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place remove runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "list"], { env: { OMPCODE: "1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place list runs in a terminal of yours, not in a controller's or flight's session\n",
		});
		expect(await f.run(target, ["place", "show"], { env: { AIRPORT_ROLE: "flight" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place show runs in a terminal of yours or a controller's session, not in a flight's session\n",
		});
		expect(await f.run(target, ["place", "show"], { env: { AIRPORT_FLIGHT: "owl-1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport place show runs in a terminal of yours or a controller's session, not in a flight's session\n",
		});
	});

	test("place show defaults to cwd, clear refuses an unconfigured folder, and a second remove finds no settings", async () => {
		const f = await createCliFixture({ server: true });

		const setRes = await f.run(target, ["place", "set", f.repo, "--setup-command", "bin/setup"]);
		expect(setRes.code).toBe(0);

		const showCwd = await f.run(target, ["place", "show"]);
		expect(showCwd.code).toBe(0);
		expect(showCwd.stdout).toContain(f.repo);
		expect(showCwd.stdout).toContain("setup command: bin/setup");

		const unconfigured = path.join(f.repo, "unconfigured-sub");
		const clearUnconfigured = await f.run(target, ["place", "set", unconfigured, "--clear-setup-command"]);
		expect(clearUnconfigured.code).toBe(1);
		expect(clearUnconfigured.stderr).toBe(`no place settings exist for ${unconfigured}; give at least one setting to save\n`);

		const firstRemove = await f.run(target, ["place", "remove", f.repo]);
		expect(firstRemove.code).toBe(0);

		const secondRemove = await f.run(target, ["place", "remove", f.repo]);
		expect(secondRemove.code).toBe(1);
		expect(secondRemove.stderr).toBe(`no place settings for '${f.repo}'\n`);
	}, 30_000);
});
