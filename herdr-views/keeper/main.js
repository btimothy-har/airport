import { View, div } from "gpui-kit";
import { appHome, exec, nextCommand, notify } from "herdr";

/**
 * Key bridge for `airport.<name>` commands in Herdr. Holds no rules and runs no timer:
 * forwards each command name unchanged to `airport open <name>` and notifies on error.
 */
export default class Keeper extends View {
	init(_props, cx) {
		cx.spawn(async (cx) => {
			for (;;) {
				const name = await nextCommand();
				try {
					const reply = await exec(`${appHome()}/airport/airport`, ["open", name]);
					if (reply.code !== 0) notify({ title: "Airport", body: reply.stderr.trim().split("\n")[0] || `airport exited ${reply.code}`, level: "error" });
				} catch (error) {
					notify({ title: "Airport", body: String(error), level: "error" });
				}
				cx.notify();
			}
		});
	}

	render() {
		return div();
	}
}
