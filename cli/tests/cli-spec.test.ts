import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { AGENT_TEXT_MARK } from "../../core/store/tickets/types.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport CLI behaviour specs", target => {
	test("tickets and ticket mark agent text, with read-only listing and argument and role guards", async () => {
		const f = await createCliFixture({ server: true });
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ workspace_id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const ticket = await admin.tickets.create({ place_key: f.placeKey, place_label: "alpha", title: "Ready one", body: "about ready" });

		const listed = await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, OMPCODE: "1" } });
		expect(listed.code).toBe(0);
		expect(listed.stdout).toStartWith(`${AGENT_TEXT_MARK}\n`);
		expect(f.world.ran("hc", "ls")).toEqual([]);

		const marked = await f.run(target, ["ticket", `${ticket.id}`], { env: { HC_TERMINAL_ID: "missing-term", OMPCODE: "1" } });
		expect(marked.code).toBe(0);
		expect(marked.stdout).toStartWith(`${AGENT_TEXT_MARK}\n`);

		expect(await f.run(target, ["ticket", "99999"])).toEqual({ code: 1, stdout: "", stderr: "no ticket #99999\n" });
		expect(await f.run(target, ["ticket", "bad"])).toEqual({ code: 1, stdout: "", stderr: "ticket needs a ticket number\n" });

		f.world.calls.length = 0;
		expect(await f.run(target, ["tickets"], { env: { HC_TERMINAL_ID: terminal, AIRPORT_ROLE: "flight" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "airport sessions read tickets with the ticket tool\n",
		});
		expect(f.world.calls).toEqual([]);
	});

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

	test("scratchpad accepts an explicit space without a tower and refuses agent shells", async () => {
		const f = await createCliFixture({ server: true });
		const scoped = await f.run(target, ["scratchpad", "--space", "sp-unknown"]);
		expect(scoped.code).toBe(0);

		expect(await f.run(target, ["scratchpad"], { env: { OMPCODE: "1" } })).toEqual({
			code: 1,
			stdout: "",
			stderr: "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own\n",
		});
	});
});
