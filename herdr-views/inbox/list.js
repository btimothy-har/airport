import { div } from "gpui-kit";
import { h_flex, v_flex, h_resizable, resizable_panel, Scrollbar } from "gpui-base";

/** Narrower than this, the list (220) and thread header cannot both read comfortably, so the pane draws one side at a time. */
export const SPLIT_WIDTH = 640;

export const button = (t, id, label, about, action, strong = false) =>
	div().id(id).flex_none().px(10).h(28).flex().items_center().rounded(7).text_size(12).cursor_pointer().whitespace_nowrap()
		.border_1().border_color(strong ? t.accent : t.border).text_color(strong ? t.foreground : t.muted)
		.hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(about)
		.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);

// A state, drawn as the ticket board draws one: a rounded chip in its colour.
export const pill = (t, id, text, tone) => {
	const color = t[tone] ?? t.dim;
	return div().id(id).flex_none().px(8).h(20).flex().items_center().rounded_full().text_size(11).font_semibold().whitespace_nowrap()
		.text_color(color).bg(color + "1f").border_1().border_color(color + "55").child(text);
};

export const chip = (t, id, text) =>
	div().id(id).flex_none().px(7).h(20).flex().items_center().rounded(6).text_size(11).whitespace_nowrap()
		.bg(t.raised).border_1().border_color(t.border).text_color(t.muted).child(text);

function header(view, t) {
	const unread = view.inbox?.unread ?? 0;
	return h_flex().h(44).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).bg(t.chrome)
		.child(div().flex_none().text_size(16).font_semibold().child("Inbox"))
		.when(Boolean(view.inbox), (el) => el.child(div().min_w(0).text_color(t.muted).truncate().child(view.inbox.label)))
		.when(unread > 0, (el) => el.child(pill(t, "unread", `${unread} unread`, "accent")))
		.child(div().flex_1())
		.when(view.loading, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("updating…")))
		.child(button(t, "archived", view.archived ? "Inbox" : "Archived", view.archived ? "Back to the threads in the inbox" : "The threads put away", (_e, cx) => view.showArchived(!view.archived, cx)))
		.child(button(t, "new", "New thread", "Start a thread (n)", (_e, cx) => view.compose(cx), true));
}

function listView(view, t) {
	const threads = view.inbox?.threads ?? [];
	const note = view.inbox && threads.length === 0 ? (view.archived ? "No archived threads." : "No threads yet. The controller writes here, or start one with New thread.") : null;
	const row = (thread) => {
		const opened = view.open === thread.id;
		const on = view.selected === thread.id;
		return div().id(`thread${thread.id}`).border_b(1).border_color(t.border).cursor_pointer()
			.bg(opened ? t.selected : on ? t.hover : t.background).hover((s) => s.bg(opened ? t.selected : t.hover))
			.on_click((_e, cx) => view.goTo(thread.id, cx))
			.child(v_flex().pr(13).py(9).gap(4).pl(opened || on ? 10 : 13)
				.when(opened, (el) => el.id(`open${thread.id}`).border_l(3).border_color(t.accent))
				.when(!opened && on, (el) => el.id(`selected${thread.id}`).border_l(3).border_color(t.dim))
				.child(h_flex().gap(8).items_center()
					.child(div().w(10).flex_none().text_color(t.accent).child(thread.unread > 0 ? "●" : ""))
					.child(div().flex_1().min_w(0).truncate().font_semibold().child(thread.subject))
					.child(div().flex_none().text_size(11).text_color(t.muted).child(thread.newest.ago)))
				.child(div().pl(18).truncate().text_size(12).text_color(t.muted).child(`${thread.newest.author === "user" ? "you" : "controller"}: ${thread.newest.preview}`))
				.when(thread.waits || thread.labels.length > 0, (el) => el.child(h_flex().pl(18).gap(5).flex_wrap().items_center()
					.when(thread.waits, (chips) => chips.child(pill(t, `call${thread.id}`, "your call", "blocked")))
					.children(thread.labels.map((label) => chip(t, `label${thread.id}-${label}`, label))))));
	};
	return div().flex_1().size_full().min_h(0).min_w(0).relative()
		.child(v_flex().id("threads").absolute().inset_0().overflow_y_scroll().track_scroll(view.scrollList)
			.children(note ? [div().p(16).text_color(t.muted).child(note)] : [])
			.children(threads.map(row)))
		.child(Scrollbar.vertical("threads").absolute().inset_0());
}

export function inboxView(view, t, right) {
	// The program's refusal of the last gesture, then the read error that stands; neither hides the other.
	const banner = [view.refusal, view.error].filter(Boolean).join("\n");
	const split = !view.narrow;
	return v_flex().id("inbox").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
		.track_focus(view.handle).on_key_down((e, cx) => view.key(e, cx))
		.on_mouse_down("left", () => view.release())
		.on_size_change((size, cx) => view.resize(size.width, cx))
		.child(header(view, t))
		.when(banner !== "", (el) => el.child(div().px(16).py(8).bg(t.ansi1 + "18").text_color(t.ansi1).child(banner)))
		.child(split
			? h_resizable("split").flex_1().min_h(0).min_w(0)
				.child(resizable_panel().size(220).size_range(150, 420).child(listView(view, t).border_r(1).border_color(t.border)))
				.child(resizable_panel().size_range(180).child(right()))
			: view.view === "empty" ? listView(view, t) : right());
}
