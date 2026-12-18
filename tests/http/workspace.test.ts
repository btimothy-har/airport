import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type MintResp = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type WriteResp = components["schemas"]["WriteWorkspaceMessageResponse"];
type ListResp = components["schemas"]["WorkspaceChannelListResponse"];
type View = components["schemas"]["WorkspaceChannelView"];
type ArchResp = components["schemas"]["ArchiveWorkspaceChannelResponse"];
type MoveResp = components["schemas"]["MoveWorkspaceMessageResponse"];
type UnreadResp = components["schemas"]["WorkspaceUnreadResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../server/target/debug/airport");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-ws-core-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], {
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" },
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
						return { url, proc, humanToken };
					}
				} catch {
					// Server socket not accepting connections yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

const bearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function api<T>(url: string, p: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) {
	const res = await fetch(`${url}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
}

async function mintToken(url: string, adminTok: string, body: Record<string, unknown>): Promise<string> {
	const r = await api<MintResp>(url, "/api/v1/tokens", "POST", bearer(adminTok), body);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

async function mkTower(url: string, tok: string, id: string) {
	expect((await api(url, "/api/v1/towers", "POST", bearer(tok), { id, place_key: `r-${id}`, place_path: `/tmp/${id}` })).status).toBe(201);
}

async function mkChan(url: string, t: string, tok: string, body: Record<string, unknown>) {
	const r = await api<WriteResp>(url, `/api/v1/towers/${t}/workspace/channels`, "POST", bearer(tok), body);
	expect(r.status).toBe(201);
	return r.body;
}

async function mkMsg(url: string, t: string, cid: number, tok: string, body: Record<string, unknown>) {
	const r = await api<WriteResp>(url, `/api/v1/towers/${t}/workspace/channels/${cid}/messages`, "POST", bearer(tok), body);
	expect(r.status).toBe(201);
	return r.body;
}

async function openSse(url: string, tok: string) {
	const ac = new AbortController();
	const res = await fetch(url, { headers: { authorization: `Bearer ${tok}` }, signal: ac.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	return {
		close: () => ac.abort(),
		async nextEvent(timeoutMs = 3000): Promise<{ event?: string; data?: ServerEvent }> {
			const timer = setTimeout(() => ac.abort(), timeoutMs); // Bound SSE read timeout in integration test.
			try {
				while (true) {
					const sep = buf.indexOf("\n\n");
					if (sep !== -1) {
						const raw = buf.slice(0, sep);
						buf = buf.slice(sep + 2);
						if (!raw.trim() || raw.startsWith(":")) continue;
						const frame: { event?: string; data?: ServerEvent } = {};
						for (const line of raw.split("\n")) {
							if (line.startsWith("event:")) frame.event = line.slice(6).trim();
							else if (line.startsWith("data:")) frame.data = JSON.parse(line.slice(5).trim()) as ServerEvent;
						}
						return frame;
					}
					const { value, done } = await reader.read();
					if (done) throw new Error("SSE stream closed unexpectedly");
					buf += dec.decode(value, { stream: true });
				}
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

describe("workspace core API", () => {
	test("channel creation, reply, and author_kind derived from bearer token role", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrlTok = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });

		const c1 = await mkChan(url, "t1", ctrlTok, { subject: "Release plan", text: "Which branch?", ticket_id: 42 });
		expect(c1.message).toMatchObject({ channel_id: c1.channel_id, author_kind: "controller", text: "Which branch?", ask: "none", sent_now: false, seen: false, moved_from: null });
		const m2 = await mkMsg(url, "t1", c1.channel_id, humanToken, { text: "main" });
		expect(m2.message).toMatchObject({ author_kind: "human", text: "main", ask: "none", sent_now: false, seen: false });
		const v = await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "GET", bearer(humanToken));
		expect(v.status).toBe(200);
		expect(v.body).toMatchObject({ id: c1.channel_id, tower_id: "t1", subject: "Release plan", ticket_id: 42, labels: [], waits: false, archived: false, moved: [] });
		expect(v.body.messages.map(m => [m.author_kind, m.text])).toEqual([["controller", "Which branch?"], ["human", "main"]]);
	});

	test("human text and subject are cleaned and bidi controls are scrubbed on output", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const c = await mkChan(url, "t1", humanToken, { subject: "line one\nline two\ttab\u202e", text: "a\r\nb\rc\u0007d <system-x> e\tf\u202e  \n" });
		expect(c.message.text).toBe("a\nb\nc\ufffdd <system-x> e\tf\ufffd");
		expect((await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c.channel_id}`, "GET", bearer(humanToken))).body.subject).toBe("line one line two tab\ufffd");
		expect([...(await mkChan(url, "t1", humanToken, { subject: "Emoji", text: "😀".repeat(8000) })).message.text].length).toBe(8000);
	});

	test.each<[string, "create" | "post", "human" | "controller", Record<string, unknown>, string]>([
		["empty text", "create", "controller", { subject: "Ok", text: "" }, "a message needs a text"],
		["whitespace text", "post", "human", { text: " \n\t " }, "a message needs a text"],
		["BOM-only text", "post", "human", { text: "\uFEFF" }, "a message needs a text"],
		["text > 8000 chars", "post", "controller", { text: "a".repeat(8001) }, "a message needs a text"],
		["empty subject", "create", "human", { subject: " ", text: "ok" }, "a subject is one line"],
		["subject > 120 chars", "create", "controller", { subject: "x".repeat(121), text: "ok" }, "a subject is one line"],
		["controller multiline subject", "create", "controller", { subject: "a\nb", text: "ok" }, "a subject is one line"],
		["controller tab subject", "create", "controller", { subject: "a\tb", text: "ok" }, "a subject is one line"],
		["controller control char", "post", "controller", { text: "bell\u0007" }, "control character"],
		["controller line separator", "post", "controller", { text: "a\u2028b" }, "control character"],
		["controller paragraph separator", "post", "controller", { text: "a\u2029b" }, "control character"],
		["controller control char in subject", "create", "controller", { subject: "sub\u0007", text: "ok" }, "control character"],
		["controller system tag in subject", "create", "controller", { subject: "<system-x>", text: "ok" }, "<hc> or <system- tag"],
		["controller system tag", "post", "controller", { text: "see <system-reminder>" }, "<hc> or <system- tag"],
		["controller hc tag", "create", "controller", { subject: "x </hc>", text: "ok" }, "<hc> or <system- tag"],
		["controller fullwidth NFKC tag", "post", "controller", { text: "＜hc＞" }, "<hc> or <system- tag"],
		["controller ligature NFKC tag", "post", "controller", { text: "<sy\uFB06em-x>" }, "<hc> or <system- tag"],
		["controller zero-width gap tag", "post", "controller", { text: "<\u200bhc>" }, "<hc> or <system- tag"],
		["non-positive ticket_id", "create", "controller", { subject: "Ok", text: "ok", ticket_id: 0 }, "ticket_id"],
		["negative ticket_id", "create", "controller", { subject: "Ok", text: "ok", ticket_id: -5 }, "ticket_id"],
	])("refuses %s with 400 and stores nothing", async (_name, kind, who, payload, fragment) => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrlTok = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const base = await mkChan(url, "t1", ctrlTok, { subject: "Existing", text: "first" });
		const p = kind === "create" ? "/api/v1/towers/t1/workspace/channels" : `/api/v1/towers/t1/workspace/channels/${base.channel_id}/messages`;
		const r = await api<ErrBody>(url, p, "POST", bearer(who === "human" ? humanToken : ctrlTok), payload);
		expect(r.status).toBe(400);
		expect(r.body.error).toBe("bad_request");
		expect(r.body.message).toContain(fragment);
		expect((await api<ListResp>(url, "/api/v1/towers/t1/workspace/channels", "GET", bearer(ctrlTok))).body.channels.map(c => [c.subject, c.count])).toEqual([["Existing", 1]]);
	});

	test("auth, role, and tower guards enforce 401, 403, and 404 across all 6 core routes", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		await mkTower(url, humanToken, "t2");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const ctrl2 = await mintToken(url, humanToken, { role: "controller", tower_id: "t2", terminal_key: "controller:t2" });
		const pilot1 = await mintToken(url, humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@t1" });
		const c1 = await mkChan(url, "t1", ctrl1, { subject: "One", text: "hi" });

		const routes = (t: string, cid: number): [string, string, unknown?][] => [
			["GET", `/api/v1/towers/${t}/workspace/channels`],
			["POST", `/api/v1/towers/${t}/workspace/channels`, { subject: "S", text: "hi" }],
			["GET", `/api/v1/towers/${t}/workspace/channels/${cid}`],
			["POST", `/api/v1/towers/${t}/workspace/channels/${cid}/messages`, { text: "hi" }],
			["POST", `/api/v1/towers/${t}/workspace/seen`, { message_ids: [] }],
			["GET", `/api/v1/towers/${t}/workspace/unread`],
		];

		for (const [m, p, b] of routes("t1", c1.channel_id)) {
			const unauth = await api<ErrBody>(url, p, m, { "content-type": "application/json" }, b);
			expect(unauth.status, `401 ${m} ${p}`).toBe(401);
			expect(unauth.body.error).toBe("unauthorized");
			for (const tok of [pilot1, ctrl2]) {
				const forb = await api<ErrBody>(url, p, m, bearer(tok), b);
				expect(forb.status, `403 ${m} ${p}`).toBe(403);
				expect(forb.body.error).toBe("forbidden");
			}
		}
		// Pilot sending malformed JSON still gets 403 (auth runs before body extraction).
		const pilotBad = await fetch(`${url}/api/v1/towers/t1/workspace/channels`, { method: "POST", headers: bearer(pilot1), body: "{bad" });
		expect(pilotBad.status).toBe(403);
		expect(((await pilotBad.json()) as ErrBody).error).toBe("forbidden");

		for (const [m, p, b] of routes("missing", 1)) {
			const nf = await api<ErrBody>(url, p, m, bearer(humanToken), b);
			expect(nf.status, `404 ${m} ${p}`).toBe(404);
			expect(nf.body.error).toBe("not_found");
		}
	});

	test.each<[string, string, string, boolean, string | undefined]>([
		["missing subject on create", "POST", "/channels", true, JSON.stringify({ text: "no subject" })],
		["malformed JSON on create", "POST", "/channels", true, "{not json"],
		["missing content-type on seen", "POST", "/seen", false, JSON.stringify({ message_ids: [] })],
		["malformed JSON on post message", "POST", "/channels/1/messages", true, "{bad"],
		["invalid show enum query", "GET", "/channels?show=bogus", true, undefined],
		["non-integer channel path id", "GET", "/channels/not-a-number", true, undefined],
	])("returns JSON 400 ErrorResponse on extractor rejection: %s", async (_name, method, suffix, withCt, rawBody) => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const headers: Record<string, string> = { authorization: `Bearer ${humanToken}` };
		if (withCt) headers["content-type"] = "application/json";
		const res = await fetch(`${url}/api/v1/towers/t1/workspace${suffix}`, { method, headers, body: rawBody });
		expect(res.status).toBe(400);
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(((await res.json()) as ErrBody).error).toBe("bad_request");
	});

	test("GET marks nothing seen, POST /seen is atomic and ignores own messages, and GET /unread counts per role", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		await mkTower(url, humanToken, "t2");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const ctrl2 = await mintToken(url, humanToken, { role: "controller", tower_id: "t2", terminal_key: "controller:t2" });
		const c1 = await mkChan(url, "t1", ctrl1, { subject: "S1", text: "one" });
		const m2 = await mkMsg(url, "t1", c1.channel_id, ctrl1, { text: "two" });
		const c2 = await mkChan(url, "t1", humanToken, { subject: "S2", text: "three" });
		const foreign = await mkChan(url, "t2", ctrl2, { subject: "Other", text: "x" });

		await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "GET", bearer(humanToken));
		const uHuman = (await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(humanToken))).body;
		expect(uHuman).toMatchObject({ unread_messages: 2, unread_channels: 1, waiting_channels: 0 });
		expect(uHuman.items.map(i => i.id)).toEqual([c1.message.id, m2.message.id]);
		const uCtrl = (await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(ctrl1))).body;
		expect(uCtrl).toMatchObject({ unread_messages: 1, unread_channels: 1, waiting_channels: 0 });
		expect(uCtrl.items.map(i => i.id)).toEqual([c2.message.id]);

		expect((await api<ErrBody>(url, "/api/v1/towers/t1/workspace/seen", "POST", bearer(humanToken), { message_ids: [c1.message.id, foreign.message.id] })).status).toBe(400);
		expect((await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(humanToken))).body.items.map(i => i.id)).toEqual([c1.message.id, m2.message.id]);

		expect((await api(url, "/api/v1/towers/t1/workspace/seen", "POST", bearer(humanToken), { message_ids: [] })).status).toBe(204);
		expect((await api(url, "/api/v1/towers/t1/workspace/seen", "POST", bearer(humanToken), { message_ids: [c1.message.id, c1.message.id, c2.message.id] })).status).toBe(204);
		expect((await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(humanToken))).body.items.map(i => i.id)).toEqual([m2.message.id]);
		expect((await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(ctrl1))).body.items.map(i => i.id)).toEqual([c2.message.id]);
	});

	test("list returns summary fields, sorts newest first, filters by literal word, and isolates towers", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		await mkTower(url, humanToken, "t2");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const ctrl2 = await mintToken(url, humanToken, { role: "controller", tower_id: "t2", terminal_key: "controller:t2" });

		const c1 = await mkChan(url, "t1", ctrl1, { subject: "Release notes\u202e", text: "Add import_fix.\u202e", ticket_id: 7 });
		const c2 = await mkChan(url, "t1", ctrl1, { subject: "x".repeat(120), text: "README" });
		const other = await mkChan(url, "t2", ctrl2, { subject: "Other", text: "secret" });

		const list = (await api<ListResp>(url, "/api/v1/towers/t1/workspace/channels", "GET", bearer(ctrl1))).body.channels;
		expect(list.map(c => c.id)).toEqual([c2.channel_id, c1.channel_id]);
		expect(list[1]).toMatchObject({
			id: c1.channel_id,
			subject: "Release notes\ufffd",
			ticket_id: 7,
			count: 1,
			unread_for_human: 1,
			unread_for_controller: 0,
			last_message: { author_kind: "controller", text: "Add import_fix.\ufffd", at: c1.message.at },
		});

		const ids = async (qs: string) => (await api<ListResp>(url, `/api/v1/towers/t1/workspace/channels${qs}`, "GET", bearer(ctrl1))).body.channels.map(c => c.id);
		expect(await ids("?word=IMPORT")).toEqual([c1.channel_id]);
		expect(await ids("?word=%25")).toEqual([]);
		expect(await ids("?word=_")).toEqual([c1.channel_id]);
		expect(await ids(`?word=${"x".repeat(120)}`)).toEqual([c2.channel_id]);
		expect(await ids("?word=secret")).toEqual([]);
		for (const bad of ["?word=", "?word=a%0Ab", `?word=${"x".repeat(121)}`, "?word=a%07b"]) {
			expect((await api<ErrBody>(url, `/api/v1/towers/t1/workspace/channels${bad}`, "GET", bearer(ctrl1))).status).toBe(400);
		}
		expect((await api<ErrBody>(url, `/api/v1/towers/t1/workspace/channels/${other.channel_id}`, "GET", bearer(humanToken))).status).toBe(404);
		expect((await api<ErrBody>(url, `/api/v1/towers/t1/workspace/channels/${other.channel_id}/messages`, "POST", bearer(humanToken), { text: "inject" })).status).toBe(404);
	});

	test("SSE streams workspace_message, workspace_channel_updated, and workspace_unread in commit order", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const sse = await openSse(`${url}/api/v1/events?tower_id=t1`, humanToken);
		try {
			const c1 = await mkChan(url, "t1", ctrl1, { subject: "Live", text: "ping\u202e" });
			const [e1, e2] = [await sse.nextEvent(), await sse.nextEvent()];
			expect([e1.event, e2.event]).toEqual(["workspace_message", "workspace_unread"]);
			expect(e1.data?.data).toMatchObject({ channel_id: c1.channel_id, message: { author_kind: "controller", text: "ping\ufffd" } });
			expect(e2.data?.data).toEqual({ tower_id: "t1", unread_messages: 1, unread_channels: 1, waiting_channels: 0 });

			await api(url, "/api/v1/towers/t1/workspace/seen", "POST", bearer(humanToken), { message_ids: [c1.message.id] });
			const [e3, e4] = [await sse.nextEvent(), await sse.nextEvent()];
			expect([e3.event, e4.event]).toEqual(["workspace_channel_updated", "workspace_unread"]);
			expect(e4.data?.data).toEqual({ tower_id: "t1", unread_messages: 0, unread_channels: 0, waiting_channels: 0 });

			const ids = [e1, e2, e3, e4].map(e => e.data!.id);
			expect(ids).toEqual([...ids].sort((a, b) => a - b));
			expect(new Set(ids).size).toBe(4);
		} finally {
			sse.close();
		}
	});
});

describe("workspace actions API", () => {
	test("asks auto-answer on human reply, send_now delivers via real deliveries, and role flags are enforced", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });

		const c1 = await mkChan(url, "t1", ctrl1, { subject: "Branch", text: "main or next?", ask: true });
		expect(c1.message.ask).toBe("waits");
		expect((await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(humanToken))).body.waiting_channels).toBe(1);

		type Deliv = components["schemas"]["Delivery"];
		type DelivList = components["schemas"]["DeliveryListResponse"];
		const claimAndAck = async (mode: "idle_started" | "queued_aside" | "failed"): Promise<Deliv> => {
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				const list = await api<DelivList>(url, "/api/v1/deliveries?terminal_key=controller:t1&state=pending", "GET", bearer(ctrl1));
				if (list.body.deliveries.length > 0) {
					const d = list.body.deliveries[0];
					expect((await api(url, `/api/v1/deliveries/${d.id}/claim`, "POST", bearer(ctrl1))).status).toBe(200);
					expect((await api(url, `/api/v1/deliveries/${d.id}/ack`, "POST", bearer(ctrl1), { mode })).status).toBe(200);
					return d;
				}
				await Bun.sleep(15); // Poll until pending delivery is committed by concurrent send_now request.
			}
			throw new Error("timed out waiting for pending workspace_send_now delivery");
		};

		for (const [text, mode, seen] of [
			["main", "idle_started", true],
			["queued", "queued_aside", true],
			["failed delivery", "failed", false],
		] as [string, "idle_started" | "queued_aside" | "failed", boolean][]) {
			const [m, d] = await Promise.all([
				mkMsg(url, "t1", c1.channel_id, humanToken, { text, sent_now: true }),
				claimAndAck(mode),
			]);
			expect(m).toMatchObject({ delivery_id: d.id, delivery_outcome: mode, message: { sent_now: true, seen } });
			expect(d.kind).toBe("workspace_send_now");
			if (mode === "idle_started") {
				expect(d.payload).toEqual({
					channel_id: c1.channel_id,
					subject: "Branch",
					message_ids: [m.message.id],
					earlier_unread_count: 0,
					messages: [{ id: m.message.id, at: m.message.at, text }],
				});
				const view = (await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "GET", bearer(humanToken))).body;
				expect(view.waits).toBe(false);
				expect(view.messages[0].ask).toBe("answered");
			}
			const unreadIds = (await api<UnreadResp>(url, "/api/v1/towers/t1/workspace/unread", "GET", bearer(ctrl1))).body.items.map(i => i.id);
			expect(unreadIds).toEqual(seen ? [] : [m.message.id]);
		}
		for (const [p, tok, body, frag] of [
			["/api/v1/towers/t1/workspace/channels", humanToken, { subject: "S", text: "ok", ask: true }, "only the controller asks"],
			[`/api/v1/towers/t1/workspace/channels/${c1.channel_id}/messages`, humanToken, { text: "ok", ask: true }, "only the controller asks"],
			["/api/v1/towers/t1/workspace/channels", ctrl1, { subject: "S", text: "ok", sent_now: true }, "only the human sends now"],
			[`/api/v1/towers/t1/workspace/channels/${c1.channel_id}/messages`, ctrl1, { text: "ok", sent_now: true }, "only the human sends now"],
		] as [string, string, Record<string, unknown>, string][]) {
			const r = await api<ErrBody>(url, p, "POST", bearer(tok), body);
			expect(r.status).toBe(400);
			expect(r.body.message).toContain(frag);
		}
	});

	test("labels normalize, enforce bounds, clear, and PATCH validates all-or-nothing with answered", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const c = await mkChan(url, "t1", ctrl1, { subject: "Tagged", text: "hi", ask: true });
		const p = `/api/v1/towers/t1/workspace/channels/${c.channel_id}`;

		expect((await api<View>(url, p, "PATCH", bearer(humanToken), { labels: ["Bug", "bug", " b ", "a-1"] })).body.labels).toEqual(["a-1", "b", "bug"]);
		for (const bad of [["a", "b", "c", "d", "e", "f", "g", "h", "i"], ["two words"], ["x".repeat(25)], ["-x"], ["x-"], ["a--b"], [""], ["\u212A"]]) {
			expect((await api<ErrBody>(url, p, "PATCH", bearer(ctrl1), { labels: bad, answered: true })).status).toBe(400);
		}
		expect((await api<View>(url, p, "GET", bearer(ctrl1))).body).toMatchObject({ labels: ["a-1", "b", "bug"], waits: true });

		const eight = ["a".repeat(24), "b", "c", "d", "e", "f", "g", "h"];
		expect((await api<View>(url, p, "PATCH", bearer(humanToken), { labels: eight })).body.labels).toEqual(eight);
		expect((await api<View>(url, p, "PATCH", bearer(ctrl1), { labels: ["keep"], answered: false })).body).toMatchObject({ labels: ["keep"], waits: true });
		for (const empty of [{}, { answered: false }]) expect((await api<ErrBody>(url, p, "PATCH", bearer(ctrl1), empty)).status).toBe(400);
		expect((await api<ErrBody>(url, p, "PATCH", bearer(humanToken), { answered: true })).status).toBe(403);
		expect((await api<ErrBody>(url, p, "PATCH", bearer(ctrl1), { archive_through: c.message.id })).status).toBe(400);

		const cleared = (await api<View>(url, p, "PATCH", bearer(ctrl1), { labels: [], answered: true })).body;
		expect(cleared).toMatchObject({ labels: [], waits: false });
		expect(cleared.messages[0].ask).toBe("answered");
	});

	test("archive, unarchive, raise-only archive_through, show=all, and symmetric POST archive respect per-caller rules", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const c1 = await mkChan(url, "t1", ctrl1, { subject: "Ask", text: "which?", ask: true });
		const p = `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`;

		await api(url, "/api/v1/towers/t1/workspace/seen", "POST", bearer(humanToken), { message_ids: [c1.message.id] });
		await api(url, p, "PATCH", bearer(humanToken), { archive_through: c1.message.id });
		expect([(await api<View>(url, p, "GET", bearer(ctrl1))).body.archived, (await api<View>(url, p, "GET", bearer(humanToken))).body.archived]).toEqual([true, false]);

		const m2 = await mkMsg(url, "t1", c1.channel_id, humanToken, { text: "main" });
		expect((await api<ArchResp>(url, `${p}/archive`, "POST", bearer(humanToken))).body).toEqual({ through: m2.message.id, stays: false });
		expect((await api<ListResp>(url, "/api/v1/towers/t1/workspace/channels?show=inbox", "GET", bearer(humanToken))).body.channels).toEqual([]);
		expect((await api<ListResp>(url, "/api/v1/towers/t1/workspace/channels?show=archived", "GET", bearer(humanToken))).body.channels.map(c => c.id)).toEqual([c1.channel_id]);
		expect((await api<View>(url, p, "PATCH", bearer(humanToken), { archive_through: c1.message.id })).body.archived).toBe(true);
		expect((await api<ArchResp>(url, `${p}/archive`, "POST", bearer(ctrl1))).body).toEqual({ through: m2.message.id, stays: true });
		for (const bad of [-1, m2.message.id + 1]) expect((await api<ErrBody>(url, p, "PATCH", bearer(humanToken), { archive_through: bad })).status).toBe(400);

		const c2 = await mkChan(url, "t1", humanToken, { subject: "Human only", text: "hello" });
		expect((await api<ListResp>(url, "/api/v1/towers/t1/workspace/channels?show=all", "GET", bearer(humanToken))).body.channels.map(c => c.id)).toEqual([c2.channel_id, c1.channel_id]);
		const ref = await api<ErrBody>(url, `/api/v1/towers/t1/workspace/channels/${c2.channel_id}/archive`, "POST", bearer(ctrl1));
		expect(ref.status).toBe(400);
		expect(ref.body.message).toContain("read the channel before you archive it");

		await api(url, p, "PATCH", bearer(ctrl1), { archive_through: 0 });
		expect([(await api<View>(url, p, "GET", bearer(ctrl1))).body.archived, (await api<View>(url, p, "GET", bearer(humanToken))).body.archived]).toEqual([false, false]);

		const c3 = await mkChan(url, "t1", ctrl1, { subject: "Partial", text: "one" });
		await mkMsg(url, "t1", c3.channel_id, humanToken, { text: "two" });
		expect((await api<ArchResp>(url, `/api/v1/towers/t1/workspace/channels/${c3.channel_id}/archive`, "POST", bearer(ctrl1))).body).toEqual({ through: c3.message.id, stays: true });
	});

	test("moving a message out creates a channel, records markers across repeated moves, and refuses the last message", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const c1 = await mkChan(url, "t1", ctrl1, { subject: "Release", text: "first" });
		const m2 = await mkMsg(url, "t1", c1.channel_id, ctrl1, { text: "which?", ask: true });

		const mv1 = await api<MoveResp>(url, `/api/v1/towers/t1/workspace/messages/${m2.message.id}/move`, "POST", bearer(ctrl1), { subject: "Split topic" });
		expect(mv1.status).toBe(201);
		const c2Id = mv1.body.channel_id;
		const v1 = (await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "GET", bearer(ctrl1))).body;
		expect(v1.waits).toBe(false);
		expect(v1.messages.map(m => m.id)).toEqual([c1.message.id]);
		expect(v1.moved).toMatchObject([{ message_id: m2.message.id, to_channel_id: c2Id, to_subject: "Split topic", by: "controller" }]);
		const v2 = (await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c2Id}`, "GET", bearer(ctrl1))).body;
		expect(v2.waits).toBe(true);
		expect(v2.moved).toEqual([]);
		expect(v2.messages[0]).toMatchObject({ id: m2.message.id, ask: "waits", at: m2.message.at, moved_from: { channel_id: c1.channel_id, subject: "Release", by: "controller" } });

		const alone = await api<ErrBody>(url, `/api/v1/towers/t1/workspace/messages/${m2.message.id}/move`, "POST", bearer(humanToken), { subject: "Nope" });
		expect(alone.status).toBe(400);
		expect(alone.body.message).toContain("a channel keeps at least one message");

		await mkMsg(url, "t1", c2Id, humanToken, { text: "keep c2 alive" });
		const mv2 = await api<MoveResp>(url, `/api/v1/towers/t1/workspace/messages/${m2.message.id}/move`, "POST", bearer(humanToken), { subject: "line1\nline2" });
		expect(mv2.status).toBe(201);
		const v3 = (await api<View>(url, `/api/v1/towers/t1/workspace/channels/${mv2.body.channel_id}`, "GET", bearer(humanToken))).body;
		expect(v3.subject).toBe("line1 line2");
		expect(v3.messages[0].moved_from).toEqual({ channel_id: c2Id, subject: "Split topic", by: "human" });
		expect((await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "GET", bearer(humanToken))).body.moved.map(m => m.to_channel_id)).toEqual([c2Id]);
		expect((await api<View>(url, `/api/v1/towers/t1/workspace/channels/${c2Id}`, "GET", bearer(humanToken))).body.moved.map(m => m.to_channel_id)).toEqual([mv2.body.channel_id]);
	});

	test("list sorts waits before newest, filters by label, and action routes enforce auth/tower isolation", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		await mkTower(url, humanToken, "t2");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const ctrl2 = await mintToken(url, humanToken, { role: "controller", tower_id: "t2", terminal_key: "controller:t2" });
		const pilot1 = await mintToken(url, humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "t1/f1@t1" });

		const c1 = await mkChan(url, "t1", ctrl1, { subject: "Tagged", text: "one" });
		await api(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "PATCH", bearer(ctrl1), { labels: ["docs"] });
		const c2 = await mkChan(url, "t1", ctrl1, { subject: "Waiting", text: "ask?", ask: true });
		const c3 = await mkChan(url, "t1", ctrl1, { subject: "Newest", text: "three" });
		const other = await mkChan(url, "t2", ctrl2, { subject: "Other", text: "a" });
		const otherM2 = await mkMsg(url, "t2", other.channel_id, ctrl2, { text: "b" });

		const ids = async (qs = "") => (await api<ListResp>(url, `/api/v1/towers/t1/workspace/channels${qs}`, "GET", bearer(ctrl1))).body.channels.map(c => c.id);
		expect(await ids()).toEqual([c2.channel_id, c3.channel_id, c1.channel_id]);
		expect(await ids("?label=DOCS")).toEqual([c1.channel_id]);
		expect((await api<ErrBody>(url, "/api/v1/towers/t1/workspace/channels?label=Bad%20Label", "GET", bearer(ctrl1))).status).toBe(400);

		const actionRoutes = (t: string, cid: number, mid: number): [string, string, unknown?][] => [
			["PATCH", `/api/v1/towers/${t}/workspace/channels/${cid}`, { labels: ["x"] }],
			["POST", `/api/v1/towers/${t}/workspace/channels/${cid}/archive`],
			["POST", `/api/v1/towers/${t}/workspace/messages/${mid}/move`, { subject: "M" }],
		];
		for (const [m, p, b] of actionRoutes("t1", c1.channel_id, c1.message.id)) {
			expect((await api<ErrBody>(url, p, m, { "content-type": "application/json" }, b)).status).toBe(401);
			for (const tok of [pilot1, ctrl2]) expect((await api<ErrBody>(url, p, m, bearer(tok), b)).status).toBe(403);
		}
		for (const [m, p, b] of actionRoutes("t1", other.channel_id, otherM2.message.id)) {
			expect((await api<ErrBody>(url, p, m, bearer(humanToken), b)).status).toBe(404);
		}
		for (const [m, p, raw] of [["PATCH", `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "{bad"], ["POST", `/api/v1/towers/t1/workspace/messages/${c1.message.id}/move`, "{}"]]) {
			const res = await fetch(`${url}${p}`, { method: m, headers: bearer(humanToken), body: raw });
			expect(res.status).toBe(400);
			expect(((await res.json()) as ErrBody).error).toBe("bad_request");
		}
	});

	test("SSE streams workspace_channel_updated and workspace_unread for PATCH, archive, and move", async () => {
		const { url, humanToken } = await startServer();
		await mkTower(url, humanToken, "t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: "t1", terminal_key: "controller:t1" });
		const sse = await openSse(`${url}/api/v1/events?tower_id=t1`, humanToken);
		try {
			const c1 = await mkChan(url, "t1", ctrl1, { subject: "Live", text: "ask?", ask: true });
			const [e1, e2] = [await sse.nextEvent(), await sse.nextEvent()];
			expect([e1.event, e2.event]).toEqual(["workspace_message", "workspace_unread"]);
			expect(e2.data?.data).toEqual({ tower_id: "t1", unread_messages: 1, unread_channels: 1, waiting_channels: 1 });

			await api(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}`, "PATCH", bearer(ctrl1), { answered: true });
			const [e3, e4] = [await sse.nextEvent(), await sse.nextEvent()];
			expect([e3.event, e4.event]).toEqual(["workspace_channel_updated", "workspace_unread"]);
			expect(e4.data?.data).toEqual({ tower_id: "t1", unread_messages: 1, unread_channels: 1, waiting_channels: 0 });

			const m2 = await mkMsg(url, "t1", c1.channel_id, humanToken, { text: "pong" });
			await sse.nextEvent();
			await sse.nextEvent();

			await api(url, `/api/v1/towers/t1/workspace/channels/${c1.channel_id}/archive`, "POST", bearer(humanToken));
			const e7 = await sse.nextEvent();
			expect(e7.event).toBe("workspace_channel_updated");
			expect(e7.data?.data).toEqual({ channel_id: c1.channel_id });

			const mv = (await api<MoveResp>(url, `/api/v1/towers/t1/workspace/messages/${m2.message.id}/move`, "POST", bearer(humanToken), { subject: "Moved" })).body;
			const [e8, e9, e10] = [await sse.nextEvent(), await sse.nextEvent(), await sse.nextEvent()];
			expect([e8.event, e9.event, e10.event]).toEqual(["workspace_channel_updated", "workspace_channel_updated", "workspace_unread"]);
			expect([e8.data?.data, e9.data?.data]).toEqual([{ channel_id: c1.channel_id }, { channel_id: mv.channel_id }]);
		} finally {
			sse.close();
		}
	});
});
