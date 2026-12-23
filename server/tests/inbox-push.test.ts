import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { testServerEnv } from "../../testing/server.ts";
interface InboxUnreadEvent {
	id: number;
	type: string;
	tower_id: string | null;
	data: {
		tower_id: string;
		total: number;
		updates: number;
		messages: number;
		conditions: number;
	};
}

interface RawSseFrame {
	id?: string;
	event?: string;
	data: string;
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const aborters: AbortController[] = [];
const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (standIns.length) await standIns.pop()!.close();
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkHome(prefix = "airport-push-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home, extraEnv),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Not listening yet.
				}
			}
		}
		if (proc.exitCode !== null) {
			const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
			throw new Error(`airport-server exited ${proc.exitCode}: ${stderr}`);
		}
		await Bun.sleep(25);
	}
	throw new Error("airport-server did not become ready");
}

function auth(token: string) {
	return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
	const res = await fetch(url, { ...init, headers: auth(token) });
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function createTower(baseUrl: string, humanToken: string, place_key: string): Promise<string> {
	const res = await req<{ id: string }>(`${baseUrl}/api/v1/towers`, humanToken, {
		method: "POST",
		body: JSON.stringify({ place_key, place_path: place_key }),
	});
	expect(res.status).toBe(201);
	return res.body.id;
}

async function mintToken(
	baseUrl: string,
	humanToken: string,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id?: string,
): Promise<string> {
	const res = await req<{ token_file: string }>(`${baseUrl}/api/v1/tokens`, humanToken, {
		method: "POST",
		body: JSON.stringify({
			role,
			tower_id,
			flight_id: flight_id ?? null,
			terminal_key: role === "controller" ? `controller:${tower_id}` : "p1",
		}),
	});
	expect(res.status).toBe(201);
	return fs.readFileSync(res.body.token_file, "utf8").trim();
}

async function putFlight(baseUrl: string, token: string, towerId: string, id: string, title = id, terminal = "p1") {
	const res = await req(`${baseUrl}/api/v1/towers/${towerId}/flights/${id}`, token, {
		method: "PUT",
		body: JSON.stringify({
			id,
			title,
			charter: "c",
			repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
			effort: "med",
			terminal,
			launched: Date.now(),
			copy: { kind: "full", path: `/work/wt/${id}`, branch: "feat/x", base: "refs/remotes/origin/main" },
		}),
	});
	expect(res.status).toBe(200);
}

async function openSseFrames(url: string, token: string, extraHeaders: Record<string, string> = {}) {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	const frames: RawSseFrame[] = [];
	let buf = "";

	(async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				let idx: number;
				while ((idx = buf.indexOf("\n\n")) !== -1) {
					const block = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					let id: string | undefined;
					let event: string | undefined;
					const dataLines: string[] = [];
					for (const line of block.split("\n")) {
						if (line.startsWith("id:")) id = line.slice(3).trim();
						else if (line.startsWith("event:")) event = line.slice(6).trim();
						else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
					}
					if (dataLines.length > 0) frames.push({ id, event, data: dataLines.join("\n") });
				}
			}
		} catch {
			// Aborted on cleanup.
		}
	})();

	async function waitFor(pred: (list: RawSseFrame[]) => boolean, timeoutMs = 2000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (pred(frames)) return;
			await Bun.sleep(20);
		}
		throw new Error(`timed out waiting for SSE frames; got ${JSON.stringify(frames)}`);
	}

	return { frames, waitFor, close: () => ac.abort() };
}

describe("pushed controller inbox unread count", () => {
	test("pushes compact numeric-only inbox_unread_updated frames to own controller only, with no text leak and no SSE id", async () => {
		const home = mkHome();
		const standIn = await startHerdrStandIn(home, [{ address: "p1", state: "live" }]);
		standIns.push(standIn);
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const t1 = await createTower(url, humanToken, "/work/p1");
		const t2 = await createTower(url, humanToken, "/work/p2");
		const ctrl1 = await mintToken(url, humanToken, "controller", t1);
		const ctrl2 = await mintToken(url, humanToken, "controller", t2);
		const pilot1 = await mintToken(url, humanToken, "pilot", t1, "f1");

		const sCtrl1 = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl1);
		const sCtrl2 = await openSseFrames(`${url}/api/v1/events?tower_id=${t2}&scope=inbox_unread_updated`, ctrl2);
		const sPilot1 = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, pilot1);

		const MARKER = "MARKER-SECRET-99999";

		// 1. Ticket update
		expect(
			(
				await req(`${url}/api/v1/tickets`, pilot1, {
					method: "POST",
					body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: MARKER, body: MARKER }),
				})
			).status,
		).toBe(201);

		// 2. Pilot direct message to controller
		await putFlight(url, humanToken, t1, "f1", MARKER, "p1");
		expect(
			(
				await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot1, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: MARKER }),
				})
			).status,
		).toBe(200);

		// 3. Flight ended condition
		expect(
			(
				await req(`${url}/api/v1/towers/${t1}/sessions`, humanToken, {
					method: "POST",
					body: JSON.stringify({ key: `${t1}/f1@p1`, terminal: "p1", run_id: "r1" }),
				})
			).status,
		).toBe(201);
		standIn.sendFinished("p1");

		await sCtrl1.waitFor((list) =>
			list.some((f) => {
				const ev = JSON.parse(f.data) as InboxUnreadEvent;
				return ev.data.total === 3;
			}),
		);
		await Bun.sleep(80);

		for (const f of sCtrl1.frames) {
			expect(f.event).toBe("inbox_unread_updated");
			expect(f.id).toBeUndefined();
			expect(f.data).not.toContain(MARKER);
			const ev = JSON.parse(f.data) as InboxUnreadEvent;
			expect(Object.keys(ev.data).sort()).toEqual(["conditions", "messages", "total", "tower_id", "updates"]);
		}
		const last = JSON.parse(sCtrl1.frames.at(-1)!.data) as InboxUnreadEvent;
		expect(last.data).toEqual({ tower_id: t1, total: 3, updates: 1, messages: 1, conditions: 1 });
		expect(sCtrl2.frames).toEqual([]);
		expect(sPilot1.frames).toEqual([]);
	});

	test("coalesces unchanged counts and emits zero frames on re-read or duplicate mark-read", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");
		await putFlight(url, humanToken, t1, "f1");
		const sse = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl);

		expect(
			(
				await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: "hi" }),
				})
			).status,
		).toBe(200);
		await sse.waitFor((list) => list.length >= 1);
		const afterPostCount = sse.frames.length;
		const pushedBefore = (JSON.parse(sse.frames.at(-1)!.data) as InboxUnreadEvent).data;

		// Repeated GET /inbox must emit zero pushes and agree with the pushed counts.
		const inbox1 = await req<{ counts: { total: number; updates: number; messages: number; conditions: number }; message_cursor: number }>(
			`${url}/api/v1/towers/${t1}/inbox`,
			ctrl,
		);
		expect(inbox1.body.counts).toEqual({
			total: pushedBefore.total,
			updates: pushedBefore.updates,
			messages: pushedBefore.messages,
			conditions: pushedBefore.conditions,
		});
		expect(inbox1.body.counts.total).toBe(
			inbox1.body.counts.updates + inbox1.body.counts.messages + inbox1.body.counts.conditions,
		);
		await req(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		await Bun.sleep(80);
		expect(sse.frames.length).toBe(afterPostCount);

		// Marking read emits exactly one push to total=0, agreeing with POST /inbox/read and GET /inbox.
		const readResp = await req<{ total: number; updates: number; messages: number; conditions: number }>(
			`${url}/api/v1/towers/${t1}/inbox/read`,
			ctrl,
			{
				method: "POST",
				body: JSON.stringify({ message_cursor: inbox1.body.message_cursor }),
			},
		);
		expect(readResp.status).toBe(200);
		await sse.waitFor((list) => list.length === afterPostCount + 1);
		const zeroEv = JSON.parse(sse.frames.at(-1)!.data) as InboxUnreadEvent;
		expect(zeroEv.data).toEqual({ tower_id: t1, total: 0, updates: 0, messages: 0, conditions: 0 });
		expect(readResp.body).toEqual({
			total: zeroEv.data.total,
			updates: zeroEv.data.updates,
			messages: zeroEv.data.messages,
			conditions: zeroEv.data.conditions,
		});
		const inboxAfter = await req<{ counts: { total: number; updates: number; messages: number; conditions: number } }>(
			`${url}/api/v1/towers/${t1}/inbox`,
			ctrl,
		);
		expect(inboxAfter.body.counts).toEqual(readResp.body);

		// Duplicate mark-read with same cursor emits zero pushes.
		await req(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ message_cursor: inbox1.body.message_cursor }),
		});
		await Bun.sleep(80);
		expect(sse.frames.length).toBe(afterPostCount + 1);
	});

	test("notifies the tower owning a place when a ticket is filed there and leaves other places silent", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/shared");
		const t2 = await createTower(url, humanToken, "/work/other");
		const ctrl1 = await mintToken(url, humanToken, "controller", t1);
		const ctrl2 = await mintToken(url, humanToken, "controller", t2);
		const pilot1 = await mintToken(url, humanToken, "pilot", t1, "f1");

		const s1 = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl1);
		const s2 = await openSseFrames(`${url}/api/v1/events?tower_id=${t2}&scope=inbox_unread_updated`, ctrl2);

		expect(
			(
				await req(`${url}/api/v1/tickets`, pilot1, {
					method: "POST",
					body: JSON.stringify({ place_key: "/work/shared", place_label: "Shared", title: "shared item", body: "d" }),
				})
			).status,
		).toBe(201);

		await s1.waitFor((list) => list.length >= 1);
		expect((JSON.parse(s1.frames.at(-1)!.data) as InboxUnreadEvent).data).toEqual({
			tower_id: t1,
			total: 1,
			updates: 1,
			messages: 0,
			conditions: 0,
		});
		await Bun.sleep(80);
		expect(s2.frames).toEqual([]);
	});

	test("restart with unread items delivers initial count once on reconnect and suppresses unchanged broadcasts", async () => {
		const home = mkHome("airport-push-restart-");
		const first = await startServer(home);
		const t1 = await createTower(first.url, first.humanToken, "/work/p1");
		const ctrl = await mintToken(first.url, first.humanToken, "controller", t1);
		const pilot = await mintToken(first.url, first.humanToken, "pilot", t1, "f1");
		const marker = "SECRET_RESTART_MARKER_7391";
		await putFlight(first.url, first.humanToken, t1, "f1");
		expect(
			(
				await req(`${first.url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: `unread ${marker}` }),
				})
			).status,
		).toBe(200);
		first.proc.kill("SIGTERM");
		await first.proc.exited;

		const second = await startServer(home);
		const sNoCursor = await openSseFrames(`${second.url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl);
		const sWithCursor = await openSseFrames(
			`${second.url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`,
			ctrl,
			{ "Last-Event-ID": "0" },
		);
		await sNoCursor.waitFor((list) => list.length === 1);
		await sWithCursor.waitFor((list) => list.length === 1);
		await Bun.sleep(120);
		// Delivered once per reconnecting controller stream, with no SSE id and no leaked marker text.
		expect(sNoCursor.frames.length).toBe(1);
		expect(sWithCursor.frames.length).toBe(1);
		expect(sNoCursor.frames[0]!.id).toBeUndefined();
		expect(sWithCursor.frames[0]!.id).toBeUndefined();
		expect(sNoCursor.frames[0]!.data).not.toContain(marker);
		expect(sWithCursor.frames[0]!.data).not.toContain(marker);
		expect((JSON.parse(sNoCursor.frames[0]!.data) as InboxUnreadEvent).data).toEqual({
			tower_id: t1,
			total: 1,
			updates: 0,
			messages: 1,
			conditions: 0,
		});

		// Unrelated FlightUpdated leaving counts unchanged must NOT re-announce total=1 (guards boot seeding).
		const putF9 = await req(`${second.url}/api/v1/towers/${t1}/flights/f9`, second.humanToken, {
			method: "PUT",
			body: JSON.stringify({
				id: "f9",
				title: "unrelated",
				charter: "c",
				repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
				effort: "med",
				terminal: "p9",
				launched: Date.now(),
				copy: { kind: "full", path: "/work/wt/f9", branch: "feat/y", base: "refs/remotes/origin/main" },
			}),
		});
		expect(putF9.status).toBe(200);
		await Bun.sleep(120);
		expect(sNoCursor.frames.length).toBe(1);
		expect(sWithCursor.frames.length).toBe(1);

		// A genuine new unread item after restart pushes total=2.
		expect(
			(
				await req(`${second.url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: "second" }),
				})
			).status,
		).toBe(200);
		await sNoCursor.waitFor((list) => list.length === 2);
		expect((JSON.parse(sNoCursor.frames[1]!.data) as InboxUnreadEvent).data).toEqual({
			tower_id: t1,
			total: 2,
			updates: 0,
			messages: 2,
			conditions: 0,
		});
	});

	test("controller connect sends initial count only when unread > 0, never broadcasts to others, and never sends to pilot", async () => {
		const { url, humanToken } = await startServer(mkHome("airport-push-connect-"));
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");
		await putFlight(url, humanToken, t1, "f1");

		// Zero unread: connecting controller gets nothing.
		const sZero = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl);
		await Bun.sleep(120);
		expect(sZero.frames).toEqual([]);
		sZero.close();

		// Items arrive while no controller connection is open.
		const markerTicket = "SECRET_OFFLINE_TICKET_8821";
		const markerMsg = "SECRET_OFFLINE_MSG_9932";
		const filed = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: markerTicket, body: markerTicket }),
		});
		expect(filed.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: markerMsg }),
				})
			).status,
		).toBe(200);

		// Controller connects: receives current count immediately without any further change, no SSE id, no markers.
		const s1 = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl);
		await s1.waitFor((list) => list.length === 1);
		expect(s1.frames[0]!.id).toBeUndefined();
		expect(s1.frames[0]!.data).not.toContain(markerTicket);
		expect(s1.frames[0]!.data).not.toContain(markerMsg);
		expect((JSON.parse(s1.frames[0]!.data) as InboxUnreadEvent).data).toEqual({
			tower_id: t1,
			total: 2,
			updates: 1,
			messages: 1,
			conditions: 0,
		});

		// Second controller connection opens (reconnect): s2 gets the initial frame, s1 does NOT get a broadcast duplicate.
		const s2 = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, ctrl);
		await s2.waitFor((list) => list.length === 1);
		await Bun.sleep(120);
		expect(s1.frames.length).toBe(1);
		expect(s2.frames.length).toBe(1);
		expect(s2.frames[0]!.id).toBeUndefined();
		expect(s2.frames[0]!.data).not.toContain(markerTicket);
		expect(s2.frames[0]!.data).not.toContain(markerMsg);

		// Pilot connecting while unread > 0 gets nothing.
		const sPilot = await openSseFrames(`${url}/api/v1/events?tower_id=${t1}&scope=inbox_unread_updated`, pilot);
		await Bun.sleep(120);
		expect(sPilot.frames).toEqual([]);
	});
});
