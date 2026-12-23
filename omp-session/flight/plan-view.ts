/**
 * The user's view of a flight plan: a full-screen overlay with an always-visible header, a tree of the plan on the left and a panel that
 * follows the selection on the right (one pane below 110 columns). It only shows and scrolls what the plan holds; every row is a pure
 * function of (plan, now, width, state), and the plan's text, written by agents, is scrubbed and wrapped, never cut in the panel.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { fit, scrub, stamp, wrap, writer } from "../../core/format/text.ts";
import { linesOf } from "../../core/store/tickets/entries.ts";
import { duration, stepName, type Item, type Plan, type Step } from "../../core/store/plans.ts";
import { viewKeys, type ViewKeyId, type ViewTheme } from "../controller/scratchpad-show.ts";
import { counters, headerText, holdLines, timeline, treeRows, type TimelineEvent, type TreeRow } from "./plan-view-model.ts";

/** How the overlay is mounted: the whole screen. */
export const OVERLAY = { overlay: true, fullscreen: true, mouse: "off" } as const;

/** The keybinding ids the view asks of omp. */
export type PlanKeyId = ViewKeyId | "tui.select.confirm" | "tui.input.tab";

/** `is(data, id)`: whether the raw input `data` is the key bound to `id`. */
export interface PlanKeys {
	is(data: string, id: PlanKeyId): boolean;
}

export interface PlanViewOptions {
	/** The plan as it is now, asked at every render and key; `undefined` (no plan any more) closes the view. */
	plan: () => Plan | undefined;
	/** Timestamp of the last good read when the latest async refresh failed; absent while fresh. */
	stale?: () => number | undefined;
	/** The height of the screen, asked at every render. */
	rows: () => number;
	now: () => number;
	theme: ViewTheme;
	keys: PlanKeys;
	done: () => void;
}

const WIDE = 110;
const TONES = { ok: "success", bad: "error", warn: "warning" } as const;

type Style = (row: string) => string;
const plain: Style = row => row;

/** What the right panel holds at one width: its rows, and the row each item of the cursor starts on. */
interface PanelContent {
	rows: string[];
	anchors: Map<string, number>;
}

const two = (n: number): string => String(n).padStart(2, "0");

/** `HH:MM` local time, with `MM-DD` before it when the day is not the day the plan was filed. */
function clock(at: number, filedAt: number): string {
	const date = new Date(at);
	const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
	return date.toDateString() === new Date(filedAt).toDateString() ? time : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${time}`;
}

/** `text` as rows of at most `width` columns, each non-blank row painted by `style`. */
function put(out: string[], width: number, text: string, indent = 0, style: Style = plain): void {
	const rows: string[] = [];
	writer(rows, width)(text, indent);
	for (const row of rows) out.push(row === "" ? "" : style(row));
}

/** Each line of `text` through `put`. */
function putLines(out: string[], width: number, text: string, indent = 0, style: Style = plain): void {
	for (const line of linesOf(text)) put(out, width, line, indent, style);
}

/** `text` wrapped with `prefix` before its first row and blanks of the same width before the others; a prefix too wide for the pane is dropped. */
function hang(out: string[], width: number, prefix: string, text: string, style: Style = plain): void {
	const size = Bun.stringWidth(prefix);
	const pad = size < width ? size : 0;
	wrap(scrub(text), width - pad).forEach((row, i) => {
		if (i === 0) out.push(style((pad === 0 ? "" : prefix) + row));
		else out.push(row === "" ? "" : style(" ".repeat(pad) + row));
	});
}

/** One bullet per line of `text`: `▸ ` before the first row, the rest indented by 2. */
function bullet(out: string[], width: number, text: string, style: Style = plain): void {
	linesOf(text).forEach((line, i) => hang(out, width, i === 0 ? "▸ " : "  ", line, style));
}

const heading = (out: string[], width: number, theme: ViewTheme, text: string): void => put(out, width, text, 0, row => theme.fg("accent", theme.bold(row)));

/** A blank row between two sections, never two in a row and never first. */
const gap = (out: string[]): void => {
	if (out.length > 0 && out.at(-1) !== "") out.push("");
};

/** The tree's lines at `width`: a step is a label line, a meta line and its extras; the selected row is accented. Also the lines each row (by key) spans. */
function treeContent(rows: TreeRow[], selected: string, theme: ViewTheme, width: number): { lines: string[]; blocks: Map<string, [number, number]> } {
	const lines: string[] = [];
	const blocks = new Map<string, [number, number]>();
	const dim: Style = row => theme.fg("dim", row);
	const push = (text: string, style: Style): void => void lines.push(style(fit(scrub(text), width)));
	for (const row of rows) {
		const start = lines.length;
		const chosen = row.key === selected;
		push(`${chosen ? "▸" : " "}${row.mark} ${row.label}${row.current ? " ← now" : ""}`, chosen ? line => theme.fg("accent", theme.bold(line)) : plain);
		if (row.meta !== "") push(`${" ".repeat(3)}${row.meta}`, dim);
		for (const extra of row.extra) push(`${" ".repeat(3)}– ${extra}`, dim);
		blocks.set(row.key, [start, lines.length]);
	}
	return { lines, blocks };
}

/** The timeline's rows with the item cursor on `cursor`; each row's start is in `anchors`. */
function timelineRows(out: string[], anchors: Map<string, number>, events: TimelineEvent[], cursor: string | undefined, plan: Plan, theme: ViewTheme, width: number): void {
	for (const event of events) {
		const time = clock(event.at, plan.filed);
		const color = event.tone === "plain" ? undefined : TONES[event.tone];
		anchors.set(event.key, out.length);
		hang(out, width, `${cursor === event.key ? "▸" : " "}${time}  ${event.mark} `, event.title, color === undefined ? plain : row => theme.fg(color, row));
		for (const line of event.body) putLines(out, width, line, 1 + time.length + 2 + 2);
		out.push("");
	}
}

/** The Plan row's panel: the objectives, tickets, hold, counters and what the log says about the plan itself. */
function planPanel(plan: Plan, cursor: string | undefined, theme: ViewTheme, width: number, now: number): PanelContent {
	const out: string[] = [];
	const anchors = new Map<string, number>();
	const section = (title: string, fill: (body: string[]) => void): void => {
		const body: string[] = [];
		fill(body);
		if (body.length === 0) return;
		gap(out);
		heading(out, width, theme, title);
		out.push(...body);
	};
	section("Objectives", body => {
		for (const objective of plan.objectives) bullet(body, width, objective);
	});
	section("Tickets", body => {
		if (plan.tickets.length > 0) put(body, width, plan.tickets.map(n => `#${n}`).join(", "));
	});
	section("Hold", body => {
		for (const line of holdLines(plan, now)) put(body, width, line);
	});
	section("Counters", body => put(body, width, counters(plan).join(" · ")));
	const events = timeline(plan);
	if (events.length > 0) {
		gap(out);
		heading(out, width, theme, "Plan log");
		timelineRows(out, anchors, events, cursor, plan, theme, width);
	}
	return { rows: out, anchors };
}

/** A step's panel: its goal, criteria, hold, items, timeline (with the item cursor on `cursor`), and its result. */
function stepPanel(plan: Plan, step: Step, cursor: string | undefined, theme: ViewTheme, width: number, now: number): PanelContent {
	const out: string[] = [];
	const anchors = new Map<string, number>();
	const held = plan.hold?.step === step.id || step.state === "held";
	const worked = step.started === undefined ? "" : ` · ${duration((step.finished ?? plan.closed ?? now) - step.started)}`;
	heading(out, width, theme, `${stepName(step.kind, step.id)} · ${held ? "HELD" : step.state}${worked}`);
	gap(out);
	heading(out, width, theme, "Goal");
	putLines(out, width, step.goal);
	gap(out);
	heading(out, width, theme, "Criteria");
	if (step.criteria.length === 0) put(out, width, "(none)");
	for (const line of step.criteria) bullet(out, width, line);
	if (step.spec !== undefined) {
		gap(out);
		heading(out, width, theme, "Spec");
		putLines(out, width, step.spec);
	}
	if (held && plan.hold?.step === step.id) {
		gap(out);
		heading(out, width, theme, "Hold");
		for (const line of holdLines(plan, now)) put(out, width, line);
	}
	const items = step.items ?? [];
	if (items.length > 0) {
		gap(out);
		heading(out, width, theme, "Items");
		for (const item of items) {
			const key = `item:${item.id}`;
			anchors.set(key, out.length);
			const dup = item.duplicateOf ? ` -> ${item.duplicateOf}` : "";
			const style = item.kind === "blocking" && (item.state === "open" || item.state === "still_standing") ? (row: string) => theme.fg("error", row) : plain;
			hang(out, width, cursor === key ? "▸ " : "  ", `${item.id} [${item.kind}, ${item.state}] ${item.title}${dup}`, style);
		}
	}
	const events = timeline(plan, step.id);
	if (events.length > 0) {
		gap(out);
		heading(out, width, theme, "Timeline");
		timelineRows(out, anchors, events, cursor, plan, theme, width);
	}
	gap(out);
	heading(out, width, theme, "Result");
	if (step.state === "dropped") putLines(out, width, `dropped: ${step.dropped ?? ""}`);
	else if (step.result === undefined) put(out, width, "(not ended)");
	else putLines(out, width, step.result);
	return { rows: out, anchors };
}

/** The detail panel of one item: its kind, state, title, full evidence, duplicate target, and history. */
function itemPanel(plan: Plan, step: Step, item: Item, theme: ViewTheme, width: number): PanelContent {
	const out: string[] = [];
	heading(out, width, theme, `${stepName(step.kind, step.id)} · ${item.id} · ${item.kind} · ${item.state}`);
	gap(out);
	putLines(out, width, item.title);
	if (item.duplicateOf !== undefined) {
		gap(out);
		heading(out, width, theme, "Duplicate of");
		putLines(out, width, item.duplicateOf);
	}
	gap(out);
	heading(out, width, theme, "Evidence");
	putLines(out, width, item.evidence);
	if (item.history.length > 0) {
		gap(out);
		heading(out, width, theme, "History");
		for (const entry of item.history) {
			const time = clock(entry.at, plan.filed);
			const look = entry.look !== undefined ? ` (look ${entry.look})` : "";
			const text = entry.text ? `: ${entry.text}` : "";
			hang(out, width, `${time}  `, `${entry.event} by ${entry.by}${look}${text}`);
		}
	}
	return { rows: out, anchors: new Map() };
}

/** `offset` moved the least that shows rows `start` to `end` (exclusive) of a window; a block taller than the window shows its start. */
function reveal(offset: number, start: number, end: number, window: number): number {
	// A window of three rows or more gives its first and last rows to the markers.
	const mark = window >= 3 ? 1 : 0;
	let next = offset;
	if (end > next + window - mark) next = end - window + mark;
	if (start < next + mark) next = start - mark;
	return Math.max(0, next);
}

/** `rows` through a window of `window` rows from `offset` (clamped, and answered), padded, with the `▲ more` and `▼ more` markers. */
function windowed(rows: string[], offset: number, window: number, width: number, theme: ViewTheme): { rows: string[]; offset: number } {
	const max = Math.max(0, rows.length - window);
	const at = Math.min(Math.max(offset, 0), max);
	const visible = rows.slice(at, at + window);
	while (visible.length < window) visible.push("");
	if (window >= 3 && at > 0) visible[0] = theme.fg("muted", fit("▲ more", width));
	if (window >= 3 && at < max) visible[window - 1] = theme.fg("muted", fit("▼ more", width));
	return { rows: visible, offset: at };
}

const padTo = (row: string, width: number): string => row + " ".repeat(Math.max(0, width - Bun.stringWidth(row)));

interface Layout {
	now: number;
	header: string[];
	window: number;
	wide: boolean;
	left: number;
	right: number;
}

/** The user's view of a flight plan: tree and panel, scrolled and moved by the keys on its hint row, closed by `q` or Esc. */
export class PlanView {
	private plan: Plan;
	private focus: "tree" | "panel" = "tree";
	private selected = "plan";
	private itemKey: string | undefined;
	private treeOffset = 0;
	private panelOffset = 0;
	private detailItem: Item | undefined;
	private revealItem = true;
	private width = 80;
	private closed = false;
	private disposed = false;

	constructor(private readonly options: PlanViewOptions) {
		const plan = options.plan();
		if (plan === undefined) throw new Error("no flight plan");
		this.plan = plan;
	}

	/** Reads the plan again; no plan any more closes the view and keeps the last one on screen. */
	private reload(): void {
		const plan = this.options.plan();
		if (plan === undefined) this.close();
		else {
			if (plan.id !== this.plan.id) this.select("plan");
			this.plan = plan;
		}
	}

	private layout(width: number): Layout {
		const now = this.options.now();
		const header: string[] = [];
		writer(header, width)(headerText(this.plan, now));
		const lastGood = this.options.stale?.();
		if (lastGood !== undefined) writer(header, width)(`Stale: could not re-read plan (last read ${stamp(lastGood)})`);
		const chrome = header.length + 3;
		const window = Math.max(1, Math.max(this.options.rows(), chrome + 1) - chrome);
		const wide = width >= WIDE;
		const left = wide ? Math.min(40, Math.max(30, Math.floor(width * 0.28))) : width;
		return { now, header, window, wide, left, right: wide ? width - left - 3 : width };
	}

	/** The step the selection is on; undefined on the Plan row. */
	private selectedStep(): Step | undefined {
		return this.plan.steps.find(step => step.id === this.selected);
	}

	/** The selectable keys in the right panel: step items (if on a step), then timeline events. */
	private panelKeys(): string[] {
		const step = this.selectedStep();
		const itemKeys = (step?.items ?? []).map(item => `item:${item.id}`);
		return [...itemKeys, ...timeline(this.plan, step?.id).map(event => event.key)];
	}

	/** The key the item cursor is on: the remembered one while it exists, else the first item. */
	private cursor(keys: string[]): string | undefined {
		return this.itemKey !== undefined && keys.includes(this.itemKey) ? this.itemKey : keys[0];
	}

	private panelContent(width: number, now: number): PanelContent {
		const { theme } = this.options;
		const step = this.selectedStep();
		if (step !== undefined && this.detailItem !== undefined) return itemPanel(this.plan, step, this.detailItem, theme, width);
		const cursor = this.cursor(this.panelKeys());
		return step === undefined ? planPanel(this.plan, cursor, theme, width, now) : stepPanel(this.plan, step, cursor, theme, width, now);
	}

	private hint(wide: boolean): string {
		if (this.focus === "tree") return "tree  ↑↓ select  Enter/Tab panel  q close";
		if (this.detailItem !== undefined) return "item  Esc back  ↑↓ PgUp/PgDn g/G scroll  q close";
		return `panel  ↑↓ item  Enter details  PgUp/PgDn g/G scroll  Tab tree  ${wide ? "Esc close" : "Esc back"}  q close`;
	}

	private treePane(layout: Layout): string[] {
		const { theme } = this.options;
		const { lines, blocks } = treeContent(treeRows(this.plan, layout.now), this.selected, theme, layout.left);
		const block = blocks.get(this.selected);
		if (block !== undefined) this.treeOffset = reveal(this.treeOffset, block[0], block[1], layout.window);
		const pane = windowed(lines, this.treeOffset, layout.window, layout.left, theme);
		this.treeOffset = pane.offset;
		return pane.rows;
	}

	private panelPane(layout: Layout): string[] {
		const { theme } = this.options;
		const content = this.panelContent(layout.right, layout.now);
		if (this.revealItem && this.detailItem === undefined) {
			const anchor = content.anchors.get(this.cursor(this.panelKeys()) ?? "");
			if (anchor !== undefined) this.panelOffset = reveal(this.panelOffset, anchor, anchor + 1, layout.window);
			this.revealItem = false;
		}
		const pane = windowed(content.rows, this.panelOffset, layout.window, layout.right, theme);
		this.panelOffset = pane.offset;
		return pane.rows;
	}

	render(width: number): string[] {
		this.width = width;
		this.reload();
		const { theme } = this.options;
		const layout = this.layout(width);
		const rule = theme.fg("dim", "─".repeat(width));
		let body: string[];
		if (layout.wide) {
			const left = this.treePane(layout);
			const right = this.panelPane(layout);
			const bar = theme.fg("dim", "│");
			body = left.map((row, i) => `${padTo(row, layout.left)} ${bar} ${right[i]}`);
		} else body = this.focus === "tree" ? this.treePane(layout) : this.panelPane(layout);
		return [...layout.header.map(row => theme.bold(row)), rule, ...body, rule, theme.fg("dim", fit(scrub(this.hint(layout.wide)), width))];
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.options.done();
	}

	/** Selects the tree row `key`: its panel starts at the top, on its first item, with no item detail open. */
	private select(key: string): void {
		this.selected = key;
		this.itemKey = undefined;
		this.detailItem = undefined;
		this.panelOffset = 0;
		this.revealItem = true;
	}

	/** Moves the selection `step` rows (clamped), or to the `"first"` or `"last"` one. */
	private moveSelection(step: number | "first" | "last"): void {
		const rows = treeRows(this.plan, this.options.now());
		const at = rows.findIndex(row => row.key === this.selected);
		const next = step === "first" ? 0 : step === "last" ? rows.length - 1 : Math.min(Math.max(at + step, 0), rows.length - 1);
		if (rows[next].key !== this.selected) this.select(rows[next].key);
	}

	/** Moves the panel's offset: `to` answers the new one from the offset, the furthest one and a page. */
	private scrollPanel(to: (offset: number, max: number, page: number) => number): void {
		const layout = this.layout(this.width);
		const max = Math.max(0, this.panelContent(layout.right, layout.now).rows.length - layout.window);
		this.panelOffset = Math.min(Math.max(to(Math.min(this.panelOffset, max), max, Math.max(1, layout.window - 2)), 0), max);
	}

	/** Up or down in the panel: the item cursor while item detail is not open, else a row of scroll. */
	private moveInPanel(step: number): void {
		const keys = this.detailItem === undefined ? this.panelKeys() : [];
		if (keys.length === 0) {
			this.scrollPanel(offset => offset + step);
			return;
		}
		const at = keys.indexOf(this.cursor(keys) ?? "");
		this.itemKey = keys[Math.min(Math.max(at + step, 0), keys.length - 1)];
		this.revealItem = true;
	}

	private enter(): void {
		if (this.focus === "tree") {
			this.focus = "panel";
			this.itemKey = undefined;
			this.revealItem = true;
			return;
		}
		if (this.detailItem !== undefined) return;
		const step = this.selectedStep();
		const key = this.cursor(this.panelKeys());
		if (step === undefined || key === undefined || !key.startsWith("item:")) return;
		const found = (step.items ?? []).find(item => `item:${item.id}` === key);
		if (found === undefined) return;
		this.detailItem = found;
		this.itemKey = key;
		this.panelOffset = 0;
	}

	private escape(): void {
		if (this.detailItem !== undefined) {
			this.detailItem = undefined;
			this.revealItem = true;
		} else if (this.width < WIDE && this.focus === "panel") this.focus = "tree";
		else this.close();
	}

	handleInput(data: string): void {
		if (this.closed || this.disposed) return;
		this.reload();
		const { keys } = this.options;
		if (data === "q") return this.close();
		if (keys.is(data, "app.interrupt") || keys.is(data, "tui.select.cancel")) return this.escape();
		const panel = this.focus === "panel";
		if (data === "\t" || keys.is(data, "tui.input.tab") || data === "\x1b[Z") {
			this.focus = panel ? "tree" : "panel";
			if (!panel) this.revealItem = true;
		} else if (keys.is(data, "tui.select.confirm") || data === "\r") this.enter();
		else if (keys.is(data, "tui.select.up")) panel ? this.moveInPanel(-1) : this.moveSelection(-1);
		else if (keys.is(data, "tui.select.down")) panel ? this.moveInPanel(1) : this.moveSelection(1);
		else if (keys.is(data, "tui.select.pageUp")) panel ? this.scrollPanel((offset, _max, page) => offset - page) : this.moveSelection(-5);
		else if (keys.is(data, "tui.select.pageDown")) panel ? this.scrollPanel((offset, _max, page) => offset + page) : this.moveSelection(5);
		else if (data === "g") panel ? this.scrollPanel(() => 0) : this.moveSelection("first");
		else if (data === "G") panel ? this.scrollPanel((_offset, max) => max) : this.moveSelection("last");
	}

	invalidate(): void {}

	/** Stops the view: later input does nothing, and `done` is not called. */
	dispose(): void {
		this.disposed = true;
	}
}

let viewOpen = false;

/** Shows the plan `read` answers in a full-screen read-only view for the user, which follows it until it closes: refused outside the interactive session and while one is open. */
export async function showPlan(ctx: ExtensionContext, read: () => Promise<Plan | undefined>): Promise<void> {
	if (ctx.agent.kind !== "main" || ctx.mode !== "tui") return ctx.ui.notify("flightplan: the view opens only in the interactive session", "warning");
	if (viewOpen) return ctx.ui.notify("flightplan: the view is open already", "warning");
	viewOpen = true;
	try {
		let cached = await read();
		if (cached === undefined) return ctx.ui.notify("no flight plan", "info");
		let lastRead = Date.now();
		let staleSince: number | undefined;
		await ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => {
				const view = new PlanView({ plan: () => cached, stale: () => staleSince, rows: () => process.stdout.rows || 40, now: Date.now, theme, keys: viewKeys(keybindings), done });
				let disposed = false;
				let refreshing = false;
				const timer = ctx.setInterval(() => {
					tui.requestRender();
					if (refreshing) return;
					refreshing = true;
					read()
						.then(
							next => {
								cached = next;
								lastRead = Date.now();
								staleSince = undefined;
								if (!disposed) tui.requestRender();
							},
							() => {
								// Mark the cached plan stale until a later tick reads cleanly.
								staleSince = lastRead;
								if (!disposed) tui.requestRender();
							},
						)
						.finally(() => {
							refreshing = false;
						});
				}, 1000);
				return {
					render: width => view.render(width),
					handleInput: data => view.handleInput(data),
					invalidate: () => view.invalidate(),
					dispose: () => {
						disposed = true;
						ctx.clearTimer(timer);
						view.dispose();
					},
				};
			},
			OVERLAY,
		);
	} catch {
		ctx.ui.notify("flightplan: the view could not be shown", "warning");
	} finally {
		viewOpen = false;
	}
}
