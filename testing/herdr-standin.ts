import * as net from "node:net";
import * as path from "node:path";

export type StandInTerminal = {
	address: string;
	state: "live" | "finished";
	labels?: Record<string, string>;
	argv?: string[];
	cwd?: string;
	pid?: number | null;
	status?: { app?: string | null; state: string } | null;
	omitStatus?: boolean;
	status_ms?: number | null;
	foreground?: { pid?: number | null; name: string; argv: string[]; cwd: string } | null;
};

export function wireTerminal(t: StandInTerminal): Record<string, unknown> {
	const base: Record<string, unknown> = {
		address: t.address,
		state: t.state,
		labels: t.labels ?? {},
		argv: t.argv ?? [],
		cwd: t.cwd ?? "/w",
		pid: t.pid ?? null,
		status_ms: t.status_ms ?? null,
		foreground: t.foreground ?? null,
	};
	if (!t.omitStatus) base.status = t.status ?? null;
	return base;
}
export type StandInRpcHandler = (
	req: { id: number; method: string; params?: Record<string, unknown> },
	reply: (result: unknown) => void,
	fail: (kind: string, message: string) => void,
) => void;

export interface HerdrStandIn {
	sockPath: string;
	waitConnected(attempt?: number, timeoutMs?: number): Promise<void>;
	sendStarted(terminal: string, status?: { app?: string; state: string } | null, statusMs?: number | null, labels?: Record<string, string>): void;
	sendStatus(terminal: string, status: { app?: string; state: string } | null, statusMs?: number | null): void;
	sendFinished(terminal: string, reason?: string, exitCode?: number): void;
	setNextSnapshot(terms: StandInTerminal[]): void;
	dropClient(): void;
	close(): Promise<void>;
}

export async function startHerdrStandIn(
	home: string,
	initialTerms: StandInTerminal[],
	onRpc?: StandInRpcHandler,
): Promise<HerdrStandIn> {
	const sockPath = path.join(home, "herdr.sock");
	let nextTerms = initialTerms, seq = 0, connCount = 0, active: net.Socket | null = null;
	const sockets: net.Socket[] = [];
	const wire = (ts: StandInTerminal[]) => ts.map(wireTerminal);
	const send = (s: net.Socket, obj: unknown) => s.write(`${JSON.stringify(obj)}\n`);
	const server = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
				const reply = (result: unknown) => send(socket, { jsonrpc: "2.0", id: req.id, result });
				const fail = (kind: string, message: string) => send(socket, { jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } });
				if (req.method === "hello") reply({ generation: 1, core: { id: "c1", name: "standin" } });
				else if (req.method === "events.subscribe") { active = socket; connCount += 1; reply({ seq: ++seq, terminals: wire(nextTerms) }); }
				else if (onRpc) onRpc(req, reply, fail);
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(sockPath, listening.resolve);
	await listening.promise;
	return {
		sockPath,
		async waitConnected(attempt = 1, timeoutMs = 4000) {
			const end = Date.now() + timeoutMs;
			while (Date.now() < end) { if (connCount >= attempt) return; await Bun.sleep(20); }
			throw new Error(`timed out waiting for stand-in connection ${attempt}`);
		},
		sendStarted: (terminal, status = null, statusMs = Date.now(), labels = {}) => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "created", data: { address: terminal, state: "live", labels, argv: [], cwd: "/w", status, status_ms: statusMs } } }),
		sendStatus: (terminal, status, statusMs = Date.now()) => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "status", data: { status, status_ms: statusMs } } }),
		sendFinished: (terminal, reason = "exited", exitCode = 0) => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "finished", data: { reason, exit_code: exitCode } } }),
		setNextSnapshot: terms => { nextTerms = terms; },
		dropClient: () => { active?.destroy(); active = null; },
		async close() { while (sockets.length) sockets.pop()!.destroy(); await new Promise<void>(r => server.close(() => r())); },
	};
}

export async function endSessionViaHerdr(
	admin: { agents: { listSessions(space: string, prefix?: string): Promise<Array<{ key: string; presence: string }>> } },
	herdr: HerdrStandIn,
	space: string,
	key: string,
	snapshot: StandInTerminal[],
) {
	herdr.setNextSnapshot(snapshot);
	herdr.dropClient();
	await herdr.waitConnected(2);
	const deadline = Date.now() + 4_000;
	while (Date.now() < deadline) {
		const sessions = await admin.agents.listSessions(space, key);
		if (sessions.find(s => s.key === key)?.presence === "ended") return;
		// Real-server integration poll: Herdr snapshot reconciliation runs asynchronously on the server.
		await Bun.sleep(25);
	}
	throw new Error(`timed out waiting for ${key} to end via Herdr`);
}
