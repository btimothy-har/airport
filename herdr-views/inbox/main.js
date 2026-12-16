import { View } from "gpui-kit";
import { InputState, TextareaState, ScrollHandle } from "gpui-base";
import { appHome, exec, nextCommand, notify, panes, props, spaces, theme, watchFolder, window } from "herdr";
import { inboxView, SPLIT_WIDTH } from "./list.js";
import { rightPane } from "./thread.js";

const REFRESH_MS = 5000;
/** The version of the JSON `airport inbox` prints: a pane left open across an upgrade keeps the old script. */
const VERSION = 1;
/** The name Herdr knows this mod by: the panes that run it. */
const MOD = "airport-inbox";
const BUSY = "Still working on your last change.";

/**
 * The inbox pane: it draws `airport inbox list` and `airport inbox thread`, and each gesture is one `airport inbox ...` command and a
 * read. It holds no rules: which threads show, in what order, what is unread and what a write may hold are the program's. The
 * draft of a message is cleared only once the program has taken it.
 */
export default class Inbox extends View {
	init(_props, cx) {
		this.inbox = null;
		this.page = null;
		this.view = "empty";
		this.open = null;
		this.archived = false;
		this.selected = null;
		this.moving = null;
		// What the last read said went wrong, and what the program refused in the last gesture: a read clears the first, the next gesture the second.
		this.error = null;
		this.refusal = null;
		this.loading = false;
		this.again = false;
		this.busy = false;
		this.watched = null;
		// The newest unread message a notice was posted for, or that was shown to the person; null until the first read, which sets it.
		this.noticed = null;
		// The half-written reply of each thread but the open one, by thread id.
		this.drafts = new Map();
		// The newest message of the open thread that the view was scrolled to.
		this.scrolledTo = 0;
		this.narrow = false;
		this.focused = null;
		this.handle = cx.focus_handle();
		this.scrollList = ScrollHandle.new();
		this.scrollThread = ScrollHandle.new();
		const area = (placeholder, send) => {
			const box = this.field(TextareaState.new({ placeholder, rows: 2 }), (event, cx) => { if (event.secondary) send(cx); });
			box.set_auto_grow(2, 6);
			return box;
		};
		this.replyBox = area("Reply…", (cx) => this.reply(false, cx));
		this.openingBox = area("The first message…", (cx) => this.start(false, cx));
		this.subjectBox = this.field(InputState.new({ placeholder: "Subject" }), () => this.take(this.openingBox));
		this.labelBox = this.field(InputState.new({ placeholder: "Labels, separated by commas" }), (_event, cx) => this.setLabels(cx));
		this.moveBox = this.field(InputState.new({ placeholder: "Subject of the new thread" }), (_event, cx) => this.moveOut(cx));
		this.refresh(cx);
		cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
		// `airport-inbox.focus`, run by `airport open inbox` once Herdr has focused the pane.
		cx.spawn(async (cx) => {
			for (;;) this.command(await nextCommand(), cx);
		});
	}

	/** Focus from code: the box's own `focus` and `blur` events may not come, and a key typed in a box reaches this view's key handler too. */
	take(state) {
		this.focused = state;
		state.focus();
	}

	release() {
		this.focused = null;
		this.handle.focus();
	}

	field(state, onSubmit) {
		state.on("focus", (_event, cx) => { this.focused = state; cx.notify(); });
		state.on("blur", (_event, cx) => { if (this.focused === state) this.focused = null; cx.notify(); });
		state.on("submit", onSubmit);
		return state;
	}

	space() {
		return props()?.space ?? spaces().find((space) => space.active)?.id;
	}

	/** Herdr's record of this pane's workspace. */
	spaceView() {
		return spaces().find((each) => each.id === this.space());
	}

	/** Every pane in this workspace plus the inbox mod panes inside it. */
	workspacePanes() {
		const space = this.spaceView();
		if (!space) return null;
		const tabs = new Map(space.tabs.map((tab) => [tab.id, tab]));
		const all = panes().filter((pane) => tabs.has(pane.tab));
		const hits = all.filter((pane) => pane.mod === MOD).map((pane) => ({ pane, tab: tabs.get(pane.tab) }));
		return { all, hits };
	}

	/**
	 * This copy's pane and its tab. A tower copy carrying its controller terminal resolves to the inbox pane in that controller's tab;
	 * if that controller pane was closed, it stays active while it is the only tower inbox pane and stands down once a replacement exists.
	 * A tower copy without a controller prop uses the tab holding an inbox pane; a copy that is no tower's has none.
	 */
	location() {
		const found = this.workspacePanes();
		if (!found) return null;
		if (props()?.tower !== true) return null;
		const controller = typeof props()?.controller === "string" ? props().controller : undefined;
		const ownerTab = controller ? found.all.find((pane) => pane.terminal === controller)?.tab : undefined;
		const pool = controller
			? (ownerTab ? found.hits.filter(({ tab }) => tab.id === ownerTab) : (found.hits.length === 1 ? found.hits : []))
			: found.hits;
		return pool.find(({ pane, tab }) => tab.active && (!tab.zoomed || pane.zoomed)) ?? pool[0] ?? null;
	}
	/** Whether the person is looking at this pane: its workspace is the shown one, its tab is that workspace's selected tab with no other pane zoomed over it, and the window is up. Keyboard focus does not matter. */
	shown() {
		if (window()?.visible === false) return false;
		const loc = this.location();
		return Boolean(this.spaceView()?.active && loc && loc.tab.active && (!loc.tab.zoomed || loc.pane.zoomed));
	}

	/** The program's output as JSON; a failure throws the first line of what it printed to stderr. */
	async airport(args) {
		const reply = await exec(`${appHome()}/airport/airport`, ["inbox", ...args]);
		if (reply.code !== 0) throw new Error(reply.stderr.trim().split("\n")[0] || `airport exited ${reply.code}`);
		const json = JSON.parse(reply.stdout);
		if (json.v !== undefined && json.v !== VERSION) throw new Error("Close this pane and run airport open inbox: it was opened before the airport changed, and cannot read what the airport prints now.");
		return json;
	}

	refresh(cx) {
		if (this.loading) { this.again = true; return; }
		const space = this.space();
		if (!space) return;
		this.loading = true;
		cx.spawn(async (cx) => {
			try {
				// A thread is marked read only by a read made while the person can see the pane and the thread is open.
				const open = this.open;
				if (open !== null) {
					const page = await this.airport(["thread", space, String(open), ...(this.shown() && this.view === "thread" ? ["--seen"] : [])]);
					if (this.open === open) this.setPage(page, cx);
				}
				const archived = this.archived;
				const inbox = await this.airport(["list", space, ...(archived ? ["--archived"] : [])]);
				this.error = null;
				// The person may have toggled Archived while this read ran: its threads would sit under the other heading.
				if (this.archived === archived) {
					this.inbox = inbox;
					if (!inbox.threads.some((thread) => thread.id === this.selected)) this.selected = inbox.threads[0]?.id ?? null;
					this.notice();
					this.watch(inbox, cx);
				}
			} catch (error) {
				this.error = String(error.message ?? error);
			} finally {
				this.loading = false;
				cx.notify();
				if (this.again) { this.again = false; this.refresh(cx); }
			}
		});
	}

	setPage(page, cx) {
		this.page = page;
		if (this.moving !== null && !page.items.some((item) => item.kind === "message" && item.id === this.moving)) this.startMove(null, cx);
		if (this.focused !== this.labelBox) this.labelBox.set_value(page.labels.join(", "));
		if (page.newest !== this.scrolledTo) {
			this.scrolledTo = page.newest;
			if (page.items.length > 0) this.scrollThread.scroll_to_item(page.items.length - 1);
		}
	}

	/** One notice each time a read finds a newer unread message while the pane is not shown, saying how many are unread. The first read only sets what the person was told before. */
	notice() {
		const newest = this.inbox.newestUnread;
		if (this.noticed === null) { this.noticed = newest; return; }
		if (newest <= this.noticed) return;
		this.noticed = newest;
		const loc = this.location();
		if (!loc || this.shown()) return;
		const { unread, unreadThreads } = this.inbox;
		const body = `${unread} unread in ${unreadThreads === 1 ? "1 thread" : `${unreadThreads} threads`}`;
		notify({ title: "Inbox", body, level: "info", action: { name: "pane.focus", args: { pane: loc.pane.pane } } });
	}

	watch({ watch: folder, watchFile: file }, cx) {
		if (this.watched === folder) return;
		this.watched = folder;
		cx.spawn(async (cx) => {
			try {
				while (this.watched === folder) {
					const changed = await watchFolder(folder);
					// A write changes the file or its -wal; a read may rewrite the -shm, which is not news. A batch holding the folder itself means everything.
					const mine = changed.some((path) => path === folder || path === file || path === `${file}-wal`);
					if (mine && this.watched === folder) this.refresh(cx);
				}
			} catch {
				// Herdr rejects a watch it cannot keep: the five-second read goes on, and the next read starts a new watch.
				if (this.watched === folder) this.watched = null;
			}
		});
	}

	/** One gesture: the command, then a read. A refusal is shown and leaves the draft and the view as they were. */
	act(args, cx, then) {
		if (this.busy) {
			this.refusal = BUSY;
			cx.notify();
			return;
		}
		this.busy = true;
		cx.spawn(async (cx) => {
			try {
				this.refusal = null;
				const made = await this.airport(args);
				then(made, cx);
				this.refresh(cx);
			} catch (error) {
				this.refusal = String(error.message ?? error);
			} finally {
				this.busy = false;
				// The refusal of a gesture made meanwhile is about a state that has ended.
				if (this.refusal === BUSY) this.refusal = null;
				cx.notify();
			}
		});
	}

	leaveThread() {
		if (this.open !== null) this.drafts.set(this.open, this.replyBox.value());
		this.replyBox.set_value("");
		this.labelBox.set_value("");
		this.open = this.page = this.moving = null;
		this.scrolledTo = 0;
	}

	/** Opens a thread on the right, or clears the right pane for a null id. */
	goTo(id, cx) {
		this.refusal = null;
		if (id !== null && this.open === id) this.selected = id;
		else {
			this.leaveThread();
			if (id !== null) {
				this.replyBox.set_value(this.drafts.get(id) ?? "");
				this.open = this.selected = id;
			}
			this.view = id === null ? "empty" : "thread";
		}
		// Hand keys back to the list; any previously focused field may no longer be drawn.
		this.release();
		this.refresh(cx);
		cx.notify();
	}

	compose(cx) {
		this.refusal = null;
		this.leaveThread();
		this.view = "new";
		this.take(this.subjectBox);
		cx.notify();
	}

	showArchived(archived, cx) {
		this.archived = archived;
		this.inbox = null;
		this.refresh(cx);
		cx.notify();
	}

	reply(sendNow, cx) {
		const thread = this.open;
		if (thread === null) return;
		const text = this.replyBox.value();
		this.act(["write", this.space(), "--text", text.trim(), "--thread", String(thread), ...(sendNow ? ["--send-now"] : [])], cx, () => {
			// Another thread's box is the one shown, so its draft is kept in `drafts`.
			if (this.open !== thread) { if (this.drafts.get(thread) === text) this.drafts.delete(thread); }
			else if (this.replyBox.value() === text) this.replyBox.set_value("");
		});
	}

	start(sendNow, cx) {
		const text = this.openingBox.value();
		const subject = this.subjectBox.value();
		this.act(["write", this.space(), "--text", text.trim(), "--subject", subject.trim(), ...(sendNow ? ["--send-now"] : [])], cx, (made, cx) => {
			if (this.openingBox.value() === text) this.openingBox.set_value("");
			if (this.subjectBox.value() === subject) this.subjectBox.set_value("");
			// Typing on during the write means the person is still in the form.
			if (this.view === "new" && this.openingBox.value() === "") this.goTo(made.thread, cx);
		});
	}

	setLabels(cx) {
		this.act(["set", this.space(), String(this.open), "--labels", this.labelBox.value()], cx, () => { if (this.focused === this.labelBox) this.release(); });
	}

	archive(cx) {
		if (this.page === null) return;
		const thread = this.open;
		const args = this.page.archived ? ["--unarchive"] : ["--archive", String(this.page.newest)];
		this.act(["set", this.space(), String(thread), ...args], cx, (_made, cx) => { if (this.open === thread) this.goTo(null, cx); });
	}

	startMove(message, cx) {
		this.moving = message;
		this.moveBox.set_value("");
		if (message !== null) this.take(this.moveBox);
		else if (this.focused === this.moveBox) this.release();
		cx.notify();
	}

	moveOut(cx) {
		const moving = this.moving;
		this.act(["move", this.space(), String(moving), "--subject", this.moveBox.value().trim()], cx, (_made, cx) => {
			if (this.moving === moving) this.startMove(null, cx);
		});
	}

	step(by, cx) {
		const threads = this.inbox?.threads ?? [];
		if (threads.length === 0) return;
		const at = Math.min(Math.max(threads.findIndex((thread) => thread.id === this.selected) + by, 0), threads.length - 1);
		this.selected = threads[at].id;
		this.scrollList.scroll_to_item(at);
		cx.notify();
	}

	/** `airport-inbox.<command>`, from keys.json or `herdr-app do`: what the buttons and keys do, as names. */
	command(name, cx) {
		// Every copy may hear a command: only the one that is shown acts on it.
		if (!this.shown()) return;
		const inThread = this.view === "thread" && this.page !== null;
		if (name === "focus") this.release();
		else if (name === "new") this.compose(cx);
		else if (name === "back") this.goTo(null, cx);
		else if (name === "send" || name === "send-now") (this.view === "new" ? this.start(name === "send-now", cx) : this.reply(name === "send-now", cx));
		else if (inThread && name === "archive") this.archive(cx);
		else if (inThread && name === "labels") this.take(this.labelBox);
		else if (inThread && name === "move") this.startMove(this.page.newest, cx);
		cx.notify();
	}

	key(event, cx) {
		if (this.focused !== null) {
			if (event.key === "escape") { this.release(); cx.stop_propagation(); }
			return;
		}
		// A chord such as ⌘A is the person's, not a shortcut.
		const { control, alt, platform } = event.modifiers;
		if (control || alt || platform) return;
		if (event.key === "j" || event.key === "down") this.step(1, cx);
		else if (event.key === "k" || event.key === "up") this.step(-1, cx);
		else if (event.key === "enter" && this.selected !== null) this.goTo(this.selected, cx);
		else if (event.key === "n") this.compose(cx);
		else if (this.view !== "empty" && event.key === "escape") this.goTo(null, cx);
		else if (this.view === "thread" && event.key === "r") this.take(this.replyBox);
		else if (this.view === "thread" && event.key === "a") this.archive(cx);
		else return;
		cx.stop_propagation();
	}

	resize(width, cx) {
		const narrow = width < SPLIT_WIDTH;
		if (narrow === this.narrow) return;
		this.narrow = narrow;
		cx.notify();
	}

	render() {
		const t = theme();
		return inboxView(this, t, () => rightPane(this, t));
	}
}
