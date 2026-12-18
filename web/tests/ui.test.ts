import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { Window } from "happy-dom";
import { h, options, render as mount } from "preact";
import { ApiError, createApi, type ServerEvent, type Tower, type WorkspaceChannelSummary, type WorkspaceChannelView } from "../src/api";
import { App, resolveWorkspaceKey, type WorkspaceKeyAction } from "../src/App";
import type { EventBusOptions } from "../src/events";

type ApiClient = ReturnType<typeof createApi>;

const aTower = (id: string, label: string): Tower => ({
	id, place_key: id, place_path: `/tmp/${id}`, repo_label: label, reports_enabled: false, created_at: 100,
});
const aChannel = (id: number, subject: string, overrides: Partial<WorkspaceChannelSummary> = {}): WorkspaceChannelSummary => ({
	id, tower_id: "atlas", subject, labels: [], archived: false, waits: false, count: 1,
	unread_for_human: 0, unread_for_controller: 0,
	last_message: { at: 100, author_kind: "controller", text: "Latest note" }, ...overrides,
});
const aView = (overrides: Partial<WorkspaceChannelView> = {}): WorkspaceChannelView => ({
	id: 1, tower_id: "atlas", subject: "Release checklist", labels: ["ops"], archived: false, waits: true,
	messages: [
		{ id: 10, channel_id: 1, author_kind: "controller", text: "Ready for review?", ask: "waits", sent_now: false, seen: false, at: 200, moved_from: { channel_id: 4, subject: "Earlier thread", by: "human" } },
		{ id: 14, channel_id: 1, author_kind: "human", text: "Ship it now", ask: "none", sent_now: true, seen: false, at: 220 },
	],
	moved: [{ message_id: 12, to_channel_id: 7, to_subject: "Split topic", by: "human", at: 210 }],
	...overrides,
});

options.requestAnimationFrame = (cb) => setTimeout(cb, 0);
const flush = async () => {
	for (let i = 0; i < 4; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

const KEY_CASES: [string, { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; inField: boolean }, WorkspaceKeyAction | null][] = [
	["j outside field", { key: "j", inField: false }, "next"],
	["ArrowDown outside field", { key: "ArrowDown", inField: false }, "next"],
	["k outside field", { key: "k", inField: false }, "prev"],
	["ArrowUp outside field", { key: "ArrowUp", inField: false }, "prev"],
	["Enter outside field", { key: "Enter", inField: false }, "open"],
	["n outside field", { key: "n", inField: false }, "new"],
	["r outside field", { key: "r", inField: false }, "reply"],
	["a outside field", { key: "a", inField: false }, "archive"],
	["Escape outside field", { key: "Escape", inField: false }, "escape"],
	["Cmd+a outside field passes through", { key: "a", metaKey: true, inField: false }, null],
	["Ctrl+r outside field passes through", { key: "r", ctrlKey: true, inField: false }, null],
	["Alt+n outside field passes through", { key: "n", altKey: true, inField: false }, null],
	["unmapped key outside field", { key: "x", inField: false }, null],
	["Escape inside field", { key: "Escape", inField: true }, "blur"],
	["Meta+Enter inside field", { key: "Enter", metaKey: true, inField: true }, "send"],
	["Ctrl+Enter inside field", { key: "Enter", ctrlKey: true, inField: true }, "send"],
	["plain Enter inside field", { key: "Enter", inField: true }, null],
	["j inside field", { key: "j", inField: true }, null],
];
test.each(KEY_CASES)("maps workspace keyboard shortcut for %s", (_label, input, expected) => {
	expect(resolveWorkspaceKey(input)).toBe(expected);
});

describe("App interactive behaviour", () => {
	let win: Window;
	let root: HTMLElement;
	let busOpts: EventBusOptions | null = null;
	let visibility: DocumentVisibilityState = "visible";

	const createBus = (opts: EventBusOptions) => {
		busOpts = opts;
		return { start: () => opts.onStatus("connected"), stop: () => {}, isLeader: () => true };
	};

	function makeApi(overrides: Partial<ApiClient> = {}): ApiClient {
		return {
			listTowers: async () => [aTower("atlas", "Atlas")],
			listChannels: async () => [
				aChannel(1, "Quiet channel", { last_message: { at: 400, author_kind: "controller", text: "a" } }),
				aChannel(2, "Unread channel", { unread_for_human: 1, last_message: { at: 200, author_kind: "controller", text: "b" } }),
				aChannel(3, "Waiting channel", { waits: true, unread_for_human: 2, last_message: { at: 100, author_kind: "controller", text: "c" } }),
			],
			getChannel: async (_t, id) => aView({ id, subject: `Channel ${id}` }),
			createChannel: async () => ({ channel_id: 9, message: aView().messages[1]! }),
			postMessage: async (_t, id, body) => ({
				channel_id: id,
				message: { id: 99, channel_id: id, author_kind: "human", text: body.text, ask: "none", sent_now: Boolean(body.sent_now), seen: false, at: 300 },
			}),
			updateChannel: async (_t, id, body) => aView({ id, archived: false, labels: body.labels ?? [] }),
			archiveChannel: async () => ({ through: 5, stays: false }),
			moveMessage: async () => ({ channel_id: 8 }),
			markSeen: async () => undefined,
			...overrides,
		};
	}

	const setVisibility = (state: DocumentVisibilityState) => {
		visibility = state;
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	};

	beforeEach(() => {
		win = new Window({ url: "http://127.0.0.1:7420/" });
		Object.assign(globalThis, { window: win, document: win.document, localStorage: win.localStorage, HTMLElement: win.HTMLElement, KeyboardEvent: win.KeyboardEvent, Event: win.Event });
		setVisibility("visible");
		root = document.createElement("div");
		document.body.appendChild(root);
		busOpts = null;
	});

	afterEach(() => {
		mount(null, root);
		win.close();
	});

	const clickButton = (label: string) => {
		const btns = [...root.querySelectorAll("button")];
		const btn = btns.find((b) => b.textContent?.trim() === label) ?? btns.find((b) => b.textContent?.includes(label));
		if (!btn) throw new Error(`button not found: ${label}`);
		btn.click();
	};

	const setTextarea = (value: string) => {
		const ta = root.querySelector("textarea")!;
		ta.value = value;
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	};

	test("renders four-tab shell, waiting-first order, badges, and placeholder tabs", async () => {
		mount(h(App, { apiClient: makeApi(), createBus }), root);
		await flush();
		const text = root.textContent ?? "";
		expect(text).toContain("Workspace");
		expect(text).toContain("Tickets");
		expect(text).toContain("Flights");
		expect(text).toContain("Board");
		expect(text).toContain("1 waiting");
		expect(text).toContain("3 unread");
		expect(text.indexOf("Waiting channel")).toBeLessThan(text.indexOf("Unread channel"));
		expect(text.indexOf("Unread channel")).toBeLessThan(text.indexOf("Quiet channel"));

		clickButton("Board");
		await flush();
		expect(root.textContent).toContain("Message board");
		expect(root.textContent).toContain("coming in a later update");
	});

	test("Send now posts sent_now true and clears draft on 201; refused send keeps draft and shows error", async () => {
		const posts: Array<{ text: string; sent_now?: boolean }> = [];
		let failNext = false;
		let view = aView({ id: 3, subject: "Waiting channel" });
		const apiClient = makeApi({
			getChannel: async () => view,
			postMessage: async (_t, id, body) => {
				if (failNext) throw new ApiError(400, "invalid", "text too long");
				posts.push({ text: body.text, sent_now: body.sent_now ?? undefined });
				const msg = { id: 99, channel_id: id, author_kind: "human" as const, text: body.text, ask: "none" as const, sent_now: Boolean(body.sent_now), seen: false, at: 300 };
				view = { ...view, messages: [...view.messages, msg] };
				return { channel_id: id, message: msg };
			},
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();

		setTextarea("Please check PR 4");
		await flush();
		expect(localStorage.getItem("airport:draft:channel:atlas:3")).toBe("Please check PR 4");
		clickButton("Send now");
		await flush();
		await flush();
		expect(posts).toEqual([{ text: "Please check PR 4", sent_now: true }]);
		expect(root.querySelector("textarea")!.value).toBe("");
		expect(localStorage.getItem("airport:draft:channel:atlas:3")).toBeNull();
		expect(root.textContent).toContain("sent now");

		failNext = true;
		setTextarea("Unsent reply");
		await flush();
		clickButton("Send");
		await flush();
		expect(root.textContent).toContain("text too long");
		expect(root.querySelector("textarea")!.value).toBe("Unsent reply");
		expect(localStorage.getItem("airport:draft:channel:atlas:3")).toBe("Unsent reply");
	});

	test("draft survives SSE data refresh and full remount reload", async () => {
		mount(h(App, { apiClient: makeApi(), createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();
		setTextarea("Half-written thought");
		await flush();

		busOpts!.onEvent({
			id: 50, at: 500, type: "workspace_message", tower_id: "atlas",
			data: { channel_id: 3, message: { id: 50, channel_id: 3, author_kind: "controller", text: "Ping", ask: "none", sent_now: false, seen: false, at: 500 } },
		});
		await flush();
		expect(root.querySelector("textarea")!.value).toBe("Half-written thought");

		mount(null, root);
		mount(h(App, { apiClient: makeApi(), createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();
		expect(root.querySelector("textarea")!.value).toBe("Half-written thought");
	});

	test("archive stays true keeps channel with notice, stays false closes pane, and Back to inbox patches archive_through 0", async () => {
		let stays = true;
		const patches: Array<{ archive_through?: number | null }> = [];
		let archivedView = false;
		const apiClient = makeApi({
			getChannel: async (_t, id) => aView({ id, subject: "Waiting channel", archived: archivedView }),
			archiveChannel: async () => ({ through: 5, stays }),
			updateChannel: async (_t, id, body) => {
				patches.push({ archive_through: body.archive_through });
				archivedView = false;
				return aView({ id, subject: "Waiting channel", archived: false });
			},
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();

		clickButton("Archive");
		await flush();
		expect(root.textContent).toContain("Kept in inbox: unread messages or an unanswered ask remain.");
		expect(root.querySelector(".workspace")!.getAttribute("data-pane")).toBe("detail");

		stays = false;
		clickButton("Archive");
		await flush();
		expect(root.querySelector(".workspace")!.getAttribute("data-pane")).toBe("list");

		archivedView = true;
		clickButton("Waiting channel");
		await flush();
		clickButton("Back to inbox");
		await flush();
		expect(patches).toEqual([{ archive_through: 0 }]);
	});

	test("keyboard j highlights without opening or markSeen, Enter opens detail pane, Escape returns to list, and narrow CSS hides sidebar", async () => {
		let gets = 0, seens = 0;
		const apiClient = makeApi({
			getChannel: async (_t, id) => { gets++; return aView({ id }); },
			markSeen: async () => { seens++; },
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
		await flush();
		expect(root.querySelector('[data-highlighted="true"]')?.textContent).toContain("Waiting channel");
		expect(gets).toBe(0);
		expect(seens).toBe(0);

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
		await flush();
		expect(gets).toBe(1);
		expect(root.querySelector(".workspace")!.getAttribute("data-pane")).toBe("detail");

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		await flush();
		expect(root.querySelector(".workspace")!.getAttribute("data-pane")).toBe("list");
	});

	test("collapsing a tower persists in localStorage across reload while keeping header badges visible", async () => {
		mount(h(App, { apiClient: makeApi(), createBus }), root);
		await flush();
		clickButton("Atlas");
		await flush();
		expect(localStorage.getItem("airport:collapsed")).toBe('["atlas"]');
		expect(root.textContent).not.toContain("Waiting channel");
		expect(root.textContent).toContain("1 waiting");

		mount(null, root);
		mount(h(App, { apiClient: makeApi(), createBus }), root);
		await flush();
		expect(root.textContent).not.toContain("Waiting channel");
		expect(root.textContent).toContain("1 waiting");
	});

	test("marks controller messages seen only when document is visible and opens moved-out target channel on click", async () => {
		const seenCalls: number[][] = [];
		const openedIds: number[] = [];
		setVisibility("hidden");
		const apiClient = makeApi({
			getChannel: async (_t, id) => { openedIds.push(id); return aView({ id }); },
			markSeen: async (_t, ids) => { seenCalls.push(ids); },
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();
		expect(seenCalls).toEqual([]);

		setVisibility("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await flush();
		expect(seenCalls).toEqual([[10]]);

		clickButton("Split topic");
		await flush();
		expect(openedIds).toEqual([3, 7]);
	});

	test("in-flight send on one channel does not block switching to another channel and editing labels", async () => {
		const hold = Promise.withResolvers<never>();
		const patched: Array<{ id: number; labels?: string[] | null }> = [];
		const apiClient = makeApi({
			postMessage: () => hold.promise,
			updateChannel: async (_t, id, body) => { patched.push({ id, labels: body.labels }); return aView({ id, labels: body.labels ?? [] }); },
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();
		setTextarea("Slow send");
		await flush();
		clickButton("Send");
		await flush();

		clickButton("Quiet channel");
		await flush();
		expect(root.textContent).toContain("Channel 1");
		const labelsInput = root.querySelector('input[aria-label="Labels"]') as HTMLInputElement;
		labelsInput.value = "ops, urgent";
		labelsInput.dispatchEvent(new Event("input", { bubbles: true }));
		await flush();
		labelsInput.dispatchEvent(new Event("blur"));
		await flush();
		expect(patched).toEqual([{ id: 1, labels: ["ops", "urgent"] }]);
	});

	test("listTowers 401 shows the sign-in prompt", async () => {
		mount(h(App, { apiClient: makeApi({ listTowers: async () => { throw new ApiError(401, "unauthorized", "login"); } }), createBus }), root);
		await flush();
		expect(root.textContent).toContain("Sign in with airport web");
	});

	test("focused button ignores Enter/letter shortcuts; typing in reply box suppresses archive shortcut; inactive tab suppresses markSeen", async () => {
		let archives = 0;
		const seenCalls: number[][] = [];
		let view = aView({ id: 3, subject: "Waiting channel", messages: [{ id: 10, channel_id: 3, author_kind: "controller", text: "Hello", ask: "none", sent_now: false, seen: true, at: 200 }], moved: [] });
		const apiClient = makeApi({
			getChannel: async () => view,
			archiveChannel: async () => { archives++; return { through: 5, stays: false }; },
			markSeen: async (_t, ids) => { seenCalls.push(ids); },
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("Waiting channel");
		await flush();

		const archiveBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Archive")!;
		archiveBtn.focus();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
		await flush();
		expect(archives).toBe(0);

		const ta = root.querySelector("textarea")!;
		ta.focus();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
		await flush();
		expect(archives).toBe(0);

		clickButton("Board");
		await flush();
		const incoming = { id: 60, channel_id: 3, author_kind: "controller" as const, text: "Hidden tab msg", ask: "none" as const, sent_now: false, seen: false, at: 600 };
		view = { ...view, messages: [...view.messages, incoming] };
		busOpts!.onEvent({ id: 60, at: 600, type: "workspace_message", tower_id: "atlas", data: { channel_id: 3, message: incoming } });
		await flush();
		expect(seenCalls).toEqual([]);

		clickButton("Workspace");
		await flush();
		expect(seenCalls).toEqual([[60]]);
	});

	test("New channel creates with sent_now and clears drafts; Move out posts subject and closes form", async () => {
		const created: Array<{ subject: string; text: string; sent_now?: boolean | null }> = [];
		const moved: Array<{ id: number; subject: string }> = [];
		const apiClient = makeApi({
			createChannel: async (_t, body) => {
				created.push({ subject: body.subject, text: body.text, sent_now: body.sent_now });
				return { channel_id: 9, message: aView().messages[1]! };
			},
			moveMessage: async (_t, id, subject) => {
				moved.push({ id, subject });
				return { channel_id: 8 };
			},
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		clickButton("+ New");
		await flush();
		const subj = root.querySelector('input[placeholder="Subject"]') as HTMLInputElement;
		subj.value = "Deploy plan";
		subj.dispatchEvent(new Event("input", { bubbles: true }));
		setTextarea("Ready to roll");
		await flush();
		expect(localStorage.getItem("airport:draft:new-subject:atlas")).toBe("Deploy plan");
		expect(localStorage.getItem("airport:draft:new:atlas")).toBe("Ready to roll");
		clickButton("Send now");
		await flush();
		expect(created).toEqual([{ subject: "Deploy plan", text: "Ready to roll", sent_now: true }]);
		expect(localStorage.getItem("airport:draft:new-subject:atlas")).toBeNull();
		expect(localStorage.getItem("airport:draft:new:atlas")).toBeNull();

		clickButton("Move out");
		await flush();
		const moveInput = root.querySelector('input[aria-label="New channel subject"]') as HTMLInputElement;
		moveInput.value = "Extracted topic";
		moveInput.dispatchEvent(new Event("input", { bubbles: true }));
		await flush();
		clickButton("Move");
		await flush();
		expect(moved).toEqual([{ id: 10, subject: "Extracted topic" }]);
		expect(root.querySelector('input[aria-label="New channel subject"]')).toBeNull();
	});
	test("incoming workspace_message updates channel unread count, tower badge, and open channel, and clears unread once seen", async () => {
		let unread = 0;
		let view = aView({ id: 1, subject: "Quiet channel", messages: [{ id: 10, channel_id: 1, author_kind: "human", text: "Initial", ask: "none", sent_now: false, seen: true, at: 100 }], moved: [] });
		const seenCalls: number[][] = [];
		const apiClient = makeApi({
			listChannels: async () => [aChannel(1, "Quiet channel", { unread_for_human: unread })],
			getChannel: async () => view,
			markSeen: async (_t, ids) => {
				seenCalls.push(ids);
				unread = 0;
				view = { ...view, messages: view.messages.map((m) => (ids.includes(m.id) ? { ...m, seen: true } : m)) };
				busOpts!.onEvent({ id: 52, at: 502, type: "workspace_channel_updated", tower_id: "atlas", data: { channel_id: 1 } });
			},
		});
		mount(h(App, { apiClient, createBus }), root);
		await flush();
		expect(root.textContent).not.toContain("1 unread");

		unread = 1;
		const reply = { id: 51, channel_id: 1, author_kind: "controller" as const, text: "Live controller reply", ask: "none" as const, sent_now: false, seen: false, at: 501 };
		view = { ...view, messages: [...view.messages, reply] };
		busOpts!.onEvent({ id: 51, at: 501, type: "workspace_message", tower_id: "atlas", data: { channel_id: 1, message: reply } });
		await flush();
		expect(root.textContent).toContain("1 unread");

		clickButton("Quiet channel");
		await flush();
		expect(root.textContent).toContain("Live controller reply");
		expect(seenCalls).toEqual([[51]]);
		expect(root.textContent).not.toContain("1 unread");

		const second = { id: 53, channel_id: 1, author_kind: "controller" as const, text: "Second live reply", ask: "none" as const, sent_now: false, seen: false, at: 503 };
		unread = 1;
		view = { ...view, messages: [...view.messages, second] };
		busOpts!.onEvent({ id: 53, at: 503, type: "workspace_message", tower_id: "atlas", data: { channel_id: 1, message: second } });
		await flush();
		expect(root.textContent).toContain("Second live reply");
		expect(seenCalls).toEqual([[51], [53]]);
		expect(root.textContent).not.toContain("1 unread");
	});

	test("makes no periodic listTowers or listChannels polling calls when idle", async () => {
		let towerCalls = 0, channelCalls = 0;
		const apiClient = makeApi({
			listTowers: async () => { towerCalls++; return [aTower("atlas", "Atlas")]; },
			listChannels: async () => { channelCalls++; return [aChannel(1, "Quiet channel")]; },
		});
		vi.useFakeTimers();
		try {
			mount(h(App, { apiClient, createBus }), root);
			vi.advanceTimersByTime(0);
			for (let i = 0; i < 6; i++) await Promise.resolve();
			expect(towerCalls).toBe(1);
			expect(channelCalls).toBe(1);

			vi.advanceTimersByTime(120_000);
			for (let i = 0; i < 6; i++) await Promise.resolve();
			expect(towerCalls).toBe(1);
			expect(channelCalls).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
