import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, Popover, ScrollHandle, Scrollbar } from "gpui-base";
import { appHome, closeOverlay, exec, nextCommand, notify, props, spaces, theme, watchFolder } from "herdr";

const REFRESH_MS = 5000;
const WIDE = 1100;
const RAIL = 760;

/**
 * The ticket board, shown as a popup over the workspace or in a tab of its own: it draws
 * `airport board` and `airport ticket <n> --json` as a list or as columns, one per state. It holds no rules: which tickets,
 * which state, filters, order and colour are the program's. It reads again when the ticket file changes, and
 * every five seconds. Nothing in it changes a ticket.
 */
export default class Board extends View {
	init(_props, cx) {
		this.board = null;
		this.page = null;
		this.error = null;
		this.queue = "progress";
		this.scope = "tower";
		this.assignee = "";
		this.label = "";
		this.columns = false;
		this.menu = null;
		this.selected = null;
		// A board opened on a ticket (by its props) shows it at once.
		this.open = Number.isInteger(props()?.ticket) && props().ticket > 0 ? props().ticket : null;
		this.width = 1200;
		this.loading = false;
		this.again = false;
		this.readSpace = null;
		this.keeping = false;
		this.handle = cx.focus_handle();
		// A board opened by a key takes the keyboard at once: Herdr's popup doesn't hand it to a mod. A tab's board is
		// handed it by the program, through `focus`, after Herdr has focused the tab.
		this.handle.focus();
		this.scroll = ScrollHandle.new();
		this.find = InputState.new({ placeholder: "Filter by number or title" });
		this.find.on("change", (_e, cx) => this.refresh(cx));
		this.find.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
		this.find.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
		this.refresh(cx);
		cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
		// `airport-tickets.<command>`, from keys.json or `herdr-app do`: a state's id shows it; next, prev, open and back move as j, k, Enter and Esc do;
		// scope shows the next place; scope-menu, assignee-menu and label-menu open a filter's menu; list and columns pick the layout.
		cx.spawn(async (cx) => {
			for (;;) this.command(await nextCommand(), cx);
		});
	}

	space() {
		return props()?.space ?? spaces().find((space) => space.active)?.id;
	}

	/** The program's output; a failure throws the first line of what it printed to stderr. */
	async run(args) {
		const reply = await exec(`${appHome()}/airport/airport`, args);
		if (reply.code !== 0) throw new Error(reply.stderr.trim().split("\n")[0] || `airport exited ${reply.code}`);
		return reply.stdout;
	}

	async airport(args) {
		return JSON.parse(await this.run(args));
	}

	// One run at a time. A failure is a notification, as the keeper's are: the next read clears `this.error`.
	keep(cx) {
		if (this.keeping) return;
		this.keeping = true;
		cx.spawn(async () => {
			try {
				// The program closes this popup and selects or makes the tab.
				await this.run(["open", "tickets-tab"]);
			} catch (error) {
				notify({ title: "Airport", body: String(error.message ?? error), level: "error" });
			} finally {
				this.keeping = false;
			}
		});
	}

	refresh(cx) {
		if (this.loading) { this.again = true; return; }
		const space = this.space();
		if (!space) return;
		// What is open, chosen or named is relative to a workspace: a popup that follows the shown one starts afresh.
		if (this.readSpace !== null && space !== this.readSpace) {
			this.open = null;
			this.page = null;
			this.assignee = "";
			this.label = "";
			this.menu = null;
		}
		this.readSpace = space;
		this.loading = true;
		cx.spawn(async (cx) => {
			try {
				const args = ["board", space, "--scope", this.scope];
				if (this.assignee) args.push("--assignee", this.assignee);
				if (this.label) args.push("--label", this.label);
				const find = this.find.value().trim();
				if (find) args.push("--find", find);
				this.board = await this.airport(args);
				this.error = null;
				const rows = this.rows();
				if (this.open === null && !rows.some((row) => row.id === this.selected)) this.selected = rows[0]?.id ?? null;
				const open = this.open;
				if (open !== null) {
					const page = await this.airport(["ticket", String(open), "--json", "--space", space]);
					// Another ticket may have been opened, or this one closed, while it was read.
					if (this.open === open) this.page = page;
				}
				this.watch(this.board, cx);
			} catch (error) {
				this.error = String(error.message ?? error);
			} finally {
				this.loading = false;
				cx.notify();
				if (this.again) { this.again = false; this.refresh(cx); }
			}
		});
	}

	watch({ watch: folder, watchFile: file }, cx) {
		if (!folder || this.watched === folder) return;
		this.watched = folder;
		cx.spawn(async (cx) => {
			try {
				while (this.watched === folder) {
					const changed = await watchFolder(folder);
					// The folder holds the controllers' omp sessions too. A write always changes the ticket file or its -wal; a read may rewrite its -shm
					// (when no other process holds the file open), so -shm is not news. A batch holding the folder itself means everything.
					const mine = changed.some((changedPath) => changedPath === folder || changedPath === file || changedPath === `${file}-wal`);
					// A change during a read is read again after it (`again`).
					if (mine && this.watched === folder) this.refresh(cx);
				}
			} catch {
				// Herdr rejects a watch it cannot keep (too many folders, reclaimed): the five-second read goes on, and the next read starts a new watch.
				if (this.watched === folder) this.watched = null;
			}
		});
	}

	// List shows every state in its rail; Columns shows the queues the program marks for it.
	shownQueues() {
		return (this.board?.queues ?? []).filter((queue) => queue.inColumns || !this.columns);
	}

	rows() {
		return this.board?.queues.find((queue) => queue.id === this.queue)?.rows ?? [];
	}

	pick(queue, cx) {
		this.queue = queue;
		if (this.board?.queues.find((each) => each.id === queue)?.inColumns === false) this.columns = false;
		const rows = this.rows();
		this.selected = rows[0]?.id ?? null;
		this.scroll.scroll_to_item(0);
		cx.notify();
	}

	openTicket(id, cx) {
		this.selected = this.rows().some((row) => row.id === id) ? id : this.selected;
		this.open = id;
		this.menu = null;
		if (this.page?.id !== id) this.page = null;
		this.refresh(cx);
		cx.notify();
	}

	closeTicket(cx) {
		this.open = null;
		this.page = null;
		cx.notify();
	}

	move(by, cx) {
		const rows = this.rows();
		if (rows.length === 0) return;
		// A selection that is not in the rows (none yet, on a board opened on a ticket) starts before the first one.
		const at = rows.findIndex((row) => row.id === this.selected);
		const next = Math.min(Math.max(at + by, 0), rows.length - 1);
		this.selected = rows[next].id;
		this.scroll.scroll_to_item(next);
		if (this.open !== null) this.openTicket(this.selected, cx);
		cx.notify();
	}

	layout(columns, cx) {
		this.columns = columns;
		if (columns && this.board?.queues.find((queue) => queue.id === this.queue)?.inColumns === false) this.pick("progress", cx);
		cx.notify();
	}

	choose(filter, id, cx) {
		this.menu = null;
		this[filter] = id;
		this.refresh(cx);
		cx.notify();
	}

	command(name, cx) {
		const scopes = this.board?.filters.find((filter) => filter.id === "scope")?.choices ?? [];
		// Every copy may hear a command: only the shown workspace's board takes the keyboard.
		if (name === "focus") { if (this.space() === spaces().find((space) => space.active)?.id) this.handle.focus(); }
		else if (this.board?.queues.some((queue) => queue.id === name)) this.pick(name, cx);
		else if (name === "next" || name === "prev") this.move(name === "next" ? 1 : -1, cx);
		else if (name === "open" && this.selected !== null) this.openTicket(this.selected, cx);
		else if (name === "back" && this.open !== null) this.closeTicket(cx);
		else if (name === "scope" && scopes.length > 0) {
			this.scope = scopes[(scopes.findIndex((scope) => scope.id === this.scope) + 1) % scopes.length].id;
			this.refresh(cx);
		}
		else if (name === "scope-menu" || name === "assignee-menu" || name === "label-menu") { const menu = name.split("-")[0]; this.menu = this.menu === menu ? null : menu; }
		else if (name === "list" || name === "columns") this.layout(name === "columns", cx);
		cx.notify();
	}

	key(event, cx) {
		// A filter's menu is the top layer: Escape closes it, and the board's own keys wait until it is shut.
		if (this.menu !== null) {
			if (event.key === "escape") { this.menu = null; cx.notify(); cx.stop_propagation(); }
			return;
		}
		if (this.typing) {
			if (event.key === "escape") { this.handle.focus(); cx.stop_propagation(); }
			return;
		}
		// A digit is the same state in both layouts: one that Columns leaves out switches to List, as its command does.
		const queues = this.board?.queues ?? [];
		const digit = Number(event.key);
		if (event.key === "j" || event.key === "down") this.move(1, cx);
		else if (event.key === "k" || event.key === "up") this.move(-1, cx);
		else if (event.key === "enter" && this.selected !== null) this.openTicket(this.selected, cx);
		else if (event.key === "escape" && this.open !== null) this.closeTicket(cx);
		else if (digit >= 1 && digit <= queues.length) this.pick(queues[digit - 1].id, cx);
		else return;
		cx.stop_propagation();
	}

	render(cx) {
		const t = theme();
		const board = this.board;
		// A popup follows the shown workspace; a board kept in a tab stays on its tab's.
		// Once per change: a read that fails leaves the old board, and a render after it must not start another at once.
		if (board && this.space() !== this.readSpace) this.refresh(cx);
		const wide = this.width >= WIDE;
		const rail = this.width >= RAIL && !this.columns;
		const showList = this.open === null || (wide && !this.columns);
		return v_flex().id("airport-board").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
			.track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
			.on_mouse_down("left", () => this.handle.focus())
			.on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } })
			.child(this.header(t, board))
			.when(Boolean(this.error), (el) => el.child(div().px(16).py(8).bg(t.ansi1 + "18").text_color(t.ansi1).child(this.error)))
			.when(Boolean(board), (el) => el
				// An open ticket over the list takes the filters' room too.
				.when(showList, (el) => el.child(this.filters(t, board)))
				.when(!rail && showList && !this.columns, (el) => el.child(this.tabs(t)))
				.child(h_flex().flex_1().min_h(0).items_start()
					.when(rail && showList, (el) => el.child(this.rail(t)))
					.when(showList && !this.columns, (el) => el.child(this.list(t, board, wide && this.open !== null)))
					.when(showList && this.columns, (el) => el.child(this.columnsView(t)))
					.when(this.open !== null, (el) => el.child(this.ticket(t, wide && !this.columns)))))
			.when(!board && !this.error, (el) => el.child(div().p(20).text_color(t.dim).child("Loading tickets…")));
	}

	header(t, board) {
		const { overlay } = props() ?? {};
		const toggle = (id, label, on, action) => div().id(id).px(10).h(26).flex().items_center().text_size(12).cursor_pointer()
			.bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
			.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
		const button = (id, label, about, action) => div().id(id).flex_none().px(10).h(28).flex().items_center().rounded(7).text_size(12).cursor_pointer()
			.border_1().border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(about)
			.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
		return h_flex().h(52).flex_none().px(18).gap(10).items_center().border_b(1).border_color(t.border).bg(t.chrome)
			.child(div().text_size(16).font_semibold().child("Tickets"))
			.when(Boolean(board) && this.width >= RAIL, (el) => el.child(div().text_color(t.muted).truncate().child(board.label)))
			.child(div().flex_1())
			.child(h_flex().flex_none().rounded(7).overflow_hidden().border_1().border_color(t.border)
				.child(toggle("layout-list", "List", !this.columns, (_e, cx) => this.layout(false, cx)))
				.child(toggle("layout-columns", "Columns", this.columns, (_e, cx) => this.layout(true, cx))))
			.when(this.loading, (el) => el.child(div().text_size(11).text_color(t.dim).child("updating…")))
			// `airport open tickets-tab` opens the shown workspace's board, with no ticket: only a board that shows that workspace, and was not
			// opened on a ticket (by its props), can be kept.
			.when(Boolean(overlay) && !props()?.ticket && this.space() === spaces().find((space) => space.active)?.id, (el) => el
				.child(button("keep", "Keep in a tab", "Put the board in this workspace's Tickets tab", (_e, cx) => this.keep(cx))))
			.when(Boolean(overlay), (el) => el
				.child(button("close", "✕", "Close (Esc, or the same key again)", () => closeOverlay(overlay))));
	}

	// A state's badge, and a label, drawn as GitHub draws one: a rounded chip in its colour.
	pill(t, badge, id) {
		const color = t[badge.tone] ?? t.dim;
		return div().id(id).flex_none().px(8).h(20).flex().items_center().rounded_full().text_size(11).font_semibold().whitespace_nowrap()
			.text_color(color).bg(color + "1f").border_1().border_color(color + "55").when(Boolean(badge.about), (el) => el.tooltip(badge.about)).child(badge.text);
	}

	chip(t, text, id, options = {}) {
		return div().id(id).flex_none().px(7).h(20).flex().items_center().rounded(6).text_size(11).whitespace_nowrap()
			.bg(t.raised).border_1().border_color(t.border).text_color(options.tone ? t[options.tone] : t.muted)
			.when(Boolean(options.mono), (el) => el.font_family("JetBrains Mono"))
			.when(Boolean(options.onClick), (el) => el.cursor_pointer().hover((s) => s.border_color(t.accent)).on_click(options.onClick))
			.child(text);
	}

	// One line, as GitHub's issue list has it: the search box, then a drop-down per filter.
	filters(t, board) {
		return h_flex().flex_none().flex_wrap().px(18).py(8).gap(8).items_center().border_b(1).border_color(t.border)
			.child(div().id("board-find").flex_1().min_w(150).max_w(420).h(28).px(10).flex().items_center().rounded(7).border_1().border_color(this.typing ? t.accent : t.border).bg(t.input ?? t.background).cursor_text()
				.on_mouse_down("left", (_e, cx) => cx.stop_propagation())
				.child(Input.new(this.find).h_full().text_size(12).text_color(t.foreground)))
			.children(board.filters.map((filter) => this.dropdown(t, filter)));
	}

	// A filter's button shows its choice and opens a menu of the others; a filter that is set is outlined and has a ✕ that clears it.
	dropdown(t, filter) {
		const choices = v_flex().id(`menu-${filter.id}`).w(260).max_h(340).overflow_y_scroll().p(4).rounded(8).bg(t.surface).border_1().border_color(t.border).shadow_lg()
			.children(filter.choices.map((choice) => h_flex().id(`choice-${filter.id}-${choice.id}`).px(10).h(28).gap(8).items_center().rounded(6).cursor_pointer().text_size(12)
				.text_color(choice.id === filter.chosen ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
				.on_click((_e, cx) => this.choose(filter.id, choice.id, cx))
				.child(div().w(12).text_color(t.accent).child(choice.id === filter.chosen ? "✓" : ""))
				.child(div().flex_1().min_w(0).truncate().child(choice.text))));
		const button = h_flex().id(`filter-${filter.id}`).flex_none().px(10).h(28).gap(6).items_center().rounded(7).text_size(12).cursor_pointer().whitespace_nowrap()
			.bg(filter.set ? t.selected : t.background).border_1().border_color(filter.set ? t.accent : t.border).hover((s) => s.bg(t.hover))
			.child(div().text_color(t.muted).child(`${filter.name}:`))
			.child(div().max_w(220).truncate().text_color(t.foreground).child(filter.text))
			.child(div().text_color(t.dim).child("▾"));
		return h_flex().flex_none().gap(2).items_center()
			.child(Popover.new(`popover-${filter.id}`).open(this.menu === filter.id)
				.on_open_change((open, cx) => { this.menu = open ? filter.id : null; cx.notify(); })
				.trigger(button).content(choices))
			.when(filter.set, (el) => el.child(div().id(`clear-${filter.id}`).px(6).h(28).flex().items_center().rounded(7).cursor_pointer().text_color(t.muted)
				.hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Clear ${filter.name.toLowerCase()}`)
				.on_click((_e, cx) => this.choose(filter.id, filter.default, cx)).child("✕")));
	}

	queueItem(t, queue, index, flat) {
		const on = this.queue === queue.id;
		const count = div().flex_none().px(7).h(18).flex().items_center().rounded_full().text_size(11).font_semibold()
			.bg(t.raised).text_color(t.muted).child(String(queue.count));
		const item = h_flex().id(`queue-${queue.id}`).h(flat ? 30 : 34).px(10).gap(8).items_center().rounded(8).cursor_pointer()
			.bg(on ? t.selected : flat ? t.background : t.chrome).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
			.on_click((_e, cx) => this.pick(queue.id, cx)).tooltip(queue.about)
			.child(div().when(on, (el) => el.font_semibold()).when(!flat, (el) => el.flex_1()).child(queue.name))
			.child(count);
		return flat ? item.flex_none() : item.child(div().text_size(10).text_color(t.dim).child(String(index + 1)));
	}

	rail(t) {
		return v_flex().w(210).flex_none().h_full().p(10).gap(2).border_r(1).border_color(t.border).bg(t.chrome)
			.children(this.shownQueues().map((queue, i) => this.queueItem(t, queue, i, false)));
	}

	tabs(t) {
		return h_flex().id("board-tabs").flex_none().px(12).py(6).gap(4).overflow_x_scroll().border_b(1).border_color(t.border)
			.children(this.shownQueues().map((queue, i) => this.queueItem(t, queue, i, true)));
	}

	list(t, board, split) {
		const queue = board.queues.find((each) => each.id === this.queue) ?? board.queues[0];
		const rows = queue.rows;
		return v_flex().when(split, (el) => el.w(Math.max(420, Math.round(this.width * 0.42))).flex_none().border_r(1).border_color(t.border))
			.when(!split, (el) => el.flex_1()).min_w(0).h_full()
			.child(v_flex().flex_none().px(18).pt(14).pb(10).gap(2).border_b(1).border_color(t.border)
				.child(h_flex().gap(8).items_center().child(div().text_size(15).font_semibold().child(queue.name)).child(div().text_color(t.dim).child(String(queue.count))))
				.child(div().text_size(12).text_color(t.muted).child(queue.about)))
			.child(div().flex_1().min_h(0).relative()
				.child(v_flex().id("board-rows").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll)
					.children(rows.map((row) => this.row(t, row, board)))
					.when(rows.length === 0, (el) => el.child(div().p(24).text_color(t.dim).child(board.empty ?? queue.empty))))
				.child(Scrollbar.vertical("board-rows").absolute().inset_0()));
	}

	row(t, row, board) {
		const on = this.selected === row.id;
		const opened = this.open === row.id;
		const facts = [this.chip(t, `#${row.id}`, `id-${row.id}`, { mono: true })];
		if (board.multiRepo) facts.push(this.chip(t, row.repo, `repo-${row.id}`));
		if (row.parentText) facts.push(this.chip(t, row.parentText, `parent-${row.id}`, { onClick: (_e, cx) => this.openTicket(row.parent, cx) }));
		if (row.assignee) facts.push(this.chip(t, `◉ ${row.assignee}`, `assignee-${row.id}`, { tone: "working" }));
		if (row.branch) facts.push(this.chip(t, `⎇ ${row.branch}`, `branch-${row.id}`, { mono: true }));
		if (row.pull) facts.push(this.chip(t, `⇅ ${row.pullText}`, `pull-${row.id}`, { tone: "ansi5", onClick: (_e, cx) => cx.open_url(row.pull) }));
		if (row.underText) facts.push(this.chip(t, row.underText, `under-${row.id}`));
		if (row.afterText) facts.push(this.chip(t, row.afterText, `after-${row.id}`));
		for (const [i, label] of (row.labels ?? []).entries()) facts.push(this.pill(t, label, `label-${row.id}-${i}`));
		return h_flex().id(`row-${row.id}`).w_full().pl(row.depth ? 46 : 18).pr(18).py(10).gap(12).items_start().cursor_pointer()
			.border_b(1).border_color(t.border).bg(opened ? t.selected : on ? t.hover : t.background).hover((s) => s.bg(t.hover))
			.when(on, (el) => el.border_l(3).border_color(t.accent))
			.on_click((_e, cx) => this.openTicket(row.id, cx))
			.child(div().flex_none().mt(5).size(10).rounded_full().bg(t[row.badge.tone] ?? t.dim))
			.child(v_flex().flex_1().min_w(0).gap(5)
				.child(h_flex().gap(8).items_center().min_w(0)
					.when(row.depth > 0, (el) => el.child(div().text_color(t.dim).child("↳")))
					.child(div().font_semibold().text_size(13.5).truncate().child(row.title))
					.child(this.pill(t, row.badge, `badge-${row.id}`)))
				.child(h_flex().flex_wrap().gap(5).items_center().children(facts)
					.child(div().min_w(0).text_size(11).text_color(t.dim).truncate().child(`${row.latest} · ${row.ago}`))))
			.when(Boolean(row.positionText), (el) => el.child(div().flex_none().text_size(11).font_semibold().text_color(t.accent).child(row.positionText)));
	}

	// GitHub Projects' board: one column per queue the program marks for Columns (work only), each ticket a card.
	columnsView(t) {
		const card = (row) => v_flex().id(`card-${row.id}`).w_full().p(10).gap(7).rounded(9).cursor_pointer()
			.bg(t.surface).border_1().border_color(this.selected === row.id ? t.accent : t.border).hover((s) => s.border_color(t.accent))
			.on_click((_e, cx) => this.openTicket(row.id, cx))
			.child(h_flex().gap(6).items_start()
				.child(div().flex_none().mt(4).size(8).rounded_full().bg(t[row.badge.tone] ?? t.dim))
				.child(div().flex_1().min_w(0).font_semibold().child(row.title)))
			.child(h_flex().flex_wrap().gap(5).items_center()
				.child(this.chip(t, `#${row.id}`, `card-id-${row.id}`, { mono: true }))
				.child(this.pill(t, row.badge, `card-badge-${row.id}`))
				.when(Boolean(row.assignee), (el) => el.child(this.chip(t, `◉ ${row.assignee}`, `card-assignee-${row.id}`, { tone: "working" })))
				.when(Boolean(row.pull), (el) => el.child(this.chip(t, `⇅ ${row.pullText}`, `card-pull-${row.id}`, { tone: "ansi5", onClick: (_e, cx) => cx.open_url(row.pull) })))
				.children((row.labels ?? []).map((label, i) => this.pill(t, label, `card-label-${row.id}-${i}`))))
			.child(div().text_size(11).text_color(t.dim).truncate().child(`${row.latest} · ${row.ago}`))
			.when(Boolean(row.positionText), (el) => el.child(div().text_size(11).text_color(t.accent).child(row.positionText)));
		const column = (queue) => v_flex().id(`column-${queue.id}`).w(300).flex_none().h_full().rounded(10).bg(t.chrome).border_1().border_color(t.border)
			.child(h_flex().id(`column-head-${queue.id}`).flex_none().px(12).py(10).gap(8).items_center().tooltip(queue.about)
				.child(div().font_semibold().child(queue.name))
				.child(div().px(7).h(18).flex().items_center().rounded_full().text_size(11).bg(t.raised).text_color(t.muted).child(String(queue.count))))
			.child(div().flex_1().min_h(0).relative()
				.child(v_flex().id(`column-rows-${queue.id}`).absolute().inset_0().overflow_y_scroll().px(8).pb(8).gap(8)
					.children(queue.rows.map(card))
					.when(queue.rows.length === 0, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(queue.empty)))));
		return h_flex().id("board-columns").flex_1().min_w(0).h_full().p(12).gap(12).overflow_x_scroll()
			.children(this.shownQueues().map(column));
	}

	ticket(t, wide) {
		const page = this.page;
		const back = div().id("back").px(10).h(28).flex().items_center().rounded(7).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover))
			.on_click((_e, cx) => this.closeTicket(cx)).child(wide ? "✕ Close" : "← Back");
		const bar = h_flex().h(44).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).child(back).child(div().flex_1());
		if (!page) return v_flex().flex_1().min_w(0).h_full().child(bar).child(div().p(24).text_color(t.dim).child("Loading the ticket…"));
		const copy = (label, text) => this.chip(t, label, `copy-${label}`, { onClick: (_e, cx) => cx.write_to_clipboard(text) });
		bar.child(copy(`copy #${page.id}`, `#${page.id}`));
		if (page.branch) bar.child(copy("copy branch", page.branch));
		if (page.pull) bar.child(copy("copy link", page.pull)).child(this.chip(t, "open pull request ↗", "open-pull", { tone: "ansi5", onClick: (_e, cx) => cx.open_url(page.pull) }));
		// The facts sit beside the timeline when the page has the room, as GitHub's sidebar does, else above it.
		const pageWidth = wide ? this.width - (this.width >= RAIL ? 210 : 0) - Math.max(420, Math.round(this.width * 0.42)) : this.width;
		const side = pageWidth >= 820;
		return v_flex().flex_1().min_w(0).h_full()
			.child(bar)
			.child(div().flex_1().min_h(0).relative()
				.child(v_flex().id("board-page").absolute().inset_0().overflow_y_scroll().px(24).py(20).gap(16)
					.child(v_flex().min_w(0).gap(8)
						.child(h_flex().min_w(0).flex_wrap().gap(8).items_center()
							.child(div().min_w(0).text_size(21).font_semibold().child(page.title))
							.child(div().text_size(21).text_color(t.dim).child(`#${page.id}`)))
						.child(h_flex().flex_wrap().gap(8).items_center()
							.child(this.pill(t, page.badge, "page-badge"))
							.child(div().text_color(t.muted).child(page.repo))
							.children(page.labels.map((label, i) => this.pill(t, label, `page-label-${i}`)))))
					.child(div().h(1).bg(t.border))
					.child((side ? h_flex().items_start() : v_flex()).gap(22)
						.when(!side, (el) => el.child(this.facts(t, page, false)))
						.child(this.timeline(t, page))
						.when(side, (el) => el.child(this.facts(t, page, true)))))
				.child(Scrollbar.vertical("board-page").absolute().inset_0()));
	}

	text(t, body) {
		return v_flex().gap(2).children(body.split("\n").map((line) => (line === "" ? div().h(8) : div().child(line))));
	}

	timeline(t, page) {
		const first = page.timeline.find((entry) => entry.kind === "filed");
		const opening = this.comment(t, { author: first.author, when: first.when, badge: { text: "description", tone: "dim" }, body: page.body }, "body");
		const entries = page.timeline.filter((entry) => entry !== first).map((entry, i) => entry.style === "event"
			? h_flex().id(`event-${i}`).pl(18).gap(10).items_center().text_size(12).text_color(t.muted)
				.child(div().size(8).rounded_full().bg(t[entry.tone] ?? t.dim))
				.child(div().flex_1().min_w(0).truncate().child(entry.text))
				.child(div().text_color(t.dim).child(entry.ago))
			: this.comment(t, entry, `note-${i}`));
		return v_flex().flex_1().min_w(0).gap(14).child(opening).children(entries);
	}

	comment(t, entry, id) {
		return v_flex().id(id).w_full().rounded(10).overflow_hidden().border_1().border_color(t.border)
			.child(h_flex().px(12).py(7).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border)
				.child(div().font_semibold().child(entry.author))
				.child(this.pill(t, entry.badge, `${id}-badge`))
				.child(div().flex_1())
				.child(div().text_size(11).text_color(t.dim).child(entry.when)))
			.child(div().px(14).py(10).text_size(13).child(entry.body ? this.text(t, entry.body) : div().text_color(t.dim).child("(no text)")));
	}

	facts(t, page, side) {
		const fact = (f, i) => v_flex().id(`fact-${i}`).gap(3).when(!side, (el) => el.min_w(150))
			.child(div().text_size(11).font_semibold().text_color(t.dim).child(f.label.toUpperCase()))
			.child(div().text_color(f.tone ? t[f.tone] : t.foreground).when(Boolean(f.ticket || f.url), (el) => el.cursor_pointer().text_color(t.accent)
				.on_click((_e, cx) => (f.ticket ? this.openTicket(f.ticket, cx) : cx.open_url(f.url)))).child(f.value));
		return v_flex().when(side, (el) => el.w(250).flex_none()).gap(14).p(14).rounded(10).border_1().border_color(t.border).bg(t.surface)
			.child((side ? v_flex() : h_flex().flex_wrap()).gap(14).children(page.facts.map(fact)))
			.when(page.under.length > 0, (el) => el.child(v_flex().gap(6)
				.child(div().text_size(11).font_semibold().text_color(t.dim).child(`UNDER IT (${page.under.length})`))
				.children(page.under.map((under) => h_flex().id(`under-${under.id}`).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover)).rounded(6)
					.on_click((_e, cx) => this.openTicket(under.id, cx))
					.child(this.pill(t, under.badge, `under-badge-${under.id}`))
					.child(div().flex_1().min_w(0).truncate().text_size(12).child(`#${under.id} ${under.title}`))))));
	}
}
