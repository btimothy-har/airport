import { expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { clearDraft, draftKey, formatAgo, interleaveTimeline, loadCollapsedTowers, loadDraft, parseLabels, saveCollapsedTowers, saveDraft, sortChannels, towerCounts } from "../src/state";

type Schemas = components["schemas"];
const channel = (id: number, subject: string, waits: boolean, unread_for_human: number, at: number): Schemas["WorkspaceChannelSummary"] => ({
	id, subject, waits, unread_for_human, last_message: { at, author_kind: "human", text: "Update" },
	tower_id: "atlas", labels: [], count: 1, archived: false, unread_for_controller: 0,
});
const channels = [channel(1, "A", false, 0, 400), channel(2, "B", false, 2, 200), channel(3, "C", true, 0, 100), channel(4, "D", true, 1, 300)];

test("channels sort by priority and recency without changing the input", () => {
	expect(sortChannels(channels).map(({ subject }) => subject)).toEqual(["D", "C", "B", "A"]);
	expect(channels.map(({ subject }) => subject)).toEqual(["A", "B", "C", "D"]);
});

test("waiting channels with the same timestamp sort by id regardless of unread count", () => {
	const tied = [channel(5, "First", true, 1, 100), channel(6, "Second", true, 0, 100)];
	expect(sortChannels(tied).map(({ id }) => id)).toEqual([6, 5]);
});

test("tower counts add up waiting channels and unread messages", () => {
	expect(towerCounts(channels)).toEqual({ waiting: 2, unread: 3 });
});

const message = (id: number): Schemas["WorkspaceMessage"] => ({ id, channel_id: 1, at: 100, author_kind: "human", text: "Update", ask: "none", seen: false, sent_now: false });
const moved = { message_id: 12, to_channel_id: 7, to_subject: "Split topic", by: "human", at: 200 } satisfies Schemas["WorkspaceMovedOut"];
test.each([
	[[10, 14], ["message:10", "moved:12", "message:14"]],
	[[14, 12], ["message:12", "moved:12", "message:14"]],
])("timeline orders messages %j with moved notices by id, placing messages first on ties", (ids, expected) => {
	expect(interleaveTimeline(ids.map(message), [moved]).map<string>(({ kind, id }) => `${kind}:${id}`)).toEqual(expected);
});

test.each([
	["Bug, Needs-Review, bug, !bad!, a", ["a", "bug", "needs-review"]],
	["z y x w v u t s r", ["r", "s", "t", "u", "v", "w", "x", "y"]],
	["-start end- two--gaps abcdefghijklmnopqrstuvwx abcdefghijklmnopqrstuvwxy", ["abcdefghijklmnopqrstuvwx"]],
])("parses valid labels in sorted order from %j", (input, expected) => {
	expect(parseLabels(input)).toEqual(expected);
});

function memoryStorage(): Storage {
	const entries = new Map<string, string>();
	return {
		get length() { return entries.size; }, key: (i) => [...entries.keys()][i] ?? null,
		clear: () => entries.clear(), getItem: (key) => entries.get(key) ?? null,
		setItem: (key, value) => { entries.set(key, value); }, removeItem: (key) => { entries.delete(key); },
	};
}

test("draft targets distinguish replies, new messages, and subjects", () => {
	expect(draftKey({ kind: "channel", towerId: "atlas", channelId: 7 })).toBe("channel:atlas:7");
	expect(draftKey({ kind: "new", towerId: "atlas" })).toBe("new:atlas");
	expect(draftKey({ kind: "new-subject", towerId: "atlas" })).toBe("new-subject:atlas");
});

test.each([clearDraft, (key: string, storage: Storage) => saveDraft(key, "", storage)])("a saved draft round-trips and can be removed (%#)", (remove) => {
	const storage = memoryStorage();
	saveDraft("new:atlas", "Half-written thought", storage);
	expect(storage.getItem("airport:draft:new:atlas")).toBe("Half-written thought");
	expect(loadDraft("new:atlas", storage)).toBe("Half-written thought");
	remove("new:atlas", storage);
	expect(storage.getItem("airport:draft:new:atlas")).toBeNull();
	expect(loadDraft("new:atlas", storage)).toBe("");
});

test("collapsed towers round-trip as a JSON array", () => {
	const storage = memoryStorage();
	const collapsed = new Set(["atlas", "beacon"]);
	saveCollapsedTowers(collapsed, storage);
	expect(storage.getItem("airport:collapsed")).toBe('["atlas","beacon"]');
	expect(loadCollapsedTowers(storage)).toEqual(collapsed);
});

test.each([[-1000, "now"], [59_000, "now"], [180_000, "3m"], [7_200_000, "2h"], [345_600_000, "4d"]])("formats an age of %d ms as %s", (age, expected) => {
	const now = 1_700_000_000_000;
	expect(formatAgo(now - age, now)).toBe(expected);
});

test("blocked storage returns empty state and ignores writes", () => {
	const blocked = () => { throw new Error("Storage blocked"); };
	const storage = { ...memoryStorage(), getItem: blocked, setItem: blocked, removeItem: blocked };
	expect(loadDraft("new:atlas", storage)).toBe("");
	expect(loadCollapsedTowers(storage)).toEqual(new Set());
	saveDraft("new:atlas", "Draft", storage);
	clearDraft("new:atlas", storage);
	saveCollapsedTowers(new Set(["atlas"]), storage);
});
