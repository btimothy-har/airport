import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

export type StandInTerm = {
	address: string;
	state: "live" | "finished";
	labels?: Record<string, string>;
	argv?: string[];
	cwd?: string;
	pid?: number | null;
	status?: { app?: string | null; state: string } | null;
	omitStatus?: boolean;
	foreground?: { pid?: number | null; name: string; argv: string[]; cwd: string } | null;
};

export type AppSpaceFixture = {
	id: string;
	folder: string;
	machine: string | null;
	active?: boolean;
	tabs: Array<{ id: string; name: string; terminals: Array<{ terminal: string; pane: string }> }>;
};

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

export async function cleanupStandIns() {
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const closed = Promise.withResolvers<void>();
		servers.pop()!.close(() => closed.resolve());
		await closed.promise;
	}
}

export async function startStandIn(home: string, initialTerms: StandInTerm[]) {
	const sockPath = path.join(home, "herdr.sock");
	const connected = Promise.withResolvers<void>();
	const terms = new Map<string, StandInTerm>();
	for (const t of initialTerms) terms.set(t.address, { labels: {}, argv: [], cwd: "/w", ...t });
	const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
	const subscriberSockets: net.Socket[] = [];

	const wireOf = (t: StandInTerm) => {
		const base: Record<string, unknown> = {
			address: t.address,
			state: t.state,
			labels: t.labels ?? {},
			argv: t.argv ?? [],
			cwd: t.cwd ?? "/w",
			pid: t.pid ?? null,
			foreground: t.foreground ?? null,
		};
		if (!t.omitStatus) base.status = t.status ?? null;
		return base;
	};

	const standIn = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
				const params = req.params ?? {};
				if (req.method === "hello") {
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } })}\n`);
				} else if (req.method === "events.subscribe") {
					subscriberSockets.push(socket);
					const all = [...terms.values()].map(wireOf);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq: 1, terminals: all } })}\n`);
					connected.resolve();
				} else if (req.method === "terminal.get") {
					rpcLog.push({ method: req.method, params });
					const addr = String(params.terminal ?? "");
					const t = terms.get(addr);
					if (t) {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: wireOf(t) })}\n`);
					} else {
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "not found", data: { kind: "not_found" } } })}\n`);
					}
				} else if (req.method === "terminal.label") {
					rpcLog.push({ method: req.method, params });
					const addr = String(params.terminal ?? "");
					const existing = terms.get(addr) ?? { address: addr, state: "live", labels: {}, argv: [], cwd: "/w" };
					existing.labels = { ...(existing.labels ?? {}), ...(params.labels as Record<string, string>) };
					terms.set(addr, existing);
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: wireOf(existing) })}\n`);
				} else if (req.method === "terminal.send") {
					rpcLog.push({ method: req.method, params });
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { turn: 1, status: null, started: true } })}\n`);
				}
			}
		});
	});
	servers.push(standIn);
	const listening = Promise.withResolvers<void>();
	standIn.once("error", listening.reject);
	standIn.listen(sockPath, listening.resolve);
	await listening.promise;

	let seq = 2;
	return {
		sockPath,
		rpcLog,
		waitConnected: () => connected.promise,
		setTerminal(t: StandInTerm) {
			const merged = { labels: {}, argv: [], cwd: "/w", ...t };
			terms.set(t.address, merged);
			const wire = wireOf(merged);
			for (const s of subscriberSockets) {
				if (s.destroyed) continue;
				const ev =
					merged.state === "finished"
						? { seq: seq++, type: "finished", terminal: merged.address, data: { reason: "exited", exit_code: 0 } }
						: { seq: seq++, type: "created", terminal: merged.address, data: wire };
				s.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: ev })}\n`);
			}
		},
	};
}

export function initGitRepo(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir });
	return fs.realpathSync(dir);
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
	if (cmd === "tab.move") {
		if (st.failTabMove) {
			console.log(JSON.stringify({ error: "tab.move refused" }));
			process.exit(1);
		}
		console.log(JSON.stringify({}));
		process.exit(0);
	}
	if (cmd === "pane.split") {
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
	console.log(JSON.stringify({}));
	process.exit(0);
}
console.log(JSON.stringify({ error: "unknown" }));
process.exit(1);
`;
	fs.writeFileSync(path.join(binDir, "herdr-app"), script, { mode: 0o755 });
	return {
		binDir,
		statePath,
		setSpaces(spaces: AppSpaceFixture[]) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.spaces = spaces;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setFailTabNew(fail: boolean) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.failTabNew = fail;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setFailTabMove(fail: boolean) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.failTabMove = fail;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setNextSpace(spaceId: string) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.nextSpace = spaceId;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setBlock(cmd: string | null, enteredFile: string | null, releaseFile: string | null) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.blockOnCmd = cmd;
			st.enteredFile = enteredFile;
			st.releaseFile = releaseFile;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
		setNextTerm(term: string) {
			const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
			st.nextTerm = term;
			fs.writeFileSync(statePath, JSON.stringify(st));
		},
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
