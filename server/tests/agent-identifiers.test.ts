import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type ErrorResponse = components["schemas"]["ErrorResponse"];
type FlightRecord = components["schemas"]["FlightRecord"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-ids-"));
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
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, auth: bearer(token) };
					}
				} catch {
					// Wait for socket readiness.
				}
			}
		}
		if (proc.exitCode !== null) break;
		// Real subprocess startup readiness poll (no event hook from child process).
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

function jsonReq(method: "POST" | "PUT", url: string, auth: Record<string, string>, body: unknown) {
	return fetch(url, {
		method,
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function expectError(res: Response, status: number, code: string) {
	expect(res.status).toBe(status);
	expect(((await res.json()) as ErrorResponse).error).toBe(code);
}

async function mintRawToken(url: string, auth: Record<string, string>, body: Record<string, unknown>) {
	const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, body);
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return fs.readFileSync(data.token_file, "utf8").trim();
}

async function createTower(url: string, auth: Record<string, string>, slug: string): Promise<string> {
	const res = await jsonReq("POST", `${url}/api/v1/towers`, auth, {
		place_key: `/work/repo-${slug}`,
		folder: `/tmp/${slug}`,
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { id: string }).id;
}

function sampleFlight(callsign: string) {
	return {
		callsign,
		title: `Work on ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/repo-a", folder: null },
		effort: "med",
		terminal: `term-${callsign}`,
		launched: 1700000000000,
		copy: { kind: "full", path: `/tmp/wt/${callsign}`, branch: `wt/${callsign}`, base: "refs/remotes/origin/main" },
	};
}

async function createFlight(url: string, auth: Record<string, string>, towerId: string, callsign: string): Promise<string> {
	const res = await jsonReq("PUT", `${url}/api/v1/towers/${towerId}/flights/${encodeURIComponent(callsign)}`, auth, sampleFlight(callsign));
	expect(res.status).toBe(200);
	return ((await res.json()) as FlightRecord).id;
}

const FORBIDDEN_IDS: [string, string][] = [
	["a slash", "x/y"],
	["an at-sign", "x@y"],
	["a NUL control character", "x\u0000y"],
	["the last C0 control character", "x\u001fy"],
	["a DEL control character", "x\u007fy"],
	["a C1 control character", "x\u0085y"],
	["the last C1 control character", "x\u009fy"],
	["a trailing tab", "x\t"],
];

const RESERVED_TOWER_IDS: [string, string][] = [
	["the controller: prefix", "controller:demo"],
	["padded controller: prefix", " controller:demo "],
	["the exact reserved name human", "human"],
	["padded human", " human "],
];

const FORBIDDEN_TERMINAL_KEYS: [string, string][] = [
	["a slash", "p/1"],
	["an at-sign", "p@1"],
];

describe("tower registration identifiers", () => {
	test("pilot token calling tower registration with a supplied id still gets 403 forbidden", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "a");
		const f1 = await createFlight(url, auth, towerId, "f1");
		const pilotTok = await mintRawToken(url, auth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1,
		});
		const res = await jsonReq("POST", `${url}/api/v1/towers`, bearer(pilotTok), {
			id: "x@y",
			place_key: "/work/repo-a",
			folder: "/tmp/a",
		});
		await expectError(res, 403, "forbidden");
	});
});

describe("flight registration identifiers", () => {
	test.each([...FORBIDDEN_IDS, ...RESERVED_TOWER_IDS])(
		"rejects invalid tower path in flight registration (%s) with 400 bad_request",
		async (_label, badTowerId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq(
				"PUT",
				`${url}/api/v1/towers/${encodeURIComponent(badTowerId)}/flights/f1`,
				auth,
				sampleFlight("f1"),
			);
			await expectError(res, 400, "bad_request");
		},
	);

	test.each(FORBIDDEN_IDS)(
		"rejects flight registration when matching flight path and body id contain %s with 400 bad_request",
		async (_label, badFlightId) => {
			const { url, auth } = await startServer(mkHome());
			const towerId = await createTower(url, auth, "a");
			const res = await jsonReq(
				"PUT",
				`${url}/api/v1/towers/${towerId}/flights/${encodeURIComponent(badFlightId)}`,
				auth,
				sampleFlight(badFlightId),
			);
			await expectError(res, 400, "bad_request");
		},
	);

	test("keeps valid callsign grammar, length bounds, and path/body agreement", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "a");

		const f1 = await jsonReq("PUT", `${url}/api/v1/towers/${towerId}/flights/f1`, auth, sampleFlight("f1"));
		expect(f1.status).toBe(200);

		const maxLenId = "x".repeat(24);
		const ok24 = await jsonReq("PUT", `${url}/api/v1/towers/${towerId}/flights/${maxLenId}`, auth, sampleFlight(maxLenId));
		expect(ok24.status).toBe(200);

		const tooLongId = "x".repeat(25);
		const bad25 = await jsonReq("PUT", `${url}/api/v1/towers/${towerId}/flights/${tooLongId}`, auth, sampleFlight(tooLongId));
		await expectError(bad25, 400, "bad_request");

		const mismatch = await jsonReq("PUT", `${url}/api/v1/towers/${towerId}/flights/f1`, auth, sampleFlight("f2"));
		await expectError(mismatch, 400, "bad_request");
	});

	test("pilot with its own tower path still gets 403 for malformed flight registration", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "a");
		const f1 = await createFlight(url, auth, towerId, "f1");
		const pilotTok = await mintRawToken(url, auth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1,
		});
		const res = await jsonReq(
			"PUT",
			`${url}/api/v1/towers/${towerId}/flights/${encodeURIComponent("x@y")}`,
			bearer(pilotTok),
			sampleFlight("x@y"),
		);
		await expectError(res, 403, "forbidden");
	});
});

describe("token minting identifiers", () => {
	test.each([...FORBIDDEN_IDS, ...RESERVED_TOWER_IDS])(
		"rejects invalid tower_id in pilot mint (%s) with 400 bad_request",
		async (_label, badTowerId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
				role: "pilot",
				tower_id: badTowerId,
				flight_id: "fl_000000000000dead",
			});
			await expectError(res, 400, "bad_request");
		},
	);

	test("accepts human-demo as valid tower_id in pilot token mint (reaches 404 lookup rather than 400)", async () => {
		const { url, auth } = await startServer(mkHome());
		const mintRes = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: "human-demo",
			flight_id: "fl_000000000000dead",
		});
		await expectError(mintRes, 404, "not_found");
	});

	test.each(FORBIDDEN_IDS)(
		"rejects pilot token mint when flight_id contains %s with 400 bad_request",
		async (_label, badFlightId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
				role: "pilot",
				tower_id: "a",
				flight_id: badFlightId,
			});
			await expectError(res, 400, "bad_request");
		},
	);

	test("rejects controller token mint with forbidden tower_id with 400 bad_request", async () => {
		const { url, auth } = await startServer(mkHome());
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "controller",
			tower_id: "x@y",
		});
		await expectError(res, 400, "bad_request");
	});

	test("accepts pilot token with valid padded tower and flight ids and rejects omitted flight_id", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "padded");
		const f1 = await createFlight(url, auth, towerId, "f1");
		const withFlight = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: ` ${towerId} `,
			flight_id: ` ${f1} `,
		});
		expect(withFlight.status).toBe(201);

		const withoutFlight = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: towerId,
		});
		await expectError(withoutFlight, 400, "bad_request");
	});

	test("non-human token calling token mint with forbidden tower_id still gets 403 forbidden", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "a");
		const controllerTok = await mintRawToken(url, auth, {
			role: "controller",
			tower_id: towerId,
		});
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, bearer(controllerTok), {
			role: "controller",
			tower_id: "x@y",
		});
		await expectError(res, 403, "forbidden");
	});

	test.each(FORBIDDEN_TERMINAL_KEYS.flatMap(([label, terminal_key]) => [
		["pilot", label, { role: "pilot", tower_id: "demo", flight_id: "fl_000000000000dead", terminal_key }] as const,
		["controller", label, { role: "controller", tower_id: "demo", terminal_key }] as const,
		["human", label, { role: "human", terminal_key }] as const,
	]))("rejects %s token mint with unknown field terminal_key (%s)", async (_role, _label, body) => {
		const { url, auth } = await startServer(mkHome());
		await expectError(await jsonReq("POST", `${url}/api/v1/tokens`, auth, body), 400, "bad_request");
	});

	test("rejects pilot token mint with unknown field terminal_key (spaces-only) with 400 bad_request", async () => {
		const { url, auth } = await startServer(mkHome());
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: "demo",
			flight_id: "fl_000000000000dead",
			terminal_key: "   ",
		});
		await expectError(res, 400, "bad_request");
	});

	test("pilot token calling token mint with unknown terminal_key still gets 403 forbidden", async () => {
		const { url, auth } = await startServer(mkHome());
		const towerId = await createTower(url, auth, "demo");
		const f1 = await createFlight(url, auth, towerId, "f1");
		const pilotTok = await mintRawToken(url, auth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1,
		});
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, bearer(pilotTok), {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1,
			terminal_key: "p@1",
		});
		await expectError(res, 403, "forbidden");
	});
});
