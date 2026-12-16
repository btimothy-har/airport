import { View, div } from "gpui-kit";
import { appHome, exec, machines, nextCommand, notify, spaces } from "herdr";

// The program starts no command 90 s into a tick and ends each one after 20 s (tick.ts, run.ts), so a tick is over before this.
const TICK_TIMEOUT_MS = 120000;
const BOOT_WINDOW_MS = 180000;
const ACTIVE_MS = 10000;
const IDLE_MS = 60000;
const FAILED_MS = 30000;
const READY_POLL_MS = 100;

/**
 * Runs the airport program's tick on a schedule and shows its errors. It holds no rules about workspaces: what a tick
 * does is the program's business. It decides only when a tick runs and whether it is a boot tick: every tick is one until
 * the program stops answering `pending` (a controller is not back yet), for at most three minutes after the first that ran.
 * One chain of runs: every schedule bumps `chain`, so a timer from an older schedule does nothing.
 * A command `airport.<name>` runs the program's `open` with that name; `docs/refs/rules-tower.md` (**Mod and tick**) lists the names.
 */
export default class Keeper extends View {
	init(_props, cx) {
		this.running = false;
		this.again = false;
		this.chain = 0;
		this.booted = false;
		this.bootUntil = null;
		this.spacesSeen = null;
		this.errorShown = null;
		this.kick(cx);
		// Herdr's own New space starts in the focused terminal's folder and offers no other. Which choosers there are, and how one is shown, is the program's business.
		cx.spawn(async (cx) => {
			for (;;) {
				const chooser = await nextCommand();
				try {
					const reply = await exec(`${appHome()}/airport/airport`, ["open", chooser]);
					if (reply.code !== 0) notify({ title: "Airport", body: reply.stderr.trim().split("\n")[0] || `airport exited ${reply.code}`, level: "error" });
				} catch (error) {
					notify({ title: "Airport", body: String(error), level: "error" });
				}
				cx.notify();
			}
		});
	}

	/** Runs a tick now, or after the one in flight, or once the window's own machine is ready. */
	kick(cx) {
		if (this.running) {
			this.again = true;
			return;
		}
		const chain = ++this.chain;
		const local = machines().find((machine) => machine.name === null);
		if (!local || local.layout !== "ready") {
			cx.timer.after(READY_POLL_MS, (cx) => {
				if (chain === this.chain) this.kick(cx);
			});
			return;
		}
		this.running = true;
		cx.spawn(async (cx) => {
			let next = FAILED_MS;
			try {
				const { result, failure } = await this.runTick();
				if (result && !result.skipped && !result.failed && !this.booted) {
					if (this.bootUntil === null) this.bootUntil = Date.now() + BOOT_WINDOW_MS;
					this.booted = !result.pending || Date.now() >= this.bootUntil;
				}
				const text = failure ?? result.errors[0];
				if (text && text !== this.errorShown) notify({ title: "Airport", body: text, level: "error" });
				// A skipped tick looked at nothing: it neither clears nor replaces the error last shown.
				if (!result?.skipped) this.errorShown = text ?? null;
				next = failure ? FAILED_MS : result.active || (result.pending && !this.booted) ? ACTIVE_MS : IDLE_MS;
			} catch {
				// A result of the wrong shape, or a notify that throws, counts as a failed tick: the schedule must go on.
			}
			this.running = false;
			if (this.again) {
				this.again = false;
				this.kick(cx);
				return;
			}
			const mine = ++this.chain;
			cx.timer.after(next, (cx) => {
				if (mine === this.chain) this.kick(cx);
			});
		});
	}

	/** The program's JSON result, or why there is none. */
	async runTick() {
		const args = this.booted ? ["tick"] : ["tick", "--boot"];
		let reply;
		try {
			reply = await exec(`${appHome()}/airport/airport`, args, { timeout: TICK_TIMEOUT_MS });
		} catch (error) {
			return { failure: String(error) };
		}
		if (reply.code !== 0) return { failure: reply.stderr.trim().split("\n")[0] || `airport exited ${reply.code}` };
		try {
			return { result: JSON.parse(reply.stdout) };
		} catch {
			return { failure: "airport printed no JSON" };
		}
	}

	render(cx) {
		const ids = spaces().map((space) => space.id).join(",");
		if (this.spacesSeen !== null && ids !== this.spacesSeen) this.kick(cx);
		this.spacesSeen = ids;
		return div();
	}
}
