import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_FILE_ENV } from "../../core/host/server-env.ts";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport tower release CLI specs", target => {
	test("refuses bad subcommands, agent sessions, and missing server configuration", async () => {
		const f = await createCliFixture({ server: true });
		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const tok = await admin.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
		await ctrl.agents.claimFolder(tower.id);

		for (const badArgs of [["tower"], ["tower", "other"], ["tower", "release", "a", "b"], ["tower", "end", "a", "b"]]) {
			expect(await f.run(target, badArgs)).toEqual({
				code: 1,
				stdout: "",
				stderr: "tower needs release | end [<folder>]\n",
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
		expect((await admin.agents.listFolderClaims(f.placeKey)).map(c => c.tower_id)).toEqual([tower.id]);

		// Missing server configuration reports the exact folder-claims refusal.
		const noServer = await f.run(target, ["tower", "release", f.repo], {
			env: { [SERVER_URL_FILE_ENV]: "", [ADMIN_TOKEN_FILE_ENV]: "" },
		});
		expect(noServer).toEqual({
			code: 1,
			stdout: "",
			stderr: "folder claims need an airport server: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE\n",
		});
	});

	test("release targets the requested folder or cwd, frees its claim and revokes its token", async () => {
		const f = await createCliFixture({ server: true });
		const other = path.join(path.dirname(f.repo), "other");
		fs.mkdirSync(other, { recursive: true });
		const otherKey = fs.realpathSync.native(other);

		const admin = createClient({ baseUrl: f.server!.url, tokenFile: f.server!.humanTokenFile });
		const tower = await admin.agents.createTower({ place_key: f.placeKey, place_path: f.repo, repo_label: "alpha" });
		const tok = await admin.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
		const rawToken = fs.readFileSync(tok.token_file, "utf8").trim();
		const ctrl = createClient({ baseUrl: f.server!.url, tokenFile: tok.token_file });
		await ctrl.agents.claimFolder(tower.id);

		// Place a controller.token symlink in the fixture's AIRPORT_HOME to verify removal.
		const stateDir = path.join(path.dirname(f.repo), "state", "spaces", tower.id);
		fs.mkdirSync(stateDir, { recursive: true });
		const tokenLink = path.join(stateDir, "controller.token");
		fs.symlinkSync(tok.token_file, tokenLink);

		// Releasing another folder must not touch this claim or token.
		const unclaimed = await f.run(target, ["tower", "release", other]);
		expect(unclaimed.code).toBe(0);
		expect(unclaimed.stdout).toContain(`no tower holds ${otherKey}`);
		expect(unclaimed.stdout).toContain(`- ${f.placeKey} (tower ${tower.id})`);
		expect((await admin.agents.listFolderClaims(f.placeKey)).map(c => c.tower_id)).toEqual([tower.id]);
		expect(fs.readlinkSync(tokenLink)).toBe(tok.token_file);

		// Releasing the held folder revokes the token, frees the claim, and deletes the symlink.
		expect((await f.run(target, ["tower", "release", f.repo])).code).toBe(0);
		expect(await admin.agents.listFolderClaims(f.placeKey)).toEqual([]);
		expect(fs.lstatSync(tokenLink, { throwIfNoEntry: false })).toBeUndefined();
		await expect(createClient({ baseUrl: f.server!.url, token: rawToken }).agents.claimFolder(tower.id)).rejects.toMatchObject({ status: 401 });

		// With no argument, release checks the current folder.
		const fromCwd = await f.run(target, ["tower", "release"]);
		expect(fromCwd.code).toBe(0);
		expect(fromCwd.stdout).toContain(`no tower holds ${f.placeKey}`);
	});
});
