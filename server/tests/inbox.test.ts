import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { testServerEnv } from "../../testing/server.ts";

interface InboxUnreadCounts {
	total: number;
	updates: number;
	messages: number;
	conditions: number;
}

interface ConditionEntry {
	flight_terminal: string;
	condition: string;
	hold_number?: number;
}

interface DirectMessage {
	id: number;
	tower_id: string;
	sender_kind: "controller" | "pilot" | "program";
	sender?: string;
	recipient: string;
	text: string;
	at: number;
}

interface ControllerInboxResponse {
	counts: InboxUnreadCounts;
	updates: Array<{ id: number; ticket_id: number; kind?: string }>;
	messages: DirectMessage[];
	conditions: ConditionEntry[];
	cursor: number;
	message_cursor: number;
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const standIns: HerdrStandIn[] = [];

afterEach(async () => {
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

function mkHome(prefix = "airport-inbox-") {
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

function auth(token: string, extra: Record<string, string> = {}) {
	return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra };
}

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
	const res = await fetch(url, {
		...init,
		headers: auth(token, (init.headers as Record<string, string>) ?? {}),
	});
	const text = await res.text();
	const body = text ? (JSON.parse(text) as T) : (undefined as T);
	return { status: res.status, body };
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

async function putFlight(baseUrl: string, token: string, towerId: string, id: string, title: string) {
	const res = await req(`${baseUrl}/api/v1/towers/${towerId}/flights/${id}`, token, {
		method: "PUT",
		body: JSON.stringify({
			id,
			title,
			charter: "c",
			repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
			effort: "med",
			terminal: "p1",
			launched: Date.now(),
			copy: { kind: "full", path: `/work/wt/${id}`, branch: "feat/x", base: "refs/remotes/origin/main" },
		}),
	});
	expect(res.status).toBe(200);
}

async function createTower(baseUrl: string, humanToken: string, place_key: string): Promise<string> {
	const res = await req<{ id: string }>(`${baseUrl}/api/v1/towers`, humanToken, {
		method: "POST",
		body: JSON.stringify({ place_key, place_path: place_key }),
	});
	expect(res.status).toBe(201);
	return res.body.id;
}

async function startWithPilot(home: string) {
	const standIn = await startHerdrStandIn(home, [{ address: "p1", state: "live", status: { app: "omp", state: "idle" } }]);
	standIns.push(standIn);
	const server = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
	await standIn.waitConnected();
	return { ...server, standIn };
}

async function finishPilotAndWait(standIn: HerdrStandIn, url: string, towerId: string, token: string) {
	standIn.sendFinished("p1");
	// Reconciliation runs in the server process; wait until the inbox sees the new condition.
	for (const deadline = Date.now() + 2000; Date.now() < deadline; await Bun.sleep(20)) {
		const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${towerId}/inbox`, token);
		expect(inbox.status).toBe(200);
		if (inbox.body.conditions.some(c => c.flight_terminal === "f1@p1" && c.condition === "ended")) return;
	}
	throw new Error("inbox did not report f1@p1 ended");
}

describe("controller inbox read and mark", () => {
	test("inbox read performs zero SQLite writes even when controller_state has no row", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);

		// Remove the seeded controller_state row to exercise the NULL log_cursor pure-read path.
		const dbPath = path.join(home, "airport.db");
		const db = new Database(dbPath);
		db.run("DELETE FROM controller_state WHERE tower_id = ?", [t1]);
		const beforeVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		const beforeStateCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM controller_state")
			.get()!.c;
		const beforeCondCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM flight_conditions")
			.get()!.c;

		const res = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(res.status).toBe(200);
		expect(res.body.counts).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
		expect(res.body.updates).toEqual([]);
		expect(res.body.messages).toEqual([]);
		expect(res.body.conditions).toEqual([]);

		const afterVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		const afterStateCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM controller_state")
			.get()!.c;
		const afterCondCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM flight_conditions")
			.get()!.c;
		db.close();
		expect(afterVersion).toBe(beforeVersion);
		expect(afterStateCount).toBe(beforeStateCount);
		expect(afterCondCount).toBe(beforeCondCount);
	});

	test("create_tower seeds log_cursor, inbox returns unread updates/messages/conditions, and mark read clears them", async () => {
		const home = mkHome();
		const { url, humanToken, standIn } = await startWithPilot(home);

		// Create an older ticket update before t1 exists; create_tower must seed past it.
		const preTicket = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "old ticket", body: "before tower" }),
		});
		expect(preTicket.status).toBe(201);

		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");

		// 1. Pilot files a new ticket in t1's place -> unread update.
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "new task", body: "from pilot" }),
		});
		expect(tkt.status).toBe(201);

		// 2. Pilot sends direct message to controller -> unread pilot message.
		await putFlight(url, humanToken, t1, "f1", "first flight");
		const sent = await req<{ text: string }>(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
			method: "POST",
			body: JSON.stringify({ to: "controller", text: "need ruling" }),
		});
		expect(sent.status).toBe(200);

		// 3. Herdr finishes the registered session -> unread ended condition.
		const reg = await req<{ run_id: string }>(`${url}/api/v1/towers/${t1}/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: `${t1}/f1@p1`, terminal: "p1", run_id: "r1" }),
		});
		expect(reg.status).toBe(201);
		await finishPilotAndWait(standIn, url, t1, ctrl);

		const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(inbox.status).toBe(200);
		expect(inbox.body.counts).toEqual({ total: 3, updates: 1, messages: 1, conditions: 1 });
		expect(inbox.body.updates).toHaveLength(1);
		expect(inbox.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(inbox.body.cursor).toBeGreaterThanOrEqual(inbox.body.updates[0].id);
		expect(inbox.body.messages).toHaveLength(1);
		expect(inbox.body.messages[0].text).toBe("need ruling");
		expect(inbox.body.message_cursor).toBe(inbox.body.messages[0].id);
		expect(inbox.body.conditions).toEqual([{ flight_terminal: "f1@p1", condition: "ended" }]);
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				cursor: inbox.body.cursor,
				message_cursor: inbox.body.message_cursor,
				conditions: inbox.body.conditions,
			}),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(after.status).toBe(200);
		expect(after.body.counts).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
		expect(after.body.updates).toEqual([]);
		expect(after.body.messages).toEqual([]);
		expect(after.body.conditions).toEqual([]);
	});

	test("inbox endpoints enforce role isolation, 404 for missing tower, and 400 for negative cursors", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const t2 = await createTower(url, humanToken, "/work/p2");
		const ctrl1 = await mintToken(url, humanToken, "controller", t1);
		const ctrl2 = await mintToken(url, humanToken, "controller", t2);
		const pilot1 = await mintToken(url, humanToken, "pilot", t1, "f1");

		expect((await req(`${url}/api/v1/towers/${t1}/inbox`, pilot1)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/${t1}/inbox`, ctrl2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/${t1}/inbox/read`, pilot1, { method: "POST", body: "{}" })).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl2, { method: "POST", body: "{}" })).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/missing/inbox`, humanToken)).status).toBe(404);
		expect(
			(await req(`${url}/api/v1/towers/missing/inbox/read`, humanToken, { method: "POST", body: "{}" })).status,
		).toBe(404);
		expect(
			(await req(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl1, { method: "POST", body: JSON.stringify({ cursor: -1 }) }))
				.status,
		).toBe(400);
		const negMsg = await req<{ error: string; message: string }>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl1, {
			method: "POST",
			body: JSON.stringify({ message_cursor: -1 }),
		});
		expect(negMsg.status).toBe(400);
		expect(negMsg.body.message).toBe("message_cursor must be 0 or greater");
	});

	test("stale inbox/read condition acknowledgement is ignored without disturbing existing marks", async () => {
		const home = mkHome();
		const { url, humanToken, standIn } = await startWithPilot(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);

		await putFlight(url, humanToken, t1, "f1", "ended flight");
		await req(`${url}/api/v1/towers/${t1}/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: `${t1}/f1@p1`, terminal: "p1", run_id: "r1" }),
		});
		await finishPilotAndWait(standIn, url, t1, ctrl);

		// Acknowledge f1@p1's active ended condition via /inbox/read.
		const activeMark = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				conditions: [{ flight_terminal: "f1@p1", condition: "ended" }],
			}),
		});
		expect(activeMark.status).toBe(200);

		// A stale held acknowledgement for a flight that is not held must not store a mark or disturb existing marks.
		const staleMark = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				conditions: [{ flight_terminal: "f3@p3", condition: "held", hold_number: 1 }],
			}),
		});
		expect(staleMark.status).toBe(200);

		const state = await req<{ conditions: ConditionEntry[] }>(`${url}/api/v1/towers/${t1}/controller`, ctrl);
		expect(state.status).toBe(200);
		expect(state.body.conditions).toContainEqual({ flight_terminal: "f1@p1", condition: "ended" });
		expect(state.body.conditions.some((c) => c.flight_terminal === "f3@p3")).toBe(false);
	});

	test("marking only message_cursor without cursor leaves unread ticket updates unread", async () => {
		const home = mkHome("airport-inbox-nolog-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");

		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "keep unread", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		await putFlight(url, humanToken, t1, "f1", "first flight");
		expect(
			(
				await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: "mark me only" }),
				})
			).status,
		).toBe(200);

		const before = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(before.body.counts).toEqual({ total: 2, updates: 1, messages: 1, conditions: 0 });

		// Mark only message_cursor (omit cursor) -> ticket update must stay unread.
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ message_cursor: before.body.message_cursor }),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 1, updates: 1, messages: 0, conditions: 0 });

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(after.body.updates).toHaveLength(1);
		expect(after.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(after.body.messages).toEqual([]);
	});

	test("cursors beyond the newest existing id are clamped so later updates and messages stay unread", async () => {
		const home = mkHome("airport-inbox-clamp-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");

		await putFlight(url, humanToken, t1, "f1", "first flight");

		// Mark read with huge future cursors.
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ cursor: 999999, message_cursor: 999999 }),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });

		// Subsequent ticket update and pilot message must still appear as unread.
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "after clamp", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
					method: "POST",
					body: JSON.stringify({ to: "controller", text: "still unread" }),
				})
			).status,
		).toBe(200);

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(after.status).toBe(200);
		expect(after.body.counts).toEqual({ total: 2, updates: 1, messages: 1, conditions: 0 });
		expect(after.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(after.body.messages[0].text).toBe("still unread");
	});

	test("marking inbox read with an exact message_cursor leaves newer pilot messages unread", async () => {
		const home = mkHome("airport-inbox-exact-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");
		await putFlight(url, humanToken, t1, "f1", "first flight");

		expect((await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, { method: "POST", body: JSON.stringify({ to: "controller", text: "first" }) })).status).toBe(200);
		expect((await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, { method: "POST", body: JSON.stringify({ to: "controller", text: "second" }) })).status).toBe(200);

		const before = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(before.body.counts.messages).toBe(2);
		const [m1, m2] = before.body.messages;

		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ message_cursor: m1!.id }),
		});
		expect(marked.status).toBe(200);
		expect(marked.body.messages).toBe(1);

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(after.body.counts.messages).toBe(1);
		expect(after.body.messages.map(m => m.id)).toEqual([m2!.id]);
		const state = await req<{ message_cursor: number }>(`${url}/api/v1/towers/${t1}/controller`, ctrl);
		expect(state.body.message_cursor).toBe(m1!.id);
	});

	test("message_cursor clamps to tower max id including controller messages, advances monotonically, and leaves later pilot messages unread", async () => {
		const home = mkHome("airport-inbox-monotonic-");
		const { url, humanToken, standIn } = await startWithPilot(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		standIn.sendLabels("p1", { "airport.tower": t1, "airport.flight": "f1" });
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");
		await putFlight(url, humanToken, t1, "f1", "first flight");
		expect((await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, { method: "POST", body: JSON.stringify({ to: "controller", text: "pilot one" }) })).status).toBe(200);
		const firstInbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		const pilotMsgId = firstInbox.body.messages[0]!.id;

		// Send a controller->pilot message so tower MAX(id) advances past the pilot message.
		const sendCtrl = req(`${url}/api/v1/machine/towers/${t1}/messages`, ctrl, {
			method: "POST",
			body: JSON.stringify({ to: "f1", text: "controller reply" }),
		});
		// Poll real server binary delivery queue until the pending delivery appears.
		for (const deadline = Date.now() + 3000; Date.now() < deadline; await Bun.sleep(20)) {
			const pending = await req<{ deliveries: Array<{ id: number }> }>(`${url}/api/v1/deliveries?terminal_key=p1&state=pending`, pilot);
			if (pending.body.deliveries.length > 0) {
				const id = pending.body.deliveries[0]!.id;
				await req(`${url}/api/v1/deliveries/${id}/claim`, pilot, { method: "POST" });
				await req(`${url}/api/v1/deliveries/${id}/ack`, pilot, { method: "POST", body: JSON.stringify({ mode: "idle_started" }) });
				break;
			}
		}
		expect((await sendCtrl).status).toBe(200);

		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const maxId = db.query<{ max_id: number }, [string]>("SELECT MAX(id) AS max_id FROM messages WHERE tower_id = ?").get(t1)!.max_id;
		db.close();
		expect(maxId).toBeGreaterThan(pilotMsgId);

		// Huge cursor clamps to tower MAX(id) (the controller->pilot message id).
		expect((await req(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, { method: "POST", body: JSON.stringify({ message_cursor: 99999 }) })).status).toBe(200);
		expect((await req<{ message_cursor: number }>(`${url}/api/v1/towers/${t1}/controller`, ctrl)).body.message_cursor).toBe(maxId);

		// Lower cursor must not move message_cursor backwards.
		expect((await req(`${url}/api/v1/towers/${t1}/inbox/read`, ctrl, { method: "POST", body: JSON.stringify({ message_cursor: pilotMsgId }) })).status).toBe(200);
		expect((await req<{ message_cursor: number }>(`${url}/api/v1/towers/${t1}/controller`, ctrl)).body.message_cursor).toBe(maxId);

		// A later pilot message still arrives unread.
		expect((await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, { method: "POST", body: JSON.stringify({ to: "controller", text: "pilot two" }) })).status).toBe(200);
		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(after.body.counts.messages).toBe(1);
		expect(after.body.messages.map(m => m.text)).toEqual(["pilot two"]);
		expect(after.body.messages[0]!.id).toBeGreaterThan(maxId);
	});

	test("inbox replaces unsafe bidi characters in message text with U+FFFD on read", async () => {
		const home = mkHome("airport-inbox-scrub-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot = await mintToken(url, humanToken, "pilot", t1, "f1");
		await putFlight(url, humanToken, t1, "f1", "first flight");

		expect(
			(await req(`${url}/api/v1/machine/towers/${t1}/messages`, pilot, {
				method: "POST",
				body: JSON.stringify({ to: "controller", text: "check \u202ethis" }),
			})).status,
		).toBe(200);

		const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/${t1}/inbox`, ctrl);
		expect(inbox.body.messages).toHaveLength(1);
		expect(inbox.body.messages[0]!.text).toBe("check \uFFFDthis");
	});

	test("removed message board routes all return 404", async () => {
		const home = mkHome("airport-inbox-404-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);

		const routes: Array<[string, string, unknown?]> = [
			["GET", `/api/v1/towers/${t1}/message-board/topics`],
			["POST", `/api/v1/towers/${t1}/message-board/topics`, { title: "t", text: "x" }],
			["GET", "/api/v1/message-board/topics/1"],
			["POST", "/api/v1/message-board/topics/1/posts", { text: "x" }],
			["POST", "/api/v1/message-board/topics/1/subscribe"],
			["DELETE", "/api/v1/message-board/topics/1/subscribe"],
		];
		for (const [method, route, body] of routes) {
			const res = await fetch(`${url}${route}`, {
				method,
				headers: auth(ctrl),
				body: body !== undefined ? JSON.stringify(body) : undefined,
			});
			expect(res.status, `${method} ${route}`).toBe(404);
		}
	});

	test("fresh database schema enforces messages constraints and omits retired tables and columns", async () => {
		const home = mkHome("airport-inbox-schema-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");

		const db = new Database(path.join(home, "airport.db"));
		try {
			const tables = new Set(
				db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name),
			);
			expect(tables.has("messages")).toBe(true);
			expect(tables.has("message_board_topics")).toBe(false);
			expect(tables.has("message_board_posts")).toBe(false);
			expect(tables.has("message_board_subscriptions")).toBe(false);

			const colsOf = (table: string) =>
				db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(c => c.name);
			expect(colsOf("messages").sort()).toEqual(["at", "id", "recipient", "sender", "sender_kind", "text", "tower_id"]);
			expect(colsOf("deliveries")).not.toContain("settled_at");
			expect(colsOf("workspace_channels")).not.toContain("archived_through");
			expect(colsOf("workspace_messages")).not.toContain("ask");

			for (const [label, senderKind, sender] of [
				["unknown sender_kind", "human", "alice"],
				["program with sender", "program", "airport"],
				["pilot without sender", "pilot", null],
				["controller without sender", "controller", null],
			] as const) {
				expect(
					() =>
						db.run(
							"INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at) VALUES (?, ?, ?, 'controller', 'x', 1)",
							[t1, senderKind, sender],
						),
					label,
				).toThrow();
			}
		} finally {
			db.close();
		}
	});
});
