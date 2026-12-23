import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { cleanupTestServers, startServer } from "../../testing/server.ts";
import {
	type CompactionCheckpoint,
	checkpointPayload,
	type ErrorResponse,
	getCheckpoints,
	mintPilot,
	postCheckpoint,
	registerSession,
	setupTower,
} from "./checkpoints-fixture.ts";

afterEach(cleanupTestServers);

describe("compaction checkpoints HTTP API", () => {
	test("controller creates and lists checkpoints across two omp sessions without synthetic session markers", async () => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		await mintPilot(srv, towerId, "kestrel-1", "t1", true, "omp-pilot-row");
		await registerSession(srv, towerId, ctrl, ctrlKey, `controller:${towerId}`, "omp-1", "run-omp-1");

		const first = await postCheckpoint(
			srv,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, {
				omp_session_id: "omp-1",
				compaction_entry_id: "e1",
				first_kept_entry_id: "k1",
				reason: "threshold",
				tokens_before: 25000,
				tokens_after: 12000,
				short_summary: "First summary",
				summary: "Detailed summary 1",
				summary_truncated: true,
			}),
		);
		expect(first.res.status).toBe(201);
		expect(first.body).toMatchObject({
			tower_id: towerId,
			seq: 1,
			session_key: ctrlKey,
			omp_session_id: "omp-1",
			compaction_entry_id: "e1",
			first_kept_entry_id: "k1",
			reason: "threshold",
			tokens_before: 25000,
			tokens_after: 12000,
			short_summary: "First summary",
			summary: "Detailed summary 1",
			summary_truncated: true,
		});
		expect(first.body.flight_id).toBeUndefined();
		expect(first.body.callsign).toBeUndefined();
		expect(first.body.at).toBeGreaterThan(0);
		await registerSession(srv, towerId, ctrl, ctrlKey, `controller:${towerId}`, "omp-2", "run-omp-2");

		const second = await postCheckpoint(
			srv,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, {
				omp_session_id: "omp-2",
				compaction_entry_id: "e2",
				reason: "overflow",
				tokens_before: 30000,
				summary: "Detailed summary 2",
			}),
		);
		expect(second.res.status).toBe(201);
		expect(second.body).toMatchObject({
			tower_id: towerId,
			seq: 2,
			session_key: ctrlKey,
			omp_session_id: "omp-2",
			compaction_entry_id: "e2",
			first_kept_entry_id: null,
			reason: "overflow",
			tokens_before: 30000,
			tokens_after: null,
			short_summary: null,
			summary: "Detailed summary 2",
			summary_truncated: false,
		});
		expect(second.body.flight_id).toBeUndefined();
		expect(second.body.callsign).toBeUndefined();

		const listed = await getCheckpoints(srv, towerId, ctrl);
		expect(listed.res.status).toBe(200);
		expect(listed.body.more).toBe(0);
		expect(listed.body.checkpoints.map(c => c.seq)).toEqual([1, 2]);
		expect(listed.body.checkpoints.map(c => c.omp_session_id)).toEqual(["omp-1", "omp-2"]);
		expect(listed.body.checkpoints.map(c => c.session_key)).toEqual([ctrlKey, ctrlKey]);
		expect(listed.body.checkpoints.map(c => c.flight_id)).toEqual([undefined, undefined]);
		expect(listed.body.checkpoints.map(c => c.callsign)).toEqual([undefined, undefined]);
		expect(listed.body.checkpoints.map(c => c.summary_preview)).toEqual([
			"First summary",
			"Detailed summary 2",
		]);
		expect("summary" in listed.body.checkpoints[0]!).toBe(false);
		expect(listed.body.checkpoints.map(c => c.summary_truncated)).toEqual([true, false]);
		expect((await getCheckpoints<CompactionCheckpoint>(srv, towerId, ctrl, "/1")).body.summary_truncated).toBe(true);
		expect((await getCheckpoints<CompactionCheckpoint>(srv, towerId, ctrl, "/2")).body.summary_truncated).toBe(false);
	});

	test("tail slicing with limit returns the newest checkpoints in ascending order and reports remaining count", async () => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		for (let i = 1; i <= 5; i++) {
			const res = await postCheckpoint(
				srv,
				towerId,
				ctrl,
				checkpointPayload(ctrlKey, { compaction_entry_id: `e${i}`, summary: `Summary ${i}` }),
			);
			expect(res.res.status).toBe(201);
		}

		const tail = await getCheckpoints(srv, towerId, ctrl, "?limit=2");
		expect(tail.res.status).toBe(200);
		expect(tail.body.checkpoints.map(c => c.seq)).toEqual([4, 5]);
		expect(tail.body.more).toBe(3);

		const all = await getCheckpoints(srv, towerId, ctrl, "?limit=5");
		expect(all.res.status).toBe(200);
		expect(all.body.checkpoints.map(c => c.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(all.body.more).toBe(0);
	});

	test("summary_preview takes the first non-empty line and truncates at 120 Unicode characters with ellipsis", async () => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		const exact120 = "😀".repeat(120);
		const over120 = "😀".repeat(121);
		const inputs = [
			{ short_summary: "\n  \n  Headline line  \nSecond line", summary: "Fallback" },
			{ short_summary: "   \n  ", summary: "\n\n  Fallback line  \nMore" },
			{ short_summary: exact120, summary: "Fallback" },
			{ short_summary: null, summary: `${over120}\nSecond line` },
		];
		for (let i = 0; i < inputs.length; i++) {
			const created = await postCheckpoint(
				srv,
				towerId,
				ctrl,
				checkpointPayload(ctrlKey, { compaction_entry_id: `p${i + 1}`, ...inputs[i] }),
			);
			expect(created.res.status).toBe(201);
		}

		const listed = await getCheckpoints(srv, towerId, ctrl);
		expect(listed.res.status).toBe(200);
		const rows = listed.body.checkpoints;
		expect(rows[0]!.summary_preview).toBe("Headline line");
		expect(rows[1]!.short_summary).toBeNull();
		expect(rows[1]!.summary_preview).toBe("Fallback line");
		expect(rows[2]!.summary_preview).toBe(exact120);
		expect(rows[3]!.summary_preview).toBe(`${"😀".repeat(119)}…`);
	});

	test.each([
		["empty summary", { summary: "" }],
		["whitespace-only summary", { summary: " \n\t " }],
		["summary over 32000 chars", { summary: "x".repeat(32001) }],
		["short_summary over 2000 chars", { short_summary: "x".repeat(2001) }],
		["empty compaction_entry_id", { compaction_entry_id: "" }],
		["compaction_entry_id over 128 chars", { compaction_entry_id: "e".repeat(129) }],
		["empty omp_session_id", { omp_session_id: "   " }],
		["omp_session_id over 128 chars", { omp_session_id: "o".repeat(129) }],
		["empty first_kept_entry_id", { first_kept_entry_id: "" }],
		["first_kept_entry_id over 128 chars", { first_kept_entry_id: "k".repeat(129) }],
		["empty session_key", { session_key: "" }],
		["session_key over 128 chars", { session_key: "s".repeat(129) }],
		["negative tokens_before", { tokens_before: -1 }],
		["negative tokens_after", { tokens_after: -1 }],
		["controller passing non-null flight_id", { flight_id: "a" }],
		["invalid reason", { reason: "manual" }],
	])("POST rejects %s with 400 bad_request", async (_label, overrides) => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		const { res, body } = await postCheckpoint<ErrorResponse>(
			srv,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, overrides),
		);
		expect(res.status).toBe(400);
		expect(body.error).toBe("bad_request");
	});

	test("POST rejects control characters and Unicode line separators in ID fields with 400 bad_request", async () => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		const fields = ["session_key", "omp_session_id", "compaction_entry_id", "first_kept_entry_id"] as const;
		for (const field of fields) {
			for (const bad of ["a\nb", "\nlead", "trail\r", "a\x1bb", "a\u2028b", "a\u2029b"]) {
				const { res, body } = await postCheckpoint<ErrorResponse>(
					srv, towerId, ctrl, checkpointPayload(ctrlKey, { [field]: bad }),
				);
				expect(res.status, `${field}=${JSON.stringify(bad)}`).toBe(400);
				expect(body.error).toBe("bad_request");
			}
		}
	});

	test("POST accepts maximum-length fields and zero token counts", async () => {
		const { srv, towerId, ctrlKey, ctrl } = await setupTower();
		const { res, body } = await postCheckpoint(
			srv,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, {
				omp_session_id: "o".repeat(128),
				compaction_entry_id: "e".repeat(128),
				first_kept_entry_id: "k".repeat(128),
				reason: "incomplete",
				tokens_before: 0,
				tokens_after: 0,
				short_summary: "s".repeat(2000),
				summary: "m".repeat(32000),
			}),
		);
		expect(res.status).toBe(201);
		expect(body.tokens_before).toBe(0);
		expect(body.tokens_after).toBe(0);
		expect(body.short_summary?.length).toBe(2000);
		expect(body.summary.length).toBe(32000);
	});

	test.each([
		["limit=0", "?limit=0"],
		["limit=201", "?limit=201"],
		["non-integer limit", "?limit=abc"],
		["empty flight query", "?flight="],
		["whitespace flight query", "?flight=%20"],
		["seq=0", "/0"],
		["negative seq", "/-3"],
		["non-integer seq", "/abc"],
	])("GET rejects %s with 400 bad_request", async (_label, suffix) => {
		const { srv, towerId, ctrl } = await setupTower();
		const { res, body } = await getCheckpoints<ErrorResponse>(srv, towerId, ctrl, suffix);
		expect(res.status).toBe(400);
		expect(body.error).toBe("bad_request");
	});

	test("persists checkpoints and monotonic sequence across server restarts on schema v26", async () => {
		const { home, srv, towerId, ctrlKey, ctrl } = await setupTower();
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		try {
			expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(29);
		} finally {
			db.close();
		}

		const created = await postCheckpoint(
			srv,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, {
				omp_session_id: "omp-before-restart",
				compaction_entry_id: "r1",
				summary: "Persisted summary",
			}),
		);
		expect(created.res.status).toBe(201);
		expect(created.body.seq).toBe(1);

		await srv.stop();
		const restarted = await startServer(home);

		const fetched = await getCheckpoints<CompactionCheckpoint>(restarted, towerId, ctrl, "/1");
		expect(fetched.res.status).toBe(200);
		expect(fetched.body).toEqual(created.body);

		const next = await postCheckpoint(
			restarted,
			towerId,
			ctrl,
			checkpointPayload(ctrlKey, {
				omp_session_id: "omp-after-restart",
				compaction_entry_id: "r2",
				summary: "Second summary",
			}),
		);
		expect(next.res.status).toBe(201);
		expect(next.body.seq).toBe(2);
	});
});
