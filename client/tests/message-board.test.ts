import { afterEach, describe, expect, test } from "bun:test";
import { type AirportClient, createClient, NotImplementedError } from "../index.ts";
import { cleanupTestServers, mkHome, recordFetch, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("message-board client", () => {
	test.each<[string, string, string, (c: AirportClient) => Promise<unknown>, unknown]>([
		[
			"listTopics with ticketId",
			"GET",
			"/api/v1/towers/t1/message-board/topics?ticket_id=7",
			c => c.messageBoard.listTopics("t1", 7),
			undefined,
		],
		[
			"createTopic",
			"POST",
			"/api/v1/towers/t1/message-board/topics",
			c => c.messageBoard.createTopic("t1", { title: "Contract change", text: "Heads up", ticket_id: 7, mentions: ["f2"] }),
			{ title: "Contract change", text: "Heads up", ticket_id: 7, mentions: ["f2"] },
		],
		[
			"getTopic",
			"GET",
			"/api/v1/message-board/topics/12",
			c => c.messageBoard.getTopic(12),
			undefined,
		],
		[
			"postMessage",
			"POST",
			"/api/v1/message-board/topics/12/posts",
			c => c.messageBoard.postMessage(12, { text: "Looks good", mentions: ["f1"] }),
			{ text: "Looks good", mentions: ["f1"] },
		],
		[
			"subscribe",
			"POST",
			"/api/v1/message-board/topics/12/subscribe",
			c => c.messageBoard.subscribe(12),
			undefined,
		],
		[
			"unsubscribe",
			"DELETE",
			"/api/v1/message-board/topics/12/subscribe",
			c => c.messageBoard.unsubscribe(12),
			undefined,
		],
	])("route %s sends expected request and throws NotImplementedError on 501", async (_name, method, pathWithQuery, call, expectedBody) => {
		const home = mkHome();
		const srv = await startServer(home);
		const rec = recordFetch();
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken, fetch: rec.fetch });

		await expect(call(client)).rejects.toThrow(NotImplementedError);
		expect(rec.calls).toHaveLength(1);
		expect(rec.calls[0]!.method).toBe(method);
		expect(rec.calls[0]!.url).toBe(`${srv.url}${pathWithQuery}`);
		expect(rec.calls[0]!.authorization).toBe(`Bearer ${srv.humanToken}`);
		expect(rec.calls[0]!.body).toEqual(expectedBody);
	});
});
