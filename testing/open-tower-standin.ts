import * as fs from "node:fs";
import * as path from "node:path";
import {
	startHerdrStandIn,
	wireTerminal,
	type HerdrStandIn,
	type StandInTerminal,
} from "./herdr-standin.ts";

import { initGitRepo as initEmptyRepo } from "./cli-spec.ts";
import { cleanHostEnv } from "./server.ts";

export function initGitRepo(folder: string): string {
	const repo = initEmptyRepo(folder);
	const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"], {
		cwd: repo, env: cleanHostEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return repo;
}
export type { StandInTerminal as StandInTerm } from "./herdr-standin.ts";

export type AppSpaceFixture = {
	id: string;
	folder: string;
	machine: string | null;
	active?: boolean;
	tabs: Array<{ id: string; name: string; terminals: Array<{ terminal: string; pane: string }> }>;
};

const activeStandIns: HerdrStandIn[] = [];

export async function cleanupStandIns() {
	while (activeStandIns.length) await activeStandIns.pop()!.close();
}

export async function startStandIn(home: string, initialTerms: StandInTerminal[]) {
	const terms = new Map<string, StandInTerminal>();
	for (const t of initialTerms) terms.set(t.address, { labels: {}, argv: [], cwd: "/w", ...t });
	const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
	let failSend = false;
	let failLabel = false;
	let failGetFor: string | null = null;

	const herdr = await startHerdrStandIn(home, initialTerms, (req, reply, fail) => {
		const params = req.params ?? {};
		if (req.method === "terminal.get") {
			rpcLog.push({ method: req.method, params });
			const addr = String(params.terminal ?? "");
			if (failGetFor === addr) {
				fail("internal", `cannot read ${addr}`);
				return;
			}
			const t = terms.get(addr);
			if (t) reply(wireTerminal(t));
			else fail("not_found", `not found: ${addr}`);
		} else if (req.method === "terminal.label") {
			rpcLog.push({ method: req.method, params });
			if (failLabel) {
				fail("internal", "label refused");
				return;
			}
			const addr = String(params.terminal ?? "");
			const existing = terms.get(addr) ?? { address: addr, state: "live", labels: {}, argv: [], cwd: "/w" };
			existing.labels = { ...(existing.labels ?? {}), ...(params.labels as Record<string, string>) };
			terms.set(addr, existing);
			herdr.sendLabels(addr, existing.labels);
			reply(wireTerminal(existing));
		} else if (req.method === "terminal.send") {
			rpcLog.push({ method: req.method, params });
			if (failSend) {
				fail("internal", "send refused");
				return;
			}
			reply({ turn: 1, status: null, started: true });
		}
	});
	activeStandIns.push(herdr);

	return {
		sockPath: herdr.sockPath,
		rpcLog,
		waitConnected: () => herdr.waitConnected(1),
		setFailSend(v: boolean) { failSend = v; },
		setFailLabel(v: boolean) { failLabel = v; },
		setFailGet(addr: string | null) { failGetFor = addr; },
		setTerminal(t: StandInTerminal) {
			const merged = { labels: terms.get(t.address)?.labels ?? {}, argv: [], cwd: "/w", ...t };
			terms.set(t.address, merged);
			if (merged.state === "finished") {
				herdr.sendFinished(merged.address, "exited", 0);
			} else {
				herdr.sendStarted(merged.address, merged.status ? { app: merged.status.app ?? undefined, state: merged.status.state } : null, Date.now(), merged.labels);
			}
		},
		setTerminalRpcOnly(t: StandInTerminal) {
			const merged = { labels: terms.get(t.address)?.labels ?? {}, argv: [], cwd: "/w", ...t };
			terms.set(t.address, merged);
		},
		async syncSnapshot(nextTerms: StandInTerminal[], attempt: number) {
			const merged = nextTerms.map(t => ({ labels: terms.get(t.address)?.labels ?? {}, argv: [], cwd: "/w", ...t }));
			for (const t of merged) terms.set(t.address, t);
			herdr.setNextSnapshot(merged);
			herdr.dropClient();
			await herdr.waitConnected(attempt);
		},
	};
}

export function makeInstallDir(home: string, withTemplate = true): string {
	const install = path.join(home, "install");
	if (withTemplate) {
		const tpl = path.join(install, "prompts/templates/CONTROLLER_TEMPLATE.md");
		fs.mkdirSync(path.dirname(tpl), { recursive: true });
		fs.writeFileSync(tpl, "controller of {{label}}\n{{scope}}\n");
	} else {
		fs.mkdirSync(install, { recursive: true });
	}
	return install;
}

export function makeHerdrAppShim(
	home: string,
	initialSpaces: AppSpaceFixture[],
	opts?: { failTabNew?: boolean; newTabTerminal?: string; newSpaceId?: string },
) {
	const binDir = path.join(home, "bin");
	const statePath = path.join(home, "herdr-state.json");
	const logPath = path.join(home, "herdr-app.log");
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(
		statePath,
		JSON.stringify({
			spaces: initialSpaces,
			failTabNew: opts?.failTabNew ?? false,
			failTabMove: false,
			nextTerm: opts?.newTabTerminal ?? "t10",
			nextSpace: opts?.newSpaceId ?? "sp-new",
			blockOnCmd: null,
			enteredFile: null,
			releaseFile: null,
		}),
	);
	const script = `#!/usr/bin/env bun
import * as fs from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
const args = process.argv.slice(2);
fs.appendFileSync(logPath, args.join(" ") + "\\n");
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "ls") {
	console.log(JSON.stringify({ spaces: st.spaces }));
	process.exit(0);
}
if (args[0] === "do") {
	const cmd = args[1];
	const payload = args[2] ? JSON.parse(args[2]) : {};
	if (st.blockOnCmd && cmd === st.blockOnCmd && st.enteredFile && st.releaseFile) {
		fs.writeFileSync(st.enteredFile, "entered");
		const sab = new Int32Array(new SharedArrayBuffer(4));
		while (!fs.existsSync(st.releaseFile)) {
			Atomics.wait(sab, 0, 0, 10);
		}
	}
	if (cmd === "space.new") {
		const id = st.nextSpace;
		for (const sp of st.spaces) sp.active = false;
		st.spaces.push({ id, folder: payload.folder, machine: null, active: true, tabs: [] });
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({ space: id }));
		process.exit(0);
	}
	if (cmd === "tab.new") {
		if (st.failTabNew) {
			console.log(JSON.stringify({ error: "tab.new refused" }));
			process.exit(1);
		}
		const tabId = "tb-" + payload.name;
		const term = st.nextTerm;
		const sp = st.spaces.find((s: { id: string }) => s.id === payload.space);
		if (sp) sp.tabs.push({ id: tabId, name: payload.name, terminals: [{ terminal: term, pane: "p-" + term }] });
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({ tab: tabId, terminal: term }));
		process.exit(0);
	}
	if (cmd === "tab.close") {
		for (const sp of st.spaces) {
			sp.tabs = sp.tabs.filter((tb: { id: string }) => tb.id !== payload.id);
		}
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	if (cmd === "tab.move") {
		if (st.failTabMove) {
			console.log(JSON.stringify({ error: "tab.move refused" }));
			process.exit(1);
		}
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	if (cmd === "pane.split") {
		if (st.failPaneSplit) {
			console.log(JSON.stringify({ error: "pane.split refused" }));
			process.exit(1);
		}
		for (const sp of st.spaces) {
			for (const tb of sp.tabs) {
				if (tb.terminals.some((e: { pane: string }) => e.pane === payload.pane)) {
					tb.terminals.push({ terminal: "t-companion", pane: "p-companion" });
				}
			}
		}
		fs.writeFileSync(statePath, JSON.stringify(st));
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	if (cmd === "pane.focus") {
		if (st.failPaneFocus) {
			console.log(JSON.stringify({ error: "pane.focus refused" }));
			process.exit(1);
		}
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	console.log(JSON.stringify({}));
	process.exit(0);
}
console.log(JSON.stringify({ error: "unknown" }));
process.exit(1);
`;
	fs.writeFileSync(path.join(binDir, "herdr-app"), script, { mode: 0o755 });
	const patchState = (patch: Record<string, unknown>) => {
		const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
		Object.assign(st, patch);
		fs.writeFileSync(statePath, JSON.stringify(st));
	};

	return {
		binDir,
		statePath,
		setSpaces: (spaces: AppSpaceFixture[]) => patchState({ spaces }),
		setFailTabNew: (failTabNew: boolean) => patchState({ failTabNew }),
		setFailTabMove: (failTabMove: boolean) => patchState({ failTabMove }),
		setFailPaneSplit: (failPaneSplit: boolean) => patchState({ failPaneSplit }),
		setFailPaneFocus: (failPaneFocus: boolean) => patchState({ failPaneFocus }),
		setNextSpace: (nextSpace: string) => patchState({ nextSpace }),
		setBlock: (blockOnCmd: string | null, enteredFile: string | null, releaseFile: string | null) =>
			patchState({ blockOnCmd, enteredFile, releaseFile }),
		setNextTerm: (nextTerm: string) => patchState({ nextTerm }),
		readLog: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : []),
		clearLog: () => {
			if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
		},
	};
}

export const postJson = (url: string, tok: string, body: unknown = {}, signal?: AbortSignal) =>
	fetch(url, {
		method: "POST",
		headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
		body: JSON.stringify(body),
		signal,
	});

export async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}
