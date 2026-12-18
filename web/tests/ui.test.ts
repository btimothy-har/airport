import { expect, test } from "bun:test";
import { h } from "preact";
import render from "preact-render-to-string";
import type { Tower, WorkspaceChannelSummary, WorkspaceChannelView } from "../src/api";
import { App, resolveWorkspaceKey, type WorkspaceKeyAction } from "../src/App";

const aTower = (id: string, label: string): Tower => ({
	id,
	place_key: id,
	place_path: `/tmp/${id}`,
	repo_label: label,
	reports_enabled: false,
	created_at: 100,
});

const aChannel = (
	id: number,
	subject: string,
	overrides: Partial<WorkspaceChannelSummary> = {},
): WorkspaceChannelSummary => ({
	id,
	tower_id: "atlas",
	subject,
	labels: [],
	archived: false,
	waits: false,
	count: 1,
	unread_for_human: 0,
	unread_for_controller: 0,
	last_message: { at: 100, author_kind: "controller", text: "Latest note" },
	...overrides,
});

const aView = (overrides: Partial<WorkspaceChannelView> = {}): WorkspaceChannelView => ({
	id: 1,
	tower_id: "atlas",
	subject: "Release checklist",
	labels: ["ops"],
	archived: false,
	waits: true,
	messages: [
		{
			id: 10,
			channel_id: 1,
			author_kind: "controller",
			text: "Ready for review?",
			ask: "waits",
			sent_now: false,
			seen: true,
			at: 200,
			moved_from: { channel_id: 4, subject: "Earlier thread", by: "human" },
		},
		{
			id: 14,
			channel_id: 1,
			author_kind: "human",
			text: "Ship it now",
			ask: "none",
			sent_now: true,
			seen: false,
			at: 220,
		},
	],
	moved: [{ message_id: 12, to_channel_id: 7, to_subject: "Split topic", by: "human", at: 210 }],
	...overrides,
});

const KEY_CASES: [string, { key: string; metaKey?: boolean; ctrlKey?: boolean; inField: boolean }, WorkspaceKeyAction | null][] = [
	["j outside field", { key: "j", inField: false }, "next"],
	["ArrowDown outside field", { key: "ArrowDown", inField: false }, "next"],
	["k outside field", { key: "k", inField: false }, "prev"],
	["ArrowUp outside field", { key: "ArrowUp", inField: false }, "prev"],
	["Enter outside field", { key: "Enter", inField: false }, "open"],
	["n outside field", { key: "n", inField: false }, "new"],
	["r outside field", { key: "r", inField: false }, "reply"],
	["a outside field", { key: "a", inField: false }, "archive"],
	["Escape outside field", { key: "Escape", inField: false }, "escape"],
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

test("renders four-tab shell with workspace counts and placeholder tabs", () => {
	const towers = [aTower("atlas", "Atlas"), aTower("beacon", "Beacon")];
	const channels = {
		atlas: [aChannel(1, "Waiting topic", { waits: true, unread_for_human: 2 })],
		beacon: [aChannel(2, "Quiet topic", { unread_for_human: 1 })],
	};
	const workspaceHtml = render(
		h(App, { initialStatus: "connected", initialTowers: towers, initialChannels: channels }),
	);
	expect(workspaceHtml).toContain("Workspace");
	expect(workspaceHtml).toContain("Tickets");
	expect(workspaceHtml).toContain("Flights");
	expect(workspaceHtml).toContain("Board");
	expect(workspaceHtml).toContain("1 waiting");
	expect(workspaceHtml).toContain("3 unread");
	expect(workspaceHtml).toContain("Connected");

	const placeholderHtml = render(h(App, { initialTab: "board", initialStatus: "connected" }));
	expect(placeholderHtml).toContain("Message board");
	expect(placeholderHtml).toContain("coming in a later update");
});

test("keeps tower waiting and unread badges visible when a tower is collapsed", () => {
	const html = render(
		h(App, {
			initialTowers: [aTower("atlas", "Atlas")],
			initialChannels: {
				atlas: [aChannel(1, "Hidden channel", { waits: true, unread_for_human: 2 })],
			},
			initialCollapsed: new Set(["atlas"]),
		}),
	);
	expect(html).toContain("Atlas");
	expect(html).toContain("1 waiting");
	expect(html).toContain("2 unread");
	expect(html).not.toContain("Hidden channel");
});

test("renders waiting-first channel order, badges, interleaved move links, archive notice, and auth prompt", () => {
	const html = render(
		h(App, {
			initialStatus: "unauthorized",
			initialTowers: [aTower("atlas", "Atlas")],
			initialChannels: {
				atlas: [
					aChannel(1, "Quiet channel", { last_message: { at: 400, author_kind: "controller", text: "a" } }),
					aChannel(2, "Unread channel", {
						unread_for_human: 1,
						last_message: { at: 200, author_kind: "controller", text: "b" },
					}),
					aChannel(3, "Waiting channel", {
						waits: true,
						last_message: { at: 100, author_kind: "controller", text: "c" },
					}),
				],
			},
			initialView: aView(),
			initialNotice: "Kept in inbox: unread messages or an unanswered ask remain.",
		}),
	);
	expect(html.indexOf("Waiting channel")).toBeLessThan(html.indexOf("Unread channel"));
	expect(html.indexOf("Unread channel")).toBeLessThan(html.indexOf("Quiet channel"));
	expect(html).toContain("your call");
	expect(html).toContain("sent now");
	expect(html).toContain("not read yet");
	expect(html).toContain("Earlier thread");
	expect(html).toContain("Split topic");
	expect(html.indexOf("Ready for review?")).toBeLessThan(html.indexOf("Split topic"));
	expect(html.indexOf("Split topic")).toBeLessThan(html.indexOf("Ship it now"));
	expect(html).toContain("Kept in inbox: unread messages or an unanswered ask remain.");
	expect(html).toContain("Sign in with airport web");
});
