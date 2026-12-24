import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AppSpaceFixture, cleanupStandIns, initGitRepo, makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn } from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

const space = (id: string, folder: string, active = true): AppSpaceFixture => ({ id, folder, machine: null, active, tabs: [] });

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});


// Change the next listing after returning the original active workspace to open_tower.
function swapAfterListing(home: string, shim: { binDir: string; statePath: string }, spaces: AppSpaceFixture[]) {
	const bin = path.join(home, "wrap-bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "herdr-app"), `#!/usr/bin/env bun
import * as fs from "node:fs";
const args = process.argv.slice(2);
const out = Bun.spawnSync([${JSON.stringify(path.join(shim.binDir, "herdr-app"))}, ...args]);
const marker = ${JSON.stringify(path.join(bin, "listed"))};
if (args[0] === "ls" && !fs.existsSync(marker)) {
	const file = ${JSON.stringify(shim.statePath)};
	const state = JSON.parse(fs.readFileSync(file, "utf8"));
	state.spaces = ${JSON.stringify(spaces)};
	fs.writeFileSync(file, JSON.stringify(state));
	fs.writeFileSync(marker, "");
}
process.stdout.write(out.stdout);
process.stderr.write(out.stderr);
process.exit(out.exitCode);
`, { mode: 0o755 });
	return `${bin}:${shim.binDir}`;
}

async function rig(home: string, initial: AppSpaceFixture, next?: AppSpaceFixture[]) {
	const standIn = await startStandIn(home, []);
	const shim = makeHerdrAppShim(home, [initial]);
	const bin = next ? swapAfterListing(home, shim, next) : shim.binDir;
	const srv = await startServer(home, {
		AIRPORT_HOME: path.join(home, "ap"), AIRPORT_INSTALL_DIR: makeInstallDir(home),
		AIRPORT_HERDR_SOCKET: standIn.sockPath, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`,
	});
	await standIn.waitConnected();
	const api = `${srv.url}/api/v1`;
	return {
		standIn, shim, srv,
		open: () => postJson(`${api}/machine/towers/open`, srv.humanToken),
		get: (route: string) => fetch(`${api}${route}`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
	};
}

test.each([
	["switches folder", (a: string, b: string) => [space("sp2", b)]],
	["switches id in the same folder", (a: string) => [space("sp2", a)]],
	["disappears", (a: string) => [space("sp1", a, false)]],
] as const)("open refuses without side effects when the active workspace %s", async (_label, next) => {
	const home = fs.realpathSync(mkHome());
	const a = initGitRepo(path.join(home, "a"));
	const b = initGitRepo(path.join(home, "b"));
	const { open, shim, get } = await rig(home, space("sp1", a), next(a, b));

	const res = await open();
	expect(res.status).toBe(409);
	expect(await readJson(res)).toMatchObject({ error: "conflict", message: "the active workspace changed: try again" });
	expect(shim.readLog().some(line => line.startsWith("do tab.new"))).toBe(false);
	expect(await readJson(await get("/towers"))).toMatchObject({ towers: [] });
});
