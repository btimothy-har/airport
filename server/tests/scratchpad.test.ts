import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type ScratchpadEntry = components["schemas"]["ScratchpadEntry"];
type ScratchpadListResponse = components["schemas"]["ScratchpadListResponse"];
type TakeUpScratchpadResponse = components["schemas"]["TakeUpScratchpadResponse"];
type ErrorResponse = components["schemas"]["ErrorResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

interface ScratchpadEvent {
	id: number;
	type: "scratchpad_updated";
	tower_id: string | null;
	at: number;
	data: { tower_id: string; entry_id: number };
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-scratchpad-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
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
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function mintRole(url: string, human: string, body: Record<string, unknown>): Promise<string> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return fs.readFileSync(data.token_file, "utf8").trim();
}

async function setupWorld() {
	const home = mkHome();
	const srv = await startServer(home);
	const mintController = (tower: string) =>
		mintRole(srv.url, srv.human, {
			role: "controller",
			tower_id: tower,
			flight_id: null,
			terminal_key: `controller:${tower}`,
		});
	const [ctrl1, ctrl2, ctrl3, pilot1] = await Promise.all([
		mintController("t1"),
		mintController("t2"),
		mintController("t3"),
		mintRole(srv.url, srv.human, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "p1",
		}),
	]);
	return { home, ...srv, ctrl1, ctrl2, ctrl3, pilot1 };
}

async function seedTower(
	url: string,
	home: string,
	human: string,
	id: string,
	placeKey: string,
	takenFrom?: string,
) {
	const { res } = await postJson(url, "/api/v1/towers", human, {
		id,
		place_key: placeKey,
		place_path: placeKey,
	});
	expect(res.status).toBe(201);
	if (takenFrom !== undefined) {
		const db = new Database(path.join(home, "airport.db"));
		try {
			db.query("UPDATE towers SET taken_from = ? WHERE id = ?").run(takenFrom, id);
		} finally {
			db.close();
		}
	}
}

async function postJson(url: string, endpoint: string, tok: string | null, body: Record<string, unknown>) {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (tok !== null) headers.authorization = `Bearer ${tok}`;
	const res = await fetch(`${url}${endpoint}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	return { res, body: await res.json() };
}

const postEntry = (url: string, tower: string, tok: string, body: Record<string, unknown>) =>
	postJson(url, `/api/v1/towers/${tower}/scratchpad`, tok, body);

const strikeEntry = (url: string, tower: string, id: number | string, tok: string, reason: string) =>
	postJson(url, `/api/v1/towers/${tower}/scratchpad/${id}/strike`, tok, { reason });

const takeUp = (url: string, tower: string, tok: string, fromTowerId: string) =>
	postJson(url, `/api/v1/towers/${tower}/scratchpad/take-up`, tok, { from_tower_id: fromTowerId });

async function listEntries(url: string, tower: string, tok: string | null, query = "") {
	const qs = query ? `?${query}` : "";
	const res = await fetch(`${url}/api/v1/towers/${tower}/scratchpad${qs}`, {
		headers: tok === null ? {} : bearer(tok),
	});
	return { res, body: await res.json() };
}

function isScratchpadEvent(value: unknown): value is ScratchpadEvent {
	return typeof value === "object" && value !== null && "type" in value && value.type === "scratchpad_updated";
}

async function readScratchpadEvents(url: string, tok: string, tower: string, count: number): Promise<ScratchpadEvent[]> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 2000); // Bound SSE replay wait so a missing event fails instead of hanging.
	const found: ScratchpadEvent[] = [];
	const res = await fetch(`${url}/api/v1/events?tower_id=${tower}`, {
		headers: { ...bearer(tok), "Last-Event-ID": "0" },
		signal: controller.signal,
	});
	expect(res.status).toBe(200);
	try {
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		while (found.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			let idx: number;
			while ((idx = buf.indexOf("\n\n")) !== -1) {
				const frame = buf.slice(0, idx);
				buf = buf.slice(idx + 2);
				const dataLine = frame.split("\n").find(l => l.startsWith("data: "));
				if (dataLine) {
					const parsed: unknown = JSON.parse(dataLine.slice(6));
					if (isScratchpadEvent(parsed)) {
						found.push(parsed);
						if (found.length >= count) break;
					}
				}
			}
		}
	} catch (err) {
		if (!(err instanceof Error && err.name === "AbortError")) throw err;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	return found;
}

describe("scratchpad HTTP API", () => {
	test("creates trimmed entries with monotonically increasing ids and emits scratchpad_updated", async () => {
		const { url, ctrl1 } = await setupWorld();
		const first = await postEntry(url, "t1", ctrl1, {
			text: "  wait for kestrel  ",
			standing_rule: false,
		});
		expect(first.res.status).toBe(201);
		const e1 = first.body as ScratchpadEntry;
		expect(e1.id).toBe(1);
		expect(e1.tower_id).toBe("t1");
		expect(e1.text).toBe("wait for kestrel");
		expect(e1.standing_rule).toBe(false);
		expect(e1.struck_at).toBeNull();
		expect(e1.reason).toBeNull();
		expect(e1.evidence).toBeNull();
		expect(e1.at).toBeGreaterThan(0);

		const second = await postEntry(url, "t1", ctrl1, {
			text: "never merge docs without a look",
			standing_rule: true,
			evidence: "  The user said so.  ",
		});
		expect(second.res.status).toBe(201);
		const e2 = second.body as ScratchpadEntry;
		expect(e2.id).toBe(2);
		expect(e2.standing_rule).toBe(true);
		expect(e2.evidence).toBe("The user said so.");

		const events = await readScratchpadEvents(url, ctrl1, "t1", 2);
		expect(events.map(e => e.data)).toEqual([
			{ tower_id: "t1", entry_id: 1 },
			{ tower_id: "t1", entry_id: 2 },
		]);
	});

	test.each([
		["empty text", { text: "", standing_rule: false }, "an entry needs a text of 1 to 1000 characters"],
		["whitespace-only text", { text: " \n\t ", standing_rule: false }, "an entry needs a text of 1 to 1000 characters"],
		["1001 ASCII text", { text: "x".repeat(1001), standing_rule: false }, "an entry needs a text of 1 to 1000 characters"],
		["1001 emoji text", { text: "😀".repeat(1001), standing_rule: false }, "an entry needs a text of 1 to 1000 characters"],
		["empty evidence", { text: "ok", standing_rule: false, evidence: "" }, "evidence is 1 to 3000 characters"],
		["whitespace-only evidence", { text: "ok", standing_rule: false, evidence: " \n\t " }, "evidence is 1 to 3000 characters"],
		["3001 ASCII evidence", { text: "ok", standing_rule: false, evidence: "x".repeat(3001) }, "evidence is 1 to 3000 characters"],
		["3001 emoji evidence", { text: "ok", standing_rule: false, evidence: "😀".repeat(3001) }, "evidence is 1 to 3000 characters"],
		["zero explicit id", { id: 0, text: "ok", standing_rule: false }, "between 1 and"],
		["negative explicit id", { id: -5, text: "ok", standing_rule: false }, "between 1 and"],
		["above MAX_SAFE_INTEGER id", { id: 9007199254740992, text: "ok", standing_rule: false }, "between 1 and"],
	])("rejects create with %s and writes nothing", async (_label, payload, expectedFragment) => {
		const { url, ctrl1 } = await setupWorld();
		const { res, body } = await postEntry(url, "t1", ctrl1, payload);
		expect(res.status).toBe(400);
		const err = body as ErrorResponse;
		expect(err.error).toBe("bad_request");
		expect(err.message).toContain(expectedFragment);

		const all = await listEntries(url, "t1", ctrl1, "all=true");
		expect((all.body as ScratchpadListResponse).entries).toEqual([]);
	});

	test("returns JSON 400 bad_request for malformed JSON, missing fields, and missing content-type", async () => {
		const { url, ctrl1 } = await setupWorld();
		const created = (await postEntry(url, "t1", ctrl1, {
			text: "existing",
			standing_rule: false,
		})).body as ScratchpadEntry;

		const cases: Array<[string, string, string, boolean]> = [
			["malformed JSON on create", "/api/v1/towers/t1/scratchpad", "{not-json", true],
			["missing standing_rule on create", "/api/v1/towers/t1/scratchpad", JSON.stringify({ text: "x" }), true],
			["missing reason on strike", `/api/v1/towers/t1/scratchpad/${created.id}/strike`, JSON.stringify({}), true],
			["missing from_tower_id on take-up", "/api/v1/towers/t1/scratchpad/take-up", JSON.stringify({}), true],
			["missing content-type on create", "/api/v1/towers/t1/scratchpad", JSON.stringify({ text: "x", standing_rule: false }), false],
		];

		for (const [_label, endpoint, rawBody, withContentType] of cases) {
			const headers: Record<string, string> = { ...bearer(ctrl1) };
			if (withContentType) headers["content-type"] = "application/json";
			const res = await fetch(`${url}${endpoint}`, {
				method: "POST",
				headers,
				body: rawBody,
			});
			expect(res.status).toBe(400);
			expect(res.headers.get("content-type")).toContain("application/json");
			expect(((await res.json()) as ErrorResponse).error).toBe("bad_request");
		}
	});

	test("accepts text at 1000 scalars and evidence at 3000 scalars", async () => {
		const { url, ctrl1 } = await setupWorld();
		const maxText = "😀".repeat(1000);
		const maxEvidence = "😀".repeat(3000);
		const created = await postEntry(url, "t1", ctrl1, {
			text: maxText,
			standing_rule: false,
			evidence: maxEvidence,
		});
		expect(created.res.status).toBe(201);
		const entry = created.body as ScratchpadEntry;
		expect(entry.text).toBe(maxText);
		expect(entry.evidence).toBe(maxEvidence);
	});

	test("supports explicit importer ids, rejects duplicates with 409, and advances sequence past them", async () => {
		const { url, ctrl1, ctrl2 } = await setupWorld();
		const imported = await postEntry(url, "t1", ctrl1, {
			id: 42,
			text: "imported rule",
			standing_rule: true,
		});
		expect(imported.res.status).toBe(201);
		expect((imported.body as ScratchpadEntry).id).toBe(42);

		const dupSame = await postEntry(url, "t1", ctrl1, {
			id: 42,
			text: "dup",
			standing_rule: false,
		});
		expect(dupSame.res.status).toBe(409);
		expect((dupSame.body as ErrorResponse).error).toBe("conflict");

		const dupOtherTower = await postEntry(url, "t2", ctrl2, {
			id: 42,
			text: "dup across towers",
			standing_rule: false,
		});
		expect(dupOtherTower.res.status).toBe(409);

		const next = await postEntry(url, "t1", ctrl1, {
			text: "auto after import",
			standing_rule: false,
		});
		expect(next.res.status).toBe(201);
		expect((next.body as ScratchpadEntry).id).toBeGreaterThan(42);
	});

	test("enforces 50 standing entries per tower, keeps other towers independent, and frees room on strike", async () => {
		const { url, ctrl1, ctrl2 } = await setupWorld();
		for (let n = 1; n <= 50; n++) {
			const r = await postEntry(url, "t1", ctrl1, {
				text: `entry ${n}`,
				standing_rule: n % 2 === 0,
			});
			expect(r.res.status).toBe(201);
		}

		const overEntry = await postEntry(url, "t1", ctrl1, { text: "one more", standing_rule: false });
		expect(overEntry.res.status).toBe(409);
		expect((overEntry.body as ErrorResponse).message).toBe(
			"50 entries stand: strike the ones that are done first",
		);

		const overRule = await postEntry(url, "t1", ctrl1, { text: "one more rule", standing_rule: true });
		expect(overRule.res.status).toBe(409);

		const otherTower = await postEntry(url, "t2", ctrl2, { text: "elsewhere", standing_rule: false });
		expect(otherTower.res.status).toBe(201);
		expect((otherTower.body as ScratchpadEntry).id).toBe(51);

		const struck = await strikeEntry(url, "t1", 3, ctrl1, "done");
		expect(struck.res.status).toBe(200);

		const afterStrike = await postEntry(url, "t1", ctrl1, { text: "fits now", standing_rule: false });
		expect(afterStrike.res.status).toBe(201);
		expect((afterStrike.body as ScratchpadEntry).id).toBe(52);

		const fullAgain = await postEntry(url, "t1", ctrl1, { text: "too many", standing_rule: false });
		expect(fullAgain.res.status).toBe(409);
	});

	test("strikes once with whitespace-normalized reason, preserves evidence, and returns 400/404/409 on errors", async () => {
		const { url, ctrl1, ctrl2 } = await setupWorld();
		const created = await postEntry(url, "t1", ctrl1, {
			text: "wait for kestrel",
			standing_rule: true,
			evidence: "kestrel said: wombat protocol",
		});
		const e1 = created.body as ScratchpadEntry;

		for (const badReason of ["", "  \n\t ", "x".repeat(201), "😀".repeat(201)]) {
			const bad = await strikeEntry(url, "t1", e1.id, ctrl1, badReason);
			expect(bad.res.status).toBe(400);
			expect((bad.body as ErrorResponse).message).toBe(
				"a strike needs a reason of 1 to 200 characters",
			);
		}

		const badPath = await strikeEntry(url, "t1", "not-a-number", ctrl1, "done");
		expect(badPath.res.status).toBe(400);

		const missing = await strikeEntry(url, "t1", 999, ctrl1, "why");
		expect(missing.res.status).toBe(404);
		expect((missing.body as ErrorResponse).message).toBe("no entry S999");

		const otherTowerStrike = await strikeEntry(url, "t2", e1.id, ctrl2, "mine now");
		expect(otherTowerStrike.res.status).toBe(404);

		const maxReason = "😀".repeat(200);
		const struck = await strikeEntry(url, "t1", e1.id, ctrl1, maxReason);
		expect(struck.res.status).toBe(200);
		const s1 = struck.body as ScratchpadEntry;
		expect(s1.struck_at).toBeGreaterThan(0);
		expect(s1.reason).toBe(maxReason);
		expect(s1.evidence).toBe("kestrel said: wombat protocol");
		expect(s1.text).toBe(e1.text);
		expect(s1.at).toBe(e1.at);

		const secondStrike = await strikeEntry(url, "t1", e1.id, ctrl1, "again");
		expect(secondStrike.res.status).toBe(409);
		expect((secondStrike.body as ErrorResponse).message).toBe(`S${e1.id} is struck already`);

		const e2 = (await postEntry(url, "t1", ctrl1, { text: "another", standing_rule: false }))
			.body as ScratchpadEntry;
		const normalized = await strikeEntry(url, "t1", e2.id, ctrl1, "  was   replaced\nby\tS1 ");
		expect(normalized.res.status).toBe(200);
		expect((normalized.body as ScratchpadEntry).reason).toBe("was replaced by S1");

		const events = await readScratchpadEvents(url, ctrl1, "t1", 4);
		expect(events.map(e => e.data.entry_id)).toEqual([e1.id, e1.id, e2.id, e2.id]);
	});

	test("lists newest first with filters, omits evidence on search, and validates query bounds", async () => {
		const { url, ctrl1 } = await setupWorld();
		for (let n = 1; n <= 12; n++) {
			await postEntry(url, "t1", ctrl1, {
				text: `entry ${n}`,
				standing_rule: n === 2 || n === 5,
				evidence: `proof ${n}`,
			});
		}
		await strikeEntry(url, "t1", 4, ctrl1, "done");

		const def = (await listEntries(url, "t1", ctrl1)).body as ScratchpadListResponse;
		expect(def.entries.map(e => e.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 3, 2]);
		expect(def.more).toBe(1);
		expect(def.entries.every(e => e.evidence === null)).toBe(true);

		const lim50 = (await listEntries(url, "t1", ctrl1, "limit=50")).body as ScratchpadListResponse;
		expect(lim50.entries.map(e => e.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 3, 2, 1]);
		expect(lim50.more).toBe(0);

		const lim3 = (await listEntries(url, "t1", ctrl1, "limit=3")).body as ScratchpadListResponse;
		expect(lim3.entries.map(e => e.id)).toEqual([12, 11, 10]);
		expect(lim3.more).toBe(8);

		const withStruck = (await listEntries(url, "t1", ctrl1, "struck=true&limit=50"))
			.body as ScratchpadListResponse;
		expect(withStruck.entries.map(e => e.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);

		const rulesOnly = (await listEntries(url, "t1", ctrl1, "standing_rule=true"))
			.body as ScratchpadListResponse;
		expect(rulesOnly.entries.map(e => e.id)).toEqual([5, 2]);
		expect(rulesOnly.more).toBe(0);

		// standing_rule=false means no filter (same as omitted).
		const rulesFalse = (await listEntries(url, "t1", ctrl1, "standing_rule=false&limit=2"))
			.body as ScratchpadListResponse;
		expect(rulesFalse.entries.map(e => e.id)).toEqual([12, 11]);
		expect(rulesFalse.more).toBe(9);

		// 200-scalar search text is accepted (including multi-byte emoji).
		for (const okText of ["x".repeat(200), "😀".repeat(200)]) {
			const maxQuery = await listEntries(url, "t1", ctrl1, `text=${encodeURIComponent(okText)}`);
			expect(maxQuery.res.status).toBe(200);
			expect((maxQuery.body as ScratchpadListResponse).entries).toEqual([]);
		}

		for (const badQuery of [
			"limit=0",
			"limit=51",
			"limit=abc",
			`text=${"x".repeat(201)}`,
			`text=${encodeURIComponent("😀".repeat(201))}`,
		]) {
			const bad = await listEntries(url, "t1", ctrl1, badQuery);
			expect(bad.res.status).toBe(400);
		}
	});

	test("fuzzy search ranks closest first, newest first on ties, ignores evidence, and strips evidence from results", async () => {
		const { url, ctrl1 } = await setupWorld();
		await postEntry(url, "t1", ctrl1, {
			text: "Waiting for kestrel-42's report on #12 before I propose the landing order",
			standing_rule: false,
			evidence: "kestrel said: wombat protocol",
		});
		await postEntry(url, "t1", ctrl1, {
			text: "Merge docs pull requests once their checks pass",
			standing_rule: true,
		});
		await postEntry(url, "t1", ctrl1, {
			text: "Landing order of #12 and #14: the fix first",
			standing_rule: false,
		});
		await postEntry(url, "t1", ctrl1, {
			text: "Tell the user the landing order",
			standing_rule: false,
		});
		await postEntry(url, "t1", ctrl1, {
			text: "Landing gear check",
			standing_rule: false,
		});

		const cases: Array<[string, string, number[]]> = [
			["equal score ties newest first, closer before newer", "landing order", [4, 3, 1, 5]],
			["typo tolerance", "mrege docs", [2]],
			["evidence never searched", "wombat", []],
			["empty query text matches nothing", "", []],
			["no match", "zzz", []],
		];

		for (const [_label, text, expectedIds] of cases) {
			const res = await listEntries(url, "t1", ctrl1, `text=${encodeURIComponent(text)}`);
			expect(res.res.status).toBe(200);
			const data = res.body as ScratchpadListResponse;
			expect(data.entries.map(e => e.id)).toEqual(expectedIds);
			expect(data.more).toBe(0);
			expect(data.entries.every(e => e.evidence === null)).toBe(true);
		}
	});

	test("reads by ids in requested order with evidence, supports all=true ascending snapshot, and isolates towers", async () => {
		const { url, ctrl1, ctrl2 } = await setupWorld();
		for (let n = 1; n <= 12; n++) {
			await postEntry(url, "t1", ctrl1, {
				text: `entry ${n}`,
				standing_rule: false,
				evidence: n <= 2 ? `proof for ${n}` : undefined,
			});
		}
		await strikeEntry(url, "t1", 2, ctrl1, "done");
		const other = (await postEntry(url, "t2", ctrl2, {
			text: "tower 2 entry",
			standing_rule: true,
			evidence: "tower 2 proof",
		})).body as ScratchpadEntry;

		const byIds = await listEntries(url, "t1", ctrl1, `ids=5,99,${other.id},2,5,1`);
		expect(byIds.res.status).toBe(200);
		const byIdsBody = byIds.body as ScratchpadListResponse;
		expect(byIdsBody.entries.map(e => e.id)).toEqual([5, 2, 1]);
		expect(byIdsBody.more).toBe(0);
		expect(byIdsBody.entries[1].struck_at).toBeGreaterThan(0);
		expect(byIdsBody.entries[1].reason).toBe("done");
		expect(byIdsBody.entries[1].evidence).toBe("proof for 2");
		expect(byIdsBody.entries[2].evidence).toBe("proof for 1");

		const tenIds = await listEntries(url, "t1", ctrl1, "ids=1,2,3,4,5,6,7,8,9,10");
		expect(tenIds.res.status).toBe(200);
		expect((tenIds.body as ScratchpadListResponse).entries).toHaveLength(10);

		const all = await listEntries(url, "t1", ctrl1, "all=true");
		expect(all.res.status).toBe(200);
		const allBody = all.body as ScratchpadListResponse;
		expect(allBody.entries.map(e => e.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		expect(allBody.more).toBe(0);
		expect(allBody.entries[0].evidence).toBe("proof for 1");
		expect(allBody.entries[1].evidence).toBe("proof for 2");

		for (const badQuery of [
			"ids=",
			"ids=1,2,3,4,5,6,7,8,9,10,11",
			"ids=abc",
			"ids=0",
			"ids=1&all=true",
		]) {
			const bad = await listEntries(url, "t1", ctrl1, badQuery);
			expect(bad.res.status).toBe(400);
		}
	});

	test("take-up enforces same place_key and taken_from, moves entries preserving state, and refuses non-empty destination", async () => {
		const { home, url, human, ctrl1, ctrl2, ctrl3 } = await setupWorld();
		await seedTower(url, home, human, "t1", "/work/place-a");
		await seedTower(url, home, human, "t2", "/work/place-a", "t1");
		await seedTower(url, home, human, "t3", "/work/place-a", "t2");
		await seedTower(url, home, human, "t-other-place", "/work/place-b", "t1");
		await seedTower(url, home, human, "t-no-record", "/work/place-a");
		await seedTower(url, home, human, "t-empty", "/work/place-c");
		await seedTower(url, home, human, "t4", "/work/place-c", "t-empty");

		const [ctrlOtherPlace, ctrlNoRecord, ctrl4] = await Promise.all([
			mintRole(url, human, { role: "controller", tower_id: "t-other-place", flight_id: null, terminal_key: "controller:t-other-place" }),
			mintRole(url, human, { role: "controller", tower_id: "t-no-record", flight_id: null, terminal_key: "controller:t-no-record" }),
			mintRole(url, human, { role: "controller", tower_id: "t4", flight_id: null, terminal_key: "controller:t4" }),
		]);

		const r1 = (await postEntry(url, "t1", ctrl1, {
			text: "a rule",
			standing_rule: true,
			evidence: "said by the user",
		})).body as ScratchpadEntry;
		const other = (await postEntry(url, "t3", ctrl3, {
			text: "third tower",
			standing_rule: false,
		})).body as ScratchpadEntry;
		const r2 = (await postEntry(url, "t1", ctrl1, {
			text: "done thing",
			standing_rule: false,
		})).body as ScratchpadEntry;
		await strikeEntry(url, "t1", r2.id, ctrl1, "done");

		const badEmpty = await takeUp(url, "t2", ctrl2, "   ");
		expect(badEmpty.res.status).toBe(400);
		const badSelf = await takeUp(url, "t2", ctrl2, "t2");
		expect(badSelf.res.status).toBe(400);

		// Another place is refused with 403, even if taken_from names t1.
		const wrongPlace = await takeUp(url, "t-other-place", ctrlOtherPlace, "t1");
		expect(wrongPlace.res.status).toBe(403);

		// Same place without a taken_from record is refused with 403.
		const noRecord = await takeUp(url, "t-no-record", ctrlNoRecord, "t1");
		expect(noRecord.res.status).toBe(403);

		// Missing source tower is refused with 403.
		const missingSrc = await takeUp(url, "t2", ctrl2, "t-missing");
		expect(missingSrc.res.status).toBe(403);

		// All three place-a towers share place-a entries; place-b sees none.
		expect(((await listEntries(url, "t1", ctrl1, "all=true")).body as ScratchpadListResponse).entries).toHaveLength(3);
		expect(((await listEntries(url, "t-other-place", ctrlOtherPlace, "all=true")).body as ScratchpadListResponse).entries).toEqual([]);

		// Allowed case: same place_key and destination taken_from == from_tower_id (trimmed).
		const moved = await takeUp(url, "t2", ctrl2, "  t1  ");
		expect(moved.res.status).toBe(200);
		expect((moved.body as TakeUpScratchpadResponse).moved).toBe(2);

		const t2After = (await listEntries(url, "t2", ctrl2, "all=true")).body as ScratchpadListResponse;
		expect(t2After.entries.map(e => e.id)).toEqual([r1.id, other.id, r2.id]);
		expect(t2After.entries[0].tower_id).toBe("t2");
		expect(t2After.entries[0].evidence).toBe("said by the user");
		expect(t2After.entries[1].tower_id).toBe("t3");
		expect(t2After.entries[2].tower_id).toBe("t2");
		expect(t2After.entries[2].struck_at).toBeGreaterThan(0);

		// t1 and t3 still see all place-a entries because the scratchpad belongs to the folder.
		const t1After = (await listEntries(url, "t1", ctrl1, "all=true")).body as ScratchpadListResponse;
		expect(t1After.entries.map(e => e.id)).toEqual([r1.id, other.id, r2.id]);
		const t3After = (await listEntries(url, "t3", ctrl3, "all=true")).body as ScratchpadListResponse;
		expect(t3After.entries.map(e => e.id)).toEqual([r1.id, other.id, r2.id]);
		const events = await readScratchpadEvents(url, ctrl2, "t2", 1);
		expect(events).toHaveLength(1);
		expect(events[0].data).toEqual({ tower_id: "t2", entry_id: r2.id });

		// Destination with entries (standing or struck-only) returns 409.
		const conflict = await takeUp(url, "t2", ctrl2, "t1");
		expect(conflict.res.status).toBe(409);

		await strikeEntry(url, "t3", other.id, ctrl3, "retired");
		const struckOnlyConflict = await takeUp(url, "t3", ctrl3, "t2");
		expect(struckOnlyConflict.res.status).toBe(409);

		// Empty source to empty destination with valid taken_from succeeds with moved: 0 and emits no event:
		// a subsequent create is the very first scratchpad_updated event on t4.
		const zero = await takeUp(url, "t4", ctrl4, "t-empty");
		expect(zero.res.status).toBe(200);
		expect((zero.body as TakeUpScratchpadResponse).moved).toBe(0);
		const afterZero = (await postEntry(url, "t4", ctrl4, {
			text: "first real event",
			standing_rule: false,
		})).body as ScratchpadEntry;
		const t4Events = await readScratchpadEvents(url, ctrl4, "t4", 1);
		expect(t4Events).toHaveLength(1);
		expect(t4Events[0].data).toEqual({ tower_id: "t4", entry_id: afterZero.id });
	});

	test("enforces controller-of-tower role matrix before parsing across all four endpoints", async () => {
		const { url, human, ctrl1, ctrl2, pilot1 } = await setupWorld();
		const created = (await postEntry(url, "t1", ctrl1, {
			text: "controller entry",
			standing_rule: false,
		})).body as ScratchpadEntry;

		const callers: Array<[string, string | null, number]> = [
			["unauthenticated", null, 401],
			["human", human, 403],
			["pilot", pilot1, 403],
			["other tower controller", ctrl2, 403],
		];

		for (const [_role, tok, expectedStatus] of callers) {
			const g = await listEntries(url, "t1", tok);
			expect(g.res.status).toBe(expectedStatus);

			const gBad = await listEntries(url, "t1", tok, "limit=abc");
			expect(gBad.res.status).toBe(expectedStatus);

			const authHeaders: Record<string, string> = { "content-type": "application/json" };
			if (tok !== null) authHeaders.authorization = `Bearer ${tok}`;

			for (const endpoint of [
				"/api/v1/towers/t1/scratchpad",
				`/api/v1/towers/t1/scratchpad/${created.id}/strike`,
				"/api/v1/towers/t1/scratchpad/abc/strike",
				"/api/v1/towers/t1/scratchpad/take-up",
			]) {
				const r = await fetch(`${url}${endpoint}`, {
					method: "POST",
					headers: authHeaders,
					body: "{bad-json",
				});
				expect(r.status).toBe(expectedStatus);
			}
		}
	});

	test("two towers at one folder share reading, searching, getting, striking, standing rules, and the 50-entry cap", async () => {
		const { home, url, human, ctrl1, ctrl2 } = await setupWorld();
		await seedTower(url, home, human, "t1", "/work/place-a");
		await seedTower(url, home, human, "t2", "/work/place-a");

		const rule = (await postEntry(url, "t1", ctrl1, {
			text: "Merge docs on green",
			standing_rule: true,
			evidence: "agreed in chat",
		})).body as ScratchpadEntry;
		const note = (await postEntry(url, "t1", ctrl1, {
			text: "Wait for kestrel report",
			standing_rule: false,
			evidence: "status update",
		})).body as ScratchpadEntry;

		const allFromT2 = (await listEntries(url, "t2", ctrl2, "all=true")).body as ScratchpadListResponse;
		expect(allFromT2.entries.map(e => e.id)).toEqual([rule.id, note.id]);

		const rulesFromT2 = (await listEntries(url, "t2", ctrl2, "standing_rule=true")).body as ScratchpadListResponse;
		expect(rulesFromT2.entries.map(e => e.id)).toEqual([rule.id]);

		const searchFromT2 = (await listEntries(url, "t2", ctrl2, "text=kestrel")).body as ScratchpadListResponse;
		expect(searchFromT2.entries.map(e => e.id)).toEqual([note.id]);

		const getFromT2 = (await listEntries(url, "t2", ctrl2, `ids=${rule.id}`)).body as ScratchpadListResponse;
		expect(getFromT2.entries.map(e => [e.id, e.evidence])).toEqual([[rule.id, "agreed in chat"]]);

		// t2 strikes t1's note; t1 sees it struck and sees a new entry written by t2.
		const struck = await strikeEntry(url, "t2", note.id, ctrl2, "report arrived");
		expect(struck.res.status).toBe(200);
		expect((struck.body as ScratchpadEntry).reason).toBe("report arrived");

		const fromT2 = (await postEntry(url, "t2", ctrl2, {
			text: "Follow up on release",
			standing_rule: false,
		})).body as ScratchpadEntry;
		const activeFromT1 = (await listEntries(url, "t1", ctrl1)).body as ScratchpadListResponse;
		expect(activeFromT1.entries.map(e => e.id)).toEqual([fromT2.id, rule.id]);

		// 2 entries already stand across the folder (rule from t1, fromT2 from t2); fill to 50 across both towers.
		for (let n = 0; n < 28; n++) {
			expect((await postEntry(url, "t1", ctrl1, { text: `t1 pad ${n}`, standing_rule: false })).res.status).toBe(201);
		}
		for (let n = 0; n < 20; n++) {
			expect((await postEntry(url, "t2", ctrl2, { text: `t2 pad ${n}`, standing_rule: false })).res.status).toBe(201);
		}
		expect((await postEntry(url, "t1", ctrl1, { text: "over cap from t1", standing_rule: false })).res.status).toBe(409);
		expect((await postEntry(url, "t2", ctrl2, { text: "over cap from t2", standing_rule: false })).res.status).toBe(409);

		// Striking one entry from t1 frees room for t2.
		expect((await strikeEntry(url, "t1", fromT2.id, ctrl1, "done")).res.status).toBe(200);
		expect((await postEntry(url, "t2", ctrl2, { text: "fits after strike", standing_rule: false })).res.status).toBe(201);
	});

	test("a tower at another folder sees no entries from the first folder, cannot strike them, and has its own 50-entry cap", async () => {
		const { home, url, human, ctrl1, ctrl2 } = await setupWorld();
		await seedTower(url, home, human, "t1", "/work/place-a");
		await seedTower(url, home, human, "t2", "/work/place-b");

		for (let n = 1; n <= 50; n++) {
			expect((await postEntry(url, "t1", ctrl1, { text: `place-a entry ${n}`, standing_rule: n === 1 })).res.status).toBe(201);
		}

		expect(((await listEntries(url, "t2", ctrl2, "all=true")).body as ScratchpadListResponse).entries).toEqual([]);
		expect(((await listEntries(url, "t2", ctrl2, "text=place-a")).body as ScratchpadListResponse).entries).toEqual([]);
		expect(((await listEntries(url, "t2", ctrl2, "standing_rule=true")).body as ScratchpadListResponse).entries).toEqual([]);
		expect(((await listEntries(url, "t2", ctrl2, "ids=1")).body as ScratchpadListResponse).entries).toEqual([]);

		const crossStrike = await strikeEntry(url, "t2", 1, ctrl2, "not mine");
		expect(crossStrike.res.status).toBe(404);
		expect((crossStrike.body as ErrorResponse).message).toBe("no entry S1");

		const ownEntry = await postEntry(url, "t2", ctrl2, { text: "place-b entry", standing_rule: false });
		expect(ownEntry.res.status).toBe(201);
	});

	test("an existing database with entries under an earlier tower shows them to a current tower at the same folder after server start", async () => {
		const home = mkHome();
		const first = await startServer(home);
		await seedTower(first.url, home, first.human, "t-old", "/work/place-a");
		const oldCtrl = await mintRole(first.url, first.human, {
			role: "controller",
			tower_id: "t-old",
			flight_id: null,
			terminal_key: "controller:t-old",
		});
		const created = (await postEntry(first.url, "t-old", oldCtrl, {
			text: "Keep changelog entries crisp",
			standing_rule: true,
			evidence: "set before restart",
		})).body as ScratchpadEntry;

		// Stop the first server and start a fresh server on the same home directory.
		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const restarted = await startServer(home);
		await seedTower(restarted.url, home, restarted.human, "t-new", "/work/place-a");
		const newCtrl = await mintRole(restarted.url, restarted.human, {
			role: "controller",
			tower_id: "t-new",
			flight_id: null,
			terminal_key: "controller:t-new",
		});

		const all = (await listEntries(restarted.url, "t-new", newCtrl, "all=true")).body as ScratchpadListResponse;
		expect(all.entries.map(e => [e.id, e.text, e.standing_rule, e.evidence])).toEqual([
			[created.id, "Keep changelog entries crisp", true, "set before restart"],
		]);
		const searched = (await listEntries(restarted.url, "t-new", newCtrl, "text=changelog")).body as ScratchpadListResponse;
		expect(searched.entries.map(e => e.id)).toEqual([created.id]);
		const struck = await strikeEntry(restarted.url, "t-new", created.id, newCtrl, "superseded after restart");
		expect(struck.res.status).toBe(200);
	});

	test("competing creates at the 50th standing slot admit one and reject the other with 409", async () => {
		const { url, ctrl1 } = await setupWorld();
		for (let n = 1; n <= 49; n++) {
			const created = await postEntry(url, "t1", ctrl1, { text: `slot ${n}`, standing_rule: false });
			expect(created.res.status).toBe(201);
		}

		const [a, b] = await Promise.all([
			postEntry(url, "t1", ctrl1, { text: "racer a", standing_rule: false }),
			postEntry(url, "t1", ctrl1, { text: "racer b", standing_rule: false }),
		]);
		expect([a.res.status, b.res.status].sort()).toEqual([201, 409]);
		const loser = a.res.status === 409 ? a : b;
		const winner = a.res.status === 201 ? a : b;
		expect((loser.body as ErrorResponse).error).toBe("conflict");
		expect((loser.body as ErrorResponse).message).toBe("50 entries stand: strike the ones that are done first");

		const standing = (await listEntries(url, "t1", ctrl1, "limit=50")).body as ScratchpadListResponse;
		expect(standing.entries).toHaveLength(50);
		expect(standing.more).toBe(0);
		expect(standing.entries.some(e => e.id === (winner.body as ScratchpadEntry).id)).toBe(true);
	});

	test("repeat strike returns 409 and preserves original reason and struck_at on re-read", async () => {
		const { url, ctrl1 } = await setupWorld();
		const created = (await postEntry(url, "t1", ctrl1, {
			text: "keep first strike metadata",
			standing_rule: false,
		})).body as ScratchpadEntry;

		const first = await strikeEntry(url, "t1", created.id, ctrl1, "first reason");
		expect(first.res.status).toBe(200);
		const struck = first.body as ScratchpadEntry;
		expect(struck.struck_at).toBeGreaterThan(0);
		expect(struck.reason).toBe("first reason");

		const repeat = await strikeEntry(url, "t1", created.id, ctrl1, "second reason");
		expect(repeat.res.status).toBe(409);
		expect((repeat.body as ErrorResponse).message).toBe(`S${created.id} is struck already`);

		const reread = (await listEntries(url, "t1", ctrl1, `ids=${created.id}`)).body as ScratchpadListResponse;
		expect(reread.entries).toHaveLength(1);
		expect(reread.entries[0].reason).toBe("first reason");
		expect(reread.entries[0].struck_at).toBe(struck.struck_at);
	});

	test("take-up preserves exact at, struck_at, and reason on moved entries", async () => {
		const { home, url, human, ctrl1, ctrl2 } = await setupWorld();
		await seedTower(url, home, human, "t1", "/work/place-preserve");
		await seedTower(url, home, human, "t2", "/work/place-preserve", "t1");

		const standing = (await postEntry(url, "t1", ctrl1, {
			text: "still standing",
			standing_rule: true,
			evidence: "recorded earlier",
		})).body as ScratchpadEntry;
		const toStrike = (await postEntry(url, "t1", ctrl1, {
			text: "already finished",
			standing_rule: false,
		})).body as ScratchpadEntry;
		const struck = (await strikeEntry(url, "t1", toStrike.id, ctrl1, "settled before handoff"))
			.body as ScratchpadEntry;

		const moved = await takeUp(url, "t2", ctrl2, "t1");
		expect(moved.res.status).toBe(200);
		expect((moved.body as TakeUpScratchpadResponse).moved).toBe(2);

		const all = (await listEntries(url, "t2", ctrl2, "all=true")).body as ScratchpadListResponse;
		expect(all.entries.map(e => e.id)).toEqual([standing.id, toStrike.id]);
		expect(all.entries[0].at).toBe(standing.at);
		expect(all.entries[0].struck_at).toBeNull();
		expect(all.entries[0].reason).toBeNull();
		expect(all.entries[1].at).toBe(toStrike.at);
		expect(all.entries[1].struck_at).toBe(struck.struck_at);
		expect(all.entries[1].reason).toBe("settled before handoff");
	});

	test("rejects fractional limit with 400 and rejects overlong text with valid evidence without writing", async () => {
		const { url, ctrl1 } = await setupWorld();

		const fractional = await listEntries(url, "t1", ctrl1, "limit=2.5");
		expect(fractional.res.status).toBe(400);
		expect((fractional.body as ErrorResponse).error).toBe("bad_request");

		const overlong = await postEntry(url, "t1", ctrl1, {
			text: "x".repeat(1001),
			standing_rule: false,
			evidence: "valid evidence string",
		});
		expect(overlong.res.status).toBe(400);
		expect((overlong.body as ErrorResponse).error).toBe("bad_request");
		expect((overlong.body as ErrorResponse).message).toContain("an entry needs a text of 1 to 1000 characters");

		const all = (await listEntries(url, "t1", ctrl1, "all=true")).body as ScratchpadListResponse;
		expect(all.entries).toEqual([]);
	});
});
