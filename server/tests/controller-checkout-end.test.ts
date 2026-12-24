import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { type AppSpaceFixture, cleanupStandIns, initGitRepo, makeHerdrAppShim, makeInstallDir, postJson, readJson, startStandIn } from "../../testing/open-tower-standin.ts";
import { cleanHostEnv, cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
const space = (id: string, folder: string, active = true): AppSpaceFixture => ({ id, folder, machine: null, active, tabs: [] });

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

function git(cwd: string, ...args: string[]) {
	const out = Bun.spawnSync(["git", ...args], { cwd, env: cleanHostEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }) });
	if (out.exitCode !== 0) throw new Error(out.stderr.toString());
	return out.stdout.toString();
}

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
		shim, open: () => postJson(`${api}/machine/towers/open`, srv.humanToken),
		end: (id: string) => postJson(`${api}/towers/${id}/end`, srv.humanToken),
		get: (route: string) => fetch(`${api}${route}`, { headers: { authorization: `Bearer ${srv.humanToken}` } }),
	};
}

test("ending a repo tower saves tracked and untracked work before removing its checkout and clearing the path", async () => {
	const home = fs.realpathSync(mkHome());
	const repo = initGitRepo(path.join(home, "app"));
	fs.writeFileSync(path.join(repo, "README.md"), "original\n");
	git(repo, "add", "README.md");
	git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline");
	const { open, end, get } = await rig(home, space("sp1", repo));
	const opened = await open();
	expect(opened.status).toBe(200);
	const { tower_id: id } = await readJson<components["schemas"]["OpenTowerResponse"]>(opened);
	const checkout = (await readJson<Tower>(await get(`/towers/${id}`))).controller_checkout_path!;
	fs.writeFileSync(path.join(checkout, "README.md"), "edited tracked content\n");
	fs.writeFileSync(path.join(checkout, "note.txt"), "new untracked content\n");

	const ended = await end(id!);
	expect(ended.status).toBe(200);
	expect(await readJson(ended)).toMatchObject({ ended: true, tower: { controller_checkout_path: null } });
	expect(await readJson(await get(`/towers/${id}`))).toMatchObject({ controller_checkout_path: null });
	expect(fs.existsSync(checkout)).toBe(false);
	expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(checkout);
	git(repo, "apply", path.join(home, ".airport", "wt", "app", `controller-${id}.patch`));
	expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("edited tracked content\n");
	expect(fs.readFileSync(path.join(repo, "note.txt"), "utf8")).toBe("new untracked content\n");
});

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
