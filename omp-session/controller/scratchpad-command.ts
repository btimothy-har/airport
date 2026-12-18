/**
 * The controller's `/scratchpad` command: the user's own view of the scratchpad, shown over the screen and never sent to the model.
 */
import { AirportError } from "../../core/store/store.ts";
import { scrub } from "../../core/format/text.ts";
import { type Entry as PadEntry, ScratchpadError } from "../../core/store/scratchpad.ts";
import { ScratchpadView, viewKeys } from "./scratchpad-show.ts";
import type { AirportSession } from "../shared/session.ts";

/** How the `/scratchpad` view is mounted: over the whole screen. */
const OVERLAY = { overlay: true, fullscreen: true, mouse: "off" } as const;

export function registerScratchpadCommand(s: AirportSession): void {
	const { pi, space, store } = s;
	// Whether the `/scratchpad` view is open: a second call while it is notifies that it is open and mounts nothing.
	let viewOpen = false;
	// The user's view of the scratchpad: a snapshot in an overlay, for the user alone; the handler notifies and mounts the view and sends nothing to the model.
	pi.registerCommand("scratchpad", {
		description: "Show this tower's scratchpad (s shows or hides struck entries, q closes)",
		handler: async (_args, ctx) => {
			if (ctx.agent.kind !== "main" || ctx.mode !== "tui") {
				ctx.ui.notify("scratchpad: only in the interactive session", "warning");
				return;
			}
			if (viewOpen) {
				ctx.ui.notify("scratchpad: it is open already", "warning");
				return;
			}
			let entries: PadEntry[];
			let label: string | undefined;
			try {
				if (store.syncScratchpadSnapshot) {
					({ entries, label } = store.syncScratchpadSnapshot(space));
				} else {
					entries = await store.allScratchpad(space);
					try {
						label = (await store.loadTower(space))?.label;
					} catch (error) {
						if (!(error instanceof AirportError)) throw error;
					}
				}
			} catch (error) {
				ctx.ui.notify(`scratchpad: ${error instanceof ScratchpadError ? scrub(error.message) : "the scratchpad could not be read"}`, "warning");
				return;
			}
			viewOpen = true;
			try {
				await ctx.ui.custom<void>(
					(_tui, theme, keybindings, done) =>
						new ScratchpadView({
							space,
							label,
							entries,
							rows: () => process.stdout.rows || 40,
							theme,
							keys: viewKeys(keybindings),
							done,
						}),
					OVERLAY,
				);
			} catch {
				ctx.ui.notify("scratchpad: the view could not be shown", "warning");
			} finally {
				viewOpen = false;
			}
		},
	});
}
