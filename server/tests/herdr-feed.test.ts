import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { cleanupTestServers, mkHome, startServer } from "../../testing/server.ts";

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const { promise, resolve } = Promise.withResolvers<void>();
		servers.pop()!.close(() => resolve());
		await promise;
	}
});

function readLogs(home: string): string {
	if (!fs.existsSync(home)) return "";
	return fs
		.readdirSync(home)
		.filter(f => f.startsWith("requests.log"))
		.map(f => fs.readFileSync(path.join(home, f), "utf8"))
		.join("\n");
}

async function waitForLog(home: string, needle: string, timeoutMs = 4000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const text = readLogs(home);
		if (text.includes(needle)) return text;
		await Bun.sleep(25);
	}
	throw new Error(`timed out waiting for ${JSON.stringify(needle)} in requests.log:\n${readLogs(home) || "(no log file)"}`);
}

describe("server Herdr live feed attachment", () => {
	test("unset AIRPORT_HERDR_SOCKET runs no feed and logs disabled once", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const log = await waitForLog(home, "disabled: AIRPORT_HERDR_SOCKET not set");
		expect(log.match(/herdr_feed/g)?.length).toBe(1);
		expect((await fetch(`${srv.url}/api/v1/health`)).status).toBe(200);
		await srv.stop();
	});

	test("explicit AIRPORT_HERDR_SOCKET connects, handles disconnect, and reconnects", async () => {
		const home = mkHome();
		const sockPath = path.join(home, "herdr.sock");
		let connCount = 0;
		let firstSocket: net.Socket | undefined;
		const standIn = net.createServer(socket => {
			sockets.push(socket);
			connCount += 1;
			const attempt = connCount;
			if (attempt === 1) firstSocket = socket;
			let buf = "";
			socket.on("data", chunk => {
				buf += chunk.toString();
				while (true) {
					const nl = buf.indexOf("\n");
					if (nl < 0) break;
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					const req = JSON.parse(line) as { id: number; method: string };
					if (req.method === "hello") {
						socket.write(
							`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } })}\n`,
						);
					} else if (req.method === "events.subscribe") {
						const terminals =
							attempt === 1
								? [{ address: "t1", state: "live", labels: { "airport.tower": "tw_1" }, argv: [], cwd: "/w" }]
								: [];
						socket.write(
							`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq: attempt, terminals } })}\n`,
						);
					}
				}
			});
		});
		const listened = Promise.withResolvers<void>();
		standIn.listen(sockPath, () => listened.resolve());
		await listened.promise;
		servers.push(standIn);

		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: sockPath });
		await waitForLog(home, "connected terminals=1");
		firstSocket!.destroy();
		const log = await waitForLog(home, "reconnected terminals=0");
		expect(log).toContain("connected terminals=1");
		expect(log).toContain("disconnected");
		expect(connCount).toBeGreaterThanOrEqual(2);
		await srv.stop();
	});
});
