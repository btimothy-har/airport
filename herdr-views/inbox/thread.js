import { div } from "gpui-kit";
import { h_flex, v_flex, Input, Textarea, TextView, Scrollbar } from "gpui-base";
import { exec } from "herdr";
import { button, chip, pill } from "./list.js";

/** Opens a link in the system's browser, but only an https one: a message is an agent's text, and a click must not start another program on a `file:` or `ssh:` URL. */
export async function openLink(url) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:") return false;
	await exec("open", [parsed.href]);
	return true;
}

const well = (t, id) =>
	div().id(id).rounded(7).border_1().border_color(t.border).bg(t.input ?? t.background).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation());

const field = (t, id, state, maxWidth) => {
	const el = well(t, id).h(28).px(8).flex().items_center();
	return (maxWidth ? el.flex_1().min_w(90).max_w(maxWidth) : el.flex_1()).child(Input.new(state).h_full().text_size(12).text_color(t.foreground));
};

function composer(t, state, send) {
	return v_flex().flex_none().p(8).gap(6).border_t(1).border_color(t.border)
		.child(well(t, "box").p(6).child(Textarea.new(state)))
		.child(h_flex().gap(6).items_center()
			.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child("⌘↵ send"))
			.child(button(t, "send-now", "Send now", "The controller gets it at its next step, even while it works", (_e, cx) => send(true, cx)))
			.child(button(t, "send", "Send", "Send (⌘↵)", (_e, cx) => send(false, cx), true)));
}

function messageCard(view, t, message) {
	const mine = message.author === "user";
	return v_flex().id(`message${message.id}`).p(10).gap(6).rounded(8).border_1().border_color(message.unread ? t.accent : t.border).bg(mine ? t.selected : t.surface)
		.child(h_flex().gap(8).items_center().flex_wrap()
			.child(div().text_size(11).font_semibold().text_color(t.muted).child(mine ? "You" : "Controller"))
			.child(div().text_size(11).text_color(t.dim).child(message.ago))
			.when(message.ask === "waits", (el) => el.child(pill(t, `ask${message.id}`, "your call", "blocked")))
			.when(message.sentNow, (el) => el.child(chip(t, `sentNow${message.id}`, "sent now")))
			.when(message.unread, (el) => el.child(pill(t, `new${message.id}`, "new", "accent")))
			.when(mine && !message.seenByOther, (el) => el.child(chip(t, `unseen${message.id}`, "not read yet")))
			.child(div().flex_1())
			.child(button(t, `move${message.id}`, "Move out", "Take this message into a thread of its own", (_e, cx) => view.startMove(message.id, cx))))
		.when(Boolean(message.movedFrom), (el) => el.child(div().id(`from${message.id}`).text_size(11).text_color(t.accent).cursor_pointer()
			.on_click((_e, cx) => view.goTo(message.movedFrom.thread, cx)).child(`↩ moved from “${message.movedFrom.subject}”`)))
		.child(TextView.markdown(`md-${message.id}`, message.text).selectable(true).raw_html(false).on_link_click((url) => void openLink(url)))
		.when(view.moving === message.id, (el) => el.child(h_flex().gap(8).items_center()
			.child(div().text_size(12).text_color(t.muted).child("New thread:"))
			.child(field(t, "move-subject", view.moveBox))
			.child(button(t, "move-go", "Move", "Move it", (_e, cx) => view.moveOut(cx), true))
			.child(button(t, "move-cancel", "Cancel", "Leave it where it is", (_e, cx) => view.startMove(null, cx)))));
}

function threadView(view, t) {
	const page = view.page;
	const archived = page?.archived === true;
	return v_flex().flex_1().min_w(0).h_full().min_h(0)
		.child(h_flex().flex_none().flex_wrap().px(12).py(6).gap(6).items_center().border_b(1).border_color(t.border)
			.child(button(t, "back", "Close", "Close (Esc)", (_e, cx) => view.goTo(null, cx)))
			.child(div().flex_1().min_w(100).truncate().font_semibold().child(page?.subject ?? ""))
			.when(Boolean(page?.waits), (el) => el.child(pill(t, "waits", "your call", "blocked")))
			.child(field(t, "labels", view.labelBox, 160))
			.child(button(t, "archive", archived ? "Back to inbox" : "Archive", archived ? "Put the thread back in the inbox" : "Put the thread away until a new message (a)", (_e, cx) => view.archive(cx))))
		.child(div().flex_1().min_h(0).relative().overflow_hidden()
			.child(v_flex().id("messages").absolute().inset_0().overflow_y_scroll().track_scroll(view.scrollThread).p(16).gap(10)
				.children((page?.items ?? []).map((item) => (item.kind === "moved"
					? div().id(`moved${item.message}`).px(10).text_size(12).text_color(t.accent).cursor_pointer()
						.on_click((_e, cx) => view.goTo(item.to.id, cx)).child(`→ message ${item.message} moved to “${item.to.subject}”`)
					: messageCard(view, t, item)))))
			.child(Scrollbar.vertical("messages").absolute().inset_0()))
		.child(composer(t, view.replyBox, (sendNow, cx) => view.reply(sendNow, cx)));
}

const newThreadView = (view, t) =>
	v_flex().flex_1().min_w(0).h_full().min_h(0)
		.child(h_flex().flex_none().px(16).py(8).gap(8).items_center().border_b(1).border_color(t.border)
			.child(button(t, "cancel", "Close", "Close (Esc)", (_e, cx) => view.goTo(null, cx)))
			.child(field(t, "subject", view.subjectBox)))
		.child(div().flex_1().p(16).text_color(t.muted).child("A new thread: its subject above, its first message below."))
		.child(composer(t, view.openingBox, (sendNow, cx) => view.start(sendNow, cx)));

const emptyView = (t) =>
	v_flex().id("empty").flex_1().min_w(0).h_full().min_h(0).items_center().justify_center().p(24)
		.child(div().text_color(t.muted).child("Pick a thread to read."));

export function rightPane(view, t) {
	if (view.view === "thread") return threadView(view, t);
	if (view.view === "new") return newThreadView(view, t);
	return emptyView(t);
}
