import { afterEach, expect, test } from "bun:test";
import { cleanupCliFixtures, createCliFixture, describeCli } from "../../testing/cli-spec.ts";

afterEach(cleanupCliFixtures);

describeCli("airport park", target => {
	test("takes a flight terminal out of its tab and refuses non-tab, controller, and non-flight calls", async () => {
		const f = await createCliFixture();
		const sp = f.world.space("sp1", f.repo);
		const terminal = sp.tabs[0].terminals[0];

		const ok = await f.run(target, ["park"], { env: { AIRPORT_ROLE: "flight", HC_TERMINAL_ID: terminal } });
		expect(ok.code).toBe(0);
		expect(ok.stderr).toBe("");
		expect(ok.stdout).toBe(
			`parked ${terminal}: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again\n`,
		);
		expect(f.world.spaces[0].tabs[0].terminals).toEqual([]);

		const again = await f.run(target, ["park"], { env: { AIRPORT_ROLE: "flight", HC_TERMINAL_ID: terminal } });
		expect(again.code).toBe(1);
		expect(again.stderr).toBe(`${terminal} is in no tab: nothing to park\n`);

		const ctrl = await f.run(target, ["park"], { env: { AIRPORT_ROLE: "controller", HC_TERMINAL_ID: terminal } });
		expect(ctrl.code).toBe(1);
		expect(ctrl.stderr).toBe("park is a flight's command: a tower's terminal is a tab\n");
		const plain = await f.run(target, ["park"], { env: { HC_TERMINAL_ID: terminal } });
		expect(plain.code).toBe(1);
		expect(plain.stderr).toBe("park runs in a flight's session\n");

		const noTerm = await f.run(target, ["park"], { env: { AIRPORT_ROLE: "flight" } });
		expect(noTerm.code).toBe(1);
		expect(noTerm.stderr).toBe("park runs in a flight's session\n");

		const missing = await f.run(target, ["park"], { env: { AIRPORT_ROLE: "flight", HC_TERMINAL_ID: "t999" } });
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("hc get failed:");
		expect(f.world.did("terminal.park")).toHaveLength(1);
	});
});
