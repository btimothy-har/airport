import * as net from "node:net";
import * as path from "node:path";

export type StandInTerminal = { address: string; state: "live" | "finished"; status?: { app?: string; state: string } | null; status_ms?: number | null };
export interface HerdrStandIn {
	sockPath: string;
	waitConnected(attempt?: number, timeoutMs?: number): Promise<void>;
	sendStarted(terminal: string, status?: { app?: string; state: string } | null, statusMs?: number | null): void;
	sendStatus(terminal: string, status: { app?: string; state: string } | null, statusMs?: number | null): void;
	sendFinished(terminal: string): void;
	setNextSnapshot(terms: StandInTerminal[]): void;
	dropClient(): void;
	close(): Promise<void>;
}

export async function startHerdrStandIn(home: string, initialTerms: StandInTerminal[]): Promise<HerdrStandIn> {
	const sockPath = path.join(home, "herdr.sock");
	let nextTerms = initialTerms, seq = 0, connCount = 0, active: net.Socket | null = null;
	const sockets: net.Socket[] = [];
	const wire = (ts: StandInTerminal[]) => ts.map(t => ({ address: t.address, state: t.state, labels: {}, argv: [], cwd: "/w", status: t.status ?? null, status_ms: t.status_ms ?? null }));
	const send = (s: net.Socket, obj: unknown) => s.write(`${JSON.stringify(obj)}\n`);
	const server = net.createServer(socket => {
		sockets.push(socket);
		active = socket;
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string };
				if (req.method === "hello") send(socket, { jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } });
				else if (req.method === "events.subscribe") { connCount += 1; send(socket, { jsonrpc: "2.0", id: req.id, result: { seq: ++seq, terminals: wire(nextTerms) } }); }
			}
		});
	});
	await new Promise<void>(resolve => server.listen(sockPath, resolve));
	return {
		sockPath,
		async waitConnected(attempt = 1, timeoutMs = 4000) {
			const end = Date.now() + timeoutMs;
			while (Date.now() < end) { if (connCount >= attempt) return; await Bun.sleep(20); }
			throw new Error(`timed out waiting for stand-in connection ${attempt}`);
		},
		sendStarted: (terminal, status = null, statusMs = Date.now()) => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "created", data: { address: terminal, state: "live", labels: {}, argv: [], cwd: "/w", status, status_ms: statusMs } } }),
		sendStatus: (terminal, status, statusMs = Date.now()) => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "status", data: { status, status_ms: statusMs } } }),
		sendFinished: terminal => send(active!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "finished", data: { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() } } }),
		setNextSnapshot: terms => { nextTerms = terms; },
		dropClient: () => { active?.destroy(); active = null; },
		async close() { while (sockets.length) sockets.pop()!.destroy(); await new Promise<void>(r => server.close(() => r())); },
	};
}
