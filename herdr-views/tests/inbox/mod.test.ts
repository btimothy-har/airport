import { beforeEach, describe, expect, mock, test } from "bun:test";
import path from "node:path";
const SOURCE_DIR = path.join(import.meta.dir, "..", "..", "inbox");

// The inbox tab (main.js) draws what `airport inbox` prints. Herdr and its UI kits exist only inside Herdr, so they are stood in for:
// `exec` answers the airport from `list`, `page` and the thread `made` and records every run (`refusals` makes a command fail, `holding` makes
// the next run of one wait); any other program it runs is a link opened; `spaces()` and `window()` say which tab is shown;
// `watchFolder` hands every watcher the same batch; a text box keeps its value and its handlers; an element keeps the ids and texts it is given in `drawn`, its `on_click` handlers under the last id and the last `on_size_change` handler; a scroll handle keeps the indexes it is scrolled to.
const SPACE = "sp1";
const FILE = "/home/threads.db";
const aThread = (id: number, extra: Record<string, unknown> = {}) => ({ id, unread: 1, subject: `T${id}`, labels: [], waits: false, newest: { author: "controller", ago: "1m", preview: "x" }, ...extra });
const emptyList = (newestUnread = 0, v = 1): Record<string, unknown> => ({ v, space: SPACE, label: "repo", watch: "/home", watchFile: FILE, newestUnread, unread: 1, unreadThreads: 1, threads: [aThread(7)] });
const emptyPage = (archived = false) => ({ v: 1, id: 7, subject: "S", labels: [] as string[], waits: false, archived, newest: 3, items: [{ kind: "message", id: 5 }] });

let list = emptyList();
let page = emptyPage();
const made = { v: 1, thread: 9 };
let reads: string[][] = [];
let links: string[][] = [];
let notices: object[] = [];
let watchers: ((paths: string[]) => void)[] = [];
let refusals: Record<string, string> = {};
let hold: { on: string; until: Promise<void> } | null = null;
/** What Herdr says about the tabs and panes: the tab shown, the tabs holding an inbox pane (tab name, pane id), zoom, visibility and controller terminal. */
const SCENE = { towerCopy: true, controller: "t-ctrl" as string | undefined, controllerAlive: true, shownTab: "tower", holders: [["tower", "p-in"]] as [string, string][], tabZoomed: false, paneZoomed: false, activeSpace: SPACE, visible: true };
const scene = { ...SCENE };
let lastId = "";
let clicks = new Map<string, (event: object, cx: unknown) => void>();
let sizeChange: ((size: { width: number; height: number }, cx: unknown) => void) | null = null;
let scrollCalls: number[] = [];
let drawn: string[] = [];

/** The next run of the airport's `on` command waits until the returned function is called. */
function holding(on: string): () => void {
	const { promise, resolve } = Promise.withResolvers<void>();
	hold = { on, until: promise };
	return resolve;
}

// A module links to the names of the first mock of it any test file registers: the ticket board's mods import `closeOverlay`, `machines` and `Popover` too.
mock.module("herdr", () => ({
	appHome: () => "/app",
	closeOverlay: () => {},
	machines: () => [],
	exec: async (program: string, args: string[]) => {
		if (!program.endsWith("/airport/airport")) {
			links.push([program, ...args]);
			return { code: 0, stdout: "", stderr: "" };
		}
		const command = args[1];
		reads.push(args.slice(1));
		const stdout = JSON.stringify(command === "list" ? list : command === "thread" ? page : made);
		if (hold?.on === command) {
			const { until } = hold;
			hold = null;
			await until;
		}
		return command in refusals ? { code: 1, stdout: "", stderr: refusals[command] } : { code: 0, stdout, stderr: "" };
	},
	nextCommand: () => new Promise(() => {}),
	notify: (notice: object) => notices.push(notice),
	props: () => ({ space: SPACE, ...(scene.towerCopy && { tower: true }), ...(scene.controller && { controller: scene.controller }) }),
	panes: () => [
		{ pane: "p-shell", tab: `${SPACE}-tab-tower`, focused: true, zoomed: false },
		...(scene.controller && scene.controllerAlive ? [{ pane: "p-ctrl", terminal: scene.controller, tab: `${SPACE}-tab-tower`, focused: false, zoomed: false }] : []),
		...scene.holders.map(([tab, pane]) => ({ pane, mod: "airport-inbox", tab: `${SPACE}-tab-${tab}`, focused: false, zoomed: scene.paneZoomed })),
		{ pane: "p-sp2", mod: "airport-inbox", tab: "sp2-tab-tower", focused: false, zoomed: false },
	],
	spaces: () => [SPACE, "sp2"].map(id => ({ id, active: id === scene.activeSpace, tabs: ["tower", "Inbox"].map(name => ({ id: `${id}-tab-${name}`, name, active: id === SPACE ? name === scene.shownTab : name === "tower", zoomed: id === SPACE && scene.tabZoomed })) })),
	theme: () => ({}),
	watchFolder: () => {
		const { promise, resolve } = Promise.withResolvers<string[]>();
		watchers.push(resolve);
		return promise;
	},
	window: () => ({ visible: scene.visible }),
}));
const state = () => {
	let text = "";
	const handlers: Record<string, (event: object, cx: unknown) => void> = {};
	return {
		on: (name: string, handler: (event: object, cx: unknown) => void) => { handlers[name] = handler; },
		set_auto_grow: () => {},
		set_value: (value: string) => { text = value; },
		value: () => text,
		focus: () => {},
		fire: (name: string, event: object) => handlers[name]?.(event, cx),
	};
};
/** An element: any method answers the element, `when` runs its function when its condition holds, ids and texts are kept in `drawn`, and click/size-change handlers are kept. */
const element: object = new Proxy({}, {
	get: (_target, method) => (...args: unknown[]) => {
		if (method === "id") { lastId = String(args[0]); drawn.push(lastId); }
		else if (method === "child" && typeof args[0] === "string") drawn.push(String(args[0]));
		else if (method === "on_click") clicks.set(lastId, args[0] as (event: object, cx: unknown) => void);
		else if (method === "on_size_change") sizeChange = args[0] as (size: { width: number; height: number }, cx: unknown) => void;
		if (method === "when" && args[0]) (args[1] as (el: object) => void)(element);
		return element;
	},
});
mock.module("gpui-kit", () => ({ View: class {}, div: () => element }));
mock.module("gpui-base", () => ({
	h_flex: () => element,
	v_flex: () => element,
	h_resizable: (id: string) => { drawn.push(id); return element; },
	resizable_panel: () => element,
	Input: { new: () => element },
	Popover: {},
	Textarea: { new: () => element },
	TextView: { markdown: () => element },
	Scrollbar: { vertical: () => element },
	InputState: { new: state },
	TextareaState: { new: state },
	ScrollHandle: { new: () => ({ scroll_to_item: (index: number) => scrollCalls.push(index) }) },
}));
// After the mocks, and by a computed path: the mods are plain JavaScript that tsc does not type.
const load = async (name: string) => await import(path.join(SOURCE_DIR, name));
const Inbox = (await load("main.js")).default;
const { openLink } = await load("thread.js");

interface Field {
	value(): string;
	set_value(text: string): void;
	fire(name: string, event: object): void;
}
interface Tab {
	error: string | null;
	refusal: string | null;
	view: string;
	open: number | null;
	selected: number | null;
	page: { id: number } | null;
	scrolledTo: number;
	moving: number | null;
	focused: Field | null;
	inbox: { threads: { id: number }[] } | null;
	replyBox: Field;
	openingBox: Field;
	subjectBox: Field;
	labelBox: Field;
	moveBox: Field;
	init(props: unknown, cx: unknown): void;
	archive(cx: unknown): void;
	command(name: string, cx: unknown): void;
	compose(cx: unknown): void;
	goTo(id: number | null, cx: unknown): void;
	key(event: object, cx: unknown): void;
	moveOut(cx: unknown): void;
	refresh(cx: unknown): void;
	render(cx: unknown): void;
	reply(sendNow: boolean, cx: unknown): void;
	setLabels(cx: unknown): void;
	showArchived(archived: boolean, cx: unknown): void;
	start(sendNow: boolean, cx: unknown): void;
	startMove(message: number | null, cx: unknown): void;
}
const cx = { spawn: (run: (cx: unknown) => unknown) => run(cx), notify: () => {}, stop_propagation: () => {}, focus_handle: () => ({ focus: () => {} }), timer: { every: () => {} } };

async function settle(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Bun.sleep(0);
}

/** An inbox tab that has made its first read. */
async function opened(): Promise<Tab> {
	const tab: Tab = new Inbox();
	tab.init({}, cx);
	await settle();
	return tab;
}

/** An inbox tab with thread 7 open. */
async function inThread(): Promise<Tab> {
	const tab = await opened();
	tab.goTo(7, cx);
	await settle();
	return tab;
}

const ran = (command: string) => reads.filter(args => args[0] === command);
const press = (inbox: Tab, key: string, held: Record<string, boolean> = {}) =>
	inbox.key({ key, modifiers: { shift: false, control: false, alt: false, platform: false, function: false, ...held } }, cx);

beforeEach(() => {
	list = emptyList();
	page = emptyPage();
	reads = [];
	links = [];
	notices = [];
	watchers = [];
	refusals = {};
	hold = null;
	Object.assign(scene, SCENE);
	drawn = [];
	lastId = "";
	clicks = new Map();
	sizeChange = null;
	scrollCalls = [];
});

describe("a link in a message", () => {
	test.each([
		["https://example.com/a?b=1", [["open", "https://example.com/a?b=1"]]],
		["HTTPS://Example.com", [["open", "https://example.com/"]]],
		["http://example.com", []],
		["not a url", []],
	])("%s opens %j", async (url, opens) => {
		await openLink(url);

		expect(links).toEqual(opens);
	});
});

describe("a thread is marked read by a read made while the person looks at the inbox pane and the thread", () => {
	const tower = { towerCopy: true, controller: "t-ctrl", shownTab: "tower", holders: [["tower", "p-in"]] as [string, string][] };
	test.each([
		["the tower tab is selected, though the keyboard is in another pane", tower, "thread", [["thread", SPACE, "7", "--seen"]]],
		["another tab is selected", { ...tower, shownTab: "Inbox" }, "thread", [["thread", SPACE, "7"]]],
		["a sibling pane is zoomed over it", { ...tower, tabZoomed: true }, "thread", [["thread", SPACE, "7"]]],
		["it is the zoomed pane", { ...tower, tabZoomed: true, paneZoomed: true }, "thread", [["thread", SPACE, "7", "--seen"]]],
		["the window is not visible", { ...tower, visible: false }, "thread", [["thread", SPACE, "7"]]],
		["its workspace is not the shown one", { ...tower, activeSpace: "sp2" }, "thread", [["thread", SPACE, "7"]]],
		["its controller pane is gone, and it is still the only tower inbox pane", { ...tower, controllerAlive: false }, "thread", [["thread", SPACE, "7", "--seen"]]],
		["its controller pane is gone and a second tower inbox pane exists", { ...tower, controllerAlive: false, holders: [["tower", "p-old"], ["tower", "p-new"]] as [string, string][] }, "thread", [["thread", SPACE, "7"]]],
		["a new thread is being written", tower, "new", []],
		["nothing is open on the right", tower, "empty", []],
	])("%s", async (_when, now, view, expected) => {
		const inbox = await inThread();
		if (view === "new") inbox.compose(cx);
		if (view === "empty") inbox.goTo(null, cx);
		await settle();
		Object.assign(scene, now);
		reads = [];

		inbox.refresh(cx);
		await settle();

		expect(ran("thread")).toEqual(expected);
	});
});

describe("Archive", () => {
	test.each([
		["puts away a thread the program does not print as archived, through its newest message", false, ["set", SPACE, "7", "--archive", "3"]],
		["brings back a thread the program prints as archived", true, ["set", SPACE, "7", "--unarchive"]],
	])("%s", async (_what, archived, expected) => {
		page = emptyPage(archived);
		const inbox = await inThread();
		reads = [];

		inbox.archive(cx);
		await settle();
		expect([ran("set"), inbox.view, inbox.open]).toEqual([[expected], "empty", null]);
	});
});

describe("the notice", () => {
	test.each([
		["is posted once for a newer unread message while another tab is shown, and takes the person to the pane", "Inbox", {}, [{ title: "Inbox", body: "1 unread in 1 thread", level: "info", action: { name: "pane.focus", args: { pane: "p-in" } } }]],
		["is posted for a workspace that is not the shown one", "Inbox", { activeSpace: "sp2" }, [{ title: "Inbox", body: "1 unread in 1 thread", level: "info", action: { name: "pane.focus", args: { pane: "p-in" } } }]],
		["is not posted while the tab is shown, nor afterwards for what it showed", "tower", {}, []],
		["is not posted while the tower tab is shown with the keyboard in another pane", "tower", { towerCopy: true, controller: "t-ctrl", holders: [["tower", "p-in"]] }, []],
		["is not posted by an orphaned tower copy when a second tower inbox pane exists", "Inbox", { towerCopy: true, controller: "t-ctrl", controllerAlive: false, holders: [["tower", "p-old"], ["tower", "p-new"]] }, []],
	])("%s", async (_what, firstTab, now, expected) => {
		Object.assign(scene, now, { shownTab: firstTab });
		list = emptyList(5);
		const inbox = await opened();

		list = emptyList(6);
		inbox.refresh(cx);
		await settle();
		scene.shownTab = "Inbox";
		inbox.refresh(cx);
		await settle();

		expect(notices).toEqual(expected);
	});

	test("counts the unread messages the program counted, not the rows of the listing shown", async () => {
		scene.shownTab = "Inbox";
		list = emptyList(5);
		const inbox = await opened();
		inbox.showArchived(true, cx);
		await settle();

		list = { ...emptyList(6), unread: 3, unreadThreads: 2, threads: [{ id: 8, unread: 0 }] };
		inbox.refresh(cx);
		await settle();

		expect(notices).toMatchObject([{ body: "3 unread in 2 threads" }]);
	});
});

test("a write to the thread file reads again, and a read's rewrite of its -shm file does not", async () => {
	await opened();
	expect(watchers).toHaveLength(1);
	reads = [];

	// Each batch goes to the watch that is waiting; the one it wakes waits again.
	const change = async (changed: string): Promise<void> => {
		const waiting = watchers;
		watchers = [];
		for (const resolve of waiting) resolve([changed]);
		await settle();
	};
	await change(`${FILE}-shm`);
	expect(reads).toEqual([]);

	await change(`${FILE}-wal`);
	expect(reads).toEqual([["list", SPACE]]);
});

test("a list read that was running when Archived was toggled does not fill the other heading", async () => {
	const inbox = await opened();
	const release = holding("list");
	inbox.refresh(cx);
	await settle();

	inbox.showArchived(true, cx);
	const releaseNext = holding("list");
	release();
	await settle();
	const shown = inbox.inbox;
	releaseNext();
	await settle();

	expect(shown).toBeNull();
});

describe("a write", () => {
	const gestures = [
		["a reply", async () => {
			const inbox = await inThread();
			inbox.replyBox.set_value("hello");
			return { inbox, fields: [inbox.replyBox], send: () => inbox.reply(false, cx), wrote: ["hello"] };
		}],
		["a new thread", async () => {
			const inbox = await opened();
			inbox.compose(cx);
			inbox.openingBox.set_value("hello");
			inbox.subjectBox.set_value("Topic");
			return { inbox, fields: [inbox.openingBox, inbox.subjectBox], send: () => inbox.start(false, cx), wrote: ["hello", "Topic"] };
		}],
	] as const;

	test.each(gestures)("%s that the program refuses keeps the draft and shows the first line of the reason", async (_what, begin) => {
		const { inbox, fields, send, wrote } = await begin();
		refusals.write = "text is too long\nmore";

		send();
		await settle();

		expect([inbox.refusal, fields.map(field => field.value())]).toEqual(["text is too long", wrote]);
	});

	test.each(gestures)("%s that the program takes clears the fields", async (_what, begin) => {
		const { fields, send } = await begin();

		send();
		await settle();

		expect(fields.map(field => field.value())).toEqual(fields.map(() => ""));
	});

	test.each(gestures)("%s keeps what was typed while the program took it", async (_what, begin) => {
		const { fields, send } = await begin();
		const release = holding("write");
		send();

		for (const field of fields) field.set_value(`${field.value()} and more`);
		release();
		await settle();

		expect(fields.map(field => field.value())).toEqual(fields.map(() => expect.stringMatching(/ and more$/)));
	});

	test.each([
		["a reply", async () => { const inbox = await inThread(); inbox.replyBox.set_value("hi"); return () => inbox.reply(true, cx); }, ["write", SPACE, "--text", "hi", "--thread", "7", "--send-now"]],
		["a new thread", async () => { const inbox = await opened(); inbox.compose(cx); inbox.subjectBox.set_value("S"); inbox.openingBox.set_value("hi"); return () => inbox.start(true, cx); }, ["write", SPACE, "--text", "hi", "--subject", "S", "--send-now"]],
	] as const)("%s sent now goes with --send-now", async (_what, begin, expected) => {
		const send = await begin();

		send();
		await settle();

		expect(ran("write")).toEqual([[...expected]]);
	});

	test.each([
		["a reply", async () => (await inThread()).replyBox, ["write", SPACE, "--text", "hi", "--thread", "7"]],
		["a new thread", async () => { const inbox = await opened(); inbox.compose(cx); inbox.subjectBox.set_value("S"); return inbox.openingBox; }, ["write", SPACE, "--text", "hi", "--subject", "S"]],
	] as const)("%s goes as an ordinary message from ⌘⇧↵: send now is the button", async (_what, begin, expected) => {
		const box = await begin();
		box.set_value("hi");

		box.fire("submit", { secondary: true, shift: true });
		await settle();

		expect(ran("write")).toEqual([[...expected]]);
	});
});

describe("the reply box", () => {
	test("a reply that went out while the person was in another thread leaves no draft behind", async () => {
		const inbox = await inThread();
		inbox.replyBox.set_value("hi");
		const release = holding("write");
		inbox.reply(false, cx);

		inbox.goTo(8, cx);
		release();
		await settle();
		inbox.goTo(7, cx);

		expect(inbox.replyBox.value()).toBe("");
	});

	test("keeps the half-written reply of each thread with it", async () => {
		const inbox = await inThread();
		inbox.replyBox.set_value("half");

		inbox.goTo(null, cx);
		inbox.goTo(8, cx);
		expect(inbox.replyBox.value()).toBe("");

		inbox.goTo(null, cx);
		inbox.goTo(7, cx);
		expect(inbox.replyBox.value()).toBe("half");
	});

	test.each([
		["drops unchanged text when a reply finishes after starting a new thread", "hi", ""],
		["keeps newer edits when a reply finishes after starting a new thread", "hi more", "hi more"],
	])("%s", async (_what, afterSend, expected) => {
		const inbox = await inThread();
		inbox.replyBox.set_value("hi");
		const release = holding("write");
		inbox.reply(false, cx);
		inbox.replyBox.set_value(afterSend);

		inbox.compose(cx);
		release();
		await settle();
		inbox.goTo(7, cx);

		expect(inbox.replyBox.value()).toBe(expected);
	});
});

describe("what a gesture does when it ends", () => {
	test.each([
		["Labels leaves the field it submitted only if the person is still in it", "set", (i: Tab) => { i.labelBox.fire("focus", {}); i.setLabels(cx); }, (i: Tab) => i.replyBox.fire("focus", {}), (i: Tab) => i.focused === i.replyBox, true],
		["Move out leaves the field it submitted only if the person is still in it", "move", (i: Tab) => { i.startMove(5, cx); i.moveOut(cx); }, (i: Tab) => i.replyBox.fire("focus", {}), (i: Tab) => i.focused === i.replyBox, true],
		["Archive closes the right pane only if its thread is still open", "set", (i: Tab) => i.archive(cx), (i: Tab) => i.goTo(8, cx), (i: Tab) => i.open, 8],
		["a new thread is opened only if the person is still writing it", "write", (i: Tab) => { i.compose(cx); i.start(false, cx); }, (i: Tab) => i.goTo(null, cx), (i: Tab) => i.view, "empty"],
		["a new thread stays in the form when the person typed on while it was written", "write", (i: Tab) => { i.compose(cx); i.openingBox.set_value("hi"); i.openingBox.fire("focus", {}); i.start(false, cx); }, (i: Tab) => i.openingBox.set_value("hi and more"), (i: Tab) => `${i.view} ${i.focused === i.openingBox}`, "new true"],
		["Archive stays in a new thread opened from the header", "set", (i: Tab) => i.archive(cx), (i: Tab) => i.compose(cx), (i: Tab) => i.view, "new"],
	] as const)("%s", async (_what, command, send, meanwhile, observe, expected) => {
		const inbox = await inThread();
		const release = holding(command);
		send(inbox);

		meanwhile(inbox);
		release();
		await settle();

		expect(observe(inbox)).toBe(expected);
	});
});

describe("a field that is no longer drawn does not keep the focus", () => {
	test.each([
		["a thread is started", async (inbox: Tab) => { inbox.compose(cx); inbox.start(false, cx); }],
		["Move out is cancelled", async (inbox: Tab) => { inbox.startMove(5, cx); inbox.startMove(null, cx); }],
		["a read no longer holds the message being moved", async (inbox: Tab) => {
			inbox.startMove(5, cx);
			page = { ...emptyPage(), items: [] };
			inbox.refresh(cx);
		}],
	])("when %s", async (_when, gesture) => {
		const inbox = await inThread();

		await gesture(inbox);
		await settle();

		expect([inbox.focused, inbox.moving]).toEqual([null, null]);
	});
});

describe("a key", () => {
	test.each([
		["⌘A selects the text and does not archive", { platform: true }, []],
		["⌃A does not archive", { control: true }, []],
		["⌥A does not archive", { alt: true }, []],
		["A alone archives", {}, [["set", SPACE, "7", "--archive", "3"]]],
	])("%s", async (_what, held, sets) => {
		const inbox = await inThread();

		press(inbox, "a", held);
		await settle();

		expect(ran("set")).toEqual(sets);
	});

	test.each([
		["j", "k"],
		["down", "up"],
	])("moving the highlight with %s and %s does not open a thread or mark it read", async (down, up) => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8), aThread(9)] };
		const inbox = await inThread();
		reads = [];

		press(inbox, down);
		drawn = [];
		inbox.render(cx);
		expect([inbox.selected, inbox.open, inbox.view, ran("thread")]).toEqual([8, 7, "thread", []]);
		expect(drawn).toEqual(expect.arrayContaining(["open7", "selected8"]));

		press(inbox, up);
		expect([inbox.selected, inbox.open, inbox.view]).toEqual([7, 7, "thread"]);
	});

	test("Enter opens the highlighted thread", async () => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8)] };
		page = { ...emptyPage(), id: 8 };
		const inbox = await inThread();
		press(inbox, "j");
		reads = [];

		press(inbox, "enter");
		await settle();

		expect([inbox.selected, inbox.open, inbox.view, ran("thread")]).toEqual([8, 8, "thread", [["thread", SPACE, "8", "--seen"]]]);
	});

	test("Enter does nothing when the list is empty while a thread is open", async () => {
		const inbox = await inThread();
		list = { ...emptyList(), threads: [] };
		inbox.showArchived(true, cx);
		await settle();
		reads = [];

		press(inbox, "enter");
		await settle();

		expect([inbox.view, inbox.open, inbox.selected, reads]).toEqual(["thread", 7, null, []]);
	});

	test.each([
		["an open thread", async () => { const inbox = await inThread(); press(inbox, "r"); return inbox; }, "thread", 7],
		["the new-thread form", async () => { const inbox = await opened(); inbox.compose(cx); return inbox; }, "new", null],
	])("Escape leaves a focused field first, then closes %s", async (_what, start, expectedView, expectedOpen) => {
		const inbox = await start();

		press(inbox, "escape");
		expect([inbox.focused, inbox.view, inbox.open]).toEqual([null, expectedView, expectedOpen]);

		press(inbox, "escape");
		expect([inbox.focused, inbox.view, inbox.open]).toEqual([null, "empty", null]);
	});

	test("r does not focus the reply box when no thread is open", async () => {
		const inbox = await opened();

		press(inbox, "r");

		expect(inbox.focused).toBeNull();
	});

	test("shortcuts are ignored while a field is focused", async () => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8)] };
		const inbox = await inThread();
		press(inbox, "r");
		reads = [];

		for (const key of ["j", "k", "n", "a", "r", "enter"]) press(inbox, key);
		await settle();

		expect([inbox.selected, inbox.open, inbox.view, inbox.focused, reads]).toEqual([7, 7, "thread", inbox.replyBox, []]);
	});

	test("n opens the new-thread form beside the list, saving the reply draft and clearing the open thread", async () => {
		const inbox = await inThread();
		inbox.replyBox.set_value("half");
		inbox.startMove(5, cx);
		press(inbox, "escape");

		press(inbox, "n");
		drawn = [];
		inbox.render(cx);

		expect([inbox.view, inbox.open, inbox.page, inbox.moving, inbox.scrolledTo, inbox.focused]).toEqual(["new", null, null, null, 0, inbox.subjectBox]);
		expect(drawn).toEqual(expect.arrayContaining(["threads", "thread7", "subject", "cancel", "Close"]));
		expect(drawn).not.toContain("open7");
		expect(drawn).not.toContain("empty");
		expect(drawn).not.toContain("messages");

		inbox.goTo(7, cx);
		expect(inbox.replyBox.value()).toBe("half");
	});

	test.each([
		["labels field saves labels", async () => { const inbox = await inThread(); inbox.labelBox.set_value("ops"); inbox.labelBox.fire("submit", {}); await settle(); return ran("set"); }, [["set", SPACE, "7", "--labels", "ops"]]],
		["move subject field moves the message", async () => { const inbox = await inThread(); inbox.startMove(5, cx); inbox.moveBox.set_value("  Split  "); inbox.moveBox.fire("submit", {}); await settle(); return ran("move"); }, [["move", SPACE, "5", "--subject", "Split"]]],
		["new-thread subject field moves focus to the opening box", async () => { const inbox = await opened(); inbox.compose(cx); inbox.subjectBox.fire("submit", {}); return inbox.focused === inbox.openingBox; }, true],
	])("submitting the %s", async (_what, run, expected) => {
		expect(await run()).toEqual(expected);
	});
});

describe("a command", () => {
	test.each([
		["is acted on when the inbox pane is shown", {}, [["set", SPACE, "7", "--archive", "3"]]],
		["is ignored when its workspace is not the shown one", { activeSpace: "sp2" }, []],
		["is ignored when its tab is not the selected one", { shownTab: "Inbox" }, []],
		["is ignored when a sibling pane is zoomed over it", { towerCopy: true, shownTab: "tower", holders: [["tower", "p-in"]] as [string, string][], tabZoomed: true }, []],
		["is ignored when the window is not visible", { visible: false }, []],
	])("%s", async (_what, now, sets) => {
		const inbox = await inThread();
		Object.assign(scene, now);

		inbox.command("archive", cx);
		await settle();

		expect(ran("set")).toEqual(sets);
	});
});

test("the move command takes the thread's newest message out", async () => {
	page = { ...emptyPage(), newest: 9, items: [{ kind: "message", id: 5 }, { kind: "message", id: 9 }] };
	const inbox = await inThread();

	inbox.command("move", cx);

	expect(inbox.moving).toBe(9);
});

test("the labels go to the program as they were typed", async () => {
	const inbox = await inThread();
	inbox.labelBox.set_value("a, b ,,c");

	inbox.setLabels(cx);
	await settle();

	expect(ran("set")).toEqual([["set", SPACE, "7", "--labels", "a, b ,,c"]]);
});

describe("the banner", () => {
	test("shows the refusal of a gesture and then a read error that stands", async () => {
		list = emptyList(0, 2);
		const inbox = await inThread();
		refusals.write = "text is too long";
		inbox.replyBox.set_value("hi");

		inbox.reply(false, cx);
		await settle();
		drawn = [];
		inbox.render(cx);

		expect([inbox.error, drawn.find(text => text.startsWith("text is too long"))]).toEqual([expect.stringMatching(/^Close this pane and run airport open inbox: /), expect.stringMatching(/^text is too long\nClose this pane and run airport open inbox: /)]);
	});

	test("says so when a gesture is made while the last one is still running", async () => {
		const inbox = await inThread();
		const release = holding("write");
		inbox.replyBox.set_value("hi");
		inbox.reply(false, cx);

		inbox.archive(cx);
		drawn = [];
		inbox.render(cx);
		expect(drawn).toContain("Still working on your last change.");

		release();
		await settle();
		drawn = [];
		inbox.render(cx);
		expect(drawn).not.toContain("Still working on your last change.");
	});
});

test("a message draws the your call pill while its ask waits and the sent now chip when it was sent now", async () => {
	const message = (id: number, extra: object) => ({ kind: "message", id, author: "user", text: "", ago: "", ask: "none", sentNow: false, ...extra });
	page = { ...emptyPage(), items: [message(5, { ask: "waits" }), message(6, { ask: "answered", sentNow: true }), message(7, {})] };
	const inbox = await inThread();
	drawn = [];

	inbox.render(cx);

	expect(drawn.filter(id => /^(ask|sentNow)\d+$/.test(id))).toEqual(["ask5", "sentNow6"]);
});

describe("a row in the list", () => {
	test.each([
		["draws the your call pill when it waits with no labels", true, [], ["call7"]],
		["draws its labels when it does not wait", false, ["fyi"], ["label7-fyi"]],
		["draws both when it waits and has labels", true, ["fyi"], ["call7", "label7-fyi"]],
	])("%s", async (_what, waits, labels, expected) => {
		list = { ...emptyList(), threads: [aThread(7, { waits, labels })] };
		const inbox = await opened();

		inbox.render(cx);

		expect(drawn.filter(id => id.startsWith("call") || id.startsWith("label"))).toEqual(expected);
	});
});

describe("the split view", () => {
	test("opens with the list beside an empty right pane and fetches no thread", async () => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8)] };
		const inbox = await opened();
		drawn = [];

		inbox.render(cx);

		expect([inbox.view, inbox.open, inbox.selected, ran("thread")]).toEqual(["empty", null, 7, []]);
		expect(drawn).toEqual(expect.arrayContaining(["split", "threads", "thread7", "thread8", "selected7", "empty", "Pick a thread to read."]));
		expect(drawn).not.toContain("open7");
		expect(drawn).not.toContain("messages");
		expect(drawn).not.toContain("subject");
	});

	test("clicking a thread row opens it on the right and marks it open in the list", async () => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8)] };
		page = { ...emptyPage(), id: 8 };
		const inbox = await opened();
		inbox.render(cx);
		reads = [];

		clicks.get("thread8")?.({}, cx);
		await settle();
		drawn = [];
		inbox.render(cx);

		expect([inbox.view, inbox.open, inbox.selected]).toEqual(["thread", 8, 8]);
		expect(reads.map(args => args[0])).toEqual(["thread", "list"]);
		expect(ran("thread")).toEqual([["thread", SPACE, "8", "--seen"]]);
		expect(drawn).toEqual(expect.arrayContaining(["split", "threads", "thread7", "thread8", "open8", "messages", "back", "Close", "archive", "send"]));
		expect(drawn).not.toContain("empty");
		expect(drawn).not.toContain("selected8");
		expect(drawn).not.toContain("open7");
	});

	test.each([
		["inbox", false, "No threads yet. The controller writes here, or start one with New thread."],
		["archived", true, "No archived threads."],
	])("an empty %s list shows its note", async (_what, archived, note) => {
		list = { ...emptyList(), threads: [] };
		const inbox = await opened();
		if (archived) { inbox.showArchived(true, cx); await settle(); }
		drawn = [];

		inbox.render(cx);

		expect(drawn).toEqual(expect.arrayContaining(["threads", note]));
	});

	test("re-opening the already-open thread brings the highlight back and keeps its page, scroll and draft", async () => {
		list = { ...emptyList(), threads: [aThread(7), aThread(8)] };
		const inbox = await inThread();
		inbox.replyBox.set_value("half");
		press(inbox, "j");
		const release = holding("thread");

		inbox.goTo(7, cx);

		expect([inbox.view, inbox.open, inbox.selected, inbox.page?.id, inbox.scrolledTo, inbox.replyBox.value()]).toEqual(["thread", 7, 7, 7, 3, "half"]);
		release();
		await settle();
	});

	test("switching threads clears stale labels while the next thread loads", async () => {
		page = { ...emptyPage(), labels: ["urgent"] };
		const inbox = await inThread();
		expect(inbox.labelBox.value()).toBe("urgent");
		const release = holding("thread");

		inbox.goTo(8, cx);
		expect(inbox.labelBox.value()).toBe("");
		release();
		await settle();
	});

	test("a thread read with no messages does not scroll to a negative index", async () => {
		const inbox = await inThread();
		page = { ...emptyPage(), newest: 4, items: [] };
		scrollCalls = [];

		inbox.refresh(cx);
		await settle();

		expect(scrollCalls).toEqual([]);
	});
});

describe("when the pane is narrow", () => {
	test.each([
		["shows only the list when nothing is open", async () => await opened(), ["threads", "thread7"], ["split", "empty", "Pick a thread to read.", "messages", "subject"]],
		["shows only the open thread", async () => await inThread(), ["messages", "back", "send"], ["split", "threads", "thread7", "empty"]],
		["shows only the new-thread form", async () => { const inbox = await opened(); inbox.compose(cx); return inbox; }, ["subject", "cancel", "send"], ["split", "threads", "thread7", "empty", "messages"]],
	])("%s", async (_what, start, shown, hidden) => {
		const inbox = await start();
		inbox.render(cx);

		sizeChange?.({ width: 639, height: 600 }, cx);
		drawn = [];
		inbox.render(cx);

		expect(drawn).toEqual(expect.arrayContaining(shown));
		for (const absent of hidden) expect(drawn).not.toContain(absent);
	});

	test("narrowing and widening keeps the open thread and its draft, notifying only when crossing the split width", async () => {
		const inbox = await inThread();
		inbox.replyBox.set_value("half");
		inbox.render(cx);
		let notifies = 0;
		const counting = { ...cx, notify: () => { notifies += 1; } };

		sizeChange?.({ width: 639, height: 600 }, counting);
		sizeChange?.({ width: 500, height: 600 }, counting);
		expect([notifies, inbox.view, inbox.open, inbox.replyBox.value()]).toEqual([1, "thread", 7, "half"]);

		sizeChange?.({ width: 640, height: 600 }, counting);
		sizeChange?.({ width: 800, height: 600 }, counting);
		drawn = [];
		inbox.render(cx);
		expect([notifies, inbox.view, inbox.open, inbox.replyBox.value()]).toEqual([2, "thread", 7, "half"]);
		expect(drawn).toEqual(expect.arrayContaining(["split", "threads", "messages"]));
	});

	test.each([
		["Close", (_inbox: Tab) => clicks.get("back")?.({}, cx)],
		["Escape", (inbox: Tab) => press(inbox, "escape")],
	])("%s returns from an open thread to the list alone", async (_how, close) => {
		const inbox = await inThread();
		inbox.render(cx);
		sizeChange?.({ width: 639, height: 600 }, cx);
		inbox.render(cx);

		close(inbox);
		await settle();
		drawn = [];
		inbox.render(cx);

		expect([inbox.view, inbox.open]).toEqual(["empty", null]);
		expect(drawn).toEqual(expect.arrayContaining(["threads", "thread7"]));
		expect(drawn).not.toContain("messages");
		expect(drawn).not.toContain("empty");
	});
});
