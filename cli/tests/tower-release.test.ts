import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV } from "../../core/host/server-env.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport tower release CLI specs", target => {
	test("refuses bad subcommands, agent sessions, and non-server mode", async () => {
		const f = await createCliFixture({ server: true });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const tok = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
		await ctrl.agents.claimFolder("sp1");

		for (const badArgs of [["tower"], ["tower", "other"], ["tower", "release", "a", "b"]]) {
			expect(await f.run(target, badArgs)).toEqual({
				code: 1,
				stdout: "",
				stderr: "tower needs release [<folder>]\n",
			});
		}

		const agentEnvs: Record<string, string>[] = [{ AIRPORT_ROLE: "controller" }, { AIRPORT_ROLE: "flight" }, { OMPCODE: "1" }];
		for (const env of agentEnvs) {
			const refused = await f.run(target, ["tower", "release", f.repo], { env });
			expect(refused).toEqual({
				code: 1,
				stdout: "",
				stderr: "airport tower release runs in a plain terminal, not in a controller's or flight's session\n",
			});
		}

		// Claim stays intact after agent refusals.
		expect((await admin.agents.listFolderClaims(f.placeKey)).map(c => c.tower_id)).toEqual(["sp1"]);

		// Non-server mode reports the exact folder-claims refusal.
		const noServer = await f.run(target, ["tower", "release", f.repo], {
			env: { [SERVER_URL_FILE_ENV]: "", [ADMIN_TOKEN_FILE_ENV]: "" },
		});
		expect(noServer).toEqual({
			code: 1,
			stdout: "",
			stderr: "folder claims are only used in server mode\n",
		});
	});

	test("releases a held folder, revokes its controller token, removes controller.token, and lists held folders when unclaimed", async () => {
		const f = await createCliFixture({ server: true });
		const other = path.join(path.dirname(f.repo), "other");
		fs.mkdirSync(other, { recursive: true });
		const otherKey = fs.realpathSync.native(other);

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		await admin.agents.createTower({ id: "sp1", place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const tok = await admin.http.mintToken({ role: "controller", tower_id: "sp1", flight_id: null, terminal_key: "controller:sp1" });
		const rawToken = fs.readFileSync(tok.token_file, "utf8").trim();
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
		await ctrl.agents.claimFolder("sp1");

		// Place a controller.token symlink in the fixture's AIRPORT_HOME to verify removal.
		const stateDir = path.join(path.dirname(f.repo), "state", "spaces", "sp1");
		fs.mkdirSync(stateDir, { recursive: true });
		const tokenLink = path.join(stateDir, "controller.token");
		fs.symlinkSync(tok.token_file, tokenLink);

		// Unclaimed folder lists currently held folders.
		expect(await f.run(target, ["tower", "release", other])).toEqual({
			code: 0,
			stdout: `no tower holds ${otherKey}\nHeld folders:\n- ${f.placeKey} (workspace sp1)\n`,
			stderr: "",
		});

		// Releasing the held folder revokes the token, frees the claim, and deletes the symlink.
		expect(await f.run(target, ["tower", "release", f.repo])).toEqual({
			code: 0,
			stdout: `Released folder ${f.placeKey} (was held by tower sp1) and revoked its controller token.\n`,
			stderr: "",
		});
		expect(await admin.agents.listFolderClaims(f.placeKey)).toEqual([]);
		expect(fs.lstatSync(tokenLink, { throwIfNoEntry: false })).toBeUndefined();
		await expect(createClient({ baseUrl: f.server!.url, token: rawToken }).agents.claimFolder("sp1")).rejects.toMatchObject({ status: 401 });

		// Releasing an unclaimed folder with no argument defaults to cwd and prints no held folders.
		expect(await f.run(target, ["tower", "release"])).toEqual({
			code: 0,
			stdout: `no tower holds ${f.placeKey}\n`,
			stderr: "",
		});
	});
});
