import { expect, test } from "bun:test";
import { ApiError, createApi } from "../src/api";

type Call = { url: string; init?: RequestInit };

function stubFetch(res: Response) {
	const calls: Call[] = [];
	const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ url: String(input), init });
		return res;
	};
	return { api: createApi(fn), calls };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("listChannels encodes tower id and query parameters", async () => {
	const channel = { id: 1, subject: "Release", tower_id: "atlas/1" };
	const { api, calls } = stubFetch(json({ channels: [channel] }));
	const out = await api.listChannels("atlas/1", { show: "archived", word: "release notes", label: "needs-review" });
	expect(out).toEqual([channel as never]);
	expect(calls[0].url).toBe("/api/v1/towers/atlas%2F1/workspace/channels?show=archived&word=release+notes&label=needs-review");
	expect(calls[0].init?.credentials).toBe("same-origin");
});

test("postMessage sends JSON body with sent_now and returns created message", async () => {
	const payload = { channel_id: 1, message: { id: 9, text: "Please check PR 4", sent_now: true } };
	const { api, calls } = stubFetch(json(payload, 201));
	const out = await api.postMessage("atlas", 1, { text: "Please check PR 4", sent_now: true });
	expect(out).toEqual(payload as never);
	expect(calls[0].url).toBe("/api/v1/towers/atlas/workspace/channels/1/messages");
	expect(calls[0].init?.method).toBe("POST");
	expect(calls[0].init?.credentials).toBe("same-origin");
	expect((calls[0].init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
	expect(JSON.parse(String(calls[0].init?.body))).toEqual({ text: "Please check PR 4", sent_now: true });
});

test("markSeen posts message ids and resolves on 204 without reading JSON", async () => {
	const { api, calls } = stubFetch(new Response(null, { status: 204 }));
	const out = await api.markSeen("atlas", [10, 11]);
	expect(out).toBeUndefined();
	expect(calls[0].url).toBe("/api/v1/towers/atlas/workspace/seen");
	expect(calls[0].init?.method).toBe("POST");
	expect(JSON.parse(String(calls[0].init?.body))).toEqual({ message_ids: [10, 11] });
});

test("updateChannel patches archive_through 0 to unarchive a channel", async () => {
	const view = { id: 1, archived: false, subject: "Release" };
	const { api, calls } = stubFetch(json(view));
	const out = await api.updateChannel("atlas", 1, { archive_through: 0 });
	expect(out).toEqual(view as never);
	expect(calls[0].url).toBe("/api/v1/towers/atlas/workspace/channels/1");
	expect(calls[0].init?.method).toBe("PATCH");
	expect(JSON.parse(String(calls[0].init?.body))).toEqual({ archive_through: 0 });
});

test("archiveChannel posts archive and returns through and stays", async () => {
	const { api, calls } = stubFetch(json({ through: 5, stays: true }));
	const out = await api.archiveChannel("atlas", 1);
	expect(out).toEqual({ through: 5, stays: true });
	expect(calls[0].url).toBe("/api/v1/towers/atlas/workspace/channels/1/archive");
	expect(calls[0].init?.method).toBe("POST");
});

test.each([
	["400 flat JSON error", json({ error: "invalid", message: "text too long" }, 400), 400, "invalid", "text too long"],
	["400 nested JSON error", json({ error: { code: "invalid", message: "text too long" } }, 400), 400, "invalid", "text too long"],
	["401 non-JSON error", new Response("nope", { status: 401, statusText: "Unauthorized" }), 401, "Unauthorized", "Unauthorized"],
])("throws ApiError on %s", async (_label, res, status, code, message) => {
	const { api } = stubFetch(res);
	const err = await api.listTowers().catch((e: unknown) => e);
	expect(err).toBeInstanceOf(ApiError);
	expect(err).toMatchObject({ status, code, message });
});
