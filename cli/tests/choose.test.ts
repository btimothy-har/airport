import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanupCliFixtures, createCliFixture, describeCli, type CliTarget } from "../../testing/cli-spec.ts";

const tempDirs: string[] = [];
const httpServers: Array<{ stop(close?: boolean): void }> = [];

const mkTemp = (tag: string): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `airport-choose-spec-${tag}-`)));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	await cleanupCliFixtures();
	while (httpServers.length) httpServers.pop()!.stop(true);
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function withTempInstall(target: CliTarget): CliTarget {
	const install = mkTemp("install");
	fs.mkdirSync(path.join(install, "bin"), { recursive: true });
	const bin = path.join(install, "bin/airport");
	fs.copyFileSync(target.cmd[0], bin);
	fs.writeFileSync(path.join(install, "airport"), "#!/bin/sh\n", { mode: 0o755 });
	return { name: "rust", cmd: [bin] };
}

function writeStubYazi(binDir: string, pickedPath: string): void {
	fs.writeFileSync(
		path.join(binDir, "yazi"),
		`#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--chooser-file" ]; then out="$2"; shift 2; continue; fi
	shift
done
printf '%s\\n' "${pickedPath}" > "$out"
`,
		{ mode: 0o755 },
	);
}

describeCli("airport choose giving a tower CLI specs", target => {
	test("choose yazi POSTs picked folder with restore=false to /api/v1/machine/towers/open and prompts on error", async () => {
		const f = await createCliFixture({ server: false });
		const runTarget = withTempInstall(target);
		const bin = path.join(path.dirname(f.repo), "bin");
		const tokenFile = path.join(mkTemp("tok"), "human-token");
		fs.writeFileSync(tokenFile, "human-secret\n", { mode: 0o600 });

		const seen: Array<{ method: string; path: string; body: unknown }> = [];
		const replies = [
			() => Response.json({ tower_id: "tw_1", workspace_id: "sp1", terminal: "t1", created: true, plain_omp: false, text: "" }),
			() => Response.json({ workspace_id: "sp2", created: false, plain_omp: true, text: "plain omp session" }),
			() => Response.json({ error: "folder_claimed", message: "this folder's tower is already open in workspace sp1" }, { status: 409 }),
		];
		const srv = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				seen.push({ method: req.method, path: new URL(req.url).pathname, body: await req.json() });
				return replies.shift()!();
			},
		});
		httpServers.push(srv);
		const env = { AIRPORT_SERVER_URL: srv.url.toString().replace(/\/$/, ""), AIRPORT_ADMIN_TOKEN_FILE: tokenFile };

		// 1. Git repo picked -> POSTs { folder, restore: false } and exits 0 without local space.new.
		writeStubYazi(bin, f.repo);
		expect(await f.run(runTarget, ["choose", "yazi"], { env })).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(f.world.calls).toEqual([]);

		// 2. Plain folder picked -> prints response text on stdout.
		const plain = mkTemp("plain");
		writeStubYazi(bin, plain);
		expect(await f.run(runTarget, ["choose", "yazi"], { env })).toEqual({ code: 0, stdout: "plain omp session\n", stderr: "" });

		// 3. Server refusal -> prints error and Press any key to close.
		writeStubYazi(bin, f.repo);
		expect(await f.run(runTarget, ["choose", "yazi"], { env, stdin: "\n" })).toEqual({
			code: 1,
			stdout: "",
			stderr: "this folder's tower is already open in workspace sp1\nPress any key to close.\n",
		});

		expect(seen).toEqual([
			{ method: "POST", path: "/api/v1/machine/towers/open", body: { folder: f.repo, restore: false } },
			{ method: "POST", path: "/api/v1/machine/towers/open", body: { folder: plain, restore: false } },
			{ method: "POST", path: "/api/v1/machine/towers/open", body: { folder: f.repo, restore: false } },
		]);
	});
});
