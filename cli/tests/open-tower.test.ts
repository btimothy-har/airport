import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const httpServers: Array<{ stop(close?: boolean): void }> = [];

afterEach(async () => {
	await cleanupCliFixtures();
	while (httpServers.length) httpServers.pop()!.stop(true);
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): { target: CliTarget; herdrHome: string } {
	const herdrHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-open-herdr-")));
	tempDirs.push(herdrHome);
	const install = path.join(herdrHome, "airport");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { target: { name: "rust", cmd: [bin] }, herdrHome };
}

describeCli("airport open tower CLI specs", target => {
	test("POSTs /api/v1/machine/towers/open with restore=true, prints response text and deferred layout warning, and forwards server errors", async () => {
		const f = await createCliFixture({ server: false });
		const { target: runTarget, herdrHome } = withTempInstall(target);
		const layoutsDir = path.join(herdrHome, "layouts");
		fs.mkdirSync(layoutsDir, { recursive: true });
		fs.writeFileSync(path.join(layoutsDir, "airport.json"), "{}");
		fs.writeFileSync(path.join(layoutsDir, "main.json"), JSON.stringify({ id: "root", type: "row", children: [{ id: "work", type: "column", children: [] }] }));

		const tokenFile = path.join(herdrHome, "human-token");
		fs.writeFileSync(tokenFile, "human-secret\n", { mode: 0o600 });

		const seen: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
		const replies = [
			() => Response.json({ tower_id: "tw_1", workspace_id: "sp1", terminal: "t1", created: true, plain_omp: false, text: "" }),
			() => Response.json({ tower_id: "tw_1", workspace_id: "sp1", terminal: "t1", created: false, plain_omp: false, text: "the controller is still starting: try again in a few seconds" }),
			() => Response.json({ error: "folder_claimed", message: "this folder's tower is already open in workspace sp1" }, { status: 409 }),
		];
		const srv = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				seen.push({
					method: req.method,
					path: url.pathname,
					auth: req.headers.get("authorization"),
					body: await req.json(),
				});
				return replies.shift()!();
			},
		});
		httpServers.push(srv);

		const env = { AIRPORT_SERVER_URL: srv.url.toString().replace(/\/$/, ""), AIRPORT_ADMIN_TOKEN_FILE: tokenFile };

		// 1. Normal open: empty text -> silent exit 0, layout synced locally, zero local herdr-app calls.
		expect(await f.run(runTarget, ["open", "tower"], { env })).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(fs.readFileSync(path.join(layoutsDir, "airport.json"), "utf8")).toContain('"work"');
		expect(f.world.calls).toEqual([]);

		// 2. Non-empty response text + deferred layout warning when main.json is corrupt.
		fs.writeFileSync(path.join(layoutsDir, "main.json"), "{bad-json");
		const starting = await f.run(runTarget, ["open", "tower"], { env });
		expect(starting.code).toBe(0);
		expect(starting.stdout).toContain("the controller is still starting: try again in a few seconds\nlayout:");

		// 3. Server 409 error surfaces verbatim on stderr.
		const held = await f.run(runTarget, ["open", "tower"], { env });
		expect(held).toEqual({
			code: 1,
			stdout: "",
			stderr: "this folder's tower is already open in workspace sp1\n",
		});

		expect(seen).toEqual([
			{ method: "POST", path: "/api/v1/machine/towers/open", auth: "Bearer human-secret", body: { restore: true } },
			{ method: "POST", path: "/api/v1/machine/towers/open", auth: "Bearer human-secret", body: { restore: true } },
			{ method: "POST", path: "/api/v1/machine/towers/open", auth: "Bearer human-secret", body: { restore: true } },
		]);
	});
});
