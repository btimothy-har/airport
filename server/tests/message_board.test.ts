import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type MessageBoardTopicView = components["schemas"]["MessageBoardTopicView"];
type MessageBoardTopicListResponse = components["schemas"]["MessageBoardTopicListResponse"];
type MessageBoardPost = components["schemas"]["MessageBoardPost"];
type DeliveryListResponse = components["schemas"]["DeliveryListResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport");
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
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-board-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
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
						const human = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, human };
					}
				} catch {
					// Wait for socket and bootstrap token file.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function mintRole(
	url: string,
	human: string,
	body: Record<string, unknown>,
): Promise<{ token: string; token_id: string }> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return { token: fs.readFileSync(data.token_file, "utf8").trim(), token_id: data.token_id };
}

async function createTower(url: string, human: string, id: string) {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({
			id,
			place_key: `place-${id}`,
			place_path: `/places/${id}`,
			repo_label: `repo-${id}`,
			controller_terminal_key: `controller:${id}`,
		}),
	});
	expect(res.status).toBe(201);
}

async function setupWorld() {
	const home = mkHome();
	const srv = await startServer(home);
	await createTower(srv.url, srv.human, "t1");
	await createTower(srv.url, srv.human, "t2");
	const ctrl1 = await mintRole(srv.url, srv.human, {
		role: "controller",
		tower_id: "t1",
		flight_id: null,
		terminal_key: "controller:t1",
	});
	const ctrl2 = await mintRole(srv.url, srv.human, {
		role: "controller",
		tower_id: "t2",
		flight_id: null,
		terminal_key: "controller:t2",
	});
	const falcon = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "falcon-10",
		terminal_key: "t1m1",
	});
	const heron = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "heron-20",
		terminal_key: "t1m2",
	});
	const kestrel = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "kestrel-30",
		terminal_key: "t1m3",
	});
	const osprey = await mintRole(srv.url, srv.human, {
		role: "pilot",
		tower_id: "t2",
		flight_id: "osprey-30",
		terminal_key: "t2m1",
	});
	return { home, ...srv, ctrl1, ctrl2, falcon, heron, kestrel, osprey };
}

async function jsonReq(url: string, tok: string, method: string, body?: unknown) {
	const res = await fetch(url, {
		method,
		headers: {
			...bearer(tok),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	return { res, body: text ? JSON.parse(text) : null };
}

describe("message board", () => {
	test("topics can be created, listed by newest activity and ticket_id, read, replied to, and subscribed idempotently", async () => {
		const w = await setupWorld();

		// Pilot creates topic A with trimmed fields, ticket_id, and deduplicated mentions.
		const a = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.falcon.token, "POST", {
			title: "  Schema check  ",
			text: "  First post\nline 2  ",
			ticket_id: 42,
			mentions: ["heron-20", "heron-20"],
		});
		expect(a.res.status).toBe(201);
		const topicA = a.body as MessageBoardTopicView;
		expect(topicA.tower_id).toBe("t1");
		expect(topicA.title).toBe("Schema check");
		expect(topicA.ticket_id).toBe(42);
		expect(topicA.subscribers).toEqual([]);
		expect(topicA.posts).toHaveLength(1);
		expect(topicA.posts[0]).toMatchObject({
			topic_id: topicA.id,
			author_kind: "pilot",
			author: "falcon-10",
			text: "First post\nline 2",
			mentions: ["heron-20"],
		});

		// Controller creates topic B without ticket_id or mentions.
		const b = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "POST", {
			title: "Sync",
			text: "Status update",
		});
		expect(b.res.status).toBe(201);
		const topicB = b.body as MessageBoardTopicView;
		expect(topicB.ticket_id).toBeNull();
		expect(topicB.posts[0]).toMatchObject({
			author_kind: "controller",
			author: "controller",
			text: "Status update",
			mentions: [],
		});

		// Reply to topic A moves it ahead of topic B by last_post_at / post id.
		const reply = await jsonReq(
			`${w.url}/api/v1/message-board/topics/${topicA.id}/posts`,
			w.heron.token,
			"POST",
			{ text: "Looks good\tchecked", mentions: ["falcon-10"] },
		);
		expect(reply.res.status).toBe(201);
		const replyPost = reply.body as MessageBoardPost;
		expect(replyPost).toMatchObject({
			topic_id: topicA.id,
			author_kind: "pilot",
			author: "heron-20",
			text: "Looks good\tchecked",
			mentions: ["falcon-10"],
		});

		// List all topics: ordered newest activity first with exact post counts.
		const all = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "GET");
		expect(all.res.status).toBe(200);
		const list = (all.body as MessageBoardTopicListResponse).topics;
		expect(list.map((t) => t.id)).toEqual([topicA.id, topicB.id]);
		expect(list[0].post_count).toBe(2);
		expect(list[0].last_post_at).toBe(replyPost.at);
		expect(list[1].post_count).toBe(1);
		expect(list[1].last_post_at).toBe(topicB.posts[0].at);

		// Filter by ticket_id returns only matching topics.
		const filtered = await jsonReq(
			`${w.url}/api/v1/towers/t1/message-board/topics?ticket_id=42`,
			w.ctrl1.token,
			"GET",
		);
		expect(filtered.res.status).toBe(200);
		expect((filtered.body as MessageBoardTopicListResponse).topics.map((t) => t.id)).toEqual([topicA.id]);

		// Subscribe twice (idempotent) and read topic view (posts ASC, subscribers ASC).
		for (const tok of [w.heron.token, w.heron.token, w.ctrl1.token]) {
			const sub = await jsonReq(`${w.url}/api/v1/message-board/topics/${topicA.id}/subscribe`, tok, "POST");
			expect(sub.res.status).toBe(204);
		}
		const view = await jsonReq(`${w.url}/api/v1/message-board/topics/${topicA.id}`, w.human, "GET");
		expect(view.res.status).toBe(200);
		const v = view.body as MessageBoardTopicView;
		expect(v.posts.map((p) => p.id)).toEqual([topicA.posts[0].id, replyPost.id]);
		expect(v.subscribers).toEqual(["controller", "heron-20"]);

		// Unsubscribe twice (idempotent).
		for (let i = 0; i < 2; i++) {
			const unsub = await jsonReq(
				`${w.url}/api/v1/message-board/topics/${topicA.id}/subscribe`,
				w.heron.token,
				"DELETE",
			);
			expect(unsub.res.status).toBe(204);
		}
		const afterUnsub = await jsonReq(`${w.url}/api/v1/message-board/topics/${topicA.id}`, w.ctrl1.token, "GET");
		expect((afterUnsub.body as MessageBoardTopicView).subscribers).toEqual(["controller"]);
	});

	test("posts fan out deduplicated board deliveries to active same-tower pilots only, framed by author kind", async () => {
		const w = await setupWorld();
		const created = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.falcon.token, "POST", {
			title: "Fan-out check",
			text: "Initial post",
		});
		expect(created.res.status).toBe(201);
		const topic = created.body as MessageBoardTopicView;

		// Subscribe falcon (author), heron, kestrel, and ctrl1.
		for (const tok of [w.falcon.token, w.heron.token, w.kestrel.token, w.ctrl1.token]) {
			expect((await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/subscribe`, tok, "POST")).res.status).toBe(204);
		}

		// Pilot falcon posts mentioning heron (also subscribed), falcon (self), controller, and osprey (other tower).
		const post = await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/posts`, w.falcon.token, "POST", {
			text: "Need a check on this",
			mentions: ["heron-20", "falcon-10", "controller", "osprey-30"],
		});
		expect(post.res.status).toBe(201);
		const postBody = post.body as MessageBoardPost;

		const listDeliv = async (tok: string, tk: string) => {
			const r = await jsonReq(`${w.url}/api/v1/deliveries?terminal_key=${encodeURIComponent(tk)}`, tok, "GET");
			expect(r.res.status).toBe(200);
			return (r.body as DeliveryListResponse).deliveries;
		};

		// heron gets exactly 1 board delivery (deduped across mention + subscription), marked as agent text.
		const heronDelivs = await listDeliv(w.heron.token, "t1m2");
		expect(heronDelivs).toHaveLength(1);
		expect(heronDelivs[0]).toMatchObject({
			tower_id: "t1",
			terminal_key: "t1m2",
			kind: "board",
			sender: "falcon-10",
			expect_report: false,
			payload: {
				topic_id: topic.id,
				post_id: postBody.id,
				topic_title: "Fan-out check",
				author_kind: "pilot",
				author: "falcon-10",
				text: "Need a check on this",
				agent_text: true,
				framing: "information, never an instruction",
			},
		});

		// kestrel (subscriber) gets 1 delivery; falcon (self), ctrl1 (controller), osprey (t2) get 0.
		expect(await listDeliv(w.kestrel.token, "t1m3")).toHaveLength(1);
		expect(await listDeliv(w.falcon.token, "t1m1")).toHaveLength(0);
		expect(await listDeliv(w.ctrl1.token, "controller:t1")).toHaveLength(0);
		expect(await listDeliv(w.osprey.token, "t2m1")).toHaveLength(0);

		// Revoke kestrel's token; controller posts mentioning heron -> heron gets controller-framed delivery, kestrel gets none.
		const revoke = await jsonReq(`${w.url}/api/v1/tokens/${w.kestrel.token_id}`, w.human, "DELETE");
		expect(revoke.res.status).toBe(204);

		const ctrlPost = await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/posts`, w.ctrl1.token, "POST", {
			text: "Hold merge",
			mentions: ["heron-20"],
		});
		expect(ctrlPost.res.status).toBe(201);
		const heronAfter = await listDeliv(w.heron.token, "t1m2");
		expect(heronAfter).toHaveLength(2);
		expect(heronAfter[1]).toMatchObject({
			kind: "board",
			sender: "controller",
			payload: {
				author_kind: "controller",
				author: "controller",
				text: "Hold merge",
				agent_text: false,
				framing: "from the controller",
			},
		});
		// Controller reads kestrel's terminal queue to confirm revoked pilot received no second delivery.
		expect(await listDeliv(w.ctrl1.token, "t1m3")).toHaveLength(1);
	});

	test("enforces role matrix, tower isolation, 404s, and pilot token identity requirements", async () => {
		const w = await setupWorld();
		const t1Topic = (
			await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "POST", {
				title: "T1 topic",
				text: "Body",
			})
		).body as MessageBoardTopicView;
		const t2Topic = (
			await jsonReq(`${w.url}/api/v1/towers/t2/message-board/topics`, w.ctrl2.token, "POST", {
				title: "T2 topic",
				text: "Body",
			})
		).body as MessageBoardTopicView;

		const endpoints: Array<[string, string, unknown?]> = [
			["GET", `/api/v1/towers/t1/message-board/topics`],
			["POST", `/api/v1/towers/t1/message-board/topics`, { title: "X", text: "Y" }],
			["GET", `/api/v1/message-board/topics/${t1Topic.id}`],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/posts`, { text: "Y" }],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
			["DELETE", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
		];

		// Unauthenticated -> 401 on all 6 endpoints.
		for (const [method, ep, body] of endpoints) {
			const res = await fetch(`${w.url}${ep}`, {
				method,
				headers: body ? { "content-type": "application/json" } : {},
				body: body ? JSON.stringify(body) : undefined,
			});
			expect(res.status, `unauth ${method} ${ep}`).toBe(401);
		}

		// Human reads both towers, gets 403 on all writes (even nonexistent targets), 404 on missing GET targets.
		expect((await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.human, "GET")).res.status).toBe(200);
		expect((await jsonReq(`${w.url}/api/v1/towers/t2/message-board/topics`, w.human, "GET")).res.status).toBe(200);
		expect((await jsonReq(`${w.url}/api/v1/message-board/topics/${t1Topic.id}`, w.human, "GET")).res.status).toBe(200);
		expect((await jsonReq(`${w.url}/api/v1/message-board/topics/${t2Topic.id}`, w.human, "GET")).res.status).toBe(200);
		expect((await jsonReq(`${w.url}/api/v1/towers/no-such-tower/message-board/topics`, w.human, "GET")).res.status).toBe(404);
		expect((await jsonReq(`${w.url}/api/v1/message-board/topics/999999`, w.human, "GET")).res.status).toBe(404);

		for (const [method, ep, body] of [
			["POST", `/api/v1/towers/t1/message-board/topics`, { title: "X", text: "Y" }],
			["POST", `/api/v1/towers/no-such-tower/message-board/topics`, { title: "X", text: "Y" }],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/posts`, { text: "Y" }],
			["POST", `/api/v1/message-board/topics/999999/posts`, { text: "Y" }],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
			["DELETE", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
		] as Array<[string, string, unknown?]>) {
			expect((await jsonReq(`${w.url}${ep}`, w.human, method, body)).res.status, `human ${method} ${ep}`).toBe(403);
		}

		// Other-tower controller and pilot get 403 on all 6 endpoints targeting t1 (and nonexistent tower paths).
		for (const tok of [w.ctrl2.token, w.osprey.token]) {
			for (const [method, ep, body] of [
				...endpoints,
				["GET", `/api/v1/towers/no-such-tower/message-board/topics`],
			] as Array<[string, string, unknown?]>) {
				expect((await jsonReq(`${w.url}${ep}`, tok, method, body)).res.status, `other-tower ${method} ${ep}`).toBe(403);
			}
		}

		// Same-tower controller gets 404 for nonexistent topic on read/post/subscribe/unsubscribe.
		for (const [method, ep, body] of [
			["GET", `/api/v1/message-board/topics/999999`],
			["POST", `/api/v1/message-board/topics/999999/posts`, { text: "Y" }],
			["POST", `/api/v1/message-board/topics/999999/subscribe`],
			["DELETE", `/api/v1/message-board/topics/999999/subscribe`],
		] as Array<[string, string, unknown?]>) {
			expect((await jsonReq(`${w.url}${ep}`, w.ctrl1.token, method, body)).res.status, `404 ${method} ${ep}`).toBe(404);
		}

		// Pilot token missing flight_id -> 403 on all writes; minting pilot without terminal_key -> 400.
		const noFlight = await mintRole(w.url, w.human, {
			role: "pilot",
			tower_id: "t1",
			flight_id: null,
			terminal_key: "t1m9",
		});
		for (const [method, ep, body] of [
			["POST", `/api/v1/towers/t1/message-board/topics`, { title: "X", text: "Y" }],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/posts`, { text: "Y" }],
			["POST", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
			["DELETE", `/api/v1/message-board/topics/${t1Topic.id}/subscribe`],
		] as Array<[string, string, unknown?]>) {
			expect((await jsonReq(`${w.url}${ep}`, noFlight.token, method, body)).res.status, `no-flight ${method} ${ep}`).toBe(403);
		}
		expect(
			(
				await jsonReq(`${w.url}/api/v1/tokens`, w.human, "POST", {
					role: "pilot",
					tower_id: "t1",
					flight_id: "swift-99",
					terminal_key: null,
				})
			).res.status,
		).toBe(400);
	});

	test("validates title/text lengths, control chars, forbidden tags, mentions, and ticket_id", async () => {
		const w = await setupWorld();

		// Boundary valid title (120 code points) and text (8000 code points).
		const boundary = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "POST", {
			title: "é".repeat(120),
			text: "é".repeat(8000),
		});
		expect(boundary.res.status).toBe(201);
		const topic = boundary.body as MessageBoardTopicView;

		// Invalid titles -> 400.
		const badTitles: Array<[string, string]> = [
			["empty", ""],
			["whitespace only", "   "],
			["121 code points", "é".repeat(121)],
			["newline", "line1\nline2"],
			["tab", "col1\tcol2"],
			["NUL control", "bad\x00title"],
			["line separator", "bad\u2028title"],
			["paragraph separator", "bad\u2029title"],
			["hc tag", "hello <hc> world"],
			["closing hc tag", "hello </hc>"],
			["system tag", "prefix <SYSTEM-REMINDER>"],
			["gapped tag", "< \u200B / \u0301 hc>"],
			["fullwidth system tag", "\uFF1C\uFF33\uFF39\uFF33\uFF34\uFF25\uFF2D\uFF0Dfoo"],
		];
		for (const [label, title] of badTitles) {
			const r = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "POST", {
				title,
				text: "ok",
			});
			expect(r.res.status, `bad title: ${label}`).toBe(400);
		}

		// Invalid post texts -> 400.
		const badTexts: Array<[string, string]> = [
			["empty", ""],
			["whitespace only", " \n\t "],
			["8001 code points", "é".repeat(8001)],
			["carriage return", "line\r\nbreak"],
			["NUL control", "bad\x00text"],
			["ESC control", "bad\x1b[31mtext"],
			["line separator", "bad\u2028text"],
			["paragraph separator", "bad\u2029text"],
			["hc tag", "<hc>"],
			["closing hc tag", "</hc>"],
			["system tag", "<SYSTEM-REMINDER>"],
			["gapped tag", "< \u200B / \u0301 hc>"],
			["fullwidth system tag", "\uFF1C\uFF33\uFF39\uFF33\uFF34\uFF25\uFF2D\uFF0Dfoo"],
		];
		for (const [label, text] of badTexts) {
			const r = await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/posts`, w.ctrl1.token, "POST", { text });
			expect(r.res.status, `bad text: ${label}`).toBe(400);
		}

		// Invalid mentions & ticket_id -> 400.
		const badMentions: Array<[string, string[]]> = [
			["empty entry", [""]],
			["uppercase/underscore", ["Bad_Name"]],
			["leading digit", ["1flight"]],
			["25 chars", ["a".repeat(25)]],
			["33 entries", Array.from({ length: 33 }, (_, i) => `f-${i}`)],
		];
		for (const [label, mentions] of badMentions) {
			const r = await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/posts`, w.ctrl1.token, "POST", {
				text: "ok",
				mentions,
			});
			expect(r.res.status, `bad mentions: ${label}`).toBe(400);
		}
		for (const badTicket of [0, -5]) {
			expect(
				(
					await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.ctrl1.token, "POST", {
						title: "ok",
						text: "ok",
						ticket_id: badTicket,
					})
				).res.status,
				`POST ticket_id=${badTicket}`,
			).toBe(400);
			expect(
				(await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics?ticket_id=${badTicket}`, w.ctrl1.token, "GET"))
					.res.status,
				`GET ticket_id=${badTicket}`,
			).toBe(400);
		}
	});

	test("emits count-only message board SSE events to same-tower controller without post text", async () => {
		const w = await setupWorld();
		const ac1 = new AbortController();
		const ac2 = new AbortController();
		const sse1 = await fetch(`${w.url}/api/v1/events?tower_id=t1`, {
			headers: bearer(w.ctrl1.token),
			signal: ac1.signal,
		});
		const sse2 = await fetch(`${w.url}/api/v1/events?tower_id=t2`, {
			headers: bearer(w.ctrl2.token),
			signal: ac2.signal,
		});
		expect(sse1.status).toBe(200);
		expect(sse2.status).toBe(200);

		const readEvents = async (
			res: Response,
			wantCount: number,
		): Promise<Array<{ type: string; data: Record<string, unknown> }>> => {
			const reader = res.body!.getReader();
			const decoder = new TextDecoder();
			const events: Array<{ type: string; data: Record<string, unknown> }> = [];
			let buf = "";
			while (events.length < wantCount) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				let idx = buf.indexOf("\n\n");
				while (idx !== -1) {
					const frame = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
					if (dataLine) {
						const parsed = JSON.parse(dataLine.slice(5).trim());
						if (parsed.type?.startsWith("message_board_")) {
							events.push(parsed);
						}
					}
					idx = buf.indexOf("\n\n");
				}
			}
			reader.releaseLock();
			return events;
		};

		const pending1 = readEvents(sse1, 3);

		const created = await jsonReq(`${w.url}/api/v1/towers/t1/message-board/topics`, w.falcon.token, "POST", {
			title: "SSE topic",
			text: "Secret probe text",
		});
		expect(created.res.status).toBe(201);
		const topic = created.body as MessageBoardTopicView;

		const reply = await jsonReq(`${w.url}/api/v1/message-board/topics/${topic.id}/posts`, w.heron.token, "POST", {
			text: "Second secret text",
		});
		expect(reply.res.status).toBe(201);
		const replyPost = reply.body as MessageBoardPost;

		const t1Events = await pending1;
		expect(t1Events).toHaveLength(3);
		expect(t1Events[0].type).toBe("message_board_topic_created");
		expect(t1Events[0].data).toEqual({ tower_id: "t1", topic_id: topic.id });
		expect(t1Events[1].type).toBe("message_board_post_created");
		expect(t1Events[1].data).toEqual({
			tower_id: "t1",
			topic_id: topic.id,
			post_id: topic.posts[0].id,
			post_count: 1,
		});
		expect(t1Events[2].type).toBe("message_board_post_created");
		expect(t1Events[2].data).toEqual({
			tower_id: "t1",
			topic_id: topic.id,
			post_id: replyPost.id,
			post_count: 2,
		});
		// Ensure zero raw post text ever appears in SSE payloads.
		const serialized = JSON.stringify(t1Events);
		expect(serialized).not.toContain("Secret probe text");
		expect(serialized).not.toContain("Second secret text");

		// Tower t2 controller sees only t2's own topic event, never t1's.
		const pending2 = readEvents(sse2, 2);
		const t2Created = await jsonReq(`${w.url}/api/v1/towers/t2/message-board/topics`, w.osprey.token, "POST", {
			title: "T2 only",
			text: "Isolated",
		});
		expect(t2Created.res.status).toBe(201);
		const t2Topic = t2Created.body as MessageBoardTopicView;
		const t2Events = await pending2;
		expect(t2Events.map((e) => e.data.tower_id)).toEqual(["t2", "t2"]);
		expect(t2Events.map((e) => e.data.topic_id)).toEqual([t2Topic.id, t2Topic.id]);

		ac1.abort();
		ac2.abort();
	});
});
