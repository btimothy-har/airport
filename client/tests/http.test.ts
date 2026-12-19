import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AirportClient,
	AirportError,
	ClientError,
	createClient,
	DeliveryError,
	MessageBoardError,
	NotImplementedError,
	PlanError,
	readUrlFile,
	ScratchpadError,
	TicketError,
} from "../index.ts";
import { cleanupTestServers, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("http client", () => {
	test("health, authMe, token mint/list/revoke, and tokenFile reading work against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		const human = createClient({
			baseUrl: readUrlFile(srv.urlFile),
			tokenFile: srv.humanTokenFile,
		});
		expect(await human.http.health()).toEqual({ status: "ok", commit: "unknown" });

		const me = await human.http.authMe();
		expect(me.role).toBe("human");

		const minted = await human.http.mintToken({
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "p1",
		});
		const pilotToken = fs.readFileSync(minted.token_file, "utf8").trim();
		const pilot = createClient({ baseUrl: srv.url, tokenFile: minted.token_file });
		const pilotHeld = createClient({ baseUrl: srv.url, token: pilotToken });
		const pilotMe = await pilot.http.authMe();
		expect(pilotMe).toEqual({
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "p1",
		});

		const listed = await human.http.listTokens();
		expect(listed.tokens.some(t => t.token_id === minted.token_id)).toBe(true);

		await human.http.revokeToken(minted.token_id);
		await expect(pilotHeld.http.authMe()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
	});

	test("explicit token takes precedence over tokenFile when both are provided", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const ctrl = await human.http.mintToken({ role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilot = await human.http.mintToken({ role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });

		const client = createClient({
			baseUrl: srv.url,
			token: fs.readFileSync(ctrl.token_file, "utf8").trim(),
			tokenFile: pilot.token_file,
		});
		expect((await client.http.authMe()).role).toBe("controller");
	});

	test("tokenFile is re-read on demand so token rotation takes effect without recreating the client", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const first = await human.http.mintToken({ role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const second = await human.http.mintToken({ role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });

		const sharedTokenFile = path.join(home, "rotating-token");
		fs.writeFileSync(sharedTokenFile, fs.readFileSync(first.token_file, "utf8"));

		const client = createClient({ baseUrl: srv.url, tokenFile: sharedTokenFile });
		expect((await client.http.authMe()).role).toBe("controller");

		fs.writeFileSync(sharedTokenFile, fs.readFileSync(second.token_file, "utf8"));
		expect((await client.http.authMe()).role).toBe("pilot");
	});

	test("missing or empty tokenFile fails with token_unavailable", async () => {
		const home = mkHome();
		const srv = await startServer(home);

		const missing = createClient({ baseUrl: srv.url, tokenFile: path.join(home, "does-not-exist") });
		await expect(missing.http.authMe()).rejects.toMatchObject({ status: 0, code: "token_unavailable" });

		const emptyFile = path.join(home, "empty-token");
		fs.writeFileSync(emptyFile, "   \n");
		const empty = createClient({ baseUrl: srv.url, tokenFile: emptyFile });
		await expect(empty.http.authMe()).rejects.toMatchObject({ status: 0, code: "token_unavailable" });
	});

	test("readUrlFile maps missing file to network_error and empty or unreadable file to url_unavailable", async () => {
		const home = mkHome();
		const missing = createClient({ baseUrl: readUrlFile(path.join(home, "server.url")) });
		await expect(missing.http.health()).rejects.toMatchObject({ status: 0, code: "network_error" });

		const emptyFile = path.join(home, "empty.url");
		fs.writeFileSync(emptyFile, "  \n");
		const empty = createClient({ baseUrl: readUrlFile(emptyFile) });
		await expect(empty.http.health()).rejects.toMatchObject({ status: 0, code: "url_unavailable" });

		const dirPath = path.join(home, "url-dir");
		fs.mkdirSync(dirPath);
		const unreadable = createClient({ baseUrl: readUrlFile(dirPath) });
		await expect(unreadable.http.health()).rejects.toMatchObject({ status: 0, code: "url_unavailable" });
	});

	test("501 not_implemented responses throw NotImplementedError with method and path", async () => {
		const client = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => Response.json({ error: "not_implemented", message: "not implemented in this stage" }, { status: 501 }),
		});

		let caught: unknown;
		try {
			await client.tickets.list();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(NotImplementedError);
		expect(caught).toBeInstanceOf(ClientError);
		const err = caught as NotImplementedError;
		expect(err.status).toBe(501);
		expect(err.code).toBe("not_implemented");
		expect(err.method).toBe("GET");
		expect(err.path).toBe("/api/v1/tickets");
	});

	test("non-JSON error responses and network failures map to ClientError", async () => {
		const badJson = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => new Response("bad gateway", { status: 502, statusText: "Bad Gateway" }),
		});
		await expect(badJson.http.health()).rejects.toMatchObject({
			status: 502,
			code: "http_error",
			message: "bad gateway",
		});

		const networkFail = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => {
				throw new TypeError("connection refused");
			},
		});
		await expect(networkFail.http.health()).rejects.toMatchObject({
			status: 0,
			code: "network_error",
			message: "connection refused",
		});
	});

	test.each([
		["agents -> AirportError", (c: AirportClient) => c.agents.listFlights("t1"), AirportError],
		["deliveries -> DeliveryError", (c: AirportClient) => c.deliveries.get(1), DeliveryError],
		["tickets -> TicketError", (c: AirportClient) => c.tickets.list(), TicketError],
		["messageBoard -> MessageBoardError", (c: AirportClient) => c.messageBoard.getTopic(1), MessageBoardError],
		["scratchpad -> ScratchpadError", (c: AirportClient) => c.scratchpad.list("t1"), ScratchpadError],
		["plans -> PlanError", (c: AirportClient) => c.plans.get(1), PlanError],
	])("maps non-501 errors to domain subclass (%s)", async (_name, call, ExpectedError) => {
		const client = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () =>
				new Response(JSON.stringify({ error: "conflict", message: "boom" }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
		});
		await expect(call(client)).rejects.toThrow(ExpectedError);
		await expect(call(client)).rejects.toMatchObject({ status: 409, code: "conflict", message: "boom" });
	});
});
