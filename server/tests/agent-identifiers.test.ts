import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type ErrorResponse = components["schemas"]["ErrorResponse"];
type FlightRecord = components["schemas"]["FlightRecord"];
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-ids-"));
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

async function createTower(url: string, auth: Record<string, string>, id: string) {
	const res = await jsonReq("POST", `${url}/api/v1/towers`, auth, {
		id,
		place_key: `repo-${id}`,
		place_path: `/tmp/${id}`,
	});
	expect(res.status).toBe(201);
}

function sampleFlight(id: string): FlightRecord {
	return {
		id,
		title: `Work on ${id}`,
		charter: `Charter for ${id}`,
		repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/repo-a", folder: null },
		effort: "med",
		terminal: `term-${id}`,
		launched: 1700000000000,
		copy: { path: `/tmp/wt/${id}`, branch: `wt/${id}`, base: "refs/remotes/origin/main", custom: null },
	};
}

const FORBIDDEN_IDS: [string, string][] = [
	["a slash", "x/y"],
	["an at-sign", "x@y"],
	["a NUL control character", "x\u0000y"],
	["a DEL control character", "x\u007fy"],
	["a C1 control character", "x\u0085y"],
	["a trailing tab", "x\t"],
];

describe("tower registration identifiers", () => {
	test.each(FORBIDDEN_IDS)(
		"rejects tower registration id containing %s with 400 bad_request",
		async (_label, badId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq("POST", `${url}/api/v1/towers`, auth, {
				id: badId,
				place_key: "repo-a",
				place_path: "/tmp/a",
			});
			await expectError(res, 400, "bad_request");
		},
	);

	test("accepts valid tower id and rejects spaces-only tower id with 400 bad_request", async () => {
		const { url, auth } = await startServer(mkHome());
		const ok = await jsonReq("POST", `${url}/api/v1/towers`, auth, {
			id: "a",
			place_key: "repo-a",
			place_path: "/tmp/a",
		});
		expect(ok.status).toBe(201);

		const spaces = await jsonReq("POST", `${url}/api/v1/towers`, auth, {
			id: "   ",
			place_key: "repo-b",
			place_path: "/tmp/b",
		});
		await expectError(spaces, 400, "bad_request");
	});

	test("pilot token calling tower registration with a forbidden id still gets 403 forbidden", async () => {
		const { url, auth } = await startServer(mkHome());
		const pilotTok = await mintRawToken(url, auth, {
			role: "pilot",
			tower_id: "a",
			flight_id: "f1",
			terminal_key: "a/f1@p1",
		});
		const res = await jsonReq("POST", `${url}/api/v1/towers`, bearer(pilotTok), {
			id: "x@y",
			place_key: "repo-a",
			place_path: "/tmp/a",
		});
		await expectError(res, 403, "forbidden");
	});
});

describe("flight registration identifiers", () => {
	test.each(FORBIDDEN_IDS)(
		"rejects flight registration when tower path contains %s with 400 bad_request",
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
			await createTower(url, auth, "a");
			const res = await jsonReq(
				"PUT",
				`${url}/api/v1/towers/a/flights/${encodeURIComponent(badFlightId)}`,
				auth,
				sampleFlight(badFlightId),
			);
			await expectError(res, 400, "bad_request");
		},
	);

	test("keeps valid callsign grammar, length bounds, and path/body agreement", async () => {
		const { url, auth } = await startServer(mkHome());
		await createTower(url, auth, "a");

		const f1 = await jsonReq("PUT", `${url}/api/v1/towers/a/flights/f1`, auth, sampleFlight("f1"));
		expect(f1.status).toBe(200);

		const maxLenId = "x".repeat(24);
		const ok24 = await jsonReq("PUT", `${url}/api/v1/towers/a/flights/${maxLenId}`, auth, sampleFlight(maxLenId));
		expect(ok24.status).toBe(200);

		const tooLongId = "x".repeat(25);
		const bad25 = await jsonReq("PUT", `${url}/api/v1/towers/a/flights/${tooLongId}`, auth, sampleFlight(tooLongId));
		await expectError(bad25, 400, "bad_request");

		const mismatch = await jsonReq("PUT", `${url}/api/v1/towers/a/flights/f1`, auth, sampleFlight("f2"));
		await expectError(mismatch, 400, "bad_request");
	});

	test("pilot with its own tower path still gets 403 for malformed flight registration", async () => {
		const { url, auth } = await startServer(mkHome());
		const pilotTok = await mintRawToken(url, auth, {
			role: "pilot",
			tower_id: "a",
			flight_id: "f1",
			terminal_key: "a/f1@p1",
		});
		const res = await jsonReq(
			"PUT",
			`${url}/api/v1/towers/a/flights/${encodeURIComponent("x@y")}`,
			bearer(pilotTok),
			sampleFlight("x@y"),
		);
		await expectError(res, 403, "forbidden");
	});
});

describe("token minting identifiers", () => {
	test.each(FORBIDDEN_IDS)(
		"rejects pilot token mint when tower_id contains %s with 400 bad_request",
		async (_label, badTowerId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
				role: "pilot",
				tower_id: badTowerId,
				flight_id: "f1",
				terminal_key: "a/f1@p1",
			});
			await expectError(res, 400, "bad_request");
		},
	);

	test.each(FORBIDDEN_IDS)(
		"rejects pilot token mint when flight_id contains %s with 400 bad_request",
		async (_label, badFlightId) => {
			const { url, auth } = await startServer(mkHome());
			const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
				role: "pilot",
				tower_id: "a",
				flight_id: badFlightId,
				terminal_key: "a/f1@p1",
			});
			await expectError(res, 400, "bad_request");
		},
	);

	test("rejects controller token mint with forbidden tower_id with 400 bad_request", async () => {
		const { url, auth } = await startServer(mkHome());
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "controller",
			tower_id: "x@y",
			terminal_key: "a/ctrl",
		});
		await expectError(res, 400, "bad_request");
	});

	test("accepts pilot token with valid tower and flight ids and with omitted optional flight_id", async () => {
		const { url, auth } = await startServer(mkHome());
		const withFlight = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: "a",
			flight_id: "f1",
			terminal_key: "a/f1@p1",
		});
		expect(withFlight.status).toBe(201);

		const withoutFlight = await jsonReq("POST", `${url}/api/v1/tokens`, auth, {
			role: "pilot",
			tower_id: "a",
			terminal_key: "a/p2",
		});
		expect(withoutFlight.status).toBe(201);
	});

	test("non-human token calling token mint with forbidden tower_id still gets 403 forbidden", async () => {
		const { url, auth } = await startServer(mkHome());
		const controllerTok = await mintRawToken(url, auth, {
			role: "controller",
			tower_id: "a",
			terminal_key: "a/ctrl",
		});
		const res = await jsonReq("POST", `${url}/api/v1/tokens`, bearer(controllerTok), {
			role: "controller",
			tower_id: "x@y",
			terminal_key: "a/ctrl2",
		});
		await expectError(res, 403, "forbidden");
	});
});
