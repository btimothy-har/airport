import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { CONTROLLER_ROLE } from "../../core/format/text.ts";
import { hear } from "./hear.ts";
import { INBOX_TOOL, inboxBlock, listText, threadText } from "../../core/format/inbox-show.ts";
import { type Inbox, InboxError, inboxFile, openInbox, threadLabels } from "../../core/store/inbox/store.ts";

interface Params {
	op: "read" | "write" | "move" | "set";
	thread?: number;
	subject?: string;
	text?: string;
	ask?: boolean;
	message?: number;
	labels?: string[];
	archive?: boolean;
	answered?: boolean;
	all?: boolean;
	word?: string;
	label?: string;
	from?: number;
}
const NEEDS: Record<Params["op"], (keyof Params)[]> = { read: [], write: ["text"], move: ["message", "subject"], set: ["thread"] };

const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError && { isError }) });

export default function inboxExtension(pi: ExtensionAPI): void {
	// Read once, as the airport's own extension does; the mark is the one omp the airport launched, not a child that inherited its variables.
	const env = { ...process.env };
	if (env.AIRPORT_PID && env.AIRPORT_PID !== String(process.pid)) return;
	const [role, home, space] = ["AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE"].map(name => env[name] ?? "");
	if (role !== CONTROLLER_ROLE || !home || !space) return;

	let store: Inbox | undefined;
	const inbox = (): Inbox => (store ??= openInbox(inboxFile(home)));

	const operate = (params: Params): string => {
		const { op, thread, subject, text, ask, message, labels, archive, answered, all, word, label, from } = params;
		if (NEEDS[op].some(field => params[field] === undefined || params[field] === "")) throw new InboxError(`${op} needs ${NEEDS[op].join(", ")}`);
		const box = inbox();
		switch (op) {
			case "read": {
				if (thread === undefined) {
					if (from !== undefined) throw new InboxError("from starts a thread's read: give thread");
					const show = all ? "all" : "inbox";
					const tag = label === undefined ? undefined : threadLabels([label])[0];
					const shown = box.list(space, "controller", { show, word, label: tag });
					const narrowed = word === undefined && tag === undefined ? undefined : { word: word?.trim(), label: tag, of: box.list(space, "controller", { show }).length };
					return listText(shown, all === true, narrowed);
				}
				if (all || word !== undefined || label !== undefined) throw new InboxError("all, word and label are for the list: leave out thread");
				const view = box.read(space, thread, "controller");
				if (from !== undefined && !view.messages.some(message => message.id === from)) throw new InboxError(`message #${from} is not in thread #${thread}`);
				const printed = threadText(view, from);
				box.see(space, printed.seen, "controller");
				return printed.text;
			}
			case "write": {
				const written = box.write({ space, author: "controller", text: text!, thread, subject, ask }, Date.now());
				return `${thread === undefined ? `Thread #${written.thread} started with message #${written.message}.` : `Message #${written.message} added to thread #${written.thread}.`}${ask ? " It waits on the user's call." : ""}`;
			}
			case "move":
				return `Message #${message} moved to new thread #${box.move(space, message!, subject!, "controller", Date.now())}.`;
			case "set": {
				if (labels === undefined && !answered && archive === undefined) throw new InboxError("set needs labels, answered or archive");
				// A refused set applies none of it: the labels are checked before the archive, which refuses on the thread's state before anything else is applied.
				if (labels) threadLabels(labels);
				const archiving = archive ? box.archive(space, thread!) : undefined;
				box.set(space, thread!, { labels, answered: answered ? true : undefined, archive: archive === false ? 0 : undefined });
				const kept = box.read(space, thread!, "controller").labels;
				const done = [
					labels !== undefined && (kept.length > 0 ? `labels ${kept.join(", ")}` : "labels none"),
					answered && "open asks answered",
					archiving && (archiving.stays ? `archive kept through #${archiving.through}; the thread stays in the inbox because it holds replies you have not read` : "archived"),
					archive === false && "back in the inbox",
				];
				return `Thread #${thread} set: ${done.filter(Boolean).join("; ")}.`;
			}
		}
	};

	pi.registerTool({
		name: "inbox",
		label: "Inbox",
		description: INBOX_TOOL,
		loadMode: "essential",
		parameters: pi.zod.object({
			op: pi.zod.enum(["read", "write", "move", "set"]),
			thread: pi.zod.number().optional(),
			subject: pi.zod.string().optional(),
			text: pi.zod.string().optional(),
			ask: pi.zod.boolean().optional(),
			message: pi.zod.number().optional(),
			labels: pi.zod.array(pi.zod.string()).optional(),
			archive: pi.zod.boolean().optional(),
			answered: pi.zod.boolean().optional(),
			all: pi.zod.boolean().optional(),
			word: pi.zod.string().optional(),
			label: pi.zod.string().optional(),
			from: pi.zod.number().optional(),
		}),
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			if (ctx.agent.kind !== "main") return reply("Only the controller uses the inbox.", true);
			try {
				return reply(operate(params as Params));
			} catch (error) {
				if (error instanceof InboxError) return reply(error.message, true);
				throw error;
			}
		},
	});
	hear(pi, { home, space, inbox });
	// Appended to what omp and the airport's own extension made of the prompt, never in place of it.
	pi.on("before_agent_start", (event, ctx) => (ctx.agent.kind === "main" ? { systemPrompt: [...event.systemPrompt, inboxBlock()] } : undefined));
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		store?.dispose();
		store = undefined;
	});
}
