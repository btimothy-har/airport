import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { createClient } from "../../client/index.ts";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

type NewFlightResponse = components["schemas"]["NewFlightResponse"];
type ErrorBody = { error: string; message: string };

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const closed = Promise.withResolvers<void>();
		servers.pop()!.close(() => closed.resolve());
		await closed.promise;
	}
	while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	execFileSync("git", args, {
		cwd,
		stdio: "ignore",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "T",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "T",
			GIT_COMMITTER_EMAIL: "t@e",
		},
	});
}

async function startOkHerdr(sockPath: string) {
	let seq = 0;
	const srv = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string };
				let result: Record<string, unknown> = {};
				if (req.method === "hello") result = { generation: 1, core: { id: "c1", name: "standin" } };
				else if (req.method === "events.subscribe") result = { seq: 1, terminals: [] };
				else if (req.method === "terminal.run") {
					seq += 1;
					result = { address: `t_${seq}`, state: "live", labels: {}, cwd: "/w", pid: 100 + seq };
				} else if (req.method === "terminal.wait") {
					result = { terminal: `t_${seq}`, ended: false, reason: "timeout", turn: 1 };
				}
				socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
			}
		});
	});
	servers.push(srv);
	const listening = Promise.withResolvers<void>();
	srv.once("error", listening.reject);
	srv.listen(sockPath, listening.resolve);
	await listening.promise;
}

describe("POST /api/v1/machine/towers/{tower_id}/flights copies, remotes, setup commands, and herdr_unavailable", () => {
	test("accepts relative and tilde repo, fetches origin default branch, runs setup_command, and rolls back on broken origin or failing setup", async () => {
		const home = mkHome();
		dirs.push(home);
		const fakeUserHome = path.join(home, "userhome");
		const installDir = path.join(home, "install");
		fs.mkdirSync(path.join(installDir, "prompts/templates"), { recursive: true });
		fs.writeFileSync(path.join(installDir, "prompts/templates/FLIGHT_TEMPLATE.md"), "Role {{flight}} in {{tower}}");
		fs.mkdirSync(fakeUserHome, { recursive: true });

		// Bare origin + working clone under fakeUserHome/myrepo so both "." and "~/myrepo" resolve to it.
		const bareOrigin = path.join(home, "origin.git");
		fs.mkdirSync(bareOrigin, { recursive: true });
		git(bareOrigin, "init", "--bare", "-b", "main");

		const seedRepo = path.join(home, "seed");
		fs.mkdirSync(seedRepo, { recursive: true });
		git(seedRepo, "init", "-b", "main");
		fs.writeFileSync(path.join(seedRepo, "README.md"), "v1\n");
		git(seedRepo, "add", ".");
		git(seedRepo, "commit", "-m", "v1");
		git(seedRepo, "remote", "add", "origin", bareOrigin);
		git(seedRepo, "push", "-u", "origin", "main");

		const clonePath = path.join(fakeUserHome, "myrepo");
		git(fakeUserHome, "clone", bareOrigin, clonePath);
		const repoReal = fs.realpathSync(clonePath);

		// Push a second commit to origin that clonePath has NOT fetched yet.
		fs.writeFileSync(path.join(seedRepo, "FRESH.txt"), "from-origin\n");
		git(seedRepo, "add", ".");
		git(seedRepo, "commit", "-m", "v2");
		git(seedRepo, "push", "origin", "main");

		const sockPath = path.join(home, "herdr.sock");
		await startOkHerdr(sockPath);

		const srv = await startServer(home, {
			HOME: fakeUserHome,
			AIRPORT_INSTALL_DIR: installDir,
			AIRPORT_HERDR_SOCKET: sockPath,
			AIRPORT_LAUNCH_GAP_MS: "0",
		});
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await human.agents.createTower({ place_key: repoReal, place_path: repoReal, repo_label: "myrepo" });
		await human.agents.updateTower(tower.id, { repo: { key: repoReal, label: "myrepo", main: repoReal } });

		const listWts = () => {
			const wtRoot = path.join(fakeUserHome, ".airport/wt");
			return fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot, { recursive: true }) : [];
		};
		const postNew = (body: Record<string, unknown>) =>
			fetch(`${srv.url}/api/v1/machine/towers/${tower.id}/flights`, {
				method: "POST",
				headers: { authorization: `Bearer ${srv.humanToken}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		// Place setup_command writes a marker in the worktree + relative repo "." fetches origin/main.
		await human.places.set({ folder: repoReal, setup_command: "echo ran > .setup-marker" });
		const rRel = await postNew({ id: "rel-1", title: "Relative", charter: "Go", repo: "." });
		expect(rRel.status).toBe(201);
		const rel: NewFlightResponse = await rRel.json();
		expect(rel.flight.copy.base).toBe("refs/remotes/origin/main");
		expect(fs.readFileSync(path.join(rel.flight.copy.path, "FRESH.txt"), "utf8").trim()).toBe("from-origin");
		expect(fs.readFileSync(path.join(rel.flight.copy.path, ".setup-marker"), "utf8").trim()).toBe("ran");
		expect(fs.existsSync(path.join(fakeUserHome, ".local/state/airport-launch.lock"))).toBe(false);
		expect(fs.existsSync(path.join(fakeUserHome, ".local/state/airport-launch-settled"))).toBe(false);

		// Tilde repo "~/myrepo" is accepted.
		const rTilde = await postNew({ id: "tilde-1", title: "Tilde", charter: "Go", repo: "~/myrepo" });
		expect(rTilde.status).toBe(201);

		// Failing setup_command returns 502 worktree_failed, leaves no flight row and no worktree folder.
		await human.places.set({ folder: repoReal, setup_command: "exit 1" });
		const wtsBeforeFail = listWts();
		const rSetupFail = await postNew({ id: "setup-bad", title: "Bad setup", charter: "Go" });
		expect(rSetupFail.status).toBe(502);
		expect(((await rSetupFail.json()) as ErrorBody).error).toBe("worktree_failed");
		expect((await human.agents.listFlights(tower.id)).map(f => f.id)).not.toContain("setup-bad");
		expect(listWts()).toEqual(wtsBeforeFail);

		// Clear setup_command, break origin URL -> fetch failure returns 502 worktree_failed, no row, no folder.
		await human.places.remove(repoReal);
		git(repoReal, "remote", "set-url", "origin", path.join(home, "nonexistent-origin.git"));
		const rOriginFail = await postNew({ id: "origin-bad", title: "Bad origin", charter: "Go" });
		expect(rOriginFail.status).toBe(502);
		expect(((await rOriginFail.json()) as ErrorBody).error).toBe("worktree_failed");
		expect((await human.agents.listFlights(tower.id)).map(f => f.id)).not.toContain("origin-bad");
		expect(listWts()).toEqual(wtsBeforeFail);

		// Server without AIRPORT_HERDR_SOCKET returns 503 herdr_unavailable.
		const home2 = mkHome();
		dirs.push(home2);
		const srvNoHerdr = await startServer(home2, {
			HOME: fakeUserHome,
			AIRPORT_INSTALL_DIR: installDir,
		});
		const human2 = createClient({ baseUrl: srvNoHerdr.url, token: srvNoHerdr.humanToken });
		const tower2 = await human2.agents.createTower({ place_key: repoReal, place_path: repoReal, repo_label: "myrepo" });
		await human2.agents.updateTower(tower2.id, { repo: { key: repoReal, label: "myrepo", main: repoReal } });
		const r503 = await fetch(`${srvNoHerdr.url}/api/v1/machine/towers/${tower2.id}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${srvNoHerdr.humanToken}`, "content-type": "application/json" },
			body: JSON.stringify({ id: "no-herdr", title: "No Herdr", charter: "Go" }),
		});
		expect(r503.status).toBe(503);
		expect(((await r503.json()) as ErrorBody).error).toBe("herdr_unavailable");
	}, 25_000);
});
