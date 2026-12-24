import { expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanHostEnv, type RunningServer } from "../../testing/server.ts";

export type StartFlightResponse = components["schemas"]["StartFlightResponse"];

const standIns: HerdrStandIn[] = [];

export async function cleanupStandIns() {
	while (standIns.length) await standIns.pop()!.close();
}

export interface StandInOpts {
	nextAddress?: string;
	failKill?: { terminal: string; kind: string };
	failWaitExit?: { terminal: string; exitCode: number; tail?: string };
	failEndAfterExit?: string[];
	emitEndedOnKill?: boolean;
	onRun?: (params: Record<string, unknown>, address: string) => Promise<void> | void;
	onWait?: (terminal: string) => Promise<void> | void;
}

export async function startStandIn(home: string, initialTerms: StandInTerminal[], opts: StandInOpts = {}) {
	const calls: Array<{ method: string; terminal?: string; params?: Record<string, unknown> }> = [];
	let runSeq = 0;
	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, initialTerms, (req, reply, fail) => {
		const term = typeof req.params?.terminal === "string" ? req.params.terminal : undefined;
		calls.push({ method: req.method, terminal: term, params: req.params });
		if (req.method === "terminal.kill") {
			if (opts.failKill && term === opts.failKill.terminal) {
				fail(opts.failKill.kind, `${term} unavailable`);
			} else if (opts.failEndAfterExit?.includes(term ?? "")) {
				fail("unavailable", `${term} stuck`);
			} else if (opts.emitEndedOnKill && term) {
				standIn.sendFinished(term, "exited", 0);
				// Let the background Herdr feed process the finished event while terminal.kill is in flight to prove SettlingGuard blocks reconcile_terminal_ended.
				setTimeout(() => reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" }), 150);
			} else {
				reply({ address: term, state: "finished", labels: {}, argv: [], cwd: "/w" });
			}
		} else if (req.method === "terminal.run") {
			const address = runSeq === 0 && opts.nextAddress ? opts.nextAddress : `tnew${++runSeq}`;
			if (opts.nextAddress && runSeq === 0) runSeq += 1;
			Promise.resolve(opts.onRun?.(req.params ?? {}, address)).then(() => {
				reply({ address, state: "live", labels: req.params?.labels ?? {}, argv: req.params?.argv ?? [], cwd: req.params?.cwd ?? "/w" });
			});
		} else if (req.method === "terminal.wait") {
			Promise.resolve(term ? opts.onWait?.(term) : undefined).then(() => {
				if (opts.failWaitExit && term === opts.failWaitExit.terminal) {
					reply({
						terminal: term,
						ended: true,
						reason: "exit",
						exit_code: opts.failWaitExit.exitCode,
						signal: null,
						status: null,
						turn: 0,
					});
				} else {
					reply({ terminal: term, ended: false, reason: "timeout", exit_code: null, signal: null, status: null, turn: 0 });
				}
			});
		} else if (req.method === "terminal.read") {
			reply({ text: opts.failWaitExit?.tail ?? "boot error\n", complete: true, how: "history", why: null });
		} else if (req.method === "terminal.rm") {
			reply({ removed: term });
		}
	});
	standIns.push(standIn);
	return { sockPath: standIn.sockPath, calls, standIn, waitConnected: () => standIn.waitConnected() };
}

export const hdrs = (tok: string) => ({ authorization: `Bearer ${tok}`, "content-type": "application/json" });
export const post = (url: string, tok: string, body: unknown = {}) =>
	fetch(url, { method: "POST", headers: hdrs(tok), body: JSON.stringify(body) });
export async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}

export function runGit(cwd: string, ...args: string[]): string {
	const res = Bun.spawnSync(["git", ...args], {
		cwd,
		env: cleanHostEnv({
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		}),
	});
	if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
	return res.stdout.toString().trim();
}

export function makeGitWorktree(home: string, wtName: string) {
	const repo = path.join(home, "repo");
	const wtParent = path.join(home, ".airport", "wt", "repo");
	const wt = path.join(wtParent, wtName);
	fs.mkdirSync(repo, { recursive: true });
	fs.mkdirSync(wtParent, { recursive: true });
	runGit(repo, "init", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
	runGit(repo, "add", ".");
	runGit(repo, "commit", "-m", "init");
	runGit(repo, "worktree", "add", "-b", `wt/${wtName}`, wt, "main");
	return { repo, wt };
}

export async function putFlight(
	srv: RunningServer, towerId: string, repo: string, id: string, terminal: string, copyPath: string, opts: { launched?: number } = {},
) {
	const res = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, {
		method: "POST",
		headers: hdrs(srv.humanToken),
		body: JSON.stringify({
			callsign: id,
			title: id,
			charter: "work",
			repo: { key: repo, label: "repo", main: repo, folder: null },
			effort: "med",
			terminal,
			launched: opts.launched ?? Date.now() - 600_000,
			copy: { kind: "full", path: copyPath, branch: `wt/${id}`, base: "main" },
		}),
	});
	expect(res.status).toBe(201);
	return (await readJson<{ id: string }>(res)).id;
}

export async function flightAgentId(srv: RunningServer, towerId: string, flightId: string): Promise<string> {
	const res = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, { headers: hdrs(srv.humanToken) });
	const body = await readJson<{ flights: Array<{ id: string; pilot_agent_id: string }> }>(res);
	return body.flights.find(f => f.id === flightId)!.pilot_agent_id;
}

export const isolatedEnv = (home: string, extra: Record<string, string> = {}) => {
	const installDir = path.join(home, "install");
	const tplDir = path.join(installDir, "prompts", "templates");
	fs.mkdirSync(tplDir, { recursive: true });
	fs.writeFileSync(path.join(tplDir, "FLIGHT_TEMPLATE.md"), "# Role\nFlight {{flight}} of {{tower}}\n");
	const checkerDir = path.join(installDir, "omp-session", "checker");
	fs.mkdirSync(checkerDir, { recursive: true });
	fs.copyFileSync(path.resolve(import.meta.dir, "..", "..", "omp-session", "checker", "checker.yml"), path.join(checkerDir, "checker.yml"));
	return {
		AIRPORT_HOME: path.join(home, "airport"),
		AIRPORT_INSTALL_DIR: installDir,
		PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
		...extra,
	};
};
